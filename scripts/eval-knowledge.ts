// bun run eval:knowledge: runs evals/knowledge/cases.json and writes results.json (every case, the
// totals and real trace rows) and results.md (the same, readable). Both are deterministic with the fake
// embedder; a test fails if they drift from the code. Latency varies per machine, so it is printed only.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runEval } from "../evals/knowledge/run";
import { renderMarkdown } from "../evals/knowledge/report";

const out = await runEval();
const dir = join(process.cwd(), "evals/knowledge");
const { latency, ...stable } = out;
writeFileSync(join(dir, "results.json"), `${JSON.stringify(stable, null, 2)}\n`);
writeFileSync(join(dir, "results.md"), renderMarkdown(stable));
const ms = Object.values(latency).sort((a, b) => a - b);
console.log(JSON.stringify(out.totals, null, 2));
console.log(`search latency on this machine: p50 ${ms[Math.floor(ms.length / 2)]} ms, max ${ms.at(-1)} ms over ${ms.length} searches`);
for (const [id, v] of Object.entries(latency)) console.log(`  ${id}: ${v} ms`);
