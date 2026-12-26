// One customer, for the people who do the work: how to reach them, where to go and what is booked. This is
// the only screen that opens the stored contact details, and every time it does, the audit log says who looked.
import type { Actor, Db } from "@/db";
import { decryptField } from "@/db/crypto";
import { slotLabel } from "@/agent/tools";

export type Visit = { id: string; jobId: string; when: string; job: string; upcoming: boolean };
export type CustomerPage = {
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  visits: Visit[];
  jobs: { title: string; status: string; urgent: boolean }[];
  waitingText: boolean;
};

export async function customerPage(db: Db, key: Buffer, actor: Actor, id: string, now: Date): Promise<CustomerPage | null> {
  return db.as(actor, async (tx) => {
    const [c] = await tx.query<{ name: string; phone_enc: string | null; email_enc: string | null; address_enc: string | null }>(
      `select name, phone_enc, email_enc, address_enc from customers where id = $1`,
      [id],
    );
    if (!c) return null;
    const [biz] = await tx.query<{ timezone: string }>(`select timezone from businesses`);
    const visits = await tx.query<{ id: string; jobId: string; starts_at: Date; ends_at: Date; job: string }>(
      `select s.id, j.id as "jobId", s.starts_at, s.ends_at, j.title as job from slots s join jobs j on j.id = s.job_id
       where j.customer_id = $1 and s.status = 'booked' order by s.starts_at desc limit 20`,
      [id],
    );
    const jobs = await tx.query<{ title: string; status: string; urgent: boolean }>(`select title, status, urgent from jobs where customer_id = $1 order by created_at desc limit 20`, [id]);
    const [{ n }] = await tx.query<{ n: string }>(`select count(*) n from drafts where customer_id = $1 and kind = 'text' and status in ('pending', 'approved', 'sending')`, [id]);
    // Logged before anything is decrypted: if the log cannot be written, nothing is shown. It comes after the
    // other reads because writing to the log makes every other write wait until this transaction ends.
    await tx.query(`select log_contact_view($1)`, [id]);
    const open = (v: string | null) => (v ? decryptField(v, key) : null);
    return {
      name: c.name,
      phone: open(c.phone_enc),
      email: open(c.email_enc),
      address: open(c.address_enc),
      visits: visits.map((v) => ({ id: v.id, jobId: v.jobId, when: slotLabel(new Date(v.starts_at), new Date(v.ends_at), biz.timezone), job: v.job, upcoming: new Date(v.starts_at) > now })),
      jobs,
      waitingText: Number(n) > 0,
    };
  });
}

/** Cancels a visit that has not started: the time opens up again, and a scheduled job with no other visit
 *  leaves the pipeline. The customer is not told by this. That takes a text, which the owner approves like any
 *  other. A cancelled time can be booked by someone else, so the visit is named by its time and its job: a
 *  button on an old page never cancels the next customer's visit. */
export async function cancelVisit(db: Db, actor: Actor, visit: { id: string; jobId: string }, now: Date): Promise<{ ok: true; customerId: string } | { ok: false; reason: string }> {
  if (actor.role !== "owner") return { ok: false, reason: "only the owner can cancel a visit" };
  return db.as(actor, async (tx) => {
    const [v] = await tx.query<{ starts_at: Date; customer_id: string }>(
      `select s.starts_at, j.customer_id from slots s join jobs j on j.id = s.job_id where s.id = $1 and s.job_id = $2 and s.status = 'booked' for update of s`,
      [visit.id, visit.jobId],
    );
    if (!v || new Date(v.starts_at) <= now) return { ok: false as const, reason: "that visit already started, or was already cancelled" };
    await tx.query(`update slots set status = 'open', job_id = null where id = $1`, [visit.id]);
    await tx.query(`update jobs set status = 'lost' where id = $1 and status = 'scheduled' and not exists (select 1 from slots where job_id = $1 and status = 'booked')`, [visit.jobId]);
    return { ok: true as const, customerId: v.customer_id };
  });
}
