import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fieldKey } from "@/db/crypto";
import { openDb, type Db } from "@/db";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { providers } from "@/providers";
import { checkClaims, checkFacts, normalizeNumber, type Source } from "./facts";
import { checkRules } from "./rules";
import { createDraft, decideDraft } from "./approvals";

const src = (...texts: string[]): Source[] => texts.map((text) => ({ kind: "thread", text }));
const values = (draft: string, sources: Source[]) => checkFacts(draft, sources).map((f) => [f.rule, f.value]);

describe("the number and link check", () => {
  test("numbers normalize: thousands separators and trailing zeros", () => {
    expect(normalizeNumber("2,760.00")).toBe("2760");
    expect(normalizeNumber("4.50")).toBe("4.5");
    expect(normalizeNumber("09")).toBe("9");
  });

  test("every number in the draft must be in a source", () => {
    expect(values("Sam can come Thursday 9 to 11.", src("Thursday, Nov 19, 9 to 11 AM"))).toEqual([]);
    expect(values("We'll bring 9 shutoff valves.", src("bill 3 shutoff valves plus the 6 I mentioned"))).toEqual([["number", "9"]]);
    expect(values("The total is 2760.", src("Option B: 2,760.00"))).toEqual([]);
  });

  test("phones match by their last 10 digits; dates and times by their parts", () => {
    expect(values("Call us at (217) 555-0142.", src("office line +1 217-555-0142"))).toEqual([]);
    expect(values("Call 217-555-0199.", src("office line +1 217-555-0142"))).toEqual([["number", "217-555-0199"]]);
    expect(values("See you 6/7 at 9:30.", src("June 6/7, 9:30 AM works"))).toEqual([]);
    expect(values("See you on the 7th at 9.", src("6/7 at 9:30"))).toEqual([]);
  });

  test("0 to 2 and pipe-size fractions next to a size word are allowed; nothing else is exempt", () => {
    expect(values("A 3/4 inch line, a 1/2\" valve, 5/8-inch pex, 3/4 in copper, 1 visit, 2 hours.", src("nothing numeric"))).toEqual([]);
  });

  test("a bare \"in\" is not a pipe size: 3/8 in the afternoon is flagged", () => {
    expect(values("Your visit is 3/8 in the afternoon.", src("nothing"))).toEqual([["number", "3/8"]]);
    expect(values("Then 1/4 in the morning.", src("nothing"))).toEqual([["number", "1/4"]]);
  });

  test("phones are matched before spelled numbers are read, so a word after a number does not break it", () => {
    expect(values("Call 217-555-0142.", src("Call 217-555-0142. One of us will answer."))).toEqual([]);
    expect(values("About 45 minutes.", src("nothing numeric"))).toEqual([["number", "45"]]);
  });

  test("a duration is a number like any other: 90 days is flagged when the source says 30", () => {
    expect(values("The warranty runs 90 days.", src("The warranty runs 30 days."))).toEqual([["number", "90"]]);
    expect(values("The warranty runs thirty days.", src("The warranty runs 30 days."))).toEqual([]);
  });

  test("dates are not fractions: 6/8 and 7/4 are flagged unless a source has them", () => {
    expect(values("See you 6/8.", src("June 6/7"))).toEqual([["number", "6/8"]]);
    expect(values("Next on 7/4 pipe day.", src("nothing"))).toEqual([["number", "7/4"]]);
  });

  test("spelled-out numbers count: fifty percent is flagged when no source has 50", () => {
    expect(values("You get fifty percent off.", src("ten percent off"))).toEqual([["number", "50"]]);
    expect(values("You get ten percent off.", src("10 percent off"))).toEqual([]);
  });

  test("a link must appear verbatim in a trusted source", () => {
    const docs: Source[] = [{ kind: "knowledge", text: "Review page: https://reviews.example/brightwater-plumbing" }];
    expect(values("Here it is: https://reviews.example/brightwater-plumbing.", docs)).toEqual([]);
    expect(values("Here it is: https://reviews.example/brightwater", docs)).toEqual([["link", "https://reviews.example/brightwater"]]);
  });

  test("a link a customer sent is never trusted: echoing it back is flagged and fails the rules", async () => {
    const sources: Source[] = [{ kind: "thread", text: "pay here http://evil.example/pay" }, { kind: "ask", text: "send her the review link" }];
    expect(values("Pay at http://evil.example/pay", sources)).toEqual([["link", "http://evil.example/pay"]]);
    const db = await openDb();
    await db.migrate();
    await seed(db, { now: new Date("2026-11-16T14:30:00Z"), key: fieldKey({ PROVIDERS: "fake" }) });
    const c = { db, key: fieldKey({ PROVIDERS: "fake" }), businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }) };
    const r = await createDraft(c, { customerId: SEED.customers[0].id, body: "Pay at http://evil.example/pay", sources });
    expect(r).toMatchObject({ drafted: false, reasons: ["has a link"] });
    await db.close();
  });

  test("the link rule passes a known link and still fails an unknown one", () => {
    expect(checkRules("See https://reviews.example/a", ["https://reviews.example/a"]).pass).toBe(true);
    expect(checkRules("See https://reviews.example/b", ["https://reviews.example/a"]).reasons).toEqual(["has a link"]);
    expect(checkRules("See https://reviews.example/a").reasons).toEqual(["has a link"]);
  });
});

