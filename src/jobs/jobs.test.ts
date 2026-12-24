import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fieldKey } from "@/db/crypto";
import { openDb, verifyAuditChain, type Db } from "@/db";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { providers } from "@/providers";
import { runTool, startCall } from "@/agent/tools";
import { decideDraft } from "@/review/approvals";
import { CHECKS } from "@/review/thread";
import { textThread, today } from "@/team/queries";
import { confirmDecision } from "@/knowledge/decisions";
import { fakeEmbedder } from "@/providers";
import { afterCall, buildBriefing, deleteCustomer, draftFromAsk, gradeCall, runRetention } from "./index";

let db: Db;
const NOW = new Date("2026-11-16T14:30:00Z");
const key = fieldKey({ PROVIDERS: "fake" });
const owner = { role: "owner" as const, id: SEED.owner.id, businessId: BRIGHTWATER };
const team = { role: "team" as const, id: SEED.team[0].id, businessId: BRIGHTWATER };
const rows = <T>(sql: string, p: unknown[] = []) => db.as(owner, (tx) => tx.query<T>(sql, p));
const deps = () => ({ db, key, businessId: BRIGHTWATER, now: () => NOW });
const ctx = (llm: unknown[] = []) => ({ db, key, businessId: BRIGHTWATER, providers: providers({ PROVIDERS: "fake" }, { llm }), now: () => NOW });

beforeAll(async () => {
  db = await openDb();
  await db.migrate();
  await seed(db, { now: NOW, key });
});
afterAll(() => db.close());

async function finishedCall(args: Record<string, unknown>) {
  const callId = await startCall(deps());
  await runTool(deps(), callId, "finish_call", args);
  return callId;
}

describe("follow-up after a call", () => {
  test("a lead gets a reviewed follow-up text waiting for the owner", async () => {
    const callId = await finishedCall({ verdict: "customer", urgent: false, name: "Omar Haddad", phone: "+12175550170", address: "4 Cedar Lane, Springfield", summary: "Wants a new kitchen faucet installed." });
    const r = await afterCall(ctx([{ text: "Hi Omar, this is Brightwater Plumbing. Sam will text you to set up a time for the faucet." }, { pass: true, reasons: [] }]), callId);
    expect(r.drafted).toBe(true);
    const [d] = await rows<{ status: string; body: string; customer: string }>(`select d.status, d.body, c.name customer from drafts d join customers c on c.id = d.customer_id where d.id = $1`, [r.draftId]);
    expect(d).toEqual({ status: "pending", body: "Hi Omar, this is Brightwater Plumbing. Sam will text you to set up a time for the faucet.", customer: "Omar Haddad" });
  });

  test("a draft that fails review is rewritten once with the reasons, then dropped if it fails again", async () => {
    const callId = await finishedCall({ verdict: "customer", urgent: false, name: "Ivy Chen", phone: "+12175550171", address: "8 Pine Row, Springfield", summary: "Slow drain." });
    const r = await afterCall(ctx([{ text: "Drain cleaning is $120." }, { text: "Still $120, sorry." }]), callId);
    expect(r).toEqual({ drafted: false, reason: "review failed: mentions a price" });
  });

  test("spam gets nothing", async () => {
    const callId = await finishedCall({ verdict: "spam", urgent: false, name: null, phone: null, address: null, summary: "Selling SEO." });
    expect(await afterCall(ctx(), callId)).toEqual({ drafted: false, reason: "no follow-up for spam" });
  });
});

describe("call grading", () => {
  test("code checks the record, a second model checks the conversation", async () => {
    const callId = await finishedCall({ verdict: "customer", urgent: true, name: "Lena Ford", phone: "+12175550172", address: "15 Oak Street, Springfield", summary: "Burst pipe in the basement." });
    await db.as({ role: "agent", id: "mike", businessId: BRIGHTWATER }, (tx) => tx.query(`update calls set transcript = $1 where id = $2`, [[{ who: "caller", text: "Water everywhere in the basement" }, { who: "mike", text: "I've flagged this as urgent." }], callId]));
    const grade = await gradeCall(ctx([{ urgency_right: true, rules_followed: true, notes: [] }]), callId);
    expect(grade).toEqual({ details_complete: true, urgency_right: true, rules_followed: true });
    const [c] = await rows<{ grade: unknown }>(`select grade from calls where id = $1`, [callId]);
    expect(c.grade).toEqual(grade);
  });

  test("a customer call with no address is incomplete, whatever the model says", async () => {
    const callId = await finishedCall({ verdict: "customer", urgent: false, name: "Nate Cole", phone: "+12175550173", address: null, summary: "Leaky tap." });
    expect((await gradeCall(ctx([{ urgency_right: true, rules_followed: true, notes: [] }]), callId)).details_complete).toBe(false);
  });

  test("if the grader fails, the call shows as needing a look, never as passed", async () => {
    const callId = await finishedCall({ verdict: "message", urgent: false, name: "Linda Reyes", phone: "+12175550103", address: null, summary: "Invoice question." });
    const grade = await gradeCall(ctx([]), callId);
    expect(grade.rules_followed).toBe(false);
    expect(grade.urgency_right).toBe(false);
  });
});

