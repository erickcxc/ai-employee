// Nothing goes out without a person's tap. Mike's drafts are reviewed, then wait as pending. The owner
// approves (optionally editing), rejects, or leaves them. A draft the owner asked for is also read
// against the customer's thread (./thread.ts): one that fails is never drafted, and one that is
// flagged cannot be sent until the owner answers "are you sure?". The same holds for the fact check
// (./facts.ts): a number or link that is in none of the draft's sources flags it, and a "send anyway"
// is recorded on the draft (drafts.overridden) per check. Approving a text sends it to the customer and
// logs the message; approving the morning briefing emails it to the team. Every step lands in the audit
// log under the actor who took it.
import { randomUUID } from "node:crypto";
import type { Actor, Db, Tx } from "@/db";
import { decryptField } from "@/db/crypto";
import { NotSent, type Providers } from "@/providers";
import { checkRules, parseMessageRules, type MessageRules } from "./rules";
import { reviewText, type Review } from "./review";
import { reviewInThread, type ThreadReview, type Turn } from "./thread";
import { checkClaims, checkFacts, trustedLinks, type FactFlag, type Source } from "./facts";

export type ApprovalCtx = { db: Db; key: Buffer; businessId: string; providers: Providers };
/** "went_out" and "not_out" settle a stuck send: the owner checked whether it reached the customer. */
type Decision = { action: "approve" | "reject" | "went_out" | "not_out"; body?: string; confirm?: boolean };
type DecideResult = { ok: true; status: "sent" | "rejected" | "pending" } | { ok: false; reasons: string[]; confirm?: true };
export type DraftReview = Review & { thread?: ThreadReview; facts?: FactFlag[] };

/** Everything that makes the owner confirm before sending: thread flags and fact flags, with rule ids. */
export function draftFlags(review: DraftReview | null | undefined): { rule: string; reason: string }[] {
  const thread = review?.thread?.verdict === "flag" ? review.thread.findings.map((f) => ({ rule: `thread:${f.rule}`, reason: f.reason })) : [];
  return [...thread, ...(review?.facts ?? []).map((f) => ({ rule: `fact:${f.rule}`, reason: f.reason }))];
}
/** SQL: this send never got an answer. The provider calls give up long before two minutes. */
export const STUCK = `(d.status = 'sending' and d.sending_since < now() - interval '2 minutes')`;
type Outbox = { kind: "text"; to: string; customerId: string; body: string } | { kind: "briefing"; to: string[]; body: string };

/** The business's own style rules for customer texts (businesses.message_rules), read under row-level security.
 *  No row means something is wrong, so it throws instead of checking nothing. */
async function messageRules(tx: Tx): Promise<MessageRules> {
  const [b] = await tx.query<{ message_rules: unknown }>(`select message_rules from businesses where id = app_business()`);
  if (!b) throw new Error("business not found");
  return parseMessageRules(b.message_rules);
}

export async function createDraft(
  ctx: ApprovalCtx,
  d: { customerId: string; body: string; createdBy?: string; ask?: string; thread?: Turn[]; sources?: Source[]; usedPassages?: string[] },
): Promise<{ drafted: boolean; id?: string; reasons?: string[]; review: DraftReview }> {
  const body = d.body.trim();
  const by = d.createdBy ?? "mike";
  const allowedLinks = d.sources ? trustedLinks(d.sources) : [];
  const business = await ctx.db.as({ role: "agent", id: by, businessId: ctx.businessId }, messageRules);
  let review: DraftReview = await reviewText(body, ctx.providers.llm, allowedLinks, business, d.ask);
  if (!review.pass) return { drafted: false, reasons: review.reasons, review };
  if (d.ask !== undefined) {
    const thread = await reviewInThread({ draft: body, ask: d.ask, thread: d.thread ?? [] }, ctx.providers.llm);
    review = { ...review, thread };
    if (thread.verdict === "fail") return { drafted: false, reasons: thread.findings.filter((f) => f.result === "fail").map((f) => f.reason), review };
  }
  if (d.sources) {
    const facts = checkFacts(body, d.sources);
    if (d.usedPassages?.length) facts.push(...(await checkClaims(ctx.providers.llm, body, d.usedPassages)));
    review = { ...review, facts };
  }
  const [row] = await ctx.db.as({ role: "agent", id: by, businessId: ctx.businessId }, (tx) =>
    tx.query<{ id: string }>(
      `insert into drafts (business_id, customer_id, kind, body, status, created_by, review, owner_ask, sources) values ($1, $2, 'text', $3, 'pending', $4, $5, $6, $7) returning id`,
      [ctx.businessId, d.customerId, body, `agent:${by}`, review, d.ask ?? null, d.sources ? JSON.stringify(d.sources) : null],
    ),
  );
  return { drafted: true, id: row.id, review };
}

