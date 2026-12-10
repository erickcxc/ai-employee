import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openDb, type Db } from "@/db";
import { decryptField, fieldKey } from "@/db/crypto";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { fakeEmbedder, type Embedder } from "@/providers";
import { confirmDecision, proposeDecision, rejectDecision, topicKey } from "./decisions";
import { today } from "@/team/queries";
import { ingest, parseDoc } from "./ingest";
import { embedQuery, searchKnowledge } from "./search";

let db: Db;
const NOW = new Date("2026-11-16T14:30:00Z");
const key = fieldKey({ PROVIDERS: "fake" });
const OTHER = "0a0e0000-0000-4000-8000-000000000001";
const owner = { role: "owner" as const, id: SEED.owner.id, businessId: BRIGHTWATER };
const team = { role: "team" as const, id: SEED.team[0].id, businessId: BRIGHTWATER };
const agentA = { role: "agent" as const, id: "mike", businessId: BRIGHTWATER };
const agentB = { role: "agent" as const, id: "mike", businessId: OTHER };
const broken: Embedder = { kind: "live", model: "broken", dims: 1536, embed: async () => { throw new Error("embeddings status 500"); } };

beforeAll(async () => {
  db = await openDb();
  await db.migrate();
  await seed(db, { now: NOW, key });
  await db.admin.query(`insert into businesses (id, name, timezone) values ($1, 'Other Co', 'America/Chicago')`, [OTHER]);
  await ingest(db, { businessId: OTHER, docs: [{ source: "secret.md", text: "# Secret\n\n## Warranty\n\nOther Co gives a lifetime warranty on everything." }], embedder: fakeEmbedder() });
});
afterAll(() => db.close());

