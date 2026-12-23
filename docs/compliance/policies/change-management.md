# Change management policy

> Template. Replace each `[bracketed]` item, have the policy owner approve it, and record the date.
> SOC 2 CC8.1.

**Company:** [Company] · **Policy owner:** [name, role] · **Approved:** [date] · **Next review:** [date + 1 year]

## Purpose

Every change to the system is reviewed, tested and traceable before it reaches customers.

## Rules

1. **All changes go through a pull request** to `main`. Nobody pushes to `main` directly, admins included.
2. **Branch protection on `main`** (set in the code host): require a pull request, require the CI checks and the review check to pass, require branches to be up to date, block force pushes and deletion, and require signed commits. With two or more maintainers, also require one approving review from a code owner (`.github/CODEOWNERS`). With one, the code host cannot accept an approval from a pull request's own author, so the independent review below stands in and the code owner merges.
3. **Every pull request gets an independent review** (`.github/workflows/review.yml`): Claude reads the diff and comments on bugs, security and claims the code does not back. It cannot approve, edit or merge. It gets the diff as text with no tools. Limit: a pull request runs its own copy of the workflow, so anyone with write access can change the review in their own pull request. Write access is the trust boundary, and the repo's Actions setting holds every outside contributor's workflow run until a maintainer approves it. A pull request too large to review in one pass fails the check and is split. A fork's pull request is re-opened from a branch in this repo before it merges; this is a manual step, because a fork runs its own copy of the workflow. Dependabot pull requests (version and security updates) are the one exception: they hold no Claude token, and a run that Dependabot opened and triggered skips this review only while every commit is authored by Dependabot and signed by GitHub, and every file is the manifest, the lockfile or a file in `.github/workflows/`. Otherwise that run fails; comment `@dependabot recreate` to rebuild the pull request. A person's push runs the full review. The path is checked, not the content: Dependabot authoring every commit is what keeps a workflow change to an action pin bump. CI, the dependency check and the secrets scan still gate them. Auto-merge is off, so a person merges.
4. **CI must pass** (`.github/workflows/ci.yml`): types, lint, the full test suite, a build, the secret scan and the dependency audit. Static analysis runs in `.github/workflows/codeql.yml`.
5. **The pull request says what changed, why, and how it was tested** (`.github/pull_request_template.md`).
6. **Database changes are migrations** in `db/migrations/`, never hand edits to production. A migration that changes access (roles, policies, grants) needs the policy owner's review.
7. **Changes to Mike** (`src/agent/prompt.ts`, his tools, the review rules) also run the voice suite (`evals/brightwater/suite.yaml`) before merge, and the result is linked in the pull request.
8. **Emergency changes** may be merged with one review after the fact, within [1 business day], and the reason is written in the pull request.
9. **Releases** are deployed from `main` only. The deployment record (commit, time, who) is kept by the host.

## Evidence

- Merged pull requests with the review's comments and passing checks.
- Branch protection settings exported once a year.
- Deployment history from the host.
