# Contributing

Open an issue first for anything bigger than a small fix. Report security problems privately: see
`SECURITY.md`.

## Make the change

1. Branch from `main`. Setup, rules and conventions are in `AGENTS.md`.
2. Keep a pull request to one change. Aim for under 200 lines outside tests, and split it above 400.
3. A bug fix comes with a test that fails without it.
4. Run `bun run typecheck && bun run lint && bun test` before you push.
5. Never commit a key, a token or real customer data.

AI tools are welcome. You are responsible for what you submit, so read it and run it first.

## Get it merged

Every change to `main` is a pull request, the maintainer's included. These checks must pass on a branch
that is up to date with `main`:

| Check | What it does |
| --- | --- |
| `check` | Types, lint, tests and a build |
| `secrets` | Scans every commit for keys and tokens |
| `dependencies` | Fails on a known high or critical vulnerability |
| `analyze` | CodeQL static analysis |
| `claude` | An independent Claude review, posted as a comment. It cannot approve or merge |

Then a maintainer reads the review and merges.

- **From a fork:** the review does not run on forks, so its check fails there. A maintainer reads the
  whole diff first, then re-opens your branch in this repo to merge it. Read before pushing: a branch
  in this repo runs its own workflows, scripts and tests, and its workflows can reach the repo's secrets.
- **Changes to Mike's prompt, tools or review rules:** the voice tests are run by hand, not in CI,
  because they call paid models. If you have the keys, run them (`evals/README.md`) and put the result in
  the pull request. If not, say so, and a maintainer runs them before merging.
