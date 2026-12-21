# Data inventory and data flow

What the AI employee collects, where it lives, who can read it and how long it is kept. SOC 2 C1.1
and C1.2. `src/compliance/docs.test.ts` fails if a table in `db/migrations/` is missing from this
page, or if a retention period here stops matching `src/compliance/retention.ts`.

## Data flow

```mermaid
flowchart LR
  caller([Caller's browser]) -- "audio (WebRTC, encrypted)" --> voice[Voice model provider]
  caller -- "offer, tool calls, transcript (HTTPS + per-call token)" --> app[App server]
  app -- "starts the session (key stays on the server)" --> voice
  app -- "text to write, review, grade and search" --> llm[Text model and search providers]
  app <--> db[(Postgres: row-level security, contact fields encrypted)]
  app -- "approved texts only" --> sms[SMS provider] --> customer([Customer's phone])
  app -- "sign-in links, approved briefings" --> mail[Email provider] --> team([Owner and team])
  team -- "sign in, approve, edit, delete (HTTPS + session cookie)" --> app
  mailbox([Owner's mailbox]) -- "signed notice, then the new email (read only)" --> app
```

What crosses each line:
- **Caller to voice provider:** the caller's voice, live. What Mike's tools return goes into the same session. This app never records or stores audio.
- **Caller to app:** the tool calls Mike makes (opening times, a booking, the call record) and, when the call ends, the text transcript.
- **App to text model and search:** text for writing, reviewing, grading, sorting email and searching. `docs/compliance/subprocessors.md` lists what each provider receives and which requests carry a do-not-store flag.
- **Mailbox to app:** when the owner connects Gmail, each new email in the inbox or spam folder. The app asks for read access only and never changes the mailbox. Attachments are counted, not downloaded.
- **App to SMS and email:** only what the owner approved, plus sign-in links.

## Data at rest

Sensitivity: **Restricted** (contact details, conversation content), **Confidential** (business
records), **Internal** (operational).

| Table | What it holds | Sensitivity | Protection | Who can read | Kept for |
|---|---|---|---|---|---|
| `businesses` | Name and time zone | Internal | Row-level security | Everyone in that business | Life of the account |
| `people` | Owner and team: name, role, email | Restricted (email) | Email encrypted (AES-256-GCM); a keyed hash for sign-in lookups | Owner, team and agent (email only as ciphertext); sign-in role (id, role, hash) | Until removed by the owner |
| `customers` | Name, phone, email, address | Restricted | Phone, email and address encrypted; keyed phone and email hashes for matching | Owner, team (contact fields only as ciphertext; views show names), agent (to match a caller) | Until the owner deletes the customer |
| `jobs` | What the work is, status, urgency, notes | Confidential | Row-level security | Owner, team, agent | Until the customer is deleted |
| `slots` | The calendar: open, held, booked times | Internal | Row-level security | Owner, team, agent | Until removed by the owner |
| `calls` | Outcome, summary, urgency, grade, transcript | Restricted (transcript) | Row-level security; transcript cleared on schedule | Owner, team, agent (writes the call), system role (clears transcripts) | Transcript: 90 days. Call record: until the customer is deleted |
| `messages` | Texts sent and received | Restricted | Row-level security | Owner, team | Until the customer is deleted |
| `drafts` | Texts and briefings waiting for approval, with their review | Confidential | Row-level security; agent can only insert pending | Owner (decides), team (reads) | Until the customer is deleted |
| `inboxes` | The connected mailbox: its address, the token that lets Mike read it, how far he has read | Restricted (token) | Address and token encrypted (AES-256-GCM); read access only | Owner, agent (as ciphertext) | Until the owner disconnects it |
| `emails` | Incoming email: sender, subject, the first 8,000 characters, and how Mike sorted it | Restricted | Sender, subject and body encrypted; keyed sender hash; the team role has no access | Owner, agent, system role (dates only, to delete) | 30 days when it belongs to no customer. A customer's email: until the customer is deleted |
| `files` | File names and storage keys for job photos and documents | Confidential | Row-level security | Owner, team | Until the customer is deleted |
| `knowledge_docs` | The business's own documents (policies, warranty, service area) and the owner's confirmed rules, one row each, with a content hash | Internal | Row-level security; written by ingest (admin) or by the owner confirming a rule | Owner, team, agent | Until the document is removed from disk (then expired) |
| `knowledge_chunks` | One section of a document, its full-text vectors and an embedding. Any dollar amount (digits or words) tags the chunk no_quote, and such a chunk is never returned to the agent | Internal | Row-level security; documents stating a service price are rejected at ingest | Owner, team, agent | Until its document changes or expires |
| `policy_decisions` | Standing rules the owner stated: proposed by Mike, confirmed or rejected by the owner, each replacing the last on its topic | Confidential | Row-level security; agent can only insert proposed; only the owner confirms | Owner, team, agent | Life of the account |
| `retrieval_log` | Every knowledge search: the question (encrypted), the customer it came from if any, the chunks returned, scores, whether Mike abstained | Restricted (question) | Question encrypted (AES-256-GCM); agent inserts only; nobody updates; the owner can delete only rows tied to a customer, which customer deletion does | Owner | 90 days, or until the customer is deleted. A search is tied to a customer when it came from their text or from a call already matched to them; a search from a call with no known customer yet is removed by the 90-day retention only |
| `login_tokens` | Hash of each one-time sign-in link | Restricted | Only the hash is stored; sign-in role only | Sign-in role | 1 day after it expires |
| `sessions` | Who is signed in, until when | Internal | Server-side; revocable; sign-in role and owner only | Owner, sign-in role | 30 days after it ends |
| `audit_log` | Who did what, when, to which row (never message content) | Confidential | Append-only, hash-chained, owner-read-only | Owner | Not pruned by the app. Set by the company's retention policy (at least one year recommended) |
| `schema_migrations` | Which migrations ran | Internal | Admin only | Admin | Life of the database |

## Not stored

- Call audio. It goes between the caller and the voice provider and is never written here.
- Model keys, SMS and email keys. They live in the host's secret store and are read from the environment (`.env.example` lists the names).
- Plain sign-in links. Only their hash.
- Email attachments, and any email the owner had before connecting.
- Payment details. Nothing in this app takes payment.

## Deleting a customer

The owner can delete a customer from the team app. That removes the customer, their jobs, calls,
messages, email, drafts, file records, the knowledge searches their messages started and every briefing that names them, and frees their calendar slots,
in one transaction. The audit log
keeps a row for each deletion with the actor and the time, not the content
(`src/jobs/index.ts`, tested in `src/jobs/jobs.test.ts` "the owner can delete a customer everywhere; the audit log keeps that it happened, not what was said").
