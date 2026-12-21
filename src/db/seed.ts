// Brightwater Plumbing: the synthetic sample business. One licensed plumber (Sam), one helper
// (Jordan), a book of past and open jobs, a calendar that is busy with gaps, recent calls and one
// reply waiting for Sam's tap. Every person, number, email and street is invented: numbers are in the
// 555-0100 to 555-0199 range reserved for fiction, emails use the .example domain, and
// assertSynthetic() fails the seed if anything drifts from that.
import { join } from "node:path";
import { fakeEmbedder, type Embedder } from "@/providers";
import { chunkText, embedAll, ingest, readCorpus } from "@/knowledge/ingest";
import { topicKey, writeDecisionDoc } from "@/knowledge/decisions";
import { decide, type Kind } from "@/inbox/triage";
import { emailHash, encryptField, lookupHash } from "./crypto";
import type { Db } from "./index";

export const BRIGHTWATER = "b7a1e000-0000-4000-8000-000000000001";
const id = (n: number) => `b7a1e000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Customer = { id: string; name: string; phone: string; email?: string; address: string };
type Job = { id: string; customer: string; title: string; status: "lead" | "scheduled" | "done" | "paid" | "lost"; urgent?: boolean; notes?: string; slot?: [day: number, hour: number] };
type Call = { customer?: string; daysAgo: number; outcome: "customer" | "message" | "spam" | "unclear"; urgent?: boolean; summary: string };

const c = (n: number, name: string, ext: string, address: string, email?: string): Customer => ({ id: id(100 + n), name, phone: `+1217555${ext}`, address, email });

export const SEED = {
  business: { id: BRIGHTWATER, name: "Brightwater Plumbing", timezone: "America/New_York" },
  owner: { id: id(10), name: "Sam", email: "sam@brightwater.example" },
  team: [{ id: id(11), name: "Jordan", email: "jordan@brightwater.example" }],
  customers: [
    c(1, "Priya Nandakumar", "0101", "2207 Linden Court, Springfield", "priya.n@mail.example"),
    c(2, "Tom Okafor", "0102", "418 Birchwood Avenue, Springfield"),
    c(3, "Linda Reyes", "0103", "95 Quarry Hill Road, Springfield", "linda.reyes@mail.example"),
    c(4, "Dana Cole", "0104", "1630 Marlow Street, Springfield", "dana.cole@mail.example"),
    c(5, "Marcus Bell", "0105", "72 Fenwick Lane, Springfield"),
    c(6, "Elena Ruiz", "0106", "3310 Orchard Bend, Springfield", "elena.ruiz@mail.example"),
    c(7, "Greg Whitfield", "0107", "509 Tanager Drive, Springfield"),
    c(8, "Aisha Grant", "0108", "2741 Copperleaf Way, Springfield", "aisha.grant@mail.example"),
    c(9, "Walt Brennan", "0109", "86 Millrace Court, Springfield"),
    c(10, "Nora Kim", "0110", "1205 Heron Pond Road, Springfield", "nora.kim@mail.example"),
    c(11, "Victor Hale", "0111", "640 Stonegate Terrace, Springfield"),
  ],
  jobs: [
    { id: id(201), customer: "Linda Reyes", title: "New kitchen faucet", status: "paid" },
    { id: id(202), customer: "Tom Okafor", title: "Burst pipe, kitchen ceiling", status: "lead", urgent: true, notes: "Water through the kitchen ceiling. Main valve shut." },
    { id: id(203), customer: "Priya Nandakumar", title: "Replace water heater", status: "lead", notes: "Heats slowly. About 15 years old." },
    { id: id(204), customer: "Dana Cole", title: "Water heater check and quote", status: "scheduled", slot: [3, 9] },
    { id: id(205), customer: "Marcus Bell", title: "Sump pump replacement", status: "scheduled", slot: [2, 13] },
    { id: id(206), customer: "Elena Ruiz", title: "Leaking shower valve", status: "done" },
    { id: id(207), customer: "Greg Whitfield", title: "Main line camera inspection", status: "lead" },
    { id: id(208), customer: "Aisha Grant", title: "Garbage disposal install", status: "paid" },
    { id: id(209), customer: "Walt Brennan", title: "Frozen pipe repair", status: "lost", notes: "Went with another plumber." },
    { id: id(210), customer: "Nora Kim", title: "Toilet running nonstop", status: "scheduled", slot: [4, 11] },
  ] satisfies Job[],
  calls: [
    { customer: "Priya Nandakumar", daysAgo: 0, outcome: "customer", summary: "Wants a quote to replace an old water heater." },
    { customer: "Tom Okafor", daysAgo: 0, outcome: "customer", urgent: true, summary: "Burst pipe, water through the kitchen ceiling." },
    { daysAgo: 0, outcome: "spam", summary: "Sales pitch for a listings service. Turned away." },
    { customer: "Linda Reyes", daysAgo: 1, outcome: "message", summary: "Question about last week's invoice." },
    { customer: "Dana Cole", daysAgo: 2, outcome: "customer", summary: "Water heater making noise, wants it looked at this week." },
    { customer: "Greg Whitfield", daysAgo: 3, outcome: "customer", summary: "Slow drains on the main floor, asked about a camera inspection." },
  ] satisfies Call[],
  messages: [
    { customer: "Dana Cole", direction: "in" as const, body: "Can someone look at our water heater this week?", minutesAgo: 95 },
    { customer: "Dana Cole", direction: "out" as const, body: "Yes, Thursday morning works. 9 to 11?", minutesAgo: 80 },
    { customer: "Dana Cole", direction: "in" as const, body: "Great. Quote then too?", minutesAgo: 70 },
  ],
  draft: { customer: "Dana Cole", body: "Yes, a written quote on the spot. See you Thursday!" },
  // This morning's email, already sorted, so Today shows what the inbox watcher does with no keys.
  emails: [
    { from: "Ben Ortiz", address: "ben.ortiz@mail.example", subject: "Water coming in around the basement pipe", body: "Hi, I found you online. Water is coming in around a pipe in my basement and it is not stopping. Can someone come today?", kind: "job_request", urgent: true, hoursAgo: 1, verified: true },
    { from: "Priya Nandakumar", address: "priya.n@mail.example", subject: "Which water heater would you put in?", body: "Hi Sam, thinking it over. Would you go with the same size as the old one?", kind: "question", hoursAgo: 2, verified: true },
    { from: "Prairie Pipe Supply", address: "billing@prairiepipe.example", subject: "Your November statement", body: "Your statement is attached. Payment is due at the end of the month.", kind: "bill", hoursAgo: 3, verified: true, attachments: 1 },
    { from: "Account Support", address: "support@mailbox-verify.example", subject: "Your mailbox will be closed today", body: "Your mailbox is over its limit. Sign in here to keep your messages.", kind: "scam", hoursAgo: 5, spam: true },
    { from: "Trade Weekly", address: "news@tradeweekly.example", subject: "Five tools worth a look this winter", body: "This week: five tools worth a look.", kind: "notice", hoursAgo: 6, verified: true, automated: true },
  ] as { from: string; address: string; subject: string; body: string; kind: Kind; urgent?: boolean; hoursAgo: number; verified?: boolean; spam?: boolean; automated?: boolean; attachments?: number }[],
  // Rules Sam stated over the months, oldest first. A later rule on the same topic replaces the
  // earlier one, so search must return the newer and never the older.
  decisions: [
    { n: 301, topic: "Estimate expiration", decision: "Every estimate says it is valid for 30 days.", at: "2026-06-02" },
    { n: 302, topic: "Estimate expiration", decision: "We no longer put an expiration date on estimates. If more than 60 days pass before the work starts, Sam rechecks the job first.", at: "2026-10-14", supersedes: 301 },
    { n: 303, topic: "What's included on estimates", decision: "Every estimate lists parts and labor.", at: "2026-05-11" },
    { n: 304, topic: "What's included on estimates", decision: "The What's included list on every estimate: parts and fixtures by brand and model, labor, the permit and inspection when needed, haul-away of the old equipment, and cleanup.", at: "2026-09-20", supersedes: 303 },
    { n: 305, topic: "Gas line work", decision: "No gas line work of any kind. Refer callers to a licensed gas fitter.", at: "2026-08-03" },
    { n: 306, topic: "Reviews in texts", decision: "In texts to customers, show our star rating only, never the number of Google reviews.", at: "2026-10-01" },
    { n: 307, topic: "Service area", decision: "We serve Springfield, Riverton, Oakdale and Maple Grove.", at: "2026-04-01" },
    { n: 308, topic: "Service area", decision: "We no longer serve Oakdale. Refer Oakdale callers to another licensed plumber. Springfield, Riverton, Maple Grove, Chatham and Rochester Falls are still in.", at: "2026-11-02", supersedes: 307 },
  ] as { n: number; topic: string; decision: string; at: string; supersedes?: number }[],
  // One rule Mike heard and proposed, waiting for Sam's tap on Today.
  proposal: { topic: "Weekend visits", decision: "Saturday visits only for active leaks and no-water calls.", source: "from now on saturdays are for leaks and no water only" },
};

/** Throws if any value in the seed could belong to a real person. */
export function assertSynthetic(seed: typeof SEED) {
  const people = [...seed.customers, seed.owner, ...seed.team];
  for (const p of seed.customers) {
    const digits = p.phone.replace(/\D/g, "");
    if (!/^1\d{3}55501\d{2}$/.test(digits)) throw new Error(`phone outside the fictional 555-0100 to 555-0199 range: ${p.name}`);
    if (!p.address.endsWith(", Springfield")) throw new Error(`address outside the sample town: ${p.name}`);
  }
  for (const e of seed.emails) if (!e.address.endsWith(".example")) throw new Error(`email not on the reserved .example domain: ${e.from}`);
  for (const p of people) {
    if ("email" in p && p.email && !p.email.endsWith(".example")) throw new Error(`email not on the reserved .example domain: ${p.name}`);
  }
}

/** Local wall-clock time in the business's zone, as a Date. */
function localTime(base: Date, dayOffset: number, hour: number, tz: string): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(base).map((p) => [p.type, p.value]),
  );
  const guess = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + dayOffset, hour));
  const asLocal = new Date(guess.toLocaleString("en-US", { timeZone: tz }));
  const asUtc = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() + (asUtc.getTime() - asLocal.getTime()));
}

const WINDOWS = [9, 11, 13, 15]; // two-hour visits

export async function seed(db: Db, { now = new Date(), key, embedder = fakeEmbedder(), knowledgeDir = join(process.cwd(), "knowledge/brightwater") }: { now?: Date; key: Buffer; embedder?: Embedder; knowledgeDir?: string }) {
  assertSynthetic(SEED);
  const q = db.admin.query;
  const tz = SEED.business.timezone;
  const enc = (v?: string) => (v ? encryptField(v, key) : null);

  await q(`insert into businesses (id, name, timezone) values ($1, $2, $3)`, [BRIGHTWATER, SEED.business.name, tz]);
  const person = `insert into people (id, business_id, name, role, email_enc, email_hash) values ($1, $2, $3, $4, $5, $6)`;
  await q(person, [SEED.owner.id, BRIGHTWATER, SEED.owner.name, "owner", enc(SEED.owner.email), emailHash(SEED.owner.email, key)]);
  for (const t of SEED.team) await q(person, [t.id, BRIGHTWATER, t.name, "team", enc(t.email), emailHash(t.email, key)]);

  const cid = new Map<string, string>();
  for (const p of SEED.customers) {
    cid.set(p.name, p.id);
    await q(`insert into customers (id, business_id, name, phone_enc, phone_hash, email_enc, address_enc, email_hash) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [
      p.id, BRIGHTWATER, p.name, enc(p.phone), lookupHash(p.phone, key), enc(p.email), enc(p.address), p.email ? emailHash(p.email, key) : null,
    ]);
  }

  const booked = new Map<string, string>();
  for (const j of SEED.jobs as Job[]) {
    await q(`insert into jobs (id, business_id, customer_id, title, status, urgent, notes) values ($1, $2, $3, $4, $5, $6, $7)`, [
      j.id, BRIGHTWATER, cid.get(j.customer), j.title, j.status, j.urgent ?? false, j.notes ?? null,
    ]);
    if (j.slot) booked.set(`${j.slot[0]}:${j.slot[1]}`, j.id);
  }

  // The next seven days of openings, weekdays only, with the scheduled jobs on them. Slot ids are fixed
  // (b7a1e000-...-000000001000 onward), so separate processes seeded at the same moment agree on them.
  let slotN = 1000;
  for (let d = 1; d <= 7; d++) {
    const day = localTime(now, d, 12, tz);
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(day);
    if (weekday === "Sat" || weekday === "Sun") continue;
    for (const h of WINDOWS) {
      const job = booked.get(`${d}:${h}`);
      await q(`insert into slots (id, business_id, starts_at, ends_at, status, job_id) values ($1, $2, $3, $4, $5, $6)`, [
        id(slotN++), BRIGHTWATER, localTime(now, d, h, tz), localTime(now, d, h + 2, tz), job ? "booked" : "open", job ?? null,
      ]);
    }
  }

  for (const [i, call] of (SEED.calls as Call[]).entries()) {
    const start = new Date(now.getTime() - call.daysAgo * 86_400_000 - (i + 1) * 47 * 60_000);
    await q(`insert into calls (business_id, customer_id, started_at, ended_at, outcome, urgent, summary, grade) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [
      BRIGHTWATER, call.customer ? cid.get(call.customer) : null, start, new Date(start.getTime() + 150_000), call.outcome, call.urgent ?? false, call.summary,
      { details_complete: true, urgency_right: true, rules_followed: true },
    ]);
  }

  for (const m of SEED.messages) {
    await q(`insert into messages (business_id, customer_id, direction, body, at) values ($1, $2, $3, $4, $5)`, [
      BRIGHTWATER, cid.get(m.customer), m.direction, m.body, new Date(now.getTime() - m.minutesAgo * 60_000),
    ]);
  }

  await q(`insert into drafts (business_id, customer_id, kind, body, status, created_by, review) values ($1, $2, 'text', $3, 'pending', 'agent:mike', $4)`, [
    BRIGHTWATER, cid.get(SEED.draft.customer), SEED.draft.body, { pass: true, reasons: [] },
  ]);

  for (const [i, e] of SEED.emails.entries()) {
    const known = e.verified ? SEED.customers.find((p) => p.email === e.address) : undefined;
    const t = decide({ kind: e.kind, urgent: e.urgent ?? false }, { knownCustomer: !!known, automated: e.automated ?? false, inSpam: e.spam ?? false });
    await q(
      `insert into emails (business_id, customer_id, external_id, received_at, from_hash, from_enc, subject_enc, body_enc, sender_verified, automated, in_spam, truncated, attachments, attempts, kind, outcome, urgent)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, $12, 1, $13, $14, $15)`,
      [BRIGHTWATER, known?.id ?? null, `sample-${i + 1}`, new Date(now.getTime() - e.hoursAgo * 3_600_000), emailHash(e.address, key), enc(JSON.stringify({ name: e.from, address: e.address })), enc(e.subject), enc(e.body),
        e.verified ?? false, e.automated ?? false, e.spam ?? false, e.attachments ?? 0, t.kind, t.outcome, t.urgent],
    );
  }

  await seedKnowledge(db, embedder, knowledgeDir);
}

/** The documents, then the owner's rules: every rule is written as a doc, and replaced rules expired. */
async function seedKnowledge(db: Db, embedder: Embedder, dir: string) {
  await ingest(db, { businessId: BRIGHTWATER, docs: await readCorpus(dir), embedder });
  const q = db.admin.query;
  const { vectors } = await embedAll(embedder, SEED.decisions.map((d) => chunkText({ heading: d.topic, body: d.decision })));
  for (const [i, d] of SEED.decisions.entries()) {
    const row = { id: id(d.n), business_id: BRIGHTWATER, topic: d.topic, decision: d.decision, decided_at: `${d.at}T15:00:00Z` };
    await q(
      `insert into policy_decisions (id, business_id, topic, topic_key, decision, status, supersedes, proposed_by, decided_by, decided_at, created_at)
       values ($1, $2, $3, $4, $5, 'confirmed', $6, 'agent:texts', $7, $8, $8)`,
      [row.id, BRIGHTWATER, d.topic, topicKey(d.topic), d.decision, d.supersedes ? id(d.supersedes) : null, SEED.owner.id, row.decided_at],
    );
    await writeDecisionDoc(db.admin, row, vectors[i], vectors[i] ? embedder.model : null);
    if (d.supersedes) await q(`update knowledge_docs set status = 'expired' where source = $1`, [`decision/${id(d.supersedes)}`]);
  }
  const p = SEED.proposal;
  await q(`insert into policy_decisions (business_id, topic, topic_key, decision, status, source_text, proposed_by) values ($1, $2, $3, $4, 'proposed', $5, 'agent:texts')`, [
    BRIGHTWATER, p.topic, topicKey(p.topic), p.decision, p.source,
  ]);
}