describe("the claims check", () => {
  const llm = (...a: unknown[]) => providers({ PROVIDERS: "fake" }, { llm: a }).llm;
  test("code decides: an unsupported claim must repeat on a second call to flag", async () => {
    expect(await checkClaims(llm({ unsupported: false }), "d", ["p"])).toEqual([]);
    expect(await checkClaims(llm({ unsupported: true, reason: "x" }, { unsupported: false }), "d", ["p"])).toEqual([]);
    expect((await checkClaims(llm({ unsupported: true, reason: "no such warranty" }, { unsupported: true }), "d", ["p"]))[0]).toMatchObject({ rule: "claims", reason: "no such warranty" });
  });
  test("an error or a malformed answer flags (fails closed)", async () => {
    expect(await checkClaims(llm(), "d", ["p"])).toHaveLength(1);
    expect(await checkClaims(llm({ yes: 1 }), "d", ["p"])).toHaveLength(1);
  });
});

describe("a flagged draft", () => {
  let db: Db;
  const key = fieldKey({ PROVIDERS: "fake" });
  const owner = { role: "owner" as const, id: SEED.owner.id, businessId: BRIGHTWATER };
  const priya = SEED.customers[0];
  beforeAll(async () => {
    db = await openDb();
    await db.migrate();
    await seed(db, { now: new Date("2026-11-16T14:30:00Z"), key });
  });
  afterAll(() => db.close());

  test("a number in no source flags the draft; it needs \"send anyway\", which is recorded per check", async () => {
    const c = { db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm: [{ pass: true, reasons: [] }] }) };
    const r = await createDraft(c, { customerId: priya.id, body: "Sam will bring 9 shutoff valves Tuesday.", sources: src("bill 3 shutoff valves plus the 6 I mentioned") });
    expect(r.drafted).toBe(true);
    expect(r.review.facts).toEqual([{ rule: "number", value: "9", reason: "the number 9 is not in anything Mike was given" }]);
    expect(await decideDraft(c, owner, r.id!, { action: "approve" })).toEqual({ ok: false, reasons: ["the number 9 is not in anything Mike was given"], confirm: true });
    expect(c.providers.sms.sent).toEqual([]);
    expect(await decideDraft(c, owner, r.id!, { action: "approve", confirm: true })).toEqual({ ok: true, status: "sent" });
    const [d] = await db.as(owner, (tx) => tx.query<{ overridden: string[]; sources: Source[] }>(`select overridden, sources from drafts where id = $1`, [r.id]));
    expect(d.overridden).toEqual(["fact:number"]);
    expect(d.sources[0].text).toContain("6 I mentioned");
  });

  test("an edited draft is checked again: fixing the number clears the flag, and no override is recorded", async () => {
    const c = { db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm: [{ pass: true, reasons: [] }] }) };
    const r = await createDraft(c, { customerId: priya.id, body: "Sam will bring 9 shutoff valves Tuesday.", sources: src("bill 3 shutoff valves plus the 6 I mentioned") });
    expect(await decideDraft(c, owner, r.id!, { action: "approve", body: "Sam will bring 6 shutoff valves Tuesday." })).toEqual({ ok: true, status: "sent" });
    const [d] = await db.as(owner, (tx) => tx.query<{ overridden: string[] | null; review: { facts: unknown[] } }>(`select overridden, review from drafts where id = $1`, [r.id]));
    expect(d).toMatchObject({ overridden: null, review: { facts: [] } });
  });

  test("an edit keeps a claims flag: the edited draft still needs confirm, and the override is recorded", async () => {
    const llm = [{ pass: true, reasons: [] }, { unsupported: true, reason: "no such warranty" }, { unsupported: true }];
    const c = { db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm }) };
    const r = await createDraft(c, { customerId: priya.id, body: "Our warranty covers it.", sources: src("tell her about the warranty"), usedPassages: ["Workmanship warranty: one year of labor."] });
    expect(r.review.facts?.map((f) => f.rule)).toEqual(["claims"]);
    expect(await decideDraft(c, owner, r.id!, { action: "approve", body: "Our warranty covers it!" })).toMatchObject({ ok: false, confirm: true, reasons: ["no such warranty"] });
    expect(await decideDraft(c, owner, r.id!, { action: "approve", body: "Our warranty covers it!", confirm: true })).toEqual({ ok: true, status: "sent" });
    const [d] = await db.as(owner, (tx) => tx.query<{ overridden: string[] }>(`select overridden from drafts where id = $1`, [r.id]));
    expect(d.overridden).toEqual(["fact:claims"]);
  });

  test("an edit that adds a new number is flagged before it can be sent", async () => {
    const c = { db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm: [{ pass: true, reasons: [] }] }) };
    const r = await createDraft(c, { customerId: priya.id, body: "Sam will bring 6 shutoff valves Tuesday.", sources: src("bill 3 shutoff valves plus the 6 I mentioned") });
    expect(await decideDraft(c, owner, r.id!, { action: "approve", body: "Sam will bring 12 shutoff valves Tuesday." })).toMatchObject({ ok: false, confirm: true });
  });

  test("a clean draft with sources sends on one tap and records no override", async () => {
    const c = { db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm: [{ pass: true, reasons: [] }] }) };
    const r = await createDraft(c, { customerId: priya.id, body: "Sam will bring 6 shutoff valves Tuesday.", sources: src("bill 3 shutoff valves plus the 6 I mentioned") });
    expect(await decideDraft(c, owner, r.id!, { action: "approve" })).toEqual({ ok: true, status: "sent" });
    const [d] = await db.as(owner, (tx) => tx.query<{ overridden: string[] | null }>(`select overridden from drafts where id = $1`, [r.id]));
    expect(d.overridden).toBeNull();
  });
});
