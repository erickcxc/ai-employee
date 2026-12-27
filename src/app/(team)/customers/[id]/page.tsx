import Link from "next/link";
import { notFound } from "next/navigation";
import { cancelVisitAction } from "@/app/actions";
import { Card, Tag } from "@/components/ui";
import { context } from "@/server/context";
import { requireActor } from "@/server/session";
import { customerPage } from "@/team/customer";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, string> = { lead: "Lead", scheduled: "Scheduled", done: "Done", paid: "Paid", lost: "Cancelled or lost" };
const phoneLabel = (p: string) => (/^\+1\d{10}$/.test(p) ? `(${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8)}` : p);

export default async function Customer({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; cancelled?: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const actor = await requireActor();
  const { deps } = await context();
  const c = await customerPage(deps.db, deps.key, actor, id, deps.now());
  if (!c) notFound();
  const { error, cancelled } = await searchParams;
  const row = "flex justify-between gap-4 text-[15px]";
  return (
    <main className="grid gap-4">
      <h1 className="text-[28px] font-semibold">{c.name}</h1>
      {error && <p role="alert" className="rounded-lg bg-red-400/10 px-3 py-2 text-[14px] text-red-300">Not cancelled: {error}</p>}
      {cancelled && (
        <p role="status" className="rounded-lg bg-white/[0.06] px-3 py-2 text-[14px]">
          Visit cancelled. Cancelling does not text {c.name}.{" "}
          <Link href={`/texts/${id}`} className="text-[var(--teal)]">{c.waitingText ? "A text to them is still waiting. Check it first" : "Text them"}</Link>
        </p>
      )}
      <Card title="Contact">
        <dl className="grid gap-2.5">
          <div className={row}><dt className="text-[var(--muted)]">Phone</dt><dd>{c.phone ? <a href={`tel:${c.phone}`} className="text-[var(--teal)]">{phoneLabel(c.phone)}</a> : "None on file"}</dd></div>
          <div className={row}><dt className="text-[var(--muted)]">Address</dt><dd className="text-right">{c.address ?? "None on file"}</dd></div>
          {c.email && <div className={row}><dt className="text-[var(--muted)]">Email</dt><dd>{c.email}</dd></div>}
        </dl>
        <Link href={`/texts/${id}`} className="mt-3 block text-[14px] text-[var(--teal)]">Texts with {c.name}</Link>
      </Card>
      <Card title="Visits">
        {c.visits.length ? (
          <ul className="grid gap-3">
            {c.visits.map((v) => (
              <li key={v.id} className="text-[15px]">
                <span className="font-semibold">{v.when}</span>
                <span className="block text-[14px] text-[var(--muted)]">{v.job}</span>
                {v.upcoming && actor.role === "owner" && (
                  <details className="mt-1.5 text-[14px]">
                    <summary className="cursor-pointer text-[var(--muted)]">Cancel this visit</summary>
                    <form action={cancelVisitAction} className="mt-2">
                      <input type="hidden" name="visitId" value={v.id} />
                      <input type="hidden" name="jobId" value={v.jobId} />
                      <input type="hidden" name="customerId" value={id} />
                      <button className="rounded-lg border border-red-300/40 px-4 py-2 text-red-300">Yes, cancel it</button>
                    </form>
                  </details>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[15px] text-[var(--muted)]">No visits booked.</p>
        )}
      </Card>
      <Card title="Jobs">
        <ul className="grid gap-2.5">
          {c.jobs.map((j, i) => (
            <li key={i} className="flex items-start justify-between gap-3 text-[15px]">
              <span>{j.title}<span className="block text-[13px] text-[var(--muted)]">{STATUS[j.status] ?? j.status}</span></span>
              {j.urgent && <Tag tone="red">Urgent</Tag>}
            </li>
          ))}
        </ul>
        {!c.jobs.length && <p className="text-[15px] text-[var(--muted)]">No jobs yet.</p>}
      </Card>
    </main>
  );
}
