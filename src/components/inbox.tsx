import { disconnectInboxAction, handledAction } from "@/app/actions";
import type { EmailRow, InboxView } from "@/inbox/view";
import { Card, Tag } from "./ui";

function Email({ e }: { e: EmailRow }) {
  return (
    <li className="border-t border-white/10 pt-3 first:border-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={e.urgent ? "red" : e.outcome === "needs_you" ? "amber" : e.outcome === "reply" ? "teal" : "grey"}>{e.label}</Tag>
      </div>
      <p className="mt-1.5 text-[15px] font-semibold break-words">{e.subject}</p>
      <p className="text-[14px] break-words text-[var(--muted)]">{e.from}{e.address && e.address !== e.from ? ` (${e.address})` : ""}</p>
      {e.notes.length > 0 && <p className="mt-1 text-[13.5px] text-amber-200">{e.notes.join(". ")}</p>}
      <div className="mt-1.5 flex items-center gap-4 text-[14px]">
        {e.link && <a href={e.link} target="_blank" rel="noreferrer" className="py-1.5 text-[var(--teal)] underline-offset-4 hover:underline">Open in Gmail</a>}
        {e.outcome && (
          <form action={handledAction}>
            <input type="hidden" name="id" value={e.id} />
            <button aria-label={`Done: ${e.subject}`} className="py-1.5 text-[var(--muted)] underline-offset-4 hover:underline">Done</button>
          </form>
        )}
      </div>
    </li>
  );
}

function Group({ title, rows }: { title: string; rows: EmailRow[] }) {
  return rows.length ? (
    <div>
      <h3 className="mb-2 text-[14px] font-semibold">{title}</h3>
      <ul className="grid gap-3">{rows.map((e) => <Email key={e.id} e={e} />)}</ul>
    </div>
  ) : null;
}

/** The owner's email, sorted by Mike. Opening one happens in their own mailbox; "Done" only clears it here. */
export function InboxCard({ view, note }: { view: InboxView; note?: string }) {
  const empty = !view.urgent.length && !view.needsYou.length && !view.toAnswer.length && !view.quiet.length;
  return (
    <Card title="Email" tone={view.urgent.length || view.needsYou.length || view.failingSince ? "wait" : undefined}>
      <div className="grid gap-4">
        {note && <p role="status" className="rounded-lg bg-white/[0.06] px-3 py-2 text-[14px]">{note}</p>}
        {view.failingSince && (
          <p role="alert" className="rounded-lg bg-red-400/10 px-3 py-2 text-[14px] text-red-300">
            Mike could not read the mailbox the last time he tried. If this stays, connect it again.
          </p>
        )}
        <Group title="Urgent" rows={view.urgent} />
        <Group title="Needs you" rows={view.needsYou} />
        <Group title="Customers to answer" rows={view.toAnswer} />
        <Group title="Not sorted yet" rows={view.unsorted} />
        {view.waiting > view.unsorted.length && <p className="text-[14px] text-[var(--muted)]">{view.waiting - view.unsorted.length} more not sorted yet.</p>}
        {view.quiet.length > 0 && (
          <details>
            <summary className="cursor-pointer py-1 text-[14px] text-[var(--muted)]">Nothing to do: {view.quiet.length}</summary>
            <ul className="mt-3 grid gap-3">{view.quiet.map((e) => <Email key={e.id} e={e} />)}</ul>
          </details>
        )}
        {view.more > 0 && <p className="text-[14px] text-[var(--muted)]">{view.more} more not shown.</p>}
        {empty && view.connected && !view.waiting && <p className="text-[15px] text-[var(--muted)]">Nothing new. Mike sorts each email as it arrives.</p>}
        {!view.canConnect && !view.connected && <p className="text-[14px] text-[var(--muted)]">Gmail is not set up on this server yet.</p>}
        {view.canConnect && (!view.connected || view.failingSince) && (
          <form action="/api/inbox/connect" method="post">
            <button className="w-full rounded-lg bg-[var(--teal)] py-2 text-[14px] font-semibold text-black">{view.connected ? "Connect again" : "Connect Gmail"}</button>
            <p className="mt-2 text-[13.5px] text-[var(--muted)]">Mike asks to read your email, nothing else. He cannot send, move or delete it.</p>
          </form>
        )}
        {view.connected && (
          <form action={disconnectInboxAction} className="flex flex-wrap items-center justify-between gap-2 text-[13.5px] text-[var(--muted)]">
            <span className="break-all">{view.connected}</span>
            <button className="py-1.5 underline-offset-4 hover:underline">Disconnect</button>
          </form>
        )}
      </div>
    </Card>
  );
}