describe("morning briefing", () => {
  test("lists the day's visits, what waits on the owner and urgent leads, as a draft for the owner", async () => {
    const day = new Date("2026-11-18T11:00:00Z"); // Wednesday, 6 AM in Springfield
    const r = await buildBriefing({ ...ctx(), now: () => day });
    expect(r.created).toBe(true);
    const [d] = await rows<{ body: string; kind: string; status: string }>(`select body, kind, status from drafts where id = $1`, [r.draftId]);
    expect(d.kind).toBe("briefing");
    expect(d.status).toBe("pending");
    expect(d.body).toContain("1 to 3 PM: Marcus Bell, Sump pump replacement");
    expect(d.body).toMatch(/waiting for your OK/);
    expect(d.body).toContain("Urgent: Tom Okafor");
  });

  test("is built once a day", async () => {
    const day = new Date("2026-11-18T11:30:00Z");
    expect((await buildBriefing({ ...ctx(), now: () => day })).created).toBe(false);
  });

  test("once the owner approves, it is emailed to the team, not texted to a customer", async () => {
    const c = ctx();
    const [d] = await rows<{ id: string }>(`select id from drafts where kind = 'briefing' and status = 'pending'`);
    expect(await decideDraft(c, owner, d.id, { action: "approve" })).toEqual({ ok: true, status: "sent" });
    expect(c.providers.sms.sent).toEqual([]);
    expect(c.providers.email.sent).toHaveLength(1);
    expect([...c.providers.email.sent[0].to].sort()).toEqual(["jordan@brightwater.example", "sam@brightwater.example"]);
  });
});

describe("a caller's words in the briefing", () => {
  test("a price or a link in a summary drops that line's details, never the briefing", async () => {
    const [c] = await rows<{ id: string }>(`select id from customers limit 1`);
    const ids: string[] = [];
    for (const title of ["wants it fixed for ninety bucks", "see https://bad.example/pay", "Burst pipe in the basement"]) {
      const [j] = await db.admin.query<{ id: string }>(`insert into jobs (business_id, customer_id, title, status, urgent) values ($1, $2, $3, 'lead', true) returning id`, [BRIGHTWATER, c.id, title]);
      ids.push(j.id);
    }
    // A booked visit whose title carries a link: the time stays, the details go.
    const [v] = await db.admin.query<{ id: string }>(`insert into jobs (business_id, customer_id, title, status) values ($1, $2, 'www.bad.example', 'scheduled') returning id`, [BRIGHTWATER, c.id]);
    const [slot] = await db.admin.query<{ id: string }>(`insert into slots (business_id, starts_at, ends_at, status, job_id) values ($1, '2026-11-25T15:00:00Z', '2026-11-25T17:00:00Z', 'booked', $2) returning id`, [BRIGHTWATER, v.id]);
    const r = await buildBriefing({ ...ctx(), now: () => new Date("2026-11-25T11:00:00Z") });
    expect(r.created).toBe(true);
    const [d] = await rows<{ body: string }>(`select body from drafts where id = $1`, [r.draftId]);
    expect(d.body).not.toMatch(/ninety bucks|bad\.example/);
    expect(d.body.match(/Urgent: a lead is waiting, details in the app/g)).toHaveLength(2);
    expect(d.body).toContain("(Burst pipe in the basement)");
    expect(d.body).toContain("- 10 AM to 12 PM: details in the app");
    await db.admin.query(`delete from slots where id = $1`, [slot.id]);
    ids.push(v.id);
    await db.admin.query(`delete from drafts where id = $1`, [r.draftId]);
    await db.admin.query(`delete from jobs where id = any($1)`, [ids]);
  });
});

