// Loads the business's documents into knowledge search. Each markdown file is one doc ("# Title", an
// optional "Effective: YYYY-MM-DD" line) and each "## " section one chunk, so a search returns a passage
// a person can find again. Prices never enter as answers: a doc that states a service price is
// rejected, and any other dollar amount (an insurance limit) tags its chunk no_quote. Safe to run on
// every deploy: a doc whose hash has not changed is skipped, a changed doc gets its chunks replaced and
// its hash written last (a crash mid-way means the next run retries). The hash covers the embedding
// model too, and is not written when embedding failed, so a switch of model or a failed embedder is
// redone on the next run instead of sticking. A doc gone from disk is
// expired. Owner decisions (decision/...) belong to the decision writer and are never touched here.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "@/db";
import type { Embedder } from "@/providers";
import { factsSheet } from "@/agent/prompt";

export type Chunk = { ord: number; heading: string; body: string; no_quote: boolean };
export type Parsed = { source: string; title: string; effective: string | null; hash: string; chunks: Chunk[] };
export type IngestReport = {
  added: string[];
  changed: string[];
  unchanged: string[];
  expired: string[];
  rejected: { source: string; reason: string }[];
  chunks: number;
  embedError?: string;
  dryRun: boolean;
};

const MAX_CHUNK = 1200;
export const DECISION_PREFIX = "decision/";
export const FACTS_SOURCE = "facts/company.md";

// An amount of money: "$89", "50 dollars", "eighty-nine dollars", "a hundred bucks".
const WORD_NUM = "(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|a)";
const AMOUNT = `(?:\\$\\s?\\d[\\d,]*(?:\\.\\d+)?|\\b\\d[\\d,]*(?:\\.\\d+)?\\s*(?:dollars?|bucks|usd)\\b|\\b${WORD_NUM}(?:[\\s-]+(?:and\\s+)?${WORD_NUM})*\\s+(?:dollars?|bucks)\\b)`;
const WORK = "(?:service call|trip charge|call-out|callout|diagnostic|flat rate|visit|labor|fee|install(?:ation)?)";
// A price for the work: "$95 per hour", "95 an hour", "a service call costs $89", "the visit is 50 dollars".
const SERVICE_PRICE = [
  new RegExp(`${AMOUNT}[^.\\n]{0,30}\\b(?:per hour|an hour|hourly|/\\s?hr)\\b`, "i"),
  /\b\d[\d,]*(?:\.\d+)?\s*(?:per|an|a|\/)\s*(?:hour|hr)\b/i,
  new RegExp(`\\b(?:costs?|price[sd]?|pricing|rates?|fees?|charges?|runs?|starts? at|flat)\\b[^.\\n]{0,40}${AMOUNT}`, "i"),
  new RegExp(`${AMOUNT}\\s*(?:for (?:a|the) )?${WORK}\\b`, "i"),
  new RegExp(`\\b${WORK}\\b[^.\\n]{0,30}\\b(?:is|are|of)\\s+${AMOUNT}`, "i"),
];
const DOLLARS = new RegExp(AMOUNT, "i");

