// The inbox watcher. A new email wakes Mike; he stores it, then sorts it.
// - connectInbox / disconnectInbox: the owner's switch
// - syncInbox: reads what is new since the saved place. Emails and the new place are saved together, so
//   a crash repeats work and never skips an email; the provider's id keeps a repeat from storing twice
// - sortEmails: claims waiting emails one at a time and files each one (./triage.ts)
// - dailyInbox: renews the watch, catches up on anything a missed notice left behind
// Mike only reads. Nothing here changes the mailbox or writes to a customer.
import type { Actor, Db, Tx } from "@/db";
import { decryptField, emailHash, encryptField } from "@/db/crypto";
import type { InboxEmail, Providers } from "@/providers";
import { CursorExpired } from "@/providers/gmail";
import { triage } from "./triage";

export type InboxCtx = { db: Db; key: Buffer; businessId: string; providers: Providers; now: () => Date };
type Box = { id: string; token: string; cursor: string; syncedAt: Date; connectedAt: Date };

export const DAILY_LIMIT = 200; // emails sent to the model in 24 hours: anyone can write to a mailbox
export const MAX_ATTEMPTS = 3;
export const RETRY_MS = 10 * 60_000;
const PER_RUN = 25;
const BATCH = 50;
const HOUR = 3_600_000;

const agent = (ctx: InboxCtx) => ({ role: "agent" as const, id: "inbox", businessId: ctx.businessId });

async function box(ctx: InboxCtx): Promise<Box | null> {
  const [b] = await ctx.db.as(agent(ctx), (tx) => tx.query<{ id: string; token_enc: string; cursor: string; synced_at: Date; connected_at: Date }>(`select id, token_enc, cursor, synced_at, connected_at from inboxes`));
  return b ? { id: b.id, token: decryptField(b.token_enc, ctx.key), cursor: b.cursor, syncedAt: new Date(b.synced_at), connectedAt: new Date(b.connected_at) } : null;
}

