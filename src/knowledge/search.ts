// Knowledge search: hybrid, but gated on scores a person can reason about. A lexical score weighs each
// query word by how rare it is in the corpus (idf), headings count double, and coverage is the share
// of the question's weight a chunk matched. A chunk is kept only if it covers enough of the question
// (or, with a real embedding model, is close enough in meaning). Ranks from both lists are merged with
// reciprocal rank fusion for ordering only; RRF never decides whether to answer. Owner decisions sort
// first and are labeled. Chunks tagged no_quote (any dollar amount, in digits or words) are never
// returned to the agent, and documents or rules that state a service price are refused before they
// are stored, so search does not hand Mike a dollar figure. That also means a fair question about a
// dollar amount (the insurance limits) gets no answer from search, by design. Every search is logged
// with the question encrypted; an embedder failure falls back to lexical, and nothing found means
// Mike takes a message.
import type { Tx } from "@/db";
import { encryptField } from "@/db/crypto";
import type { Embedder } from "@/providers";
import { DECISION_PREFIX, vectorLiteral } from "./ingest";

export const MIN_COVERAGE = 0.25;
export const MIN_COSINE = 0.45;
export const TOP_K = 3;
const CANDIDATES = 20;
const RRF_K = 60;

// Words that say nothing about what is being asked: the business, its people, greetings, filler.
const STOPLIST = "brightwater plumbing sam mike jordan hi hello hey thanks thank please tell know want need get got say said let ask wonder question decide decided agree agreed mention mentioned ok okay still guys anyone someone take have go make put use give";


export type Passage = { ref: string; chunkId: string; source: string; title: string; heading: string; text: string; ownerDecision: boolean; effective: string | null };
export type Scored = { chunkId: string; source: string; heading: string; score: number; coverage: number; cos: number | null };
export type SearchResult = { found: boolean; passages: Passage[]; scored: Scored[]; priceDropped: number; mode: "hybrid" | "lexical"; abstained: boolean; error?: string };

type Row = { id: string; source: string; title: string; heading: string; body: string; no_quote: boolean; effective_from: string | null; score: number; coverage: number; tie: number };

/** The embedding for a question, or the reason there is none. Done before any transaction opens. */
export async function embedQuery(embedder: Embedder | undefined, question: string): Promise<{ vec: number[] | null; model?: string; kind?: Embedder["kind"]; error?: string }> {
  if (!embedder) return { vec: null };
  try {
    const [vec] = await embedder.embed([question]);
    return { vec, model: embedder.model, kind: embedder.kind };
  } catch (e) {
    return { vec: null, error: e instanceof Error ? e.message : "embedder failed" };
  }
}

async function lexical(tx: Tx, question: string): Promise<Row[]> {
  return tx.query<Row>(
    `with q as (
       select distinct lex from unnest(tsvector_to_array(to_tsvector('english', $1))) lex
       where lex <> all (tsvector_to_array(to_tsvector('english', $2)))),
     c as (
       select k.id, d.source, d.title, k.heading, k.body, k.no_quote, d.effective_from::text effective_from,
              tsvector_to_array(k.heading_tsv) h, tsvector_to_array(k.body_tsv) b, setweight(k.heading_tsv, 'A') || setweight(k.body_tsv, 'B') tsv
       from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where d.status = 'current'),
     n as (select count(*)::float8 n from c),
     w as (select q.lex, ln((n.n + 1) / ((select count(*) from c where q.lex = any (c.h) or q.lex = any (c.b)) + 0.5)) idf from q, n),
     tot as (select sum(idf) total, to_tsquery('simple', string_agg(quote_literal(lex), ' | ')) tq from w)
     select c.id, c.source, c.title, c.heading, c.body, c.no_quote, c.effective_from,
            sum(w.idf * case when w.lex = any (c.h) then 2 else 1 end)::float8 score,
            (sum(w.idf) / nullif((select total from tot), 0))::float8 coverage,
            ts_rank_cd(c.tsv, (select tq from tot), 32)::float8 tie
     from c join w on w.lex = any (c.h) or w.lex = any (c.b)
     group by c.id, c.source, c.title, c.heading, c.body, c.no_quote, c.effective_from, c.tsv
     order by score desc, tie desc, c.source, c.heading limit ${CANDIDATES}`,
    [question, STOPLIST],
  );
}

/** Exact cosine for chunks already found, so scores are reproducible (the HNSW index is approximate). */
async function cosines(tx: Tx, ids: string[], vec: number[], model: string): Promise<{ id: string; cos: number }[]> {
  if (!ids.length) return [];
  return tx.query<{ id: string; cos: number }>(
    `select id, (1 - (embedding <=> $1::vector))::float8 cos from knowledge_chunks where id = any ($2::uuid[]) and embed_model = $3`,
    [vectorLiteral(vec), ids, model],
  );
}