/** True when text states what the work costs. Such a document or rule is refused, never stored. */
export const statesServicePrice = (text: string) => SERVICE_PRICE.some((re) => re.test(text));
/** True when text holds any amount of money; such a chunk is stored as no_quote and never returned to the agent. */
export const hasDollarAmount = (text: string) => DOLLARS.test(text);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Splits one section on paragraphs when it is too long to read as one passage. */
function split(body: string): string[] {
  if (body.length <= MAX_CHUNK) return [body];
  const out: string[] = [];
  let cur = "";
  for (const p of body.split(/\n\s*\n/)) {
    if (cur && cur.length + p.length + 2 > MAX_CHUNK) {
      out.push(cur);
      cur = p;
    } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

export function parseDoc(source: string, text: string): Parsed | { source: string; reason: string } {
  if (statesServicePrice(text)) return { source, reason: "states a service price; prices come from the written estimate, not documents" };
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, "").trim();
  if (!title) return { source, reason: "no '# Title' line" };
  const effective = text.match(/^Effective:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1] ?? null;
  const sections: { heading: string; body: string[] }[] = [{ heading: title, body: [] }];
  for (const l of lines) {
    if (/^#\s+/.test(l) || /^Effective:/.test(l)) continue;
    const h = l.match(/^##\s+(.+)/);
    if (h) sections.push({ heading: h[1].trim(), body: [] });
    else sections.at(-1)!.body.push(l);
  }
  const chunks: Chunk[] = [];
  for (const s of sections) {
    const body = s.body.join("\n").trim();
    if (!body) continue;
    for (const part of split(body)) chunks.push({ ord: chunks.length, heading: s.heading, body: part, no_quote: hasDollarAmount(part) });
  }
  if (!chunks.length) return { source, reason: "no content" };
  return { source, title, effective, hash: sha(text), chunks };
}

/** Every *.md in the folder, plus the agent's own fact sheet, so answers already in the prompt are citable too. */
export async function readCorpus(dir: string): Promise<{ source: string; text: string }[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  const docs = await Promise.all(files.map(async (f) => ({ source: f, text: await readFile(join(dir, f), "utf8") })));
  return [...docs, { source: FACTS_SOURCE, text: factsSheet() }];
}

export const vectorLiteral = (v: number[] | null) => (v ? `[${v.join(",")}]` : null);

/** Embeds texts in batches. An error is reported, never thrown: chunks are stored without vectors and
 *  lexical search still works. */
export async function embedAll(embedder: Embedder | undefined, texts: string[]): Promise<{ vectors: (number[] | null)[]; error?: string }> {
  if (!embedder || !texts.length) return { vectors: texts.map(() => null) };
  try {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 64) out.push(...(await embedder.embed(texts.slice(i, i + 64))));
    return { vectors: out };
  } catch (e) {
    return { vectors: texts.map(() => null), error: e instanceof Error ? e.message : "embedder failed" };
  }
}

export const chunkText = (c: { heading: string; body: string }) => `${c.heading}\n${c.body}`;

export async function ingest(
  db: Db,
  opts: { businessId: string; docs: { source: string; text: string }[]; embedder?: Embedder; dryRun?: boolean },
): Promise<IngestReport> {
  const q = db.admin.query;
  const report: IngestReport = { added: [], changed: [], unchanged: [], expired: [], rejected: [], chunks: 0, dryRun: !!opts.dryRun };
  const existing = new Map(
    (await q<{ id: string; source: string; content_hash: string | null; status: string }>(
      `select id, source, content_hash, status from knowledge_docs where business_id = $1 and source not like 'decision/%'`,
      [opts.businessId],
    )).map((d) => [d.source, d]),
  );

  const todo: Parsed[] = [];
  const seen = new Set<string>();
  for (const { source, text } of opts.docs) {
    if (source.startsWith(DECISION_PREFIX)) {
      report.rejected.push({ source, reason: "decision/ sources belong to the decision writer" });
      continue;
    }
    const p = parseDoc(source, text);
    // A rejected doc is not "seen": an earlier good version of it is expired below, so a doc that
    // gains a price stops being searchable rather than serving stale text.
    if (!("hash" in p)) {
      report.rejected.push(p);
      continue;
    }
    seen.add(source);
    const old = existing.get(source);
    // The stored hash is of the text and the embedding model that made its vectors.
    p.hash = sha(`${p.hash}\n${opts.embedder?.model ?? "none"}`);
    if (old && old.content_hash === p.hash && old.status === "current") report.unchanged.push(source);
    else {
      (old ? report.changed : report.added).push(source);
      todo.push(p);
    }
  }
  for (const [source, d] of existing) if (!seen.has(source) && d.status === "current") report.expired.push(source);
  report.chunks = todo.reduce((n, p) => n + p.chunks.length, 0);
  if (opts.dryRun) return report;

  const all = todo.flatMap((p) => p.chunks.map(chunkText));
  const { vectors, error } = await embedAll(opts.embedder, all);
  if (error) report.embedError = error;
  let vi = 0;

  for (const p of todo) {
    const [doc] = await q<{ id: string }>(
      `insert into knowledge_docs (business_id, source, title, status, effective_from, updated_at) values ($1, $2, $3, 'current', $4, now())
       on conflict (business_id, source) do update set title = excluded.title, status = 'current', effective_from = excluded.effective_from, updated_at = now()
       returning id`,
      [opts.businessId, p.source, p.title, p.effective],
    );
    await q(`delete from knowledge_chunks where doc_id = $1`, [doc.id]);
    for (const c of p.chunks) {
      const v = vectors[vi++];
      await q(
        `insert into knowledge_chunks (business_id, doc_id, ord, heading, body, no_quote, embedding, embed_model) values ($1, $2, $3, $4, $5, $6, $7::vector, $8)`,
        [opts.businessId, doc.id, c.ord, c.heading, c.body, c.no_quote, vectorLiteral(v), v ? opts.embedder!.model : null],
      );
    }
    // Written last: if anything above failed, the stale hash makes the next run redo this doc. With no
    // vectors (the embedder failed) the hash stays empty, so the next run embeds again.
    await q(`update knowledge_docs set content_hash = $2 where id = $1`, [doc.id, error ? null : p.hash]);
  }

  for (const source of report.expired) {
    const d = existing.get(source)!;
    await q(`delete from knowledge_chunks where doc_id = $1`, [d.id]);
    await q(`update knowledge_docs set status = 'expired', content_hash = null, updated_at = now() where id = $1`, [d.id]);
  }
  return report;
}
