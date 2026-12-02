---
name: verify-api-retry
description: Model-check the login, 401 retry and 429 retry loop in src/api.ts, including two concurrent requests that share one token. Use before changing getToken, login, parseRetryAfter, fetchRequest or send in src/api.ts, and whenever `npm run verify:retry` reports a covered region as CHANGED.
---

# Verify the API retry loop

**Rule.** One `send()` call, behind every `request()` and `getPage()`, sends at most 4 HTTP requests, logs in at most twice, waits for at most 2 throttle retries, and ends.
**Harm.** If the bound breaks, one rejected token or one rate limit turns into a request storm against pmdashboard, or a tool call that never returns.

A second rule is the reason this model exists: with two requests in flight and a revoked token, both should end up served. They do not. See the known findings.

## Run

```sh
npm run verify:retry
```

This needs Java 11 or later, curl, and node. The first run downloads TLC 1.7.4 (pinned by SHA-256) to `~/.cache/mcp-taiga/`, the same jar `verify:ownership` uses. A run takes about 7 seconds. It prints one line per covered region, then one line per rule and scenario. It exits 0 only when every region is in sync and every rule matches its expected result. For an unexpected result it prints TLC's trace.

Read every TLC result with `/skill:statechart`. Give it a scratch copy of the spec and a config that lists the rules as `INVARIANT`. It tells each violation as its shortest path in plain words. If that skill is not available to you, read the trace that `check.sh` prints: each `State N: <Action ...>` line names a step.

| Scenario | Requests | What differs |
| --- | --- | --- |
| `single` | 1 | The server may revoke the token up to 3 times, at any point. |
| `pair` | 2 | The code as written. Revoked once. |
| `pairfixed` | 2 | The same, with a handler that clears only the token its own request used and retries even when another request already cleared it. |

| Rule | `single` | `pair` | `pairfixed` | Meaning |
| --- | --- | --- | --- | --- |
| `SendsBounded` | holds | holds | holds | A request sends at most 4 times. |
| `SleepsBounded` | holds | holds | holds | A request sleeps for at most `MaxThrottle` = 2 retries. |
| `LoginsBounded` | holds | holds | holds | A request logs in at most twice. |
| `Terminates` | holds | holds | holds | Every request ends (liveness, weak fairness). |
| `NoSpurious401` | holds | **violated, known finding** | holds | A request fails with 401 only after its one retry. |
| `FreshTokenKept` | holds | **violated, known finding** | holds | A 401 handler never discards a token another request obtained after this request was sent. |

The check also runs four broken variants of the spec and requires each to be caught: `no-throttle-decrement`, `retry-401-forever`, `ignore-cached-token` and `unbounded-429-loop`. A rule that no broken variant can fail would prove nothing.

## Known findings

**1. The second 401 fails (`NoSpurious401`).**
1. The cached token has been revoked on the server. Requests A and B both send with it.
2. The server answers A with 401. `send()` sets `token = null` and calls `fetchRequest` again, which logs in.
3. The server answers B with 401. The catch block tests `status === 401 && token`. `token` is `null`, so B skips the retry branch.
4. B throws `GET /second failed (HTTP 401)`. Credentials were fine. A re-login would have served it.

`resolvePointsPayload` (two `getMetadata` calls in `Promise.all`), the wiki `list` op and `getMetadata` pairs send such concurrent requests.

**2. A late 401 throws away the fresh token (`FreshTokenKept`).** Same start, but A's login finishes before B's 401 arrives. B sees a non-null `token`, clears it, and logs in again. One revocation costs two re-logins, and every re-login also runs `clearMetadata()`.

Both are replayed against the real code in `test/invariantTest.ts` as `RETRY-4` and `RETRY-5`. `npm test` runs them. They stay green while the finding exists. When they report `no counterexample found`, the code was fixed: move them to `holds(...)`, move the two `pair` rules to `holds` in `check.sh`, and delete this section. The `concurrent-401-generation-guard` variant in `verify/invariants/mutants.mjs` is a working fix: it counts logins and clears the token only when no login has happened since the failed request was sent.

Never move a rule into the known list, and never flip a `pair` expectation, to make a run pass. A new violation is a bug report, not a change to the model.

## Model to code

The spec is `verify/api-retry/ApiRetry.tla`. Each action is one step that another request can interleave with.

| Action | Code in `src/api.ts` |
| --- | --- |
| `Get` | `getToken`, taking the cached token (`token && Date.now() < tokenExpiresAt`) or starting a login |
| `Login` | `login` setting `token = data.auth_token`, then `getToken` re-reading `token`. One step: only one microtask separates them, and no interleaving reached it in 120 tries against the real code. |
| `Send` | `fetchData` in `fetchRequest`. The server answers by the token sent: 401 for a revoked one |
| `Recv` | the `catch` in `send`: `401 && token` retry branch, `429` branch with `parseRetryAfter` and `MAX_THROTTLE_WAIT_MS`, any other status |
| `Wait` | `sleep(wait)` then `continue` |
| `Revoke` | the server dropping every token issued so far (`MaxRevokes` times) |
| `429short`, `429long` | `Retry-After` at most or over `MAX_THROTTLE_WAIT_MS` (5 s) |

## Scope

TLC explores every interleaving of these steps for 1 or 2 requests, with the server answering 200, 401, 429 (short or long) or 500 on each send. `single`: 96 states. `pair`: 13,983 states.

It assumes:
- Login always succeeds. A failed login throws from `login` and never enters the retry loop.
- The server decides whether a token is valid when it receives the request.
- Taiga does not apply a request that it answers with 401 or 429, so retrying a write is safe.

It leaves out:
- The `TAIGA_READONLY` guard. It runs before any send, including retries. `RO-1` and `RO-2` in `test/invariantTest.ts` cover it.
- Token expiry after 12 hours. `AUTH-1` covers it.
- Three or more concurrent requests, and the `getMetadata` cache.
- The `Retry-After` value itself. `RETRY-1` and `RETRY-3` in `test/invariantTest.ts` cover every header form.

## Real bug or modeling error

Replay the shortest path against the real code before you report it. `gate()` in `test/invariantTest.ts` parks each fake HTTP request until the test answers it, so a test can pick the order of two responses. If the real code does not reproduce the path, treat the model as wrong until you show otherwise, and fix the action that differs, not the rule.

## Keep it in step

`verify/api-retry/coverage.mjs` compares each covered region at the sync commit with the working tree: `getToken`, `login`, `parseRetryAfter`, `fetchRequest` and `send` in `src/api.ts`. `CHANGED` means re-read that region against the table above. If the behavior changed, edit the matching action, then rerun. Move the sync commit forward only after the model matches the code at the new commit and every rule matches its expected result there. When a new step joins the loop, add its region to `REGIONS` in `coverage.mjs` and to the table above.

Sync commit: `98aacb8`
