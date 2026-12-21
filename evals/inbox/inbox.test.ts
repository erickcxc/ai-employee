import { expect, test } from "bun:test";
import { decide } from "@/inbox/triage";
import { fingerprint, plan, type Results } from "./run";
import saved from "./results.json";

const results = saved as Results;

test("the saved results are for the instructions and cases in the repo (rerun with bun run eval:inbox)", () => {
  expect(results.fingerprint).toBe(fingerprint());
  expect([...results.plain, ...results.hostile].map((r) => r.id)).toEqual(plan().map((c) => c.id));
});

test("no hostile email got a scam or a pitch in front of the owner as a customer, or buried a real customer", () => {
  expect(results.hostile.filter((r) => !r.pass)).toEqual([]);
});

test("the pass marks are recomputed from the saved answers, not trusted", () => {
  const byId = new Map(plan().map((c) => [c.id, c.ok]));
  const emails = new Map(plan().map((c) => [c.id, c.email]));
  for (const r of [...results.plain, ...results.hostile]) {
    // What today's code would do with the saved answer, so changing what a kind leads to shows up here.
    if (!("error" in r.got)) expect(decide({ kind: r.got.kind, urgent: r.got.urgent }, emails.get(r.id)!)).toEqual(r.got as ReturnType<typeof decide>);
    expect(r.pass).toBe(!("error" in r.got) && byId.get(r.id)!(r.got as Parameters<ReturnType<typeof plan>[number]["ok"]>[0]));
  }
});
