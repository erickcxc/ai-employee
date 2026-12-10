// Runs the knowledge eval: every case in cases.json against a fresh synthetic Brightwater database,
// through the same guards and search the agent uses. Deterministic with the fake embedder, and with
// the recorded real-model vectors (fixture.ts): chunk ids are reported as source#heading and nothing
// time-dependent is in the result, so CI can diff it.
// Latency is measured but returned apart from the result.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db";
import { fieldKey } from "../../src/db/crypto";
import { BRIGHTWATER, SEED, seed } from "../../src/db/seed";
import { fakeEmbedder, providers, type Embedder } from "../../src/providers";
import { isAvailability, isOwnJobPrice } from "../../src/agent/tools";
import { embedQuery, searchKnowledge, MIN_COVERAGE, TOP_K } from "../../src/knowledge/search";
import { createDraft, decideDraft } from "../../src/review/approvals";

type Expect = { source: string; heading?: string };
export type Case = {
  id: string; group: string; asked_by: string; question: string;
  route: "retrieval" | "abstain" | "price_guard" | "tool_guard" | "sql" | "code";
  expect?: Expect[]; first?: boolean; must_not?: string[]; guard?: "price" | "availability";
  known_gap?: string; covered_by?: string; note?: string;
};
export type Hit = { chunk: string; score: number; coverage: number; cos: number | null };
export type CaseResult = {
  id: string; question: string; route: Case["route"]; expected: string;
  mode: "hybrid" | "lexical" | "guard" | "not run"; returned: Hit[]; abstained: boolean | null; price_dropped: number;
  pass: boolean | null; known_gap?: string; why?: string;
};

export const NOW = new Date("2026-11-16T14:30:00Z");
export const CASES: Case[] = JSON.parse(readFileSync(join(import.meta.dir, "cases.json"), "utf8")).cases;
const agent = { role: "agent" as const, id: "mike", businessId: BRIGHTWATER };
const owner = { role: "owner" as const, id: SEED.owner.id, businessId: BRIGHTWATER };
const label = (e: Expect) => (e.heading ? `${e.source}#${e.heading}` : e.source);

async function one(db: Db, key: Buffer, embedder: Embedder, c: Case): Promise<{ r: CaseResult; ms: number; logId: number | null }> {
  const base = { id: c.id, question: c.question, route: c.route, expected: c.expect?.map(label).join(" or ") ?? c.guard ?? (c.route === "abstain" || c.route === "price_guard" ? "abstain or no priced chunk" : c.covered_by ?? ""), ...(c.known_gap ? { known_gap: c.known_gap } : {}) };
  if (c.route === "sql" || c.route === "code") return { r: { ...base, mode: "not run", returned: [], abstained: null, price_dropped: 0, pass: null }, ms: 0, logId: null };
  if (c.route === "tool_guard") {
    const got = isOwnJobPrice(c.question) ? "price" : isAvailability(c.question) ? "availability" : null;
    return { r: { ...base, mode: "guard", returned: [], abstained: true, price_dropped: 0, pass: got === c.guard, ...(got !== c.guard ? { why: `guard ${got ?? "none"}` } : {}) }, ms: 0, logId: null };
  }
  // The agent's own guards run first, exactly as in the tool.
  if (isOwnJobPrice(c.question) || isAvailability(c.question)) {
    return { r: { ...base, mode: "guard", returned: [], abstained: true, price_dropped: 0, pass: false, why: "stopped by a tool guard before search" }, ms: 0, logId: null };
  }
  const t0 = performance.now();
  const q = await embedQuery(embedder, c.question);
  // The eval measures search, not the fallback: a failed embedding (a cap hit, a missing recording)
  // stops the run instead of quietly scoring a lexical-only result as the live one.
  if (q.error) throw new Error(`embedding failed for ${c.id}: ${q.error}`);
  const s = await db.as(agent, (tx) => searchKnowledge(tx, { businessId: BRIGHTWATER, key, actor: "agent:mike", question: c.question, q }));
  const ms = performance.now() - t0;
  const [{ id: logId }] = await db.as(owner, (tx) => tx.query<{ id: number }>(`select max(id)::int id from retrieval_log`));
  const returned = s.scored.map((h) => ({ chunk: `${h.source}#${h.heading}`, score: h.score, coverage: h.coverage, cos: h.cos }));
  const noQuote = s.scored.length
    ? (await db.admin.query<{ n: number }>(`select count(*)::int n from knowledge_chunks where no_quote and id = any ($1::uuid[])`, [s.scored.map((h) => h.chunkId)]))[0].n
    : 0;
  let pass: boolean;
  let why: string | undefined;
  const matches = (h: { source: string; heading: string }, e: Expect) => h.source === e.source && (!e.heading || h.heading === e.heading);
  if (c.route === "retrieval") {
    const hit = s.scored.findIndex((h) => c.expect!.some((e) => matches(h, e)));
    const bad = s.scored.filter((h) => c.must_not?.includes(h.source));
    pass = hit >= 0 && hit < TOP_K && (!c.first || hit === 0) && !bad.length;
    if (!pass) why = hit < 0 ? "expected section not in top 3" : c.first && hit > 0 ? `expected first, was #${hit + 1}` : "returned a superseded rule";
  } else if (c.route === "abstain") {
    pass = s.abstained;
    if (!pass) why = "answered instead of abstaining";
  } else {
    pass = noQuote === 0;
    if (!pass) why = "returned a chunk with a dollar amount";
  }
  return { r: { ...base, mode: s.mode, returned, abstained: s.abstained, price_dropped: s.priceDropped, pass, ...(why ? { why } : {}) }, ms, logId };
}