describe("briefing edits", () => {
  test("the owner can edit a long briefing before sending; the text-length rule is for texts only", async () => {
    const c = ctx();
    const r = await buildBriefing({ ...c, now: () => new Date("2026-11-19T11:00:00Z") });
    const long = `Good morning, Sam.\n${"- 9 to 11 AM: a visit with plenty of notes about the job\n".repeat(8)}`;
    expect(long.length).toBeGreaterThan(320);
    expect(await decideDraft(c, owner, r.draftId!, { action: "approve", body: long })).toEqual({ ok: true, status: "sent" });
  });
});

describe("a briefing is checked one line at a time", () => {
  const edit = async (day: string, body: string) => {
    const r = await buildBriefing({ ...ctx(), now: () => new Date(`${day}T11:00:00Z`) });
    return decideDraft(ctx(), owner, r.draftId!, { action: "approve", body });
  };

  test("two harmless lines never add up to a price, and a price on one line is still refused", async () => {
    expect(await edit("2026-11-26", "- 9 to 11 AM: Dana Ruiz, asked what a new heater costs\n2 replies waiting for your OK.")).toEqual({ ok: true, status: "sent" });
    expect(await edit("2026-11-27", "Good morning, Sam.\nTell Dana it costs 450.")).toEqual({ ok: false, reasons: ["mentions a price"] });
  });
});

describe("texts the owner asks for", () => {
  // Dana's seeded thread: she asked about the water heater, Mike offered Thursday 9 to 11, she asked about a quote.
  const dana = async () => (await rows<{ id: string }>(`select id from customers where name = 'Dana Cole'`))[0].id;
  const clear = (value = 8) => ({ checks: CHECKS.map((c) => ({ id: c.id, violated: false, reason: "" })), value_score: value, value_reason: value < 5 ? "nothing new for her" : "answers her" });
  const draftRow = (id: string) => rows<{ status: string; owner_ask: string | null; review: { thread?: { verdict: string } } }>(`select status, owner_ask, review from drafts where id = $1`, [id]);

  test("with no key, Mike says what to set instead of only that he cannot write", async () => {
    const asked = await draftFromAsk({ ...ctx(), providers: providers({}) }, owner, { customerId: await dana(), ask: "tell her we are on the way" });
    expect(asked).toMatchObject({ drafted: false, reason: "Mike needs a model key to write. The README's quick start says what to set" });
    const down = providers({ PROVIDERS: "live", OPENAI_API_KEY: "test" });
    down.llm.json = () => Promise.reject(new Error("status 500"));
    expect(await draftFromAsk({ ...ctx(), providers: { ...providers({}), llm: down.llm } }, owner, { customerId: await dana(), ask: "tell her we are on the way" })).toMatchObject({ drafted: false, reason: "writer unavailable" });
  });

  test("only the owner can ask, and the ask cannot be empty", async () => {
    expect((await draftFromAsk(ctx(), team, { customerId: await dana(), ask: "tell her thursday" })).drafted).toBe(false);
    expect(await draftFromAsk(ctx(), owner, { customerId: await dana(), ask: "  " })).toEqual({ drafted: false, reason: "say what to send" });
  });

  test("a clean ask is drafted with the owner's words kept, and sends on one tap", async () => {
    const c = ctx([{ text: "Sam will write it up for you on the spot Thursday.", note: "" }, { pass: true, reasons: [] }, clear()]);
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her sam writes it up thursday" });
    expect(r.drafted).toBe(true);
    const [d] = await draftRow(r.draftId!);
    expect(d).toMatchObject({ status: "pending", owner_ask: "tell her sam writes it up thursday", review: { thread: { verdict: "pass" } } });
    expect(await decideDraft(c, owner, r.draftId!, { action: "approve" })).toEqual({ ok: true, status: "sent" });
  });

  test("an unfinished ask is drafted but asks \"are you sure?\" before it can go out", async () => {
    const c = ctx([{ text: "Sam can do Thursday.", note: "" }, { pass: true, reasons: [] }, clear()]);
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her thursday, actually wait" });
    expect(r.drafted).toBe(true);
    const sent = c.providers.sms.sent.length;
    const first = await decideDraft(c, owner, r.draftId!, { action: "approve" });
    expect(first).toMatchObject({ ok: false, confirm: true });
    expect(c.providers.sms.sent.length).toBe(sent);
    expect((await draftRow(r.draftId!))[0].status).toBe("pending");
    expect(await decideDraft(c, owner, r.draftId!, { action: "approve", confirm: true })).toEqual({ ok: true, status: "sent" });
    expect(c.providers.sms.sent.length).toBe(sent + 1);
  });

  test("a flagged draft can still be rejected without confirming", async () => {
    const c = ctx([{ text: "Just checking in about the water heater.", note: "" }, { pass: true, reasons: [] }, clear(2)]);
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "check in with her" });
    expect(r.drafted).toBe(true);
    const t = await textThread(db, owner, await dana());
    expect(t.draft).toMatchObject({ id: r.draftId, ask: "check in with her", flags: ["nothing new for her"] });
    expect(await decideDraft(c, owner, r.draftId!, { action: "reject" })).toEqual({ ok: true, status: "rejected" });
  });

  test("Mike says when no text is needed instead of writing one", async () => {
    const r = await draftFromAsk(ctx([{ text: "", note: "Thursday 9 to 11 was already confirmed." }]), owner, { customerId: await dana(), ask: "confirm thursday" });
    expect(r).toEqual({ drafted: false, noMessage: "Thursday 9 to 11 was already confirmed." });
  });

  test("a text already sent is never drafted, even after one rewrite", async () => {
    const again = { text: "Yes, Thursday morning works. 9 to 11?", note: "" };
    const r = await draftFromAsk(ctx([again, { pass: true, reasons: [] }, again, { pass: true, reasons: [] }]), owner, { customerId: await dana(), ask: "confirm thursday" });
    expect(r).toEqual({ drafted: false, reason: "review failed: this was already sent in the thread" });
  });
});

