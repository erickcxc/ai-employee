// What Today shows of the inbox, for the owner only: the database gives the team role nothing here.
// Senders and subjects are decrypted for this one screen. The email itself is read in the owner's mailbox.
import type { Actor, Db } from "@/db";
import { decryptField } from "@/db/crypto";
import type { Inbox } from "@/providers";
import { kindLabel, type Outcome } from "./triage";

export type EmailRow = { id: string; from: string; address: string; subject: string; label: string; outcome: Outcome | null; urgent: boolean; notes: string[]; link: string | null };
export type InboxView = { canConnect: boolean; connected: string | null; failingSince: Date | null; urgent: EmailRow[]; needsYou: EmailRow[]; toAnswer: EmailRow[]; unsorted: EmailRow[]; waiting: number; quiet: EmailRow[]; more: number };

const SHOWN = 20;
const COLUMNS = "id, external_id, received_at, from_enc, subject_enc, kind, outcome, urgent, sender_verified, in_spam, truncated, attachments";
type Row = { id: string; external_id: string; received_at: Date; from_enc: string; subject_enc: string; kind: string | null; outcome: Outcome | null; urgent: boolean; sender_verified: boolean; in_spam: boolean; truncated: boolean; attachments: number };

export async function inboxView(db: Db, actor: Actor, key: Buffer, inbox: Inbox): Promise<InboxView | null> {
  if (actor.role !== "owner") return null;
  return db.as(actor, async (tx) => {
    const [b] = await tx.query<{ address_enc: string; failing_since: Date | null; connected_at: Date }>(`select address_enc, failing_since, connected_at from inboxes`);
    const connected = b ? decryptField(b.address_enc, key) : null;
    const show = (r: Row): EmailRow => {
      const from = JSON.parse(decryptField(r.from_enc, key)) as { name: string; address: string };
      return {
        id: r.id,
        from: from.name || from.address || "Unknown sender",
        address: from.address,
        subject: decryptField(r.subject_enc, key) || "(no subject)",
        label: r.kind ? kindLabel(r.kind) : "Not sorted yet",
        outcome: r.outcome,
        urgent: r.urgent,
        notes: [
          ...(r.sender_verified ? [] : ["Sender not verified"]),
          ...(r.in_spam ? ["From your spam folder"] : []),
          ...(r.truncated ? ["Long email, Mike read the first part"] : []),
          ...(r.attachments ? [`${r.attachments} ${r.attachments === 1 ? "attachment" : "attachments"}, not opened`] : []),
        ],
        // Older email came from another mailbox (or the sample), so this one has no such email to open.
        link: connected && b && new Date(r.received_at) >= new Date(b.connected_at) ? inbox.link(connected, r.external_id) : null,
      };
    };
    const list = async (outcomes: Outcome[], urgent = false) => (await
      tx.query<Row>(
        `select ${COLUMNS} from emails where handled_at is null and outcome = any($1::text[]) and urgent = $2 order by received_at desc limit ${SHOWN}`,
        [outcomes, urgent],
      )).map(show);
    // Not sorted yet, because it just came in or the model is down. The owner can still see who wrote.
    const unsorted = (await tx.query<Row>(`select ${COLUMNS} from emails where outcome is null order by received_at desc limit ${SHOWN}`)).map(show);
    const [n] = await tx.query<{ waiting: string; open: string }>(`select count(*) filter (where outcome is null) waiting, count(*) filter (where outcome is not null and handled_at is null) open from emails`);
    // Water on the floor comes before a bill, whoever has to answer it.
    const urgent = await list(["reply", "needs_you"], true);
    const [needsYou, toAnswer, quiet] = [await list(["needs_you"]), await list(["reply"]), await list(["no_reply", "spam"])];
    return {
      canConnect: inbox.kind !== "off",
      connected,
      failingSince: b?.failing_since ? new Date(b.failing_since) : null,
      urgent, needsYou, toAnswer, unsorted, quiet,
      waiting: Number(n.waiting),
      more: Number(n.open) - urgent.length - needsYou.length - toAnswer.length - quiet.length,
    };
  });
}

/** The owner is done with an email. It leaves the list; the mailbox is not touched. */
export async function markHandled(db: Db, actor: Actor, id: string, now: Date): Promise<boolean> {
  if (actor.role !== "owner") return false;
  return (await db.as(actor, (tx) => tx.query(`update emails set handled_at = $2 where id = $1 and outcome is not null and handled_at is null returning id`, [id, now]))).length > 0;
}
