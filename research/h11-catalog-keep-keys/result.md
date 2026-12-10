# H11 — offload installer keeps catalog keys it does not own

## Diff
- `install/configure.mjs`: `ensureAcpCatalog` merges the existing fenced
  `llm-deepseek` row instead of replacing it whole. Unknown keys on the pinned
  model entry (`maxTokens`, ...) survive in their original order after `name`;
  unknown keys under `config:` (other than `models`/`retryPolicy`) survive after
  the retry policy. Each is logged `kept <key> on <id>`. A block that already
  matches is reported `unchanged ... (managed model catalog)`.
- `tests/install.test.mjs`: four tests run `configure` against a temporary
  `DSH_HOME`; the fresh-profile test pins the previous behaviour exactly.

## Failing on 11eb258 (before the fix)
`node --test tests/install.test.mjs` -> 33 tests, 30 pass, 3 fail.

```
✖ a kept key on the pinned model entry survives configure
  AssertionError [ERR_ASSERTION]: The input did not match the regular expression
  /- id: deepseek-flash\n        name: DeepSeek-V4.1-Flash\n        maxTokens: 32768\n        inputModalities:/.
...
✖ a second configure leaves the kept key and reports the catalog unchanged
  AssertionError [ERR_ASSERTION]: The input did not match the regular expression /maxTokens: 32768/.
...
✖ a kept key under config survives configure in its original order
  AssertionError [ERR_ASSERTION]: The input did not match the regular expression
  /    retryableCodes: \[.*\]\n    temperature: 0\.2\n    topP: 0\.9\n/.
```

The fourth test, `a fresh profile gets exactly the managed catalog block`, is the
unchanged-behaviour guard: it passed before and after.

## Passing after the fix
`npm test` -> 174 tests, 174 pass, 0 fail.

```
ℹ tests 174
ℹ suites 0
ℹ pass 174
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 90078.625165
```

## Doctor
`npm run doctor` (read-only) passes every install check except the pre-existing
`FAIL orchestrator rule` for this repo (no managed rule in CLAUDE.md); nothing
was changed.