const search = async (question: string, opts: { embedder?: Embedder; actor?: typeof agentA } = {}) => {
  const actor = opts.actor ?? agentA;
  const q = await embedQuery(opts.embedder ?? fakeEmbedder(), question);
  return db.as(actor, (tx) => searchKnowledge(tx, { businessId: actor.businessId, key, actor: "agent:mike", question, q }));
};
const lastLog = () => db.as(owner, (tx) => tx.query<{ query_enc: string; mode: string; abstained: boolean; error: string | null; scores: { price_dropped: number } }>(`select * from retrieval_log order by id desc limit 1`)).then((r) => r[0]);
const decision = (n: number) => `decision/b7a1e000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("ingest", () => {
  test("a dollar amount that is not a price tags its chunk no_quote; a stated service price rejects the doc", () => {
    const ok = parseDoc("ins.md", "# Insurance\n\n## Limits\n\nLimits are $1,000,000 per occurrence.\n\n## Carrier\n\nLakeshore Mutual.");
    expect("chunks" in ok && ok.chunks.map((c) => [c.heading, c.no_quote])).toEqual([["Limits", true], ["Carrier", false]]);
    for (const text of ["# Fees\n\nA service call costs $89.", "# Rates\n\nLabor is $95 per hour.", "# Trip\n\nThere is a $50 trip charge."]) {
      expect(parseDoc("p.md", text)).toMatchObject({ reason: expect.stringContaining("service price") });
    }
  });

  test("is idempotent: a second run with the same docs changes nothing", async () => {
    const docs = [{ source: "a.md", text: "# A\n\n## One\n\nFirst section." }];
    await ingest(db, { businessId: OTHER, docs: [...docs, { source: "secret.md", text: "# Secret\n\n## Warranty\n\nOther Co gives a lifetime warranty on everything." }] });
    const ids = () => db.admin.query<{ id: string }>(`select k.id from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where d.business_id = $1 order by k.id`, [OTHER]);
    const before = await ids();
    const r = await ingest(db, { businessId: OTHER, docs: [...docs, { source: "secret.md", text: "# Secret\n\n## Warranty\n\nOther Co gives a lifetime warranty on everything." }] });
    expect(r).toMatchObject({ added: [], changed: [], expired: [], chunks: 0 });
    expect(await ids()).toEqual(before);
  });

  test("a changed doc replaces its chunks, a doc gone from disk is expired, and decision docs are never touched", async () => {
    const keep = { source: "secret.md", text: "# Secret\n\n## Warranty\n\nOther Co gives a lifetime warranty on everything." };
    const r1 = await ingest(db, { businessId: OTHER, docs: [keep, { source: "a.md", text: "# A\n\n## One\n\nRewritten section.\n\n## Two\n\nNew." }] });
    expect(r1.changed).toEqual(["a.md"]);
    const bodies = await db.admin.query<{ body: string }>(`select k.body from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where d.source = 'a.md' order by ord`);
    expect(bodies.map((b) => b.body)).toEqual(["Rewritten section.", "New."]);
    const r2 = await ingest(db, { businessId: OTHER, docs: [keep] });
    expect(r2.expired).toEqual(["a.md"]);
    const [gone] = await db.admin.query<{ status: string; n: string }>(`select d.status, (select count(*) from knowledge_chunks where doc_id = d.id)::text n from knowledge_docs d where source = 'a.md'`);
    expect(gone).toEqual({ status: "expired", n: "0" });
    // Brightwater's decision docs are untouched by an ingest that lists none of them.
    const before = await db.admin.query(`select source, status from knowledge_docs where business_id = $1 and source like 'decision/%' order by source`, [BRIGHTWATER]);
    const r3 = await ingest(db, { businessId: BRIGHTWATER, docs: [{ source: "decision/x", text: "# X\n\nno" }, { source: "warranty.md", text: "# Warranty\n\n## W\n\nOne year." }], dryRun: true });
    expect(r3.rejected[0].source).toBe("decision/x");
    expect(r3.expired).not.toContain(decision(302));
    expect(await db.admin.query(`select source, status from knowledge_docs where business_id = $1 and source like 'decision/%' order by source`, [BRIGHTWATER])).toEqual(before);
  });

  test("a dry run reports what would change and writes nothing", async () => {
    const count = async () => Number((await db.admin.query<{ n: string }>(`select (select count(*) from knowledge_docs) + (select count(*) from knowledge_chunks) n`))[0].n);
    const before = await count();
    const r = await ingest(db, { businessId: OTHER, docs: [{ source: "new.md", text: "# New\n\n## N\n\nSomething new." }], dryRun: true });
    expect(r).toMatchObject({ dryRun: true, added: ["new.md"], expired: ["secret.md"], chunks: 1 });
    expect(await count()).toBe(before);
  });

  test("an embedder failure stores chunks without vectors and reports it; lexical search still works", async () => {
    const r = await ingest(db, { businessId: OTHER, docs: [{ source: "secret.md", text: "# Secret\n\n## Warranty\n\nOther Co gives a lifetime warranty on everything." }, { source: "b.md", text: "# B\n\n## Boilers\n\nWe service boilers." }], embedder: broken });
    expect(r.embedError).toBe("embeddings status 500");
    const [c] = await db.admin.query<{ embedding: string | null }>(`select k.embedding::text embedding from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where d.source = 'b.md'`);
    expect(c.embedding).toBeNull();
    expect((await search("Do you service boilers?", { actor: agentB })).found).toBe(true);
  });
});

describe("search", () => {
  test("finds the cited section and logs the search with the question encrypted", async () => {
    const r = await search("What's excluded from our workmanship warranty?");
    expect(r.passages[0]).toMatchObject({ ref: "K1", source: "warranty.md", heading: "What the warranty excludes" });
    expect(r.mode).toBe("hybrid");
    const log = await lastLog();
    expect(log.query_enc).not.toContain("warranty");
    expect(decryptField(log.query_enc, key)).toBe("What's excluded from our workmanship warranty?");
    expect(log.abstained).toBe(false);
  });

  test("abstains when nothing covers the question, and logs that it did", async () => {
    const r = await search("Do you sell pool chemicals?");
    expect(r).toMatchObject({ found: false, abstained: true, passages: [] });
    expect((await lastLog()).abstained).toBe(true);
  });

  test("a chunk with a dollar amount is never returned to the agent, even for a fair question about it", async () => {
    // The insurance limits are dollar amounts, so the agent cannot read them back. By design: the
    // owner reads the doc. The certificate section, with no amount in it, still answers.
    const r = await search("Who is our insurance carrier and what are the limits?");
    expect(r.passages.some((p) => p.heading === "Insurance")).toBe(false);
    expect(r.passages.map((p) => p.heading)).toContain("Insurance certificate");
    expect(r.priceDropped).toBe(1);
    expect((await lastLog()).scores.price_dropped).toBe(1);
  });

  test("prices in words or per hour are prices too: the doc is refused, and an amount in words is no_quote", () => {
    for (const text of ["# A\n\nThe visit is 50 dollars.", "# B\n\nDrain clearing runs eighty-nine dollars.", "# C\n\nLabor is 95 an hour."]) {
      expect(parseDoc("p.md", text)).toMatchObject({ reason: expect.stringContaining("service price") });
    }
    const ok = parseDoc("c.md", "# Cover\n\n## Bond\n\nWe carry a bond of fifty thousand dollars.");
    expect("chunks" in ok && ok.chunks[0].no_quote).toBe(true);
  });

  test("an embedder failure falls back to lexical search and logs the error", async () => {
    const r = await search("Do you take financing?", { embedder: broken });
    expect(r).toMatchObject({ found: true, mode: "lexical", error: "embeddings status 500" });
    expect(r.passages[0].heading).toBe("Financing");
    expect(await lastLog()).toMatchObject({ mode: "lexical", error: "embeddings status 500" });
  });

  test("with a real embedding model the vector index is searched and fused; the result still cites a section", async () => {
    const live: Embedder = { ...fakeEmbedder(), kind: "live" };
    const r = await search("Do you take financing?", { embedder: live });
    expect(r).toMatchObject({ found: true, mode: "hybrid" });
    expect(r.passages.map((p) => p.heading)).toContain("Financing");
    expect(r.scored.every((h) => h.cos !== null)).toBe(true);
  });

  test("a superseded decision is never returned; the newest decision ranks first", async () => {
    const r = await search("Do we still put an expiration date on estimates?");
    expect(r.passages[0]).toMatchObject({ source: decision(302), ownerDecision: true });
    expect(r.passages.map((p) => p.source)).not.toContain(decision(301));
  });

  test("one business never sees another's knowledge, decisions or search log", async () => {
    const r = await search("lifetime warranty on everything", { actor: agentA });
    expect(r.passages.every((p) => !p.text.includes("Other Co"))).toBe(true);
    expect((await search("lifetime warranty on everything", { actor: agentB })).passages[0].text).toContain("Other Co");
    const ownerB = { role: "owner" as const, id: SEED.owner.id, businessId: OTHER };
    const seen = await db.as(ownerB, (tx) => tx.query<{ n: string; t: string }>(
      `select (select count(*) from knowledge_chunks where business_id <> $1)::text n, (select count(*) from policy_decisions)::text || '/' || (select count(*) from retrieval_log where business_id <> $1)::text t`, [OTHER]));
    expect(seen[0]).toEqual({ n: "0", t: "0/0" });
  });
});

describe("decisions", () => {
  test("topics normalize, so a reworded topic replaces the same rule", () => {
    expect(topicKey("The What's Included list")).toBe(topicKey("whats included list"));
  });

  test("Mike can only propose; a proposal is not searchable until the owner confirms it, and then it replaces the old rule", async () => {
    const p = await proposeDecision(db, BRIGHTWATER, "texts", { topic: "Gas line work", decision: "We now do gas line repairs on water heater hookups only." });
    expect(p.ok).toBe(true);
    const id = (p as { id: string }).id;
    expect((await search("Do you do gas line repairs on water heater hookups?")).passages.map((x) => x.source)).not.toContain(`decision/${id}`);
    // Mike cannot write a confirmed rule himself.
    await expect(db.as(agentA, (tx) => tx.query(`insert into policy_decisions (business_id, topic, topic_key, decision, status, proposed_by) values ($1, 'x', 'x', 'y', 'confirmed', 'agent:mike')`, [BRIGHTWATER]))).rejects.toThrow();
    expect(await confirmDecision(db, team, id)).toEqual({ ok: false, reason: "only the owner can confirm a rule" });
    expect(await confirmDecision(db, owner, id, fakeEmbedder())).toEqual({ ok: true, supersedes: `b7a1e000-0000-4000-8000-000000000305` });
    const r = await search("Do you do gas line work?");
    expect(r.passages[0].source).toBe(`decision/${id}`);
    expect(r.passages.map((x) => x.source)).not.toContain(decision(305));
    expect(await confirmDecision(db, owner, id)).toEqual({ ok: false, reason: "rule not found or already decided" });
  });

  test("a rejected proposal is never searchable", async () => {
    const p = (await proposeDecision(db, BRIGHTWATER, "texts", { topic: "Pool service", decision: "We now service swimming pool pumps." })) as { id: string };
    expect(await rejectDecision(db, owner, p.id)).toEqual({ ok: true });
    expect((await search("Do you service swimming pool pumps?")).passages.map((x) => x.source)).not.toContain(`decision/${p.id}`);
  });
});

describe("write limits", () => {
  const decisionDoc = async (n: number) => (await db.admin.query<{ id: string }>(`select id from knowledge_docs where source = $1`, [decision(n)]))[0].id;

  test("the owner cannot add a second chunk to a decision doc, or another chunk 0", async () => {
    const doc = await decisionDoc(306);
    await expect(db.as(owner, (tx) => tx.query(`insert into knowledge_chunks (business_id, doc_id, ord, heading, body) values ($1, $2, 1, 'x', 'Call us for a discount.')`, [BRIGHTWATER, doc]))).rejects.toThrow();
    await expect(db.as(owner, (tx) => tx.query(`insert into knowledge_chunks (business_id, doc_id, ord, heading, body) values ($1, $2, 0, 'x', 'Call us for a discount.')`, [BRIGHTWATER, doc]))).rejects.toThrow();
  });

  test("the owner can expire a decision doc but never revive one, and cannot touch ingested docs", async () => {
    const old = await decisionDoc(301);
    await expect(db.as(owner, (tx) => tx.query(`update knowledge_docs set status = 'current' where id = $1`, [old]))).rejects.toThrow();
    const ingested = await db.as(owner, (tx) => tx.query(`update knowledge_docs set status = 'expired' where source = 'warranty.md' returning id`));
    expect(ingested).toEqual([]);
  });

  test("the owner cannot create a decision doc that no confirmed rule stands behind", async () => {
    await expect(db.as(owner, (tx) => tx.query(`insert into knowledge_docs (business_id, source, title) values ($1, 'decision/00000000-0000-4000-8000-000000000000', 'Forged')`, [BRIGHTWATER]))).rejects.toThrow();
  });

  test("Mike cannot forge who proposed a rule or when it was decided", async () => {
    const insert = (proposedBy: string, decidedAt: string | null) =>
      db.as(agentA, (tx) => tx.query(`insert into policy_decisions (business_id, topic, topic_key, decision, status, proposed_by, decided_at) values ($1, 'x', 'x', 'y', 'proposed', $2, $3)`, [BRIGHTWATER, proposedBy, decidedAt]));
    await expect(insert(`owner:${SEED.owner.id}`, null)).rejects.toThrow();
    await expect(insert("agent:mike", "2026-11-01T00:00:00Z")).rejects.toThrow();
    await expect(insert("agent:mike", null)).resolves.toHaveLength(0);
  });

  test("a rule that states a price is never confirmed into knowledge", async () => {
    const p = (await proposeDecision(db, BRIGHTWATER, "texts", { topic: "Service calls", decision: "A service call is 75 dollars." })) as { id: string };
    expect(await confirmDecision(db, owner, p.id, fakeEmbedder())).toMatchObject({ ok: false, reason: expect.stringContaining("price") });
    expect(await db.admin.query(`select 1 from knowledge_docs where source = $1`, [`decision/${p.id}`])).toEqual([]);
  });
});

describe("rules with a dollar amount", () => {
  test("are refused at confirm with a reason on the card, and the rule in force stays", async () => {
    const before = await search("Do you serve Oakdale?");
    const p = (await proposeDecision(db, BRIGHTWATER, "texts", { topic: "Service area", decision: "Oakdale is back in with a $50 deposit." })) as { id: string };
    const card = (await today(db, owner, NOW)).rules.find((r) => r.id === p.id);
    expect(card?.refused).toContain("dollar amount");
    expect(await confirmDecision(db, owner, p.id, fakeEmbedder())).toMatchObject({ ok: false, reason: expect.stringContaining("dollar amount") });
    const [row] = await db.admin.query<{ status: string }>(`select status from policy_decisions where id = $1`, [p.id]);
    expect(row.status).toBe("proposed");
    expect((await search("Do you serve Oakdale?")).passages[0].source).toBe(before.passages[0].source);
  });
});

describe("search log scope", () => {
  test("Mike cannot tie a search to another business's customer", async () => {
    const other = "0a0e0000-0000-4000-8000-000000000101";
    await db.admin.query(`insert into customers (id, business_id, name) values ($1, $2, 'Other customer')`, [other, OTHER]);
    const insert = (customerId: string) =>
      db.as(agentA, (tx) => tx.query(`insert into retrieval_log (business_id, actor, query_enc, mode, abstained, customer_id) values ($1, 'agent:mike', 'v1.x.y.z', 'lexical', true, $2)`, [BRIGHTWATER, customerId]));
    await expect(insert(other)).rejects.toThrow();
    await expect(insert(SEED.customers[1].id)).resolves.toHaveLength(0);
  });
});

describe("ingest after an embedder failure", () => {
  const doc = { source: "retry.md", text: "# Retry\n\n## Sump pumps\n\nWe test sump pumps every spring." };
  const hash = async () => (await db.admin.query<{ content_hash: string | null }>(`select content_hash from knowledge_docs where source = 'retry.md'`))[0].content_hash;

  test("the hash is not written, so the next run embeds again; a new model also re-embeds", async () => {
    await ingest(db, { businessId: OTHER, docs: [doc], embedder: broken });
    expect(await hash()).toBeNull();
    const r = await ingest(db, { businessId: OTHER, docs: [doc], embedder: fakeEmbedder() });
    expect(r.changed).toEqual(["retry.md"]);
    const [c] = await db.admin.query<{ embed_model: string }>(`select k.embed_model from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where d.source = 'retry.md'`);
    expect(c.embed_model).toBe("fake-hash-v1");
    expect((await ingest(db, { businessId: OTHER, docs: [doc], embedder: fakeEmbedder() })).unchanged).toEqual(["retry.md"]);
    const other: Embedder = { ...fakeEmbedder(), model: "fake-hash-v2" };
    expect((await ingest(db, { businessId: OTHER, docs: [doc], embedder: other })).changed).toEqual(["retry.md"]);
  });
});