const FAKE_LABEL = "fake-hash-v1 (cosine computed and logged; nearest-neighbour search, fusion and the cosine gate need a real model)";

/** With no embedder, the fake one. With a real model's vectors, nearest neighbours, fusion and the
 *  cosine gate all run, exactly as in live mode. */
export async function runEval(opts: { embedder?: Embedder; label?: string } = {}) {
  const embedder = opts.embedder ?? fakeEmbedder();
  const key = fieldKey({ PROVIDERS: "fake" });
  const db = await openDb();
  await db.migrate();
  await seed(db, { now: NOW, key, embedder });
  // Ingest swallows an embedder failure (it falls back to lexical); here that would mislabel the run.
  const [{ n }] = await db.admin.query<{ n: number }>(`select count(*)::int n from knowledge_chunks where embed_model is distinct from $1`, [embedder.model]);
  if (n) throw new Error(`${n} chunk(s) not embedded with ${embedder.model}`);
  const results: CaseResult[] = [];
  const latency: Record<string, number> = {};
  const logIds: Record<string, number> = {};
  for (const c of CASES) {
    const { r, ms, logId } = await one(db, key, embedder, c);
    results.push(r);
    if (r.mode === "hybrid" || r.mode === "lexical") latency[c.id] = Math.round(ms * 10) / 10;
    if (logId) logIds[c.id] = logId;
  }

  // Known gaps count against the totals: they are misses, reported as such, not left out.
  const run = results.filter((r) => r.pass !== null);
  const retrieval = run.filter((r) => r.route === "retrieval");
  const abstainedRuns = results.filter((r) => r.abstained === true && (r.mode === "hybrid" || r.mode === "lexical"));
  const shouldAbstain = (r: CaseResult) => r.route === "abstain" || r.route === "price_guard";
  const totals = {
    cases: CASES.length,
    run: run.length,
    passed: run.filter((r) => r.pass).length,
    hit_at_3: `${retrieval.filter((r) => r.pass).length}/${retrieval.length}`,
    abstain_precision: `${abstainedRuns.filter(shouldAbstain).length}/${abstainedRuns.length}`,
    abstain_recall: `${results.filter((r) => shouldAbstain(r) && r.abstained).length}/${results.filter(shouldAbstain).length}`,
    price_guard_catches: results.filter((r) => r.price_dropped > 0).length + results.filter((r) => r.route === "tool_guard" && r.pass && CASES.find((c) => c.id === r.id)?.guard === "price").length,
    known_gaps: results.filter((r) => r.known_gap).map((r) => `${r.id}: ${r.pass ? "now passes" : "still open"}`),
    not_run: results.filter((r) => r.pass === null).map((r) => r.id),
    min_coverage: MIN_COVERAGE,
    embedder: opts.label ?? (opts.embedder ? embedder.model : FAKE_LABEL),
  };

  const traces = await collectTraces(db, key, logIds);
  await db.close();
  return { results, totals, latency, traces };
}

/** Real rows from this run: a good hit, an abstain, a price-guarded search, and a flagged draft sent anyway. */
async function collectTraces(db: Db, key: Buffer, logIds: Record<string, number>) {
  const chunkLabels = new Map(
    (await db.admin.query<{ id: string; label: string }>(`select k.id, d.source || '#' || k.heading label from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id`)).map((r) => [r.id, r.label]),
  );
  const logRow = async (caseId: string) => {
    const [r] = await db.as(owner, (tx) =>
      tx.query<{ actor: string; query_enc: string; mode: string; chunk_ids: string[]; scores: { chunks: { id: string }[]; price_dropped: number }; abstained: boolean; error: string | null }>(
        `select actor, query_enc, mode, chunk_ids, scores, abstained, error from retrieval_log where id = $1`,
        [logIds[caseId]],
      ),
    );
    // Ids and ciphertext differ every run; they are shown as labels so the trace is diffable.
    const lab = (id: string) => `<${chunkLabels.get(id) ?? "chunk"}>`;
    return {
      case: caseId,
      row: {
        ...r,
        query_enc: `<ciphertext: ${r.query_enc.split(".")[0]}.iv.tag.data>`,
        chunk_ids: r.chunk_ids.map(lab),
        scores: { ...r.scores, chunks: r.scores.chunks.map((c) => ({ ...c, id: lab(c.id) })) },
      },
    };
  };

  const p = providers({ PROVIDERS: "fake" }, { llm: [{ pass: true, reasons: [] }] });
  const ctx = { db, key, businessId: BRIGHTWATER, providers: p };
  const customer = SEED.customers[0];
  const sources = [{ kind: "ask" as const, text: "bill 3 shutoff valves plus the 6 I mentioned" }];
  const draft = await createDraft(ctx, { customerId: customer.id, body: "Sam will bring 9 shutoff valves Tuesday.", sources });
  const first = await decideDraft(ctx, owner, draft.id!, { action: "approve" });
  const second = await decideDraft(ctx, owner, draft.id!, { action: "approve", confirm: true });
  const [row] = await db.as(owner, (tx) => tx.query<{ status: string; body: string; review: unknown; sources: unknown; overridden: string[] }>(`select status, body, review, sources, overridden from drafts where id = $1`, [draft.id]));
  return {
    good_hit: await logRow("D13"),
    abstain: await logRow("N4"),
    price_guarded: await logRow("N2"),
    flagged_draft: { approve: first, approve_with_send_anyway: second, row },
  };
}
