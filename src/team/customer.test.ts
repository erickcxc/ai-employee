import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { openDb, verifyAuditChain, type Db } from "@/db";
import { fieldKey } from "@/db/crypto";
import { BRIGHTWATER, SEED, seed } from "@/db/seed";
import { cancelVisit, customerPage } from "./customer";

let db: Db;
const NOW = new Date("2026-11-16T14:30:00Z");
const key = fieldKey({ PROVIDERS: "synthetic" });
const owner = { role: "owner" as const, id: SEED.owner.id, businessId: BRIGHTWATER };
const team = { role: "team" as const, id: SEED.team[0].id, businessId: BRIGHTWATER };
const agent = { role: "agent" as const, id: "mike", businessId: BRIGHTWATER };
const stranger = { ...owner, businessId: "00000000-0000-4000-8000-0000000000ff" };
const dana = SEED.customers.find((c) => c.name === "Dana Cole")!;
const views = () => db.admin.query<{ actor: string; target_id: string }>(`select actor, target_id from audit_log where action = 'view' order by id`);

beforeAll(async () => {
  db = await openDb();
  await db.migrate();
  await seed(db, { now: NOW, key });
});
afterAll(() => db.close());

describe("a customer's page", () => {
  test("shows the owner and the team how to reach the customer and where to go", async () => {
    for (const actor of [owner, team]) {
      const c = (await customerPage(db, key, actor, dana.id, NOW))!;
      expect([c.name, c.phone, c.address]).toEqual([dana.name, dana.phone, dana.address]);
      expect(c.visits[0]).toMatchObject({ job: "Water heater check and quote", upcoming: true });
      expect(c.waitingText).toBe(true);
    }
  });

  test("every look at contact details is in the audit log, with who looked, and the chain still verifies", async () => {
    const before = (await views()).length;
    await customerPage(db, key, team, dana.id, NOW);
    expect((await views()).slice(before)).toEqual([{ actor: `team:${team.id}`, target_id: dana.id }]);
    const [seen] = await db.as(owner, (tx) => tx.query(`select actor, target_id from audit_log where action = 'view' order by id desc limit 1`));
    expect(seen).toEqual({ actor: `team:${team.id}`, target_id: dana.id });
    expect(await verifyAuditChain(db)).toEqual({ ok: true });
  });

  test("nothing is shown when the look cannot be logged", async () => {
    const broken: Db = { ...db, as: (actor, fn) => db.as(actor, (tx) => fn({ query: (sql, params) => (sql.includes("log_contact_view") ? Promise.reject(new Error("log down")) : tx.query(sql, params)) })) };
    await expect(customerPage(broken, key, owner, dana.id, NOW)).rejects.toThrow("log down");
  });

  test("the stored contact details are opened in two places: to send, and on this page", async () => {
    const opens: string[] = [];
    for await (const f of new Glob("src/**/*.{ts,tsx}").scan(".")) if (!f.includes(".test.") && /\bdecryptField\(/.test(await Bun.file(f).text())) opens.push(f);
    expect(opens.sort()).toEqual(["src/db/crypto.ts", "src/review/approvals.ts", "src/team/customer.ts"]);
  });

  test("a page that links to a customer never preloads them, so a look means someone opened it", async () => {
    const linking: string[] = [];
    for await (const f of new Glob("src/**/*.tsx").scan(".")) if (/<Link[^>]*\/customers\//.test(await Bun.file(f).text())) linking.push(f);
    expect(linking).toEqual(["src/components/ui.tsx"]);
    expect(await Bun.file("src/components/ui.tsx").text()).toMatch(/<Link href=\{`\/customers\/\$\{id\}`\} prefetch=\{false\}/);
  });

  test("another business sees nothing and leaves no look behind; Mike cannot write to the log", async () => {
    const before = (await views()).length;
    expect(await customerPage(db, key, stranger, dana.id, NOW)).toBeNull();
    await expect(db.as(stranger, (tx) => tx.query(`select log_contact_view($1)`, [dana.id]))).rejects.toThrow("no such customer");
    await expect(db.as(agent, (tx) => tx.query(`select log_contact_view($1)`, [dana.id]))).rejects.toThrow("permission denied");
    expect((await views()).length).toBe(before);
  });
});

describe("cancelling a visit", () => {
  test("a text the provider refused still counts as waiting: the owner can send it with one tap", async () => {
    await db.admin.query(`update drafts set status = 'approved' where customer_id = $1 and status = 'pending'`, [dana.id]);
    expect((await customerPage(db, key, owner, dana.id, NOW))!.waitingText).toBe(true);
    await db.admin.query(`update drafts set status = 'pending' where customer_id = $1 and status = 'approved'`, [dana.id]);
  });

  test("a text that may be on its way still counts as waiting, so the owner is told to check it", async () => {
    const waiting = async () => (await customerPage(db, key, owner, dana.id, NOW))!.waitingText;
    const was = await db.admin.query<{ id: string; status: string }>(`select id, status from drafts where customer_id = $1`, [dana.id]);
    await db.admin.query(`update drafts set status = 'sending', sending_since = now(), send_id = gen_random_uuid() where customer_id = $1`, [dana.id]);
    expect(await waiting()).toBe(true);
    await db.admin.query(`update drafts set status = 'rejected', sending_since = null, send_id = null where customer_id = $1`, [dana.id]);
    expect(await waiting()).toBe(false);
    for (const d of was) await db.admin.query(`update drafts set status = $2 where id = $1`, [d.id, d.status]);
  });

  const visit = async () => (await customerPage(db, key, owner, dana.id, NOW))!.visits.find((v) => v.upcoming);

  test("only the owner can, only in their own business, and only before it starts", async () => {
    const v = (await visit())!;
    expect(await cancelVisit(db, team, v, NOW)).toEqual({ ok: false, reason: "only the owner can cancel a visit" });
    expect((await cancelVisit(db, stranger, v, NOW)).ok).toBe(false);
    expect((await cancelVisit(db, owner, v, new Date("2027-06-01T00:00:00Z"))).ok).toBe(false);
    expect((await visit())?.id).toBe(v.id);
  });

  test("opens the time again and takes the job out of the pipeline, once", async () => {
    const v = (await visit())!;
    expect(await cancelVisit(db, owner, v, NOW)).toEqual({ ok: true, customerId: dana.id });
    expect(await db.admin.query(`select status, job_id from slots where id = $1`, [v.id])).toEqual([{ status: "open", job_id: null }]);
    const c = (await customerPage(db, key, owner, dana.id, NOW))!;
    expect(c.visits.some((x) => x.id === v.id)).toBe(false);
    expect(c.jobs.find((j) => j.title === v.job)?.status).toBe("lost");
    expect(await cancelVisit(db, owner, v, NOW)).toEqual({ ok: false, reason: "that visit already started, or was already cancelled" });
  });

  const booked = async (n: number, jobId: string) => {
    const open = await db.admin.query<{ id: string; starts_at: Date }>(`select id, starts_at from slots where status = 'open' order by starts_at`);
    const { id } = open.filter((s) => new Date(s.starts_at) > NOW)[n];
    await db.admin.query(`update slots set status = 'booked', job_id = $1 where id = $2`, [jobId, id]);
    return { id, jobId };
  };
  const newJob = async (customerId: string, status: string) =>
    (await db.admin.query<{ id: string }>(`insert into jobs (business_id, customer_id, title, status) values ($1, $2, 'Follow-up', $3) returning id`, [BRIGHTWATER, customerId, status]))[0].id;
  const jobStatus = async (id: string) => (await db.admin.query<{ status: string }>(`select status from jobs where id = $1`, [id]))[0].status;

  test("a button on an old page never cancels the next customer's visit", async () => {
    const old = await booked(0, await newJob(dana.id, "scheduled"));
    expect((await cancelVisit(db, owner, old, NOW)).ok).toBe(true);
    const marcus = SEED.customers.find((c) => c.name === "Marcus Bell")!;
    const theirs = await newJob(marcus.id, "scheduled");
    await db.admin.query(`update slots set status = 'booked', job_id = $1 where id = $2`, [theirs, old.id]);
    expect(await cancelVisit(db, owner, old, NOW)).toEqual({ ok: false, reason: "that visit already started, or was already cancelled" });
    expect(await jobStatus(theirs)).toBe("scheduled");
    expect(await db.admin.query(`select status, job_id from slots where id = $1`, [old.id])).toEqual([{ status: "booked", job_id: theirs }]);
  });

  test("a job that is done or paid keeps its status, and so does one with another visit booked", async () => {
    for (const status of ["done", "paid"]) {
      const v = await booked(0, await newJob(dana.id, status));
      expect((await cancelVisit(db, owner, v, NOW)).ok).toBe(true);
      expect(await jobStatus(v.jobId)).toBe(status);
    }
    const job = await newJob(dana.id, "scheduled");
    const [first, second] = [await booked(0, job), await booked(1, job)];
    expect((await cancelVisit(db, owner, first, NOW)).ok).toBe(true);
    expect(await jobStatus(job)).toBe("scheduled");
    expect((await cancelVisit(db, owner, second, NOW)).ok).toBe(true);
    expect(await jobStatus(job)).toBe("lost");
  });
});
