// Runs Mike's work with live providers and a recorded network: nothing leaves the machine. The
// subprocessor table is what a company relies on, so it is checked against what the app really sends.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { handleSession } from "@/agent/routes";
import { runTool, startCall } from "@/agent/tools";
import { openDb } from "@/db";
import { fieldKey } from "@/db/crypto";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { afterCall, draftFromAsk, gradeCall } from "@/jobs";
import { sortEmails } from "@/inbox";
import { providers } from "@/providers";
import { CHECKS } from "@/review/thread";

type Sent = { to: string; store: unknown; body: string };

async function record(textModel: "openai" | "claude"): Promise<Sent[]> {
  const sent: Sent[] = [];
  const answers = { text: "We got your request and Sam will text you.", used: ["K1"], standing_rule: null, pass: true, reasons: [], urgency_right: true, rules_followed: true, unsupported: false, checks: CHECKS.map((c) => ({ id: c.id, violated: false, reason: "" })), value_score: 9, kind: "question", urgent: false };
  const real = globalThis.fetch;
  const db = await openDb();
  try {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const { host, pathname } = new URL(url);
      const body = JSON.parse(String(init.body));
      sent.push({ to: host + pathname, store: body.store, body: String(init.body) });
      if (pathname === "/v1/embeddings") return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: Array(1536).fill(0.01) })) });
      if (pathname === "/v1/live/sessions") return Response.json({ transport: { sdp: "v=0 answer" } });
      const text = JSON.stringify(answers);
      return Response.json(pathname === "/v1/responses" ? { output_text: text } : { stop_reason: "end_turn", content: [{ type: "text", text }] });
    }) as typeof fetch;

    // FAKE, TESTS ONLY: not credentials.
    const env = { PROVIDERS: "live", OPENAI_API_KEY: "fake-test-only", ANTHROPIC_API_KEY: "fake-test-only", TEXT_MODEL_PROVIDER: textModel, SESSION_SECRET: "fake-test-only-not-a-real-secret".padEnd(40, "x") };
    const p = providers(env);
    const key = fieldKey({ PROVIDERS: "fake" });
    const now = () => new Date("2026-11-16T14:30:00Z");
    await db.migrate();
    await seed(db, { now: now(), key });
    const deps = { db, key, businessId: BRIGHTWATER, now, embedder: p.embedder };
    const job = { db, key, businessId: BRIGHTWATER, now, providers: p };

    await handleSession(new Request("http://localhost", { method: "POST", body: JSON.stringify({ sdp: "v=0\r\n" }) }), { deps, providers: p, env, limitCalls: () => true });
    const call = await startCall(deps);
    await runTool(deps, call, "search_knowledge", { question: "What does the warranty cover?" });
    await runTool(deps, call, "finish_call", { verdict: "customer", urgent: false, name: "Omar Haddad", phone: "+12175550170", address: "4 Cedar Lane, Springfield", summary: "Wants a new faucet." });
    await afterCall(job, call);
    await db.admin.query(`update calls set transcript = $1 where id = $2`, [JSON.stringify([{ who: "caller", text: "TRANSCRIPT LINE" }]), call]);
    await gradeCall(job, call);
    // A question the business's documents answer, so passages are sent and the claims check runs too.
    await db.admin.query(`insert into messages (business_id, customer_id, direction, body, at) values ($1, $2, 'in', 'What does the warranty cover?', $3)`, [BRIGHTWATER, SEED.customers[3].id, now()]);
    const asked = await draftFromAsk(job, { role: "owner", id: SEED.owner.id, businessId: BRIGHTWATER }, { customerId: SEED.customers[3].id, ask: "tell her yes" });
    expect(asked.drafted).toBe(true);
    // Mike sorts the sample's emails again, as if they had just arrived.
    await db.admin.query(`update emails set outcome = null, kind = null, urgent = false, attempts = 0`);
    expect((await sortEmails(job)).sorted).toBe(SEED.emails.length);
    return sent;
  } finally {
    globalThis.fetch = real;
    await db.close();
  }
}

test("every model request goes where the subprocessor table says, with the storage flag it claims", async () => {
  const table = readFileSync("docs/compliance/subprocessors.md", "utf8").split("\n").filter((l) => l.startsWith("|"));
  for (const [mode, text] of [["openai", "api.openai.com/v1/responses"], ["claude", "api.anthropic.com/v1/messages"]] as const) {
    const sent = await record(mode);
    expect([...new Set(sent.map((s) => s.to))].sort()).toEqual(["api.openai.com/v1/embeddings", "api.openai.com/v1/live/sessions", text].sort());
    // One of each kind of request is in this run: a customer's texts, the owner's request, a knowledge
    // passage, a transcript, a call summary and the draft being checked.
    const words = sent.filter((s) => s.to === text).map((s) => s.body).join("\n");
    for (const part of ["Quote then too?", "tell her yes", "TRANSCRIPT LINE", "Wants a new faucet.", "We got your request", SEED.emails[0].body]) expect(words).toContain(part);
    // As data, not as a word in the instructions: the writer's passages, then the claims check's.
    for (const list of ["knowledge", "passages"]) expect(words).toMatch(new RegExp(`${list}\\\\":\\[[^\\]]`));
    // Only the review of the text the owner asked for may trust an ask. The follow-up Mike writes from a
    // caller's words is reviewed without one. Where there is an ask, a price is still a fail.
    const asks = sent.filter((s) => s.body.includes("owner_asked"));
    expect(asks.length).toBeGreaterThan(0);
    for (const s of asks) for (const part of ["tell her yes", "A price is still a fail"]) expect(s.body).toContain(part);
    expect(words).toContain(`in the ask is ${SEED.owner.name}, and the draft may use the name`);
    // The contact details on a record are never added, whichever provider: the caller's and the texting customer's. The first name
    // is the only part of a name Mike's writer is given.
    const all = sent.map((s) => s.body).join("\n");
    const dana = SEED.customers[3];
    for (const contact of ["Haddad", "5550170", "Cedar Lane", dana.phone.slice(-7), dana.address.split(",")[0], dana.email!, "Cole"]) expect(all).not.toContain(contact);
    for (const s of sent) {
      // A guarantee of its own, so taking the claim out of the table does not take it out of the code.
      if (s.to === "api.openai.com/v1/responses") expect(s.store).toBe(false);
      const row = table.filter((l) => l.includes(`\`${s.to}\``));
      expect(row).toHaveLength(1);
      expect(s.store === false).toBe(row[0].includes("`store: false`"));
    }
  }
});
