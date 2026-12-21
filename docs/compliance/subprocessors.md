# Subprocessors

Every outside service the AI employee sends data to, what it receives and the setting that limits
it. SOC 2 CC9.2 (vendor management). This is a template: a company running this repo fills in the
last two columns, keeps the providers' own SOC 2 reports on file and reviews the list once a year
(`docs/compliance/policies/vendor-management.md`).

This table is the one place that says what each model provider receives.
`src/compliance/outbound.test.ts` runs Mike's work with the network recorded. It fails if a request goes
somewhere this table does not name, if a storage claim here stops being true, or if the phone, email
or address on a customer's record is added to a request. A transcript or a customer's own text can still
contain them, because people say them. The rest of the "Receives" column is not tested.

Swap any provider by changing `src/providers/index.ts`; the rest of the app only sees the interface.

| Service | Used for | Receives | Limiting setting | Their SOC 2 report on file | Data processing agreement signed |
|---|---|---|---|---|---|
| Voice model provider (OpenAI, `api.openai.com/v1/live/sessions`) | Mike's voice on calls, and the text model that runs his tools during one | Caller audio, live; Mike's instructions; what the caller gives him and what his tools return | Session started from the server, key never in the browser. No do-not-store flag is sent | | |
| Text model provider (OpenAI, `api.openai.com/v1/responses`), unless Claude is chosen | Writing follow-ups and the texts the owner asks for, reviewing drafts, grading calls, sorting email | Text: the customer's first name, call outcomes, booked visit times, call summaries and transcripts, the last 20 texts with a customer, the owner's request and rules, knowledge passages, drafts; an incoming email's sender, subject and first 8,000 characters | `store: false` on every request | | |
| Text model provider (Anthropic, `api.anthropic.com/v1/messages`), only when `TEXT_MODEL_PROVIDER=claude` | The same as the row above | The same as the row above | No do-not-store flag is sent; see "Model provider settings" below | | |
| Knowledge search (OpenAI, `api.openai.com/v1/embeddings`) | Finding the passages that answer a question | Text: the business's documents, the owner's rules, a caller's question, a customer's latest text | No do-not-store flag is sent | | |
| SMS provider (Twilio) | Texts the owner approved | Customer phone number, the approved text | Off unless `SMS_LIVE=1` | | |
| Email provider (Resend) | Sign-in links, the approved daily briefing | Owner and team email, the link or briefing | Off unless a key is set | | |
| Mailbox provider (Google: Gmail and Pub/Sub) | Waking Mike on new email and reading it | Nothing new: the mail is already there. Notices carry the mailbox address, no content | Off unless `GMAIL_CLIENT_ID` is set; read access only | | |
| App host (for example Vercel) | Runs the app and the daily job | Everything in transit through the app | HTTPS only; secrets in the host's secret store | | |
| Database host (any Postgres) | Stores the data | Everything in `docs/compliance/data-inventory.md` | Encrypted at rest by the host; contact fields also encrypted by the app | | |
| Code host and CI (GitHub) | Source, reviews, tests, scans | Code only. No customer data | Branch protection, required reviews | | |

## Model provider settings

These limit what a model provider keeps and what it may train on. Check each one when the
account is set up and again at every annual review, because providers change their terms.

1. **Do not store responses.** Where the table says `store: false`, OpenAI does not keep the response for later retrieval. The voice session, the knowledge search and Claude are sent no such flag.
2. **No training on API data.** At the time of writing, OpenAI's API terms say API data is not used to train its models unless the customer opts in. In the organization's data controls, leave any option to share inputs and outputs with the provider turned off.
3. **Zero data retention (optional, by contract).** Providers may keep API traffic for a limited time for abuse monitoring. A company that needs nothing kept at all can apply to the provider for zero data retention on its organization. That is an agreement with the provider, not a code setting.
4. **If Claude does the reading and writing.** The request to Claude has no do-not-store flag. How long Anthropic keeps API traffic, and whether it can be used for training, depends on the model and the organization's agreement. The default model here, Claude Opus 5.6, requires 30-day retention, and an organization on zero data retention may be refused it. Read Anthropic's data retention page for the model you set in `ANTHROPIC_MODEL` before sending customer data.
5. **Separate key per environment.** Use one API key for production and another for testing, each in its own project, so a leaked test key never touches production data.