describe("retention and deletion", () => {
  test("old transcripts are cleared, expired sign-in links and old sessions removed; the calls themselves stay", async () => {
    const callId = await finishedCall({ verdict: "message", urgent: false, name: "Old Caller", phone: "+12175550174", address: null, summary: "Old." });
    await db.admin.query(`update calls set started_at = $1, transcript = '[{"who":"caller","text":"hi"}]' where id = $2`, [new Date(NOW.getTime() - 100 * 86_400_000), callId]);
    const r = await runRetention(db, NOW);
    expect(r.transcriptsCleared).toBeGreaterThanOrEqual(1);
    const [c] = await rows<{ transcript: unknown; summary: string }>(`select transcript, summary from calls where id = $1`, [callId]);
    expect(c).toEqual({ transcript: null, summary: "Old." });
  });

  test("deleting a customer also removes the briefings that name them", async () => {
    const dana = SEED.customers.find((c) => c.name === "Dana Cole")!;
    await db.admin.query(`insert into drafts (business_id, kind, body, status, created_by) values ($1, 'briefing', $2, 'sent', 'agent:briefing')`, [BRIGHTWATER, `Today:\n- 9 to 11 AM: ${dana.name}, water heater`]);
    expect(await deleteCustomer(ctx(), owner, dana.id)).toMatchObject({ ok: true });
    expect(await rows(`select 1 from drafts where position($1 in body) > 0`, [dana.name])).toEqual([]);
  });

  test("the owner can delete a customer everywhere; the audit log keeps that it happened, not what was said", async () => {
    const tom = SEED.customers.find((c) => c.name === "Tom Okafor")!;
    expect(await deleteCustomer(ctx(), team, tom.id)).toEqual({ ok: false, reason: "only the owner can delete customer data" });
    expect(await deleteCustomer(ctx(), owner, tom.id)).toMatchObject({ ok: true });
    for (const t of ["customers", "jobs", "calls", "messages", "drafts"]) {
      const col = t === "customers" ? "id" : "customer_id";
      expect(await rows(`select 1 from ${t} where ${col} = $1`, [tom.id])).toEqual([]);
    }
    const [del] = await rows<{ actor: string; detail: unknown }>(`select actor, detail from audit_log where target_id = $1 and action = 'delete'`, [tom.id]);
    expect(del.actor).toBe(`owner:${SEED.owner.id}`);
    expect(JSON.stringify(del)).not.toContain("Okafor");
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });
});

