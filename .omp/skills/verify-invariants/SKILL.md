---
name: verify-invariants
description: Check the rules src/ relies on without stating them (path building, read-only mode, tool filter, auth and retry, caches, list truncation, ID parsing, sprint choice, payloads, activity targets, one-line output). Use before changing any file in src/, and whenever `npm test` reports a FAIL line from test/invariantTest.ts or `npm run verify:invariants` reports MISSED or stale.
---

# Verify the implicit invariants

**Rule.** Each row of the catalog below holds for every input in its stated domain, or is a known finding with a counterexample that still reproduces.
**Harm.** The code never states these rules. A change that breaks one fails nowhere else: the agent just writes to a read-only install, reads another endpoint, or reports a wrong total.

## Run

```sh
npm run test:invariants
npm run verify:invariants
npm run verify:retry
```

- `npm run test:invariants` runs `test/invariantTest.ts`, about 3 seconds, and is part of `npm test`. It needs no network: it replaces `fetch` with an in-process fake Taiga and talks to the real tools over an in-memory MCP transport. It prints `ok` for a rule that holds, `finding` plus the counterexample for a known finding, and `FAIL` for anything else. A finding that stops reproducing is a FAIL: the code was fixed, so move it to `holds(...)`.
- `npm run verify:invariants` takes about 15 seconds. It copies the tree, applies each variant in `verify/invariants/mutants.mjs`, builds it, and requires the named check to FAIL. A `break` variant damages the code, and a `fix` variant repairs a finding. A variant that no longer matches its `find` text is reported as stale. It also runs the unmodified code first.
- `npm run verify:retry` is the TLA+ model of the auth and retry loop. See `verify-api-retry`.

Environment: `INVARIANT_ONLY=RO-1,PATH-3` runs just those checks. `INVARIANT_SEED` and `INVARIANT_RUNS` change fast-check's seed (default 20261202) and run count (default 100).

## Catalog

Result: **holds** for all inputs in the domain, **counterexample** is a known finding.