export async function connectInbox(ctx: InboxCtx, actor: Actor, grant: { code: string; verifier: string; redirect: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (actor.role !== "owner") return { ok: false, reason: "only the owner can connect the mailbox" };
  const { inbox } = ctx.providers;
  const { token, address } = await inbox.connect(grant);
  const { cursor, until } = await inbox.watch(token);
  const old = await ctx.db.as(actor, async (tx) => {
    const [before] = await tx.query<{ token_enc: string; address_hash: string }>(`select token_enc, address_hash from inboxes`);
    // Reconnecting the same mailbox keeps the old place, so mail that came while it was broken is read.
    await tx.query(
      `insert into inboxes (business_id, provider, address_enc, address_hash, token_enc, cursor, watch_until, synced_at, connected_at) values ($1, 'gmail', $2, $3, $4, $5, $6, $7, $7)
       on conflict (business_id) do update set address_enc = excluded.address_enc, address_hash = excluded.address_hash, token_enc = excluded.token_enc,
         watch_until = excluded.watch_until, failing_since = null,
         cursor = case when inboxes.address_hash = excluded.address_hash then inboxes.cursor else excluded.cursor end,
         synced_at = case when inboxes.address_hash = excluded.address_hash then inboxes.synced_at else excluded.synced_at end,
         connected_at = case when inboxes.address_hash = excluded.address_hash then inboxes.connected_at else excluded.connected_at end`,
      [actor.businessId, encryptField(address, ctx.key), emailHash(address, ctx.key), encryptField(token, ctx.key), cursor, until, ctx.now()],
    );
    for (const c of await tx.query<{ id: string; email_enc: string }>(`select id, email_enc from customers where email_enc is not null and email_hash is null`)) {
      await tx.query(`update customers set email_hash = $2 where id = $1`, [c.id, emailHash(decryptField(c.email_enc, ctx.key), ctx.key)]);
    }
    return before;
  });
  // A different mailbox replaced this one, so Mike gives up his access to it. Never for the same mailbox:
  // there the old grant and the new one are the same grant.
  if (old && old.address_hash !== emailHash(address, ctx.key)) await inbox.disconnect(decryptField(old.token_enc, ctx.key)).catch(() => console.error("old mailbox access was not revoked"));
  return { ok: true };
}

/** Forgets the mailbox here even if the provider cannot be reached; `revoked` says whether it agreed. */
export async function disconnectInbox(ctx: InboxCtx, actor: Actor): Promise<{ ok: true; revoked: boolean } | { ok: false; reason: string }> {
  if (actor.role !== "owner") return { ok: false, reason: "only the owner can disconnect the mailbox" };
  const [gone] = await ctx.db.as(actor, (tx) => tx.query<{ token_enc: string }>(`delete from inboxes returning token_enc`));
  if (!gone) return { ok: true, revoked: true };
  const revoked = await ctx.providers.inbox.disconnect(decryptField(gone.token_enc, ctx.key)).then(() => true, () => false);
  return { ok: true, revoked };
}

/** Whether a push is about the connected mailbox. */
export async function isConnected(ctx: InboxCtx, address: string): Promise<boolean> {
  const rows = await ctx.db.as(agent(ctx), (tx) => tx.query(`select 1 from inboxes where address_hash = $1`, [emailHash(address, ctx.key)]));
  return rows.length > 0;
}

async function store(ctx: InboxCtx, tx: Tx, m: InboxEmail): Promise<number> {
  const hash = m.address ? emailHash(m.address, ctx.key) : null;
  // A forged address must not borrow a customer's record, and two people on one address are nobody.
  const who = m.verified && hash ? await tx.query<{ id: string }>(`select id from customers where email_hash = $1 limit 2`, [hash]) : [];
  const enc = (v: string) => encryptField(v, ctx.key);
  const rows = await tx.query(
    `insert into emails (business_id, customer_id, external_id, received_at, from_hash, from_enc, subject_enc, body_enc, sender_verified, automated, in_spam, truncated, attachments)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) on conflict (business_id, external_id) do nothing returning id`,
    [ctx.businessId, who.length === 1 ? who[0].id : null, m.id, m.receivedAt, hash, enc(JSON.stringify({ name: m.name, address: m.address })), enc(m.subject), enc(m.body), m.verified, m.automated, m.inSpam, m.truncated, m.attachments],
  );
  return rows.length;
}

export async function syncInbox(ctx: InboxCtx): Promise<{ connected: boolean; stored: number }> {
  const b = await box(ctx);
  if (!b) return { connected: false, stored: 0 };
  const { inbox } = ctx.providers;
  let stored = 0;
  /** Fetches the ids not stored yet, then saves them, with the new place when there is one. */
  const save = async (ids: string[], place?: { from: string; to: string; readAt: Date }) => {
    const have = new Set((await ctx.db.as(agent(ctx), (tx) => tx.query<{ external_id: string }>(`select external_id from emails where external_id = any($1::text[])`, [ids]))).map((r) => r.external_id));
    const mail: InboxEmail[] = [];
    for (const id of ids) if (!have.has(id)) { const m = await inbox.get(b.token, id); if (m) mail.push(m); }
    await ctx.db.as(agent(ctx), async (tx) => {
      for (const m of mail) stored += await store(ctx, tx, m);
      // Two notices can overlap. Only the run that still holds the old place moves it.
      if (place) await tx.query(`update inboxes set cursor = $3, synced_at = $4, failing_since = null where id = $1 and cursor = $2`, [b.id, place.from, place.to, place.readAt]);
    });
  };
  try {
    let cursor = b.cursor;
    for (let more = true; more; ) {
      const readAt = ctx.now();
      const c = await inbox.changes(b.token, cursor).catch(async (e) => {
        if (!(e instanceof CursorExpired)) throw e;
        const { ids, cursor: to } = await inbox.since(b.token, new Date(Math.max(b.syncedAt.getTime() - HOUR, b.connectedAt.getTime())));
        for (let i = 0; i < ids.length; i += BATCH) await save(ids.slice(i, i + BATCH));
        return { ids: [], cursor: to, more: false };
      });
      await save(c.ids, { from: cursor, to: c.cursor, readAt });
      cursor = c.cursor;
      more = c.more;
    }
  } catch (e) {
    // The owner sees on Today that Mike has stopped reading, and since when.
    await ctx.db.as(agent(ctx), (tx) => tx.query(`update inboxes set failing_since = coalesce(failing_since, $2) where id = $1`, [b.id, ctx.now()]));
    throw e;
  }
  return { connected: true, stored };
}

type Claimed = { id: string; attempts: number; from_enc: string; subject_enc: string; body_enc: string; customer_id: string | null; automated: boolean; in_spam: boolean };

export async function sortEmails(ctx: InboxCtx): Promise<{ sorted: number; failed: number }> {
  const run = { sorted: 0, failed: 0 };
  const claim = (tx: Tx) => {
    const now = ctx.now();
    return tx.query<Claimed>(
      `update emails set claimed_at = $1, attempts = attempts + 1 where id = (
         select id from emails where outcome is null and ($3 > attempts) and (claimed_at is null or ($2 > claimed_at)) order by received_at limit 1 for update skip locked)
       returning id, attempts, from_enc, subject_enc, body_enc, customer_id, automated, in_spam`,
      [now, new Date(now.getTime() - RETRY_MS), MAX_ATTEMPTS],
    );
  };
  for (let i = 0; i < PER_RUN; i++) {
    const [e] = await ctx.db.as(agent(ctx), async (tx) => {
      const now = ctx.now();
      // Tried enough times: the owner looks at it instead.
      await tx.query(`update emails set kind = 'unread', outcome = 'needs_you' where outcome is null and ($1 <= attempts) and ($2 > claimed_at)`, [MAX_ATTEMPTS, new Date(now.getTime() - RETRY_MS)]);
      const [{ n }] = await tx.query<{ n: string }>(`select count(*) n from emails where ($1 < claimed_at)`, [new Date(now.getTime() - 24 * HOUR)]);
      if (Number(n) >= DAILY_LIMIT) {
        await tx.query(`update emails set kind = 'over_limit', outcome = 'needs_you' where outcome is null and attempts = 0`);
        return [];
      }
      return claim(tx);
    });
    if (!e) break;
    try {
      const from = JSON.parse(decryptField(e.from_enc, ctx.key)) as { name: string; address: string };
      const t = await triage(ctx.providers.llm, {
        from: `${from.name} <${from.address}>`, subject: decryptField(e.subject_enc, ctx.key), body: decryptField(e.body_enc, ctx.key),
        knownCustomer: !!e.customer_id, automated: e.automated, inSpam: e.in_spam,
      });
      // A run that stalled past its claim must not overwrite the one that took over.
      await ctx.db.as(agent(ctx), (tx) => tx.query(`update emails set kind = $3, outcome = $4, urgent = $5 where id = $1 and attempts = $2 and outcome is null`, [e.id, e.attempts, t.kind, t.outcome, t.urgent]));
      run.sorted++;
    } catch {
      // Left waiting: another run takes it after RETRY_MS. Two in a row means the model is down.
      if (++run.failed >= 2) break;
    }
  }
  return run;
}

/** The daily safety net. Never throws: the briefing and retention must run whatever the mailbox does. */
export async function dailyInbox(ctx: InboxCtx): Promise<"off" | "ok" | "failed"> {
  let result: "off" | "ok" | "failed" = "off";
  try {
    const b = await box(ctx);
    if (b) {
      // Reading needs no watch and renewing needs no read, so neither failing stops the other.
      const unread = await syncInbox(ctx).then(() => null, (e: unknown) => e);
      const { until } = await ctx.providers.inbox.watch(b.token);
      await ctx.db.as(agent(ctx), (tx) => tx.query(`update inboxes set watch_until = $2 where id = $1`, [b.id, until]));
      if (unread) throw unread;
      result = "ok";
    }
  } catch (e) {
    console.error("daily inbox failed:", e instanceof Error ? e.message : "unknown");
    await ctx.db.as(agent(ctx), (tx) => tx.query(`update inboxes set failing_since = coalesce(failing_since, $1)`, [ctx.now()])).catch(() => {});
    result = "failed";
  }
  // Email already here is sorted even when the mailbox cannot be read.
  try {
    // A full run means there may be more. DAILY_LIMIT and a model that is down both end this.
    for (let full = true; full; ) {
      const { sorted, failed } = await sortEmails(ctx);
      full = sorted + failed === PER_RUN;
    }
  } catch (e) {
    console.error("daily email sorting failed:", e instanceof Error ? e.message : "unknown");
  }
  return result;
}
