// Who can reach the inbox tables, and how long email is kept. Everything here is enforced by the
// database (db/migrations/0008_inbox.sql), so these tests talk to it in SQL, one role at a time.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { openDb, verifyAuditChain, type Actor, type Db } from "@/db";
import { emailHash, encryptField, fieldKey } from "@/db/crypto";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { deleteCustomer, runRetention } from "@/jobs";
import { providers } from "@/providers";

let db: Db;
const NOW = new Date("2026-11-16T14:30:00Z");
const key = fieldKey({ PROVIDERS: "fake" });
const OTHER = "c0ffee00-0000-4000-8000-000000000001";
const owner: Actor = { role: "owner", id: SEED.owner.id, businessId: BRIGHTWATER };
const team: Actor = { role: "team", id: SEED.team[0].id, businessId: BRIGHTWATER };
const agent: Actor = { role: "agent", id: "inbox", businessId: BRIGHTWATER };
const rows = <T>(sql: string, p: unknown[] = []) => db.admin.query<T>(sql, p);
const left = async () => (await rows<{ external_id: string }>(`select external_id from emails order by 1`)).map((r) => r.external_id);

/** One email as Mike stores it. Columns given in `over` are added to the insert. */
const store = (as: Actor, id: string, over: Record<string, unknown> = {}) => {
  const row = { business_id: BRIGHTWATER, external_id: id, received_at: NOW, from_enc: "e", subject_enc: "e", body_enc: "e", sender_verified: true, automated: false, in_spam: false, truncated: false, ...over };
  return db.as(as, (tx) => tx.query(`insert into emails (${Object.keys(row).join(", ")}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row)));
};
const connect = () => rows(`insert into inboxes (business_id, provider, address_enc, address_hash, token_enc, cursor, watch_until) values ($1, 'gmail', 'e', 'h', 'e', '1', $2)`, [BRIGHTWATER, NOW]);

beforeAll(async () => {
  db = await openDb();
  await db.migrate();
  await seed(db, { now: NOW, key });
  await rows(`insert into businesses (id, name, timezone) values ($1, 'Other Plumbing', 'America/New_York')`, [OTHER]);
});
afterAll(() => db.close());
beforeEach(async () => {
  await rows(`delete from emails`);
  await rows(`delete from inboxes`);
});

describe("who can see and change email", () => {
  test("only the owner: the team role has no access to either table", async () => {
    await connect();
    await store(agent, "a");
    await expect(store(team, "b")).rejects.toThrow("permission denied");
    for (const t of ["emails", "inboxes"]) {
      await expect(db.as(team, (tx) => tx.query(`select 1 from ${t}`))).rejects.toThrow("permission denied");
      await expect(db.as(team, (tx) => tx.query(`update ${t} set business_id = business_id`))).rejects.toThrow("permission denied");
      await expect(db.as(team, (tx) => tx.query(`delete from ${t}`))).rejects.toThrow("permission denied");
      expect(await db.as(owner, (tx) => tx.query(`select 1 from ${t}`))).toHaveLength(1);
    }
  });

  test("a business never sees another business's email", async () => {
    await connect();
    await store(agent, "ours");
    for (const role of [agent, owner]) for (const t of ["emails", "inboxes"]) expect(await db.as({ ...role, businessId: OTHER }, (tx) => tx.query(`select 1 from ${t}`))).toEqual([]);
    await expect(store({ ...agent, businessId: OTHER }, "planted")).rejects.toThrow("row-level security");
  });

  test("Mike cannot store an email already sorted, or tie it to a customer it did not come from", async () => {
    const [theirs] = await rows<{ id: string }>(`insert into customers (business_id, name) values ($1, 'Theirs') returning id`, [OTHER]);
    await expect(store(agent, "x", { kind: "scam", outcome: "spam" })).rejects.toThrow("row-level security");
    await expect(store(agent, "x", { attempts: 1 })).rejects.toThrow("row-level security");
    await expect(store(agent, "x", { handled_at: NOW })).rejects.toThrow("row-level security");
    await expect(store(agent, "x", { customer_id: theirs.id })).rejects.toThrow("row-level security");
    const [priya, elena] = [SEED.customers[0], SEED.customers[5]];
    await expect(store(agent, "x", { customer_id: priya.id, from_hash: emailHash(elena.email!, key) })).rejects.toThrow("row-level security");
    await expect(store(agent, "x", { customer_id: priya.id })).rejects.toThrow("row-level security"); // no address at all
    await store(agent, "x", { customer_id: priya.id, from_hash: emailHash(priya.email!, key) });
    await rows(`delete from customers where id = $1`, [theirs.id]);
  });

  test("Mike cannot delete an email, change who it belongs to, mark it handled, or replace the mailbox token", async () => {
    for (const sql of [`delete from emails`, `update emails set handled_at = now()`, `update emails set body_enc = 'x'`, `update emails set customer_id = null`, `update inboxes set token_enc = 'x'`, `delete from inboxes`])
      await expect(db.as(agent, (tx) => tx.query(sql))).rejects.toThrow("permission denied");
  });

  test("the owner can mark an email handled and nothing else about it", async () => {
    await store(agent, "a");
    expect(await db.as(owner, (tx) => tx.query(`update emails set handled_at = $1 returning id`, [NOW]))).toHaveLength(1);
    await expect(db.as(owner, (tx) => tx.query(`update emails set outcome = 'spam', kind = 'scam'`))).rejects.toThrow("permission denied");
  });
});

describe("matching a customer to an address", () => {
  test("an email from a sender nobody verified is never tied to a customer", async () => {
    await expect(store(agent, "x", { customer_id: SEED.customers[0].id, from_hash: emailHash(SEED.customers[0].email!, key), sender_verified: false })).rejects.toThrow("check constraint");
  });

  test("an address and its hash are only written together, and an older row can still be edited", async () => {
    const [a, b] = ["late@mail.example", "moved@mail.example"].map((e) => ({ enc: encryptField(e, key), hash: emailHash(e, key) }));
    const add = (hash: string | null) => rows(`insert into customers (business_id, name, email_enc, email_hash) values ($1, 'Late addition', $2, $3)`, [BRIGHTWATER, a.enc, hash]);
    const move = (hash: string | null) => rows(`update customers set email_enc = $1, email_hash = $2 where name = 'Late addition'`, [b.enc, hash]);
    await expect(add(null)).rejects.toThrow("written together");
    await add(a.hash);
    await expect(move(null)).rejects.toThrow("written together");
    await move(b.hash);
    await expect(rows(`update customers set email_hash = null where name = 'Late addition'`)).rejects.toThrow("written together");
    await expect(rows(`insert into customers (business_id, name, email_hash) values ($1, 'Borrowed hash', $2)`, [BRIGHTWATER, b.hash])).rejects.toThrow("written together");
    // A row from before this migration has an address and no hash.
    await rows(`alter table customers disable trigger customers_email_hashed`);
    await rows(`update customers set email_hash = null where name = 'Late addition'`);
    await rows(`alter table customers enable trigger customers_email_hashed`);
    expect(await rows(`update customers set address_enc = 'x' where name = 'Late addition' returning name`)).toHaveLength(1);
    await rows(`delete from customers where name = 'Late addition'`);
  });
});

describe("keeping and deleting", () => {
  test("email that belongs to no customer goes after 30 days; a customer's stays", async () => {
    const old = { received_at: new Date(NOW.getTime() - 31 * 86_400_000) };
    await store(agent, "stranger", old);
    await store(agent, "customer", { ...old, customer_id: SEED.customers[0].id, from_hash: emailHash(SEED.customers[0].email!, key) });
    await store(agent, "recent");
    expect((await runRetention(db, NOW)).emailsRemoved).toBe(1);
    expect(await left()).toEqual(["customer", "recent"]);
    await db.asSystem("probe", (tx) => tx.query(`delete from emails`)); // even with no filter
    expect(await left()).toEqual(["customer"]);
    await expect(db.asSystem("probe", (tx) => tx.query(`select body_enc from emails`))).rejects.toThrow("permission denied");
  });

  test("deleting a customer deletes their email, and not one tied to someone else at the same address", async () => {
    const [elena, priya] = [SEED.customers[5], SEED.customers[0]];
    const from_hash = emailHash(elena.email!, key);
    await store(agent, "theirs", { customer_id: elena.id, from_hash });
    await store(agent, "unmatched", { from_hash, sender_verified: false });
    await rows(`update customers set email_enc = $2, email_hash = $3 where id = $1`, [priya.id, encryptField(elena.email!, key), from_hash]); // they share a mailbox
    await store(agent, "same address, another customer", { customer_id: priya.id, from_hash });
    await store(agent, "someone else", { from_hash: "other" });
    const r = await deleteCustomer({ db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }), now: () => NOW }, owner, elena.id);
    expect(r.ok && r.removed.emails).toBe(2);
    expect(await left()).toEqual(["same address, another customer", "someone else"]);
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });
});
