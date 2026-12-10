// bun run eval:knowledge: runs evals/knowledge/cases.json and writes results.json (every case, the
// totals and real trace rows) and results.md (the same, readable). Both are deterministic with the fake
// embedder; a test fails if they drift from the code. Latency varies per machine, so it is printed only.
//
// bun run eval:knowledge --live: the same cases on real text-embedding-3-small vectors. Texts already
// in evals/knowledge/embeddings.live.json are replayed for free; only new texts reach the API, through
// a hard cap on calls and characters, and are recorded. Needs OPENAI_API_KEY only when something is
// new. Writes results.live.json and results.live.md.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runEval } from "../evals/knowledge/run";
import { renderMarkdown } from "../evals/knowledge/report";
import { capped, recorded } from "../evals/knowledge/fixture";
import { liveEmbedder } from "../src/providers";

// The whole corpus plus every question is about 12k characters in about 30 calls. A run that needs
// more than this is a bug, and it stops before spending.
const CAPS = { calls: 60, chars: 60_000 };
const MODEL = "text-embedding-3-small";

const live = process.argv.includes("--live");
const key = process.env.OPENAI_API_KEY;
const api = live && key ? capped(liveEmbedder(key, MODEL), CAPS) : undefined;
const embedder = live ? recorded({ model: MODEL, live: api }) : undefined;

let out: Awaited<ReturnType<typeof runEval>>;
try {
  out = await runEval(embedder ? { embedder } : {});
} finally {
  // Saved even when the run fails, so vectors already paid for are never fetched twice.
  if (embedder) console.log(`recorded vectors: ${embedder.save()}; API use this run: ${api ? `${api.used.calls} calls, ${api.used.chars} chars` : "none (all replayed)"}`);
}
const dir = join(process.cwd(), "evals/knowledge");
const suffix = live ? ".live" : "";
const { latency, ...stable } = out;
writeFileSync(join(dir, `results${suffix}.json`), `${JSON.stringify(stable, null, 2)}\n`);
writeFileSync(join(dir, `results${suffix}.md`), renderMarkdown(stable));
const ms = Object.values(latency).sort((a, b) => a - b);
console.log(JSON.stringify(out.totals, null, 2));
console.log(`search latency on this machine: p50 ${ms[Math.floor(ms.length / 2)]} ms, max ${ms.at(-1)} ms over ${ms.length} searches`);
for (const [id, v] of Object.entries(latency)) console.log(`  ${id}: ${v} ms`);
