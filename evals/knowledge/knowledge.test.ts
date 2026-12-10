// The knowledge eval as a test: every case that is not a known gap must pass, and the committed
// results.json must match what the code produces now, so the published numbers cannot drift.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runEval } from "./run";

describe("the knowledge eval", () => {
  test("every case passes except the known gaps, and the committed results match the code", async () => {
    const full = await runEval();
    const out = { results: full.results, totals: full.totals, traces: full.traces };
    const failed = out.results.filter((r) => r.pass === false && !r.known_gap).map((r) => `${r.id}: ${r.why}`);
    expect(failed).toEqual([]);
    expect(out.totals.abstain_precision.split("/")[0]).toBe(out.totals.abstain_precision.split("/")[1]);
    const committed = JSON.parse(readFileSync(join(import.meta.dir, "results.json"), "utf8"));
    expect(JSON.parse(JSON.stringify(out))).toEqual(committed);
  }, 60_000);
});
