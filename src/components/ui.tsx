import Link from "next/link";
import type { ReactNode } from "react";
import { decideAction, decideRuleAction } from "@/app/actions";

export function Card({ title, children, tone }: { title?: string; children: ReactNode; tone?: "wait" }) {
  return (
    <section className={`rounded-2xl border p-4 ${tone === "wait" ? "border-amber-200/30 bg-amber-200/[0.04]" : "border-white/10 bg-white/[0.02]"}`}>
      {title && <h2 className="mb-3 font-mono text-[11px] tracking-[0.14em] text-[var(--muted)] uppercase">{title}</h2>}
      {children}
    </section>
  );
}

export function Tag({ children, tone = "teal" }: { children: ReactNode; tone?: "teal" | "amber" | "red" | "grey" }) {
  const c = { teal: "bg-[var(--teal)]/15 text-[var(--teal)]", amber: "bg-amber-200/15 text-amber-200", red: "bg-red-400/15 text-red-300", grey: "bg-white/10 text-[var(--muted)]" }[tone];
  return <span className={`rounded-md px-2 py-0.5 text-[12px] font-semibold ${c}`}>{children}</span>;
}

/** A draft waiting for the owner. The owner can edit, send or reject; a team member sees who it waits on. */
export function DraftCard({ draft, canApprove, back }: { draft: { id: string; body: string; customer: string | null; kind?: string; status?: "pending" | "approved" | "sending"; stuck?: boolean; ask?: string | null; flags?: string[] }; canApprove: boolean; back: string }) {
  const flags = draft.flags ?? [];
  const briefing = draft.kind === "briefing";
  // Approved but not sent: the provider refused it. The owner can retry it as approved, without edits.
  const failed = draft.status === "approved";
  return (
    <form action={decideAction} className="rounded-xl border border-amber-200/25 bg-amber-200/[0.05] p-3">
      <p className="font-mono text-[10.5px] tracking-[0.12em] text-amber-200 uppercase">{briefing ? "Morning briefing · to the team" : `Draft by Mike${draft.customer ? ` · to ${draft.customer}` : ""}`}</p>
      <input type="hidden" name="id" value={draft.id} />
      <input type="hidden" name="original" value={draft.body} />
      <input type="hidden" name="back" value={back} />
      {draft.ask && <p className="mt-2 text-[13px] text-[var(--muted)]">You asked: “{draft.ask}”</p>}
      {draft.status === "sending" ? (
        <>
          <p className="mt-2 text-[15px] leading-[1.45]">{draft.body}</p>
          <p className="mt-2 text-[13px] text-amber-200">{draft.stuck ? "We never heard back, so this may have gone out already. Check, then say which." : "Sending now."}</p>
          {canApprove && draft.stuck && (
            <div className="mt-2 flex gap-2">
              <button name="action" value="went_out" className="flex-1 rounded-lg bg-[var(--teal)] py-2 text-[14px] font-semibold text-black">It went out</button>
              <button name="action" value="not_out" className="flex-1 rounded-lg border border-white/15 py-2 text-[14px] text-[var(--muted)]">It didn&apos;t</button>
            </div>
          )}
        </>
      ) : canApprove && failed ? (
        <>
          <p className="mt-2 text-[15px] leading-[1.45]">{draft.body}</p>
          <p className="mt-2 text-[13px] text-amber-200">Approved, but the send failed.</p>
          <button name="action" value="approve" className="mt-2 w-full rounded-lg bg-[var(--teal)] py-2 text-[14px] font-semibold text-black">Retry send</button>
        </>
      ) : canApprove ? (
        <>
          <textarea name="body" defaultValue={draft.body} rows={briefing ? 7 : 3} maxLength={briefing ? 2000 : 320} aria-label="Message" className="mt-2 w-full resize-none rounded-lg bg-black/30 p-2 text-[15px] leading-[1.45] outline-none focus:ring-1 focus:ring-[var(--teal)]" />
          {flags.length > 0 && (
            <div className="mt-2 rounded-lg bg-amber-200/10 p-2 text-[14px] text-amber-100">
              <p className="font-semibold">Are you sure? Mike checked the thread and his sources and noticed:</p>
              <ul className="mt-1 list-disc pl-5">{flags.map((f) => <li key={f}>{f}</li>)}</ul>
              <label className="mt-2 flex items-center gap-2"><input type="checkbox" name="confirm" value="yes" /> Send anyway</label>
            </div>
          )}
          <div className="mt-2 flex gap-2">
            <button name="action" value="approve" className="flex-1 rounded-lg bg-[var(--teal)] py-2 text-[14px] font-semibold text-black">Send</button>
            <button name="action" value="reject" className="rounded-lg border border-white/15 px-4 py-2 text-[14px] text-[var(--muted)]">Reject</button>
          </div>
        </>
      ) : (
        <>
          <p className="mt-2 text-[15px] leading-[1.45]">{draft.body}</p>
          <p className="mt-2 text-[13px] text-amber-200">Waiting on the owner&apos;s OK</p>
        </>
      )}
    </form>
  );
}

/** A standing rule Mike heard the owner state. Nothing changes until the owner confirms it. */
export function RuleCard({ rule, canApprove }: { rule: { id: string; topic: string; decision: string; heard: string | null; replaces?: string | null; refused?: string | null }; canApprove: boolean }) {
  return (
    <form action={decideRuleAction} className="rounded-xl border border-amber-200/25 bg-amber-200/[0.05] p-3">
      <p className="font-mono text-[10.5px] tracking-[0.12em] text-amber-200 uppercase">Save as a team rule? · {rule.topic}</p>
      <input type="hidden" name="id" value={rule.id} />
      {rule.heard && <p className="mt-2 text-[13px] text-[var(--muted)]">You said: “{rule.heard}”</p>}
      <p className="mt-2 text-[15px] leading-[1.45]">{rule.decision}</p>
      {rule.replaces && <p className="mt-1 text-[13px] text-[var(--muted)]">Replaces: “{rule.replaces}”</p>}
      {rule.refused && <p className="mt-2 rounded-lg bg-red-400/10 px-2 py-1.5 text-[13px] text-red-300">Can&apos;t save: this rule {rule.refused}. The rule in force stays.</p>}
      {canApprove ? (
        <div className="mt-2 flex gap-2">
          {!rule.refused && <button name="action" value="approve" className="flex-1 rounded-lg bg-[var(--teal)] py-2 text-[14px] font-semibold text-black">Save rule</button>}
          <button name="action" value="reject" className="rounded-lg border border-white/15 px-4 py-2 text-[14px] text-[var(--muted)]">Reject</button>
        </div>
      ) : (
        <p className="mt-2 text-[13px] text-amber-200">Waiting on the owner&apos;s OK</p>
      )}
    </form>
  );
}

/** Mike's answer when he thinks no text is needed. */
export function MikeNote({ note }: { note?: string }) {
  return note ? <p role="status" className="rounded-lg bg-white/[0.06] px-3 py-2 text-[14px]">No text drafted. Mike: {note}</p> : null;
}

export function ErrorNote({ error }: { error?: string }) {
  return error ? <p role="alert" className="rounded-lg bg-red-400/10 px-3 py-2 text-[14px] text-red-300">Not sent: {error}</p> : null;
}

/** A customer's name, linked to their page. Never preloaded: opening that page is logged as a look at their
 *  contact details, so it must happen only when someone taps. */
export function CustomerLink({ id, name, className = "" }: { id: string; name: string; className?: string }) {
  return <Link href={`/customers/${id}`} prefetch={false} className={`underline decoration-white/25 underline-offset-4 ${className}`}>{name}</Link>;
}