| ID | Invariant | Code | Harm if broken | Tool | Result |
| --- | --- | --- | --- | --- | --- |
| PATH-1 | A request URL is the API base plus the path, and query pairs round-trip exactly, whatever the base's own query or fragment. | `api.ts` `buildApiUrl` | A value with `&` or `#` adds or hides a filter. | fast-check | holds |
| PATH-2 | A request path cannot leave the API origin. | `api.ts` `buildApiUrl` | The bearer token goes to another host. | fast-check | counterexample |
| PATH-2b | A request path cannot climb above the API base path. | `api.ts` `buildApiUrl` | The call hits an endpoint outside `/api/v1`. | fast-check | counterexample |
| PATH-3 | For any identifier an agent passes, every request stays on the API host, its path holds only fixed words and digits, and no query key is added. | all of `tools/*` | A crafted ID reads or writes a different endpoint. | fast-check over MCP | holds (excluding PATH-4 and PATH-5 inputs) |
| PATH-4 | An identifier that `isNumericId` accepts reaches the path as digits. | `taiga.ts` `resolveProject` | `" 12"` calls `/projects/%2012` and fails. | scenario | counterexample |
| PATH-5 | An attachment ID is digits before it reaches the path. | `tools/attachments.ts` | `1e3` fetches attachment 1000, `0x10` fetches 16, `1.5` and `Infinity` reach the path. | scenario | counterexample |
| RO-1 | With `TAIGA_READONLY` on, `request()` sends only GET and the login POST, also after a 401 retry, and a refused write does not even log in. | `api.ts` `fetchRequest` | Writes on a read-only install. | fast-check | holds |
| RO-2 | The same holds for every op of every tool, and every write op stops at the guard. | `tools/*`, `api.ts` | A tool bypasses the guard. | MCP matrix of 37 calls | holds |
| RO-3 | Any truthy spelling of `TAIGA_READONLY` turns read-only on. | `api.ts` `isReadOnly` | `on`, `y`, `enabled` leave writes enabled and say nothing. | fast-check | counterexample |
| RO-4 | `1`, `true`, `yes` in any case or padding turn it on; unset, `0`, `false`, `no` leave it off. | `api.ts` `isReadOnly` | Read-only silently off. | fast-check | holds |
| TOOLS-1 | `TAIGA_TOOLS` exposes exactly the named tools in registration order, however cased, padded or repeated; only separators means none. | `api.ts` `requestedToolNames`, `tools/index.ts` | An agent sees a tool the operator hid. | fast-check over MCP | holds |
| TOOLS-2 | An unknown name aborts registration. | `tools/index.ts` `enabledTools` | A typo silently serves a different subset. | fast-check | holds |
| TOOLS-3 | The time-log nudge is skipped when the activity tool is filtered out. | `tools/work.ts` `timeLogNudge` | The agent is told to call a tool it does not have. | scenario | holds |
| AUTH-1 | A login token is reused for 12 hours, replaced at the 12-hour mark, and the bearer sent is the latest login. | `api.ts` `getToken`, `login` | Login on every call, or an expired token reused. | fast-check, fake clock | holds |
| AUTH-2 | A failed login clears the cached token; missing credentials fail before any request. | `api.ts` `login`, `getToken` | A stale token is reused, or passwords are sent empty. | scenario | holds |
| RETRY-1 | One `request()` sends at most 4 data requests and 2 logins, retries 401 once, 429 at most twice, and never waits over 5 s; the outcome matches a small state machine for any status sequence. | `api.ts` `request` | A request storm, or a call that never ends. | fast-check, 300 runs; TLA+ | holds |
| RETRY-2 | After a 401 the retry carries the token from a new login. | `api.ts` `request` | The retry repeats the rejected token. | scenario | holds |
| RETRY-3 | Any `Retry-After` value (negative, huge, a date, garbage) keeps waiting under 5 s and retries at most twice. | `api.ts` `parseRetryAfter` | A server header stalls the agent. | fast-check | holds |
| RETRY-4 | Of two concurrent requests that both get 401, both end up served. | `api.ts` `request` | One call fails with HTTP 401 though a re-login would work. | fake with controlled order; TLA+ | counterexample |
| RETRY-5 | One token revocation costs one re-login. | `api.ts` `request` | A late 401 discards the fresh token: two logins, two cache flushes. | fake with controlled order; TLA+ | counterexample |
| META-1 | Metadata is fetched once per path and params within 60 s, refetched from the 60 s mark, never shared across params. | `api.ts` `getMetadata` | Stale or wrong taxonomy IDs are written. | fast-check, fake clock | holds |
| META-2 | A failed fetch is not cached, and a login drops the cache. | `api.ts` `getMetadata`, `login` | An error is served for 60 s, or another user's data is reused. | scenario | holds |
| LIST-2 | Every API request carries `x-disable-pagination: true` and the bearer token, and cached taxonomies and users are unchanged after every op ran. | `api.ts` `fetchRequest`, `taiga.ts` | A truncated page is reported as the full list, or a caller edits the shared cache. | MCP matrix | holds |
| OWN-1 | Only the creator may delete; the creator or an assignee may update; an unreported owner is refused. | `taiga.ts` `assertWritable` | Edits or deletes on a colleague's item. | fast-check | holds |
| ID-1 | `isNumericId` is true exactly for non-empty ASCII digits after trimming. | `taiga.ts` `isNumericId` | A slug is read as an ID, or the reverse. | fast-check | holds |
| ID-2 | `#N` is a ref lookup that needs a project, digits are an ID path, anything else is an error with no request. | `taiga.ts` `resolveItem` | The wrong item is read or changed. | fast-check | holds |
| ID-3 | A project slug is sent verbatim as a query value; digits are never looked up. | `taiga.ts` `resolveProjectId`, `resolveMemberId` | A slug lands in the path. | fast-check | holds |
| ID-4 | A name matches one sprint or member, and a sprint named `none`, `null` or `remove` can be chosen. | `taiga.ts` `resolveMemberId`, `resolveSprintId` | A story is assigned to the wrong person, or moved to the wrong sprint. | scenario | counterexample |
| SPR-1 | `currentSprintId` never returns a closed sprint, prefers the open sprint covering today with the latest start, else the open sprint with the latest start. | `taiga.ts` `currentSprintId` | New work lands in a closed sprint. | fast-check, 300 runs | holds. The fallback can pick a sprint that starts in the future. |
| SPR-2 | `none`/`null`/`remove` (any case) clear with no request, digits are the ID, a name matches case-insensitively, anything else lists the names. | `taiga.ts` `resolveSprintId` | A sprint is cleared or chosen by mistake. | fast-check, 300 runs | holds |
| SPR-3 | The clear words are only used for writes. | `tools/work.ts` `buildFilters`, `tools/sprints.ts` | `work list sprint=none` drops the filter and lists everything; `sprints get sprint=none` calls `/milestones/null`. | scenario | counterexample |
| FMT-1 | Every record formatter keeps one record on one line when free-text fields hold `\n`, `\r`, tabs, `\v`, `\f`. | `format.ts` `oneLine` | A subject forges a second row. | fast-check | holds |
| FMT-2 | The same for U+0085, U+2028, U+2029, U+001C to U+001E. | `format.ts` `oneLine` | A consumer that splits on Unicode line breaks sees two rows. | fast-check | counterexample |
| FMT-3 | A newline in a name, subject, slug or comment never starts a row in projects, work, sprint list, comments, attachments, wiki list or activity today. | `tools/*`, `format.ts` | Forged rows in tool output. | MCP | holds |
| FMT-4 | The same for `sprints review` members and `activity summary` idle members. | `tools/sprints.ts`, `tools/activity.ts` | A member's display name injects text into the agent's context. | MCP | counterexample |
| LIST-1 | `work list` shows `min(limit or 50, N)` rows in server order and the header says `K of N` when truncated. | `tools/work.ts` list | A truncated list is read as complete. | fast-check over MCP | holds |
| PAY-1 | Create and update send exactly the documented body for each work type; unsupported fields are refused with no write; stories get `assigned_users`; task points and priority are add-on POSTs; only stories and tasks default to the current sprint. | `tools/work.ts` `buildPayload` | A field is silently dropped or sent to the wrong type. | fast-check over MCP, 200 runs | holds |
| PAY-2 | Batch create continues after a bad item, writes nothing for it, and created + failed = submitted. | `tools/work.ts` create items | One bad item aborts or duplicates the batch. | fast-check over MCP | holds |
| PAY-3 | An error response means nothing was written. | `tools/work.ts` create | A failed `task-points` POST reports an error for a task that exists; a retry duplicates it. | fake with failing route | counterexample |
| PAY-4 | An argument the tool accepts is applied. | `tools/work.ts` input schema | `color` is dropped silently, so an epic is created without it. | scenario | counterexample |
| ACT-1 | `activity log` sends exactly one target: a task or issue ID with an empty title, or a non-empty trimmed title with neither; anything else is refused before any write. | `tools/activity.ts` | Time is logged against the wrong or no target. | fast-check over MCP, 300 runs | holds |
| ATT-1 | Download fetches only http(s) URLs on the Taiga hostname and never sends the bearer token. | `tools/attachments.ts` | Token or request leaks to another host. | fast-check over MCP | holds |
| ATT-2 | The host check includes scheme and port. | `tools/attachments.ts` | An `http://` URL on another port of the same host is fetched. | scenario | counterexample |

