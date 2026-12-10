// The knowledge eval as a test: every case that is not a known gap must pass, and the committed
// results.json must match what the code produces now, so the published numbers cannot drift. The live
// results are checked the same way by replaying the recorded vectors: no key, no network, no spend.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEval } from "./run";
import { capped, FIXTURE, recorded } from "./fixture";
import { fakeEmbedder } from "../../src/providers";

const stable = (full: Awaited<ReturnType<typeof runEval>>) => JSON.parse(JSON.stringify({ results: full.results, totals: full.totals, traces: full.traces }));

describe("the knowledge eval", () => {
  test("every case passes except the known gaps, and the committed results match the code", async () => {
    const out = stable(await runEval());
    const failed = out.results.filter((r: { pass: boolean | null; known_gap?: string }) => r.pass === false && !r.known_gap).map((r: { id: string; why?: string }) => `${r.id}: ${r.why}`);
    expect(failed).toEqual([]);
    expect(out.totals.abstain_precision.split("/")[0]).toBe(out.totals.abstain_precision.split("/")[1]);
    const committed = JSON.parse(readFileSync(join(import.meta.dir, "results.json"), "utf8"));
    expect(out).toEqual(committed);
  }, 60_000);

  test.skipIf(!existsSync(FIXTURE))("the live results replay exactly from the recorded vectors", async () => {
    const out = stable(await runEval({ embedder: recorded({ model: "text-embedding-3-small" }) }));
    const committed = JSON.parse(readFileSync(join(import.meta.dir, "results.live.json"), "utf8"));
    expect(out).toEqual(committed);
  }, 60_000);
});

describe("recorded embeddings", () => {
  test("a text with no recording is an error, never a silent fallback", async () => {
    const e = recorded({ model: "fake-hash-v1", file: join(tmpdir(), `none-${crypto.randomUUID()}.json`) });
    await expect(e.embed(["not recorded"])).rejects.toThrow("no recorded embedding");
  });

  test("records once, then replays without calling the model", async () => {
    const counted = capped(fakeEmbedder(), { calls: 1, chars: 1000 });
    const file = join(tmpdir(), `rec-${crypto.randomUUID()}.json`);
    const first = recorded({ model: "fake-hash-v1", live: counted, file });
    const [a] = await first.embed(["leak under the sink"]);
    first.save();
    const [b] = await recorded({ model: "fake-hash-v1", file }).embed(["leak under the sink"]);
    expect(b).toEqual(a);
    expect(counted.used.calls).toBe(1);
  });

  test("the cap stops a call before it is made", async () => {
    const e = capped(fakeEmbedder(), { calls: 1, chars: 10 });
    await e.embed(["short"]);
    await expect(e.embed(["again"])).rejects.toThrow("embedding cap reached");
    await expect(capped(fakeEmbedder(), { calls: 5, chars: 3 }).embed(["too long"])).rejects.toThrow("embedding cap reached");
    expect(e.used.calls).toBe(1);
  });
});
