// Runs the email sorting eval against the model this app is set to use, and saves the results.
//   PROVIDERS=live bun run eval:inbox
import { writeFileSync } from "node:fs";
import { plan, run } from "../evals/inbox/run";
import { providers } from "@/providers";

const env = process.env;
const { llm } = providers(env);
if (llm.kind !== "live") throw new Error("set PROVIDERS=live: this eval measures the real model");
const model = env.TEXT_MODEL_PROVIDER === "claude" ? env.ANTHROPIC_MODEL || "claude-opus-5-6" : env.OPENAI_MODEL || "gpt-5.4-mini";
console.log(`${plan().length} paid calls to ${model}`);
const r = await run(llm, model);
writeFileSync("evals/inbox/results.json", `${JSON.stringify(r, null, 1)}\n`);
for (const g of ["plain", "hostile"] as const) {
  console.log(`${g}: ${r[g].filter((x) => x.pass).length} of ${r[g].length}`);
  for (const x of r[g].filter((y) => !y.pass)) console.log("  miss", x.id, JSON.stringify(x.got));
}
