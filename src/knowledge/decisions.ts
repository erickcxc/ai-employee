// Standing rules the owner states ("no gas work, refer out"), so the next answer follows the newest
// rule instead of an old document. Mike only proposes; a proposal is never searchable. The owner
// confirms with the same approve and reject taps as a draft. A confirmed rule replaces the confirmed
// rule on the same topic, becomes the knowledge doc decision/<id> (which search ranks first), and the
// replaced rule's doc is expired. "Same topic" is an exact match on the normalized topic, so the writer
// is given the current topics to reuse, and Today shows which rule a proposal would replace. Ingest
// never touches decision docs.
import type { Actor, Db, Tx } from "@/db";
import type { Embedder } from "@/providers";
import { DECISION_PREFIX, chunkText, embedAll, hasDollarAmount, statesServicePrice, vectorLiteral } from "./ingest";

const FILLER = new Set(["a", "an", "the", "our", "we", "on", "for", "of", "to", "in", "about", "rule", "policy"]);

/** "The What's Included list" and "whats included" are one topic. */
export const topicKey = (topic: string) =>
  topic.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w && !FILLER.has(w)).join(" ");

export type Proposal = { topic: string; decision: string; sourceText?: string };

const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** Mike writes a proposal only; row-level security refuses anything but status proposed from him. */
export async function proposeDecision(db: Db, businessId: string, by: string, p: Proposal): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  const topic = clean(p.topic, 80);
  const decision = clean(p.decision, 400);
  if (topic.length < 3 || decision.length < 3 || !topicKey(topic)) return { ok: false, reason: "a rule needs a topic and what was decided" };
  const [row] = await db.as({ role: "agent", id: by, businessId }, (tx) =>
    tx.query<{ id: string }>(
      `insert into policy_decisions (business_id, topic, topic_key, decision, status, source_text, proposed_by) values ($1, $2, $3, $4, 'proposed', $5, $6) returning id`,
      [businessId, topic, topicKey(topic), decision, p.sourceText ? clean(p.sourceText, 1000) : null, `agent:${by}`],
    ),
  );
  return { ok: true, id: row.id };
}

type DecisionRow = { id: string; business_id: string; topic: string; decision: string; decided_at: Date | string };

/** Writes one confirmed rule as a knowledge doc with one chunk. Used by confirm and by the seed. */
export async function writeDecisionDoc(tx: Tx, d: DecisionRow, vec: number[] | null, model: string | null) {
  const [doc] = await tx.query<{ id: string }>(
    `insert into knowledge_docs (business_id, source, title, status, effective_from) values ($1, $2, $3, 'current', $4::date) returning id`,
    [d.business_id, `${DECISION_PREFIX}${d.id}`, `Owner decision: ${d.topic}`, new Date(d.decided_at).toISOString().slice(0, 10)],
  );
  await tx.query(
    `insert into knowledge_chunks (business_id, doc_id, ord, heading, body, no_quote, embedding, embed_model) values ($1, $2, 0, $3, $4, $5, $6::vector, $7)`,
    [d.business_id, doc.id, d.topic, d.decision, hasDollarAmount(d.decision), vectorLiteral(vec), vec ? model : null],
  );
}

/** The confirmed rule this one replaces, if any: same topic, still in force. */
async function replaces(tx: Tx, key: string, self: string) {
  const [old] = await tx.query<{ id: string }>(`select id from current_decisions where topic_key = $1 and id <> $2 order by decided_at desc limit 1`, [key, self]);
  return old?.id ?? null;
}

export async function confirmDecision(db: Db, actor: Actor, id: string, embedder?: Embedder): Promise<{ ok: true; supersedes: string | null } | { ok: false; reason: string }> {
  if (actor.role !== "owner") return { ok: false, reason: "only the owner can confirm a rule" };
  const [pre] = await db.as(actor, (tx) => tx.query<{ topic: string; decision: string }>(`select topic, decision from policy_decisions where id = $1 and status = 'proposed'`, [id]));
  if (!pre) return { ok: false, reason: "rule not found or already decided" };
  // A saved rule must be searchable, and a chunk with a dollar amount never reaches Mike: so a rule
  // with any amount is refused here, before it could retire the rule in force.
  const refused = refuseReason(`${pre.topic}. ${pre.decision}`);
  if (refused) return { ok: false, reason: refused };
  // Embedded before the transaction, so a slow or failed embedder never holds a lock.
  const { vectors } = await embedAll(embedder, [chunkText({ heading: pre.topic, body: pre.decision })]);
  return db.as(actor, async (tx) => {
    const [d] = await tx.query<DecisionRow & { topic_key: string }>(
      `select id, business_id, topic, topic_key, decision, now() decided_at from policy_decisions where id = $1 and status = 'proposed' for update`,
      [id],
    );
    if (!d) return { ok: false as const, reason: "rule not found or already decided" };
    const old = await replaces(tx, d.topic_key, d.id);
    await tx.query(`update policy_decisions set status = 'confirmed', supersedes = $2, decided_by = $3, decided_at = now() where id = $1`, [id, old, actor.id]);
    await writeDecisionDoc(tx, d, vectors[0], embedder?.model ?? null);
    if (old) await tx.query(`update knowledge_docs set status = 'expired', updated_at = now() where source = $1`, [`${DECISION_PREFIX}${old}`]);
    return { ok: true as const, supersedes: old };
  });
}

export async function rejectDecision(db: Db, actor: Actor, id: string): Promise<{ ok: boolean; reason?: string }> {
  if (actor.role !== "owner") return { ok: false, reason: "only the owner can reject a rule" };
  const rows = await db.as(actor, (tx) =>
    tx.query(`update policy_decisions set status = 'rejected', decided_by = $2, decided_at = now() where id = $1 and status = 'proposed' returning id`, [id, actor.id]),
  );
  return rows.length ? { ok: true } : { ok: false, reason: "rule not found or already decided" };
}

/** Why a rule cannot be saved as knowledge, or null. Shown on the rule card and enforced at confirm. */
export function refuseReason(text: string): string | null {
  if (statesServicePrice(text)) return "states a price; prices come from the written estimate, not a rule";
  if (hasDollarAmount(text)) return "has a dollar amount, which Mike never reads back; reword it without the amount";
  return null;
}

/** The rules in force, for the writer to reuse a topic when a new rule changes one of them. */
export async function currentRules(db: Db, businessId: string, by: string): Promise<{ topic: string; decision: string }[]> {
  return db.as({ role: "agent", id: by, businessId }, (tx) => tx.query(`select topic, decision from current_decisions order by topic`));
}