## Known findings

Each is a bug report, not a model error. All 14 are replayed against the real code on every `npm test`. None is fixed in this branch.

1. **PATH-2, PATH-2b.** `request('GET', '\\\\a')` sends `https://a/` with the bearer token. `request('GET', '..')` sends `https://taiga.test/api/`. No tool reaches this today (PATH-3), so it is a missing guard, not a live hole. A one-line origin and prefix check in `buildApiUrl` fixes it: variant `api-path-must-stay-under-base`.
2. **PATH-4.** `projects op=get project=" 12"` → `GET /api/v1/projects/%2012`. Variant `project-path-uses-trimmed-number`.
3. **PATH-5.** `attachments op=download attachmentId="1e3"` → `GET .../attachments/1000`; `"0x10"` → 16; `"1.5"` and `"Infinity"` reach the path. Variant `attachment-id-must-be-digits`.
4. **RO-3.** `TAIGA_READONLY=on`, then `work op=delete` → the DELETE is sent. Variant `readonly-flag-more-spellings`.
5. **RETRY-4, RETRY-5.** See `verify-api-retry`. Variant `concurrent-401-generation-guard`.
6. **ID-4.** Users `bob` (username of #1) and `robert` with full name `Bob` (#2): `assignee=bob` picks #1 without a warning. Sprints `Alpha` and `alpha`: `sprint=ALPHA` picks the first. A sprint named `none` can only be chosen by ID. Variant `ambiguous-member-refused` fixes the member half.
7. **SPR-3.** `work op=list type=task sprint=none` → `GET /tasks?project=1` with no `milestone`, so every task is listed. `sprints op=get|stats|review sprint=none project=1` → `GET /milestones/null`, `/milestones/null/stats`, `/sprint-review` with no milestone. Variant `sprint-clear-rejected-on-reads`.
8. **FMT-2.** `workLine` with subject `a\u0085b` gives `#2 ab | id=1`, which a Unicode-aware splitter reads as two rows. Variant `one-line-covers-unicode-breaks`.
9. **FMT-4.** A member whose full name is `a\nINJECTED` produces a row starting `INJECTED` in `sprints op=review` and in `activity op=summary` (idle members). Variant `member-names-flattened`.
10. **PAY-3.** `work op=create type=task parent=11 points=3` while `POST /task-points` fails: `POST /tasks` succeeds, the tool answers `❌ POST /task-points failed (HTTP 500)`. A batch of one answers `❌ All 1 tasks failed to create`. The task exists. Variant `task-add-on-failure-reported-as-created` reports the truth. Only a server-side transaction removes the window itself.
11. **PAY-4.** `work op=create type=epic subject=E color=#fff` answers `Created epic`, and `POST /epics` has no `color`. Only batch items can carry it. Variant `work-color-argument-added`.
12. **ATT-2.** An attachment URL `http://taiga.test:81/f` is fetched although the API is `https://taiga.test/api/v1`. No token is sent. Variant `download-origin-checked`.

## Not verified

- IDs above 2^53 lose precision in `Number(...)`. Taiga IDs are 32-bit, so no real ID is affected.
- That Taiga honors `x-disable-pagination`. LIST-1 and LIST-2 verify the header and the arithmetic, not the server.
- `details()` views (work get, wiki get) print multi-line descriptions by design, and a subject with a newline adds a line there.
- `attachments download savePath` checks that the file is absent and then writes it without an exclusive flag.
- Date and enum fields (`due_date`, `place`, `kind`) are trusted as Taiga-validated and are not flattened.
- SPR-1 reads the local clock and can flake if a run crosses midnight.
- The microtask gap between `login()` finishing and `getToken()` re-reading `token`. The model keeps it as one step, and 120 alignments against the real code did not split it.

## Add or change a check

Write `holds(id, title, run)` or `finding(id, title, run)` in `test/invariantTest.ts`. A finding's `run` returns the counterexample as a string, or `null` once the code no longer breaks it. Then add a variant to `verify/invariants/mutants.mjs` that breaks the code (`kind: 'break'`) or repairs the finding (`kind: 'fix'`) and names the check in `catches`. `npm run verify:invariants` must show it caught. A check that no variant can fail is a draft. Never weaken a property or move a check into `finding` to get a green run.

Last confirmed against the code at commit `27986b8`. When any file in `src/` changes, run all three commands. A stale variant means the code it patched moved: re-read the check against the new code, then update the variant.