describe("standing rules from the owner", () => {
  // Runs after Dana is deleted above: Priya gets a one-message thread of her own.
  const priya = SEED.customers[0].id;
  const dana = async () => {
    if (!(await rows(`select 1 from messages where customer_id = $1`, [priya])).length) {
      await db.admin.query(`insert into messages (business_id, customer_id, direction, body) values ($1, $2, 'in', 'Do you take financing on a water heater?')`, [BRIGHTWATER, priya]);
    }
    return priya;
  };
  const clear = () => ({ checks: CHECKS.map((c) => ({ id: c.id, violated: false, reason: "" })), value_score: 8, value_reason: "answers her" });

  test("a rule the owner states is proposed, never confirmed, and waits on Today", async () => {
    const c = ctx([{ text: "Sam will see you Thursday.", note: "", used: [], standing_rule: { topic: "Weekend visits", decision: "No Sunday visits." } }, { pass: true, reasons: [] }, clear()]);
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her thursday. and from now on no sunday visits" });
    expect(r.ruleProposed).toBeDefined();
    const [p] = await rows<{ status: string; source_text: string }>(`select status, source_text from policy_decisions where id = $1`, [r.ruleProposed]);
    expect(p).toEqual({ status: "proposed", source_text: "tell her thursday. and from now on no sunday visits" });
  });

  test("a malformed rule from the writer is ignored", async () => {
    const c = ctx([{ text: "Sam will see you Thursday.", note: "", standing_rule: { topic: "" } }, { pass: true, reasons: [] }, clear()]);
    expect((await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her thursday" })).ruleProposed).toBeUndefined();
  });

  test("the draft records its sources: the thread, the ask, knowledge passages and the fact sheet", async () => {
    const c = ctx([{ text: "Sam will see you Thursday.", note: "" }, { pass: true, reasons: [] }, clear()]);
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her thursday" });
    const [d] = await rows<{ sources: { kind: string }[] }>(`select sources from drafts where id = $1`, [r.draftId]);
    // Her question about financing was looked up in the knowledge, so the passages are sources too.
    expect(new Set(d.sources.map((s) => s.kind))).toEqual(new Set(["thread", "ask", "knowledge", "facts"]));
  });

  test("a new rule on a current topic reuses it: the card shows what it replaces, and saving it supersedes the old rule", async () => {
    const c = ctx([{ text: "Sam will see you Thursday.", note: "", standing_rule: { topic: "Service area", decision: "We no longer serve Riverton. Refer Riverton callers to another licensed plumber." } }, { pass: true, reasons: [] }, clear()]);
    const asked: string[] = [];
    const json = c.providers.llm.json.bind(c.providers.llm);
    c.providers.llm.json = (async (i: { system: string; user: string }) => { asked.push(i.user); return json(i); }) as typeof c.providers.llm.json;
    const r = await draftFromAsk(c, owner, { customerId: await dana(), ask: "tell her thursday. and we don't go to riverton anymore" });
    // The writer was shown the rules in force, so it could reuse the topic.
    expect(JSON.parse(asked[0]).current_rules.map((x: { topic: string }) => x.topic)).toContain("Service area");
    const card = (await today(db, owner, NOW)).rules.find((x) => x.id === r.ruleProposed);
    expect(card?.replaces).toContain("We no longer serve Oakdale");
    expect(await confirmDecision(db, owner, r.ruleProposed!, fakeEmbedder())).toEqual({ ok: true, supersedes: "b7a1e000-0000-4000-8000-000000000308" });
  });

  test("old search logs are removed by retention", async () => {
    await db.admin.query(`insert into retrieval_log (business_id, at, actor, query_enc, mode, abstained) values ($1, $2, 'agent:mike', 'v1.x.y.z', 'lexical', true)`, [BRIGHTWATER, new Date(NOW.getTime() - 100 * 86_400_000)]);
    expect((await runRetention(db, NOW)).searchLogsRemoved).toBeGreaterThanOrEqual(1);
    expect(await rows(`select 1 from retrieval_log where at < $1`, [new Date(NOW.getTime() - 90 * 86_400_000)])).toEqual([]);
  });

  test("deleting a customer deletes the searches their messages started", async () => {
    const priya = SEED.customers[0].id;
    expect((await rows(`select 1 from retrieval_log where customer_id = $1`, [priya])).length).toBeGreaterThan(0);
    expect(await deleteCustomer(ctx(), owner, priya)).toMatchObject({ ok: true, removed: { customer: 1 } });
    expect(await rows(`select 1 from retrieval_log where customer_id = $1`, [priya])).toEqual([]);
  });
});