export async function decideDraft(ctx: ApprovalCtx, actor: Actor, id: string, decision: Decision): Promise<DecideResult> {
  if (actor.role !== "owner") return { ok: false, reasons: ["only the owner can approve"] };

  const step1 = await ctx.db.as(actor, async (tx) => {
    const [d] = await tx.query<{ status: string; kind: string; body: string; phone_enc: string | null; customer_id: string; review: DraftReview | null; sources: Source[] | null; stuck: boolean; send_id: string | null }>(
      `select d.status, d.kind, d.body, c.phone_enc, d.customer_id, d.review, d.sources, ${STUCK} as stuck, d.send_id from drafts d left join customers c on c.id = d.customer_id where d.id = $1 for update of d`,
      [id],
    );
    if (!d) return { ok: false as const, reasons: ["draft not found"] };
    if (d.status === "sending" && !d.stuck) return { ok: false as const, reasons: ["already being sent"] };
    if (decision.action === "went_out" || decision.action === "not_out") {
      if (!d.stuck) return { ok: false as const, reasons: ["not waiting on an answer"] };
      if (decision.action === "went_out") {
        await recordSent(tx, actor.businessId, id, d.send_id, d);
        return { ok: true as const, status: "sent" as const };
      }
      // A plain draft again: every check runs before it can be sent, and it can be edited or rejected.
      await tx.query(`update drafts set status = 'pending', sending_since = null, send_id = null, decided_by = null, decided_at = null, overridden = null where id = $1`, [id]);
      return { ok: true as const, status: "pending" as const };
    }
    if (d.stuck) return { ok: false as const, reasons: ["it may have gone out already; say whether it did first"] };
    // "approved" means the owner said yes but the provider refused it: approving again retries it as it was.
    const retry = d.status === "approved" && decision.action === "approve" && decision.body === undefined;
    if (d.status !== "pending" && !retry) return { ok: false as const, reasons: ["already decided"] };

    // An edited text is checked again: its numbers and links are what will be sent, so those flags are
    // the edited body's, and an override is recorded only for a flag still present. A claims flag (the
    // model's "not supported by the documents") is not rerun here, so it stays until the owner confirms.
    const edited = decision.action === "approve" && decision.body !== undefined;
    const claims = (d.review?.facts ?? []).filter((f) => f.rule === "claims");
    const review: DraftReview | null =
      edited && d.sources && d.review ? { ...d.review, facts: [...checkFacts(decision.body!.trim(), d.sources), ...claims] } : d.review;
    // A flagged draft asks "are you sure?" first. The server holds the line, not the button.
    const flags = draftFlags(review);
    if (decision.action === "approve" && flags.length && !decision.confirm && !retry) {
      return { ok: false as const, reasons: flags.map((f) => f.reason), confirm: true as const };
    }

    if (decision.action === "reject") {
      await tx.query(`update drafts set status = 'rejected', decided_by = $2, decided_at = now() where id = $1`, [id, actor.id]);
      return { ok: true as const, status: "rejected" as const };
    }

    const body = decision.body?.trim() ?? d.body;
    // An edit is checked against the rules again. A customer text is checked again on every approve and
    // retry too, because the business's own rules can change while a draft waits.
    if (decision.body !== undefined || d.kind === "text") {
      // Briefings go to the team by email, so the text-length rule does not apply to them.
      // The business's style rules are for customer texts, so they apply to text drafts only.
      const business = d.kind === "text" ? await messageRules(tx) : undefined;
      // A briefing is a list, checked a line at a time as it was built, so two harmless lines never add up to a price.
      const parts = d.kind === "briefing" ? body.split("\n") : [body];
      const reasons = [...new Set(parts.flatMap((p) => checkRules(p, trustedLinks(d.sources ?? []), business).reasons))].filter((r) => !(d.kind === "briefing" && r === "too long"));
      if (reasons.length) return { ok: false as const, reasons };
    }

    let out: Outbox;
    if (d.kind === "briefing") {
      const team = await tx.query<{ email_enc: string | null }>(`select email_enc from people`);
      if (!team.some((p) => p.email_enc)) return { ok: false as const, reasons: ["no team email on file"] };
      out = { kind: "briefing", to: team.flatMap((p) => (p.email_enc ? [decryptField(p.email_enc, ctx.key)] : [])), body };
    } else {
      if (!d.phone_enc) return { ok: false as const, reasons: ["no phone on file"] };
      out = { kind: "text", to: decryptField(d.phone_enc, ctx.key), customerId: d.customer_id, body };
    }
    // "Send anyway" is recorded per check, so the override rate shows which checks are noise.
    const overridden = flags.length ? [...new Set(flags.map((f) => f.rule))] : null;
    // Claimed before anything is sent. The row is locked, so of two taps only one gets here.
    const sendId = randomUUID();
    if (retry) await tx.query(`update drafts set status = 'sending', sending_since = clock_timestamp(), send_id = $2 where id = $1`, [id, sendId]);
    else {
      await tx.query(`update drafts set status = 'sending', sending_since = clock_timestamp(), send_id = $6, body = $2, decided_by = $3, decided_at = now(), overridden = $4, review = $5 where id = $1`, [
        id, body, actor.id, overridden, review, sendId,
      ]);
    }
    return { ok: true as const, status: "sending" as const, out, sendId };
  });

  if (!step1.ok || step1.status !== "sending") return step1;
  const { out, sendId } = step1;

  // Sent after the claim commits. A refusal puts the draft back to retry. Anything else (a timeout, a
  // dropped connection, a save that failed after the send) leaves it "sending" for the owner to settle.
  // The briefing is one email to the whole team, so it is all sent or all refused.
  let refused = false;
  try {
    if (out.kind === "text") await ctx.providers.sms.send({ to: out.to, body: out.body });
    else await ctx.providers.email.send({ to: out.to, subject: "Today's briefing", text: out.body });
  } catch (e) {
    if (!(e instanceof NotSent)) return { ok: false, reasons: [UNKNOWN] };
    refused = true;
  }
  try {
    if (!refused) {
      const saved = await ctx.db.as(actor, (tx) => recordSent(tx, actor.businessId, id, sendId, { kind: out.kind, customer_id: out.kind === "text" ? out.customerId : null, body: out.body }));
      return saved ? { ok: true, status: "sent" } : { ok: false, reasons: ["it went out, but this draft was already settled by hand"] };
    }
    await ctx.db.as(actor, (tx) => tx.query(`update drafts set status = 'approved', sending_since = null, send_id = null where id = $1 and send_id = $2`, [id, sendId]));
    return { ok: false, reasons: ["send failed; tap approve again to retry"] };
  } catch {
    return { ok: false, reasons: [UNKNOWN] };
  }
}

const UNKNOWN = "no answer on whether it went out; check back in two minutes";

/** The draft and the customer's thread, saved together. Only the attempt that sent it can save it: once the
 *  owner settles a stuck send, a late save changes nothing and returns false. */
async function recordSent(tx: Tx, businessId: string, id: string, sendId: string | null, d: { kind: string; customer_id: string | null; body: string }) {
  const saved = await tx.query(`update drafts set status = 'sent', sending_since = null, send_id = null where id = $1 and send_id = $2 returning id`, [id, sendId]);
  if (saved.length && d.kind === "text") await tx.query(`insert into messages (business_id, customer_id, direction, body) values ($1, $2, 'out', $3)`, [businessId, d.customer_id, d.body]);
  return saved.length > 0;
}