async function vectorHits(tx: Tx, vec: number[], model: string): Promise<{ id: string; cos: number }[]> {
  return tx.query<{ id: string; cos: number }>(
    `select k.id, (1 - (k.embedding <=> $1::vector))::float8 cos from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id
     where d.status = 'current' and k.embed_model = $2 order by k.embedding <=> $1::vector limit 10`,
    [vectorLiteral(vec), model],
  );
}

/** Runs inside the caller's (agent) transaction. `q` is the embedding from embedQuery. */
export async function searchKnowledge(
  tx: Tx,
  input: { businessId: string; key: Buffer; actor: string; question: string; q: Awaited<ReturnType<typeof embedQuery>>; started?: number; customerId?: string },
): Promise<SearchResult> {
  const started = input.started ?? Date.now();
  const mode = input.q.vec ? "hybrid" : "lexical";
  let error = input.q.error;
  let kept: (Row & { cos: number | null; rrf: number })[] = [];
  let priceDropped = 0;
  // A savepoint, so a failed search leaves the transaction usable for the log row below.
  await tx.query(`savepoint knowledge_search`);
  try {
    const lex = await lexical(tx, input.question);
    // Nearest neighbours only from a real model; the fake embedder's cosine is reported, never used.
    const vec = input.q.vec && input.q.kind === "live" ? await vectorHits(tx, input.q.vec, input.q.model!) : [];
    const cosById = new Map(vec.map((v) => [v.id, v.cos]));
    if (input.q.vec) for (const c of await cosines(tx, lex.map((r) => r.id), input.q.vec, input.q.model!)) cosById.set(c.id, c.cos);
    const rrf = new Map<string, number>();
    lex.forEach((r, i) => rrf.set(r.id, (rrf.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
    vec.forEach((r, i) => rrf.set(r.id, (rrf.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
    // Vector-only hits can only pass the cosine gate, and only with a real embedding model.
    const byId = new Map(lex.map((r) => [r.id, r]));
    if (input.q.kind === "live") {
      const extra = vec.filter((v) => !byId.has(v.id) && v.cos >= MIN_COSINE).map((v) => v.id);
      if (extra.length) {
        for (const r of await tx.query<Row>(
          `select k.id, d.source, d.title, k.heading, k.body, k.no_quote, d.effective_from::text effective_from, 0::float8 score, 0::float8 coverage, 0::float8 tie
           from knowledge_chunks k join knowledge_docs d on d.id = k.doc_id where k.id = any ($1::uuid[])`,
          [extra],
        )) byId.set(r.id, r);
      }
    }
    const best = Math.max(0, ...lex.map((r) => r.coverage));
    const passed = [...byId.values()]
      .map((r) => ({ ...r, cos: cosById.get(r.id) ?? null, rrf: rrf.get(r.id) ?? 0 }))
      .filter((r) => r.coverage >= MIN_COVERAGE || (input.q.kind === "live" && (r.cos ?? 0) >= MIN_COSINE));
    kept = passed
      .filter((r) => !r.no_quote)
      .sort((a, b) => Number(isRuling(b, best)) - Number(isRuling(a, best)) || b.rrf - a.rrf || b.score - a.score)
      .slice(0, TOP_K);
    priceDropped = passed.filter((r) => r.no_quote).length;
    await tx.query(`release savepoint knowledge_search`);
  } catch (e) {
    // Fails closed: a search error answers nothing, and the error is logged below.
    await tx.query(`rollback to savepoint knowledge_search`);
    error = e instanceof Error ? e.message : "search failed";
    kept = [];
  }

  const passages: Passage[] = kept.map((r, i) => ({
    ref: `K${i + 1}`,
    chunkId: r.id,
    source: r.source,
    title: r.title,
    heading: r.heading,
    text: r.body,
    ownerDecision: r.source.startsWith(DECISION_PREFIX),
    effective: r.effective_from,
  }));
  const scored: Scored[] = kept.map((r) => ({ chunkId: r.id, source: r.source, heading: r.heading, score: round(r.score), coverage: round(r.coverage), cos: r.cos === null ? null : round(r.cos) }));
  await tx.query(
    `insert into retrieval_log (business_id, actor, query_enc, mode, chunk_ids, scores, abstained, latency_ms, error, customer_id) values ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10)`,
    [
      input.businessId, input.actor, encryptField(input.question, input.key), mode, kept.map((r) => r.id),
      JSON.stringify({ chunks: scored.map(({ chunkId, score, coverage, cos }) => ({ id: chunkId, score, coverage, cos })), price_dropped: priceDropped }),
      !kept.length, Date.now() - started, error ?? null, input.customerId ?? null,
    ],
  );
  return { found: passages.length > 0, passages, scored, priceDropped, mode, abstained: !passages.length, ...(error ? { error } : {}) };
}

/** An owner decision ranks first when it answers the question about as well as the best passage does;
 *  a decision that shares one word with the question does not jump the queue. */
const isRuling = (r: { source: string; coverage: number }, best: number) => r.source.startsWith(DECISION_PREFIX) && r.coverage >= best * 0.6;

const round = (n: number) => Math.round(n * 1000) / 1000;
