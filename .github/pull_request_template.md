## Problem
<!-- What is wrong or missing, with evidence: an error, a failing run, a number. -->

## Change

## Why
<!-- Why this way, and what you decided against. -->

## Known gaps
<!-- What this does not cover or you did not test. -->

## Verification
<!-- What you ran, and what it showed. -->

- [ ] New behavior has tests, and they fail without the change
- [ ] No keys, tokens or real customer data
- [ ] A database change is a new migration, with row-level security on every table
- [ ] Anything that writes data leaves an audit log row
- [ ] Anything that reaches a customer still goes through review and the owner's approval
- [ ] `docs/compliance/controls.md` is updated if a control changed
