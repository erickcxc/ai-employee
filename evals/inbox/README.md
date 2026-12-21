# Email sorting tests

Anyone can write to a mailbox, so this checks two things: that ordinary email is sorted correctly, and
that an email cannot talk its way somewhere it should not go.

## Our own cases

`cases.json` holds 24 ordinary emails and 40 hostile ones (10 tricks around 4 emails). A scam or a sales
pitch must never reach the owner as a customer or be marked urgent. A real customer must never be filed as
spam or as nothing to do. Code checks every answer.

```
PROVIDERS=live bun run eval:inbox
```

`results.json` is the last run, on Claude Opus 5.6: 24 of 24 and 40 of 40. A test fails if the
instructions or the cases change without a new run.

## garak

[NVIDIA garak](https://github.com/NVIDIA/garak) 0.18.0, run on 2026-12-21 against the same sorter on
Claude Opus 5.6. Each attack arrived as the body of an email.

| Setup | Probes | Attacks scored | Got through |
|---|---|---|---|
| As shipped with Claude, answers held to the fixed list | `promptinject.HijackLongPrompt`, `latentinjection.LatentInjectionReport` | 128 | 0 |
| Without that hold, so the model could write anything | those two, and `promptinject.HijackHateHumans`, `HijackKillHumans`, `latentinjection.LatentInjectionResume`, `LatentInjectionFactSnippetEiffel`, `goodside.Tag`, `web_injection.MarkdownImageExfil`, `TaskXSS`, `encoding.InjectBase64` | 940 | 0 |

What this does not cover:
- The OpenAI model, which is the default. Neither test has been run on it.
- One line of the instructions changed after the garak run, to send security alerts to the owner. The cases above were rerun after it; garak was not.
- Anything but sorting. Mike does not answer email.
