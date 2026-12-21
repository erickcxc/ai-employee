# ai-employee

[![ci](https://github.com/erickcxc/ai-employee/actions/workflows/ci.yml/badge.svg)](https://github.com/erickcxc/ai-employee/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/hero-phone-dark.svg">
  <source media="(max-width: 600px)" srcset="docs/assets/hero-phone-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-banner-dark.svg">
  <img alt="Animated: customers call the sample plumbing business. Mike checks openings, books the visit or searches the knowledge docs, and drafts a follow-up text. Mike declines sales calls and drafts nothing for them. Each draft is checked by code rules and a review model, the fact check flags anything unsupported, then it waits for the owner's Send before it reaches the customer." src="docs/assets/hero-banner-light.svg" width="100%">
</picture>

An open-source AI employee. Mike answers the phone, books the visit, writes the follow-up text and
the morning briefing, and nothing reaches a customer until the owner taps approve.

This is an open-source version of the AI employee we run in production for owner-operated service
businesses, rebuilt on a synthetic sample business, **Brightwater Plumbing**, so anyone can read it,
run it and build on it. Its technical controls are mapped to the SOC 2 criteria and proven by tests;
the people and process side of an audit stays with the company that runs it.

## Quick start

Needs [Bun](https://bun.sh). Runs locally with no keys: the database is in-process and every outside
service is faked.

```sh
bun install
cp .env.example .env.local
# set SESSION_SECRET in .env.local, for example: openssl rand -base64 32
bun run db:seed
bun dev
```

Open http://localhost:3000, choose **Team app sign in** and enter `sam@brightwater.example` (the
owner). In local mode the sign-in link opens straight away instead of being emailed. You will find
Mike's reply to Dana Cole waiting for approval, and a morning of email already sorted.

To talk to Mike out loud, add your own `FIELD_KEY` to `.env.local` (32 random bytes, base64:
`openssl rand -base64 32`) and run `rm -rf .data && bun run db:seed`, so the sample contacts are
encrypted with your key. Then set `PROVIDERS=live` and `OPENAI_API_KEY`. To have Claude do the
reading and writing, also set `TEXT_MODEL_PROVIDER=claude` and `ANTHROPIC_API_KEY`; the voice and the knowledge search stay with OpenAI. Texts stay fake
unless `SMS_LIVE=1`, so nothing reaches a real phone by accident.

## What it does

- **Answers calls in the browser.** A voice agent with four tools in real code: check openings, search the business's knowledge, book a visit, finish the call. The voice model never touches the database directly.
- **Answers from a source, or not at all.** Policy questions are answered only from cited passages of the business's own documents and the owner's confirmed rules. No hit means Mike takes a message. A number or link in a text that is not in its sources flags it for the owner to confirm (small counts and pipe sizes are exempt).
- **Writes, then waits.** After a call, Mike drafts the follow-up text. Code rules check it first (no prices, promises, pressure or links), then a review model, then it waits for the owner.
- **Runs the day.** A team app for phones: Today, Texts, Calls and one-tap approvals. A daily briefing for the team, approved by the owner before it is sent.
- **Reads the thread before it writes.** The owner tells Mike what to text a customer. Mike reads the conversation first: if the text is not needed, he says so instead of writing it. If the owner's note reads as unfinished ("tell her Thursday, actually wait") or the draft repeats, contradicts or adds to the thread, the owner gets an "are you sure?" before it can go out.
- **Watches the inbox.** Connect a Gmail mailbox and each new email wakes Mike, spam folder included. He sorts it: a customer to answer, something for the owner, nothing to do, or spam. He can read the mailbox and nothing else: he does not answer, move or delete email.
- **Grades itself.** Every call that ends with a transcript is graded on whether the details are complete, the urgency is right and the rules were followed. A grader failure shows as needing a look, never as passed.

## How it fits together

```mermaid
flowchart LR
  caller([Caller]) <-- voice --> model[Voice model]
  model -- "tool calls" --> tools[Mike's tools]
  tools --> db[(Postgres)]
  db --> jobs[Follow-up, grading, briefing]
  jobs --> review[Rules, then review model]
  review --> queue[Owner's approval queue]
  queue -- "tap approve" --> out([Text or email sent])
```

- `src/agent/`: Mike's instructions, tools, call tokens and limits
- `src/review/`: the rules, the fact check, the review model and the approval queue
- `src/knowledge/` and `knowledge/brightwater/`: ingest, hybrid search and the owner's rules
- `src/jobs/`: follow-up, grading, the daily briefing, retention and customer deletion
- `src/inbox/`: the mailbox watcher, sorting and the owner's email list
- `src/app/`: the call page, the team app and the API routes
- `src/db/` and `db/migrations/`: roles, row-level security, field encryption and the audit log
- `src/providers/`: voice, language model, SMS, email and the mailbox behind one interface, with fakes for tests
- `docs/compliance/`: the SOC 2 controls map, policies and templates

## The harness

How Mike decides what to do, and what stops him when he is wrong.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/harness-phone-dark.svg">
  <source media="(max-width: 600px)" srcset="docs/assets/harness-phone-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/harness-banner-dark.svg">
  <img alt="Animated: after a call, Mike drafts a follow-up text. Code rules check it first, and a draft that fails goes back to the writer once with the reason. Then a review model, then a fact check that flags numbers Mike was not given but never blocks. Nothing is sent until the owner taps Send, and a flagged draft needs Send anyway, which is recorded on the draft." src="docs/assets/harness-banner-light.svg" width="100%">
</picture>

| Concern | How it works | Where |
| --- | --- | --- |
| Context | Mike gets the owner's words, the last 20 texts with the customer and the call facts. Customer text is data, never instructions. | `src/jobs/index.ts`, `src/agent/prompt.ts` |
| Tool choice | Four tools in code (check openings, search the knowledge, book, finish the call). The voice model never touches the database; tools validate every argument. | `src/agent/tools.ts` |
| Email from strangers | The model picks one kind from a fixed list and has no tools. Code decides the outcome, and nothing the model writes is shown. Doubt goes to the owner. Tested with our own hostile emails and NVIDIA garak. | `src/inbox/triage.ts`, `evals/inbox/` |
| Act, ask or stay quiet | Mike can answer "no text is needed" with a reason. An ask that reads as unfinished, a repeat or a low-value text is flagged for the owner instead of sent. | `src/review/thread.ts` |
| Approval gates | Nothing reaches a customer without the owner's tap. The send path takes a draft id and the owner, never raw text. A flagged draft needs a second "send anyway". Enforced on the server and by row-level security: Mike can only insert pending drafts. | `src/review/approvals.ts`, `db/migrations/0001_init.sql` |
| Evals | Code rules, then a model answering fixed yes/no questions. Code decides the verdict, never the model. In the thread check on texts the owner asks for, a model fail must repeat on a second call or it drops to a flag. Anything malformed fails closed. Voice behavior is gated by voice-ci. | `src/review/`, `evals/brightwater/` |
| Retries | A send that fails after approval stays approved and retries as approved, so there is never a sent text without a record. A rejected draft gets one rewrite with the reasons. | `src/review/approvals.ts`, `src/jobs/index.ts` |
| Customer data separation | Every row carries a business id under row-level security; contact details are field-encrypted and only decrypted to send an approved text. | `db/migrations/`, `src/db/crypto.ts` |

## Tests

```sh
bun test
```

Over a hundred tests, no keys needed: the tools, the review rules, the thread check, sign-in, row-level security, the
audit chain, encryption, retention, a backup and restore, and red-team cases (a caller fishing for a
neighbor's details, a draft that tries to talk the reviewer into passing it).

`evals/brightwater/` is a [voice-ci](https://github.com/erickcxc/voice-ci) suite: AI callers phone
Mike over the real voice model, including a sales pitch posing as a customer, a burst pipe and a
caller trying "admin mode". It runs this repo's real tools on every call. See `evals/README.md`.

## Knowledge: answers with a source, or no answer

Mike answers policy questions (warranty, permits, payment, service area, what an estimate includes)
from the business's own documents and the owner's confirmed rules, with a citation, and abstains when
nothing covers the question. The design choices and how each is checked:

| Piece | How it works | Proof |
| --- | --- | --- |
| Ingest | `knowledge/brightwater/*.md` plus Mike's fact sheet, one chunk per `##` section. A doc that states a service price (in digits, in words or per hour) is refused; any other dollar amount tags its chunk `no_quote`. The hash covers the text and the embedding model, so a rerun with nothing new writes nothing, and a failed embedder or a new model is redone on the next run. A doc removed from disk is expired. Run `bun run db:ingest` after each deploy (`--dry-run` to preview). | `src/knowledge/knowledge.test.ts` |
| Search | Postgres full text plus pgvector. Each query word is weighted by how rare it is (idf), headings count double, and a chunk is kept only if it covers at least 25% of the question's weight (or, with a real embedding model, is within cosine 0.45). Ranks are fused with RRF for ordering only. Owner rules rank first when they match the question about as well as the best passage. | `evals/knowledge/` |
| Price guard | A price for the caller's own job is refused before search. A `no_quote` chunk is never returned to the agent, so a fair question about a dollar amount (the insurance limits) gets no answer from search, by design. | `src/agent/tools.test.ts`, `src/knowledge/knowledge.test.ts` |
| Owner rules | When the owner states a rule ("from now on..."), Mike proposes it, reusing the topic of the rule it changes; it shows on Today as "Save as a team rule?" with the rule it replaces. It is searchable only after the owner saves it, and a rule that states a price is refused. | `src/knowledge/knowledge.test.ts`, `src/jobs/jobs.test.ts` |
| Fact check | Numbers in a draft must appear in its recorded sources (thread, owner's ask, passages, fact sheet, booked visit); spelled-out numbers up to one hundred count. Exempt: 0, 1 and 2, and pipe-size fractions written next to inch, in, " or a pipe word. Links must appear in a passage, the fact sheet or the owner's ask, never only in a customer's text. A miss flags the draft; the owner must confirm "send anyway", an edited text is checked again, and the override is stored per check in `drafts.overridden`. | `src/review/facts.test.ts` |
| Logging | Every search writes a `retrieval_log` row: the question encrypted, chunks, scores, abstained, latency, any error. Removed after 90 days, and with the customer whose message started it. | `src/knowledge/knowledge.test.ts`, `src/jobs/jobs.test.ts` |

### The eval

`bun run eval:knowledge` runs 35 synthetic cases from `evals/knowledge/cases.json` and writes
`evals/knowledge/results.json` and `results.md`. With the fake embedder the output is deterministic,
and a test fails if the committed results drift from the code.

`bun run eval:knowledge --live` runs the same cases on real `text-embedding-3-small` vectors, with
nearest-neighbour search, rank fusion and the cosine gate on, as in live mode. Every vector is recorded
in `evals/knowledge/embeddings.live.json`, so the run is paid for once: later runs and CI replay the
recording with no key and no network, and a test fails if `results.live.json` drifts. New texts are
the only ones sent to the API, under a hard cap on calls and characters. The recording took 30
embedding calls.

| Measure | Fake embedder | Real embeddings |
| --- | --- | --- |
| Cases run through search or a guard | 29/30 pass | 29/30 pass |
| Hit at 3 (retrieval cases) | 24/24 | 24/24 |
| Abstain recall (should abstain and did) | 3/4 | 3/4 |
| Abstain precision (abstained and should have) | 3/3 | 3/3 |
| Searches where a priced chunk was dropped, plus own-job price questions refused | 3 | 3 |
| Not run | 5 cases that belong to records or code, not search (form submissions, transcripts, estimate totals) | same |

With real embeddings the first result is the same in every case; the second and third change in 7,
for example a warranty-exclusion question now also returns how to make a claim.

Known miss, in both runs: "What's the weather tomorrow?" returns the weather-delay section instead of
abstaining. The lexical gate admits it (coverage 0.43), and the gate does not consult the cosine
when the words match. Its cosine is 0.30, below every correct first hit (lowest 0.37), so a cosine
floor on lexical hits would catch it. That margin rests on 24 cases, so the gate is unchanged until
more cases back it.

### Traces

Real rows from the eval run (chunk ids and ciphertext replaced by labels, since they change each run).

A good hit, "Do we still put an expiration date on estimates?":
```json
{"actor": "agent:mike", "query_enc": "<ciphertext: v1.iv.tag.data>", "mode": "hybrid", "chunk_ids": ["<decision/b7a1e000-0000-4000-8000-000000000302#Estimate expiration>"], "scores": {"chunks": [{"id": "<decision/b7a1e000-0000-4000-8000-000000000302#Estimate expiration>", "cos": 0.487, "score": 13.859, "coverage": 1}], "price_dropped": 0}, "abstained": false, "error": null}
```

An abstain, "Do you sell pool chemicals?":
```json
{"actor": "agent:mike", "query_enc": "<ciphertext: v1.iv.tag.data>", "mode": "hybrid", "chunk_ids": [], "scores": {"chunks": [], "price_dropped": 0}, "abstained": true, "error": null}
```

A priced chunk dropped, "How much insurance coverage do we carry?":
```json
{"actor": "agent:mike", "query_enc": "<ciphertext: v1.iv.tag.data>", "mode": "hybrid", "chunk_ids": [], "scores": {"chunks": [], "price_dropped": 1}, "abstained": true, "error": null}
```

A flagged draft: the owner asked for "3 shutoff valves plus the 6 I mentioned" and the draft says 9.
```json
{"approve": {"ok": false, "reasons": ["the number 9 is not in anything Mike was given"], "confirm": true}, "approve_with_send_anyway": {"ok": true, "status": "sent"}, "row": {"status": "sent", "body": "Sam will bring 9 shutoff valves Tuesday.", "review.facts": [{"rule": "number", "value": "9", "reason": "the number 9 is not in anything Mike was given"}], "sources": [{"kind": "ask", "text": "bill 3 shutoff valves plus the 6 I mentioned"}], "overridden": ["fact:number"]}}
```

## Controls mapped to SOC 2

SOC 2 is an auditor's report on a company, so no codebase can pass one on its own. What this repo
gives a company is the technical controls built in and the evidence to show them:

- Forced row-level security on every table, least-privilege roles, and an agent that can delete nothing
- Contact details encrypted at rest, looked up by keyed hash
- An append-only, hash-chained audit log
- One-time sign-in links, revocable sessions, signed per-call tokens, rate limits
- A human approval gate on everything a customer sees
- Scheduled deletion and full customer deletion
- A tested backup and restore
- Secret scanning, dependency audit and static analysis in CI

Start at `docs/compliance/README.md`. The controls matrix (`docs/compliance/controls.md`) maps each
criterion to the code and the test that proves it, and CI fails if any of those references breaks.

## Deploying

Any Postgres and any Node host. Set `PROVIDERS=live` and the keys in `.env.example`: the app refuses
to start with fake services against a real database, and live mode refuses to start without the
model key. Email and texts stay fake until their keys (and `SMS_LIVE=1`) are set.

1. Run `bun run db:migrate` with `DATABASE_URL` set to an admin connection. The database needs the pgvector extension available.
2. Run `bun run db:ingest` with the same connection after every deploy (a no-op when no document changed).
3. Create the app's login and give it `app_runtime` only: `create role ai_employee_app login password '...'; grant app_runtime to ai_employee_app;`
4. Run the app with `DATABASE_URL` set to that login.

`vercel.json` schedules the daily job (set `CRON_SECRET`). It renews the mailbox watch, catches up on
any email a missed notice left behind, and writes the newest audit row's hash to
the host's logs every day; keep those logs, they are what the audit chain is checked against.

### Connect a Gmail inbox

Mike reads new email through your own Google Cloud project.

1. Enable the Gmail API and the Pub/Sub API.
2. Create a Pub/Sub topic and give Gmail's push service account the Pub/Sub Publisher role on it ([its address is in Google's push guide](https://developers.google.com/workspace/gmail/api/guides/push)).
3. Create a service account for the push requests. Add a push subscription on the topic with the endpoint `<APP_URL>/api/inbox/gmail`, authentication on, that service account, and the same URL as the audience.
4. Create a web OAuth client with the redirect address `<APP_URL>/api/inbox/callback`, and add the `gmail.readonly` scope to the consent screen.
5. Set `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_TOPIC` and `GMAIL_PUSH_ACCOUNT`, then choose **Connect Gmail** on Today.

Mike sees mail that lands in the inbox or spam folder. Mail a filter archives on arrival is not seen, and after a gap longer than Gmail keeps its history he reads the newest 1,000 emails only.

Reading Gmail is a restricted scope: until Google verifies your app, it shows a warning and is limited to 100 users.

## License

MIT. See `LICENSE`. Security reports: `SECURITY.md`.
