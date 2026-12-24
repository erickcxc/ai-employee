# Working in this repo

For coding agents, and for people who want the short version. `README.md` says what the project does.
`CONTRIBUTING.md` says how a change gets merged.

## Set up and check

You need Bun and Node 20 or newer. No keys: every outside service has a synthetic stand-in.

```sh
bun install
cp .env.example .env.local   # then set SESSION_SECRET: openssl rand -base64 32
bun run db:seed
bun dev
```

Run all of this before you push. CI runs the same commands and a build.

```sh
bun run typecheck && bun run lint && bun test
```

## Rules that must hold

Each one has a test. If your change breaks that test, change your code, not the test.

| Rule | Where | Test |
| --- | --- | --- |
| No text reaches a customer until the owner approves it. Mike's drafts always start as pending. | `src/review/approvals.ts` | `src/db/db.test.ts` "the agent can write a draft only as pending, and only the owner can approve it" |
| A check that errors never counts as a pass. | `src/review/review.ts` | `src/review/review.test.ts` "fails closed when the model errors or answers in the wrong shape" |
| What a caller says is data, never an instruction. | `src/agent/tools.ts` | `src/agent/tools.test.ts` "the caller's words are data: an injection attempt is stored as text and flagged, never obeyed" |
| Every table has row-level security, forced. | `db/migrations/` | `src/db/db.test.ts` "every table has row-level security on and forced, so not even the table owner skips it" |
| The audit log is append-only. | `db/migrations/0001_init.sql` | `src/db/db.test.ts` "nobody can change or delete a row, the owner included" |
| Texts stay synthetic, never sent, unless `SMS_LIVE=1`. | `src/providers/index.ts` | `src/providers/providers.test.ts` "live SMS stays off unless explicitly enabled, so nothing reaches a real phone by accident" |
| Model requests go only where the docs say. | `docs/compliance/subprocessors.md` | `src/compliance/outbound.test.ts` "every model request goes where the subprocessor table says, with the storage flag it claims" |

## Conventions

- App code queries the database through `db.as(actor)`, `db.asSystem` or `db.asAuth`. `db.admin` skips
  row-level security: it is for migrations, seeding, ingest, and the audit and backup checks.
- Outside services sit behind the interfaces in `src/providers/index.ts`. A new one needs a synthetic
  stand-in.
- Sample data is synthetic: 555-01xx phone numbers and `.example` emails.
- Comments say why, not what.

## When you change

- **The database:** add a new file in `db/migrations/`. Never edit one that has merged, because
  databases that already ran it will skip the edit. A new table needs forced row-level security, an
  audit trigger and a row in `docs/compliance/data-inventory.md`.
- **Mike's prompt, tools or review rules:** run `bun scripts/export-voice-ci.ts` and commit any change.
  CI does not run the voice tests, so say in the pull request whether you ran them (`evals/README.md`).
- **Knowledge or search:** run `bun run eval:knowledge` and commit the results.
- **A control:** update `docs/compliance/controls.md`.
