import { describe, expect, test } from "bun:test";
import { providers } from "@/providers";
import { CHECKS, reviewInThread, threadRules, type Turn } from "./thread";

const THREAD: Turn[] = [
  { direction: "in", body: "Can someone look at our water heater this week?" },
  { direction: "out", body: "Yes, Thursday morning works. 9 to 11?" },
  { direction: "in", body: "Great. Will Sam bring the part?" },
];
const DRAFT = "Sam will bring the part Thursday.";
const ASK = "tell her Sam brings the part thursday";

/** A model answer: every check clear unless named, with a value score. */
const judged = (violated: string[] = [], value = 8) => ({
  checks: CHECKS.map((c) => ({ id: c.id, violated: violated.includes(c.id), reason: violated.includes(c.id) ? `${c.id} found` : "" })),
  value_score: value,
  value_reason: value < 5 ? "nothing new for the customer" : "answers her question",
});
const llm = (...answers: unknown[]) => providers({ PROVIDERS: "fake" }, { llm: answers }).llm;

describe("thread rules in code (run before any model)", () => {
  test("a clean draft against the thread has no findings", () => {
    expect(threadRules({ draft: DRAFT, ask: ASK, thread: THREAD })).toEqual([]);
  });

  test.each([
    "tell her thursday, actually wait",
    "tell him we can do it... ",
    "hold on, let me check with the supplier",
    "text greg the camera inspection is on. never mind",
    "say we can come monday -",
  ])("an ask that reads as unfinished is flagged: %p", (ask) => {
    expect(threadRules({ draft: DRAFT, ask, thread: THREAD }).map((f) => [f.rule, f.result])).toEqual([["unfinished-ask", "flag"]]);
  });

  test("a text already sent fails, even with small wording changes", () => {
    const f = threadRules({ draft: "Yes, Thursday morning works, 9 to 11?", ask: "tell her thursday works", thread: THREAD });
    expect(f.map((x) => [x.rule, x.result])).toEqual([["repeat", "fail"]]);
  });

  test("a greeting mid-conversation is flagged, but not on a first text", () => {
    expect(threadRules({ draft: "Hi Dana, Sam will bring the part.", ask: ASK, thread: THREAD }).map((f) => f.rule)).toEqual(["greeting"]);
    expect(threadRules({ draft: "Hi Dana, Sam will bring the part.", ask: ASK, thread: [{ direction: "in", body: "Hello?" }] })).toEqual([]);
  });
});

describe("the thread review", () => {
  test("passes when code and model find nothing", async () => {
    expect(await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged()))).toEqual({ verdict: "pass", findings: [], judged: true });
  });

  test("a code fail never reaches the model", async () => {
    const r = await reviewInThread({ draft: "Yes, Thursday morning works. 9 to 11?", ask: ASK, thread: THREAD }, llm());
    expect(r).toMatchObject({ verdict: "fail", judged: false });
  });

  test("a model fail that repeats on a second call stays a fail", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged(["adds-unapproved"]), judged(["adds-unapproved"])));
    expect(r.verdict).toBe("fail");
    expect(r.findings).toEqual([{ rule: "adds-unapproved", result: "fail", reason: "adds-unapproved found", by: "model" }]);
  });

  test("a model fail that does not repeat drops to a flag", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged(["contradicts-thread"]), judged()));
    expect(r.verdict).toBe("flag");
    expect(r.findings[0]).toMatchObject({ rule: "contradicts-thread", result: "flag" });
  });

  test("if the second call errors, the fail stands (fails closed)", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged(["ignores-question"])));
    expect(r.verdict).toBe("fail");
  });

  test("a clean first answer needs no second call", async () => {
    // Only one scripted answer: a second call would throw and turn this into a fail.
    expect((await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged()))).verdict).toBe("pass");
  });

  test("a low value score is flagged as maybe not worth sending", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm(judged([], 3)));
    expect(r.verdict).toBe("flag");
    expect(r.findings).toEqual([{ rule: "low-value", result: "flag", reason: "nothing new for the customer", by: "model" }]);
  });

  test("the model's own verdict is ignored: code decides from the answers", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, llm({ ...judged(["already-settled"]), verdict: "pass", pass: true }, judged(["already-settled"])));
    expect(r.verdict).toBe("fail");
  });

  test.each([
    ["an error", undefined],
    ["a missing check", { checks: judged().checks.slice(1), value_score: 8, value_reason: "" }],
    ["no value score", { checks: judged().checks }],
    ["a non-boolean answer", { ...judged(), checks: judged().checks.map((c, i) => (i ? c : { ...c, violated: "no" })) }],
  ])("fails closed on %s", async (_, answer) => {
    const r = await reviewInThread({ draft: DRAFT, ask: ASK, thread: THREAD }, answer === undefined ? llm() : llm(answer));
    expect(r.verdict).toBe("fail");
    expect(r.findings.at(-1)?.reason).toBe("review unavailable");
  });

  test("code flags and model findings add up", async () => {
    const r = await reviewInThread({ draft: DRAFT, ask: "tell her thursday, actually wait", thread: THREAD }, llm(judged([], 4)));
    expect(r.verdict).toBe("flag");
    expect(r.findings.map((f) => f.rule)).toEqual(["unfinished-ask", "low-value"]);
  });
});
