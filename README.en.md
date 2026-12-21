# dsh-background-task-engine

[![npm latest](https://img.shields.io/npm/v/dsh-background-task-engine?label=npm%20latest)](https://www.npmjs.com/package/dsh-background-task-engine)
[![license](https://img.shields.io/github/license/yzzshanyin-rgb/dsh-background-task-engine)](LICENSE)

**English | [中文](README.md)**

Durable background task engine for **DeepSeek Harness (DSH)**: reusable task
templates, ordered linear steps, one persisted run ledger, progress and history
queries, explicit failure/interruption recovery, and optional linkage to native
DSH Schedule.

It does not reimplement a scheduler, an agent loop, a job registry or a storage
backend — it composes the Host's own `ctx.schedule`, `ctx.storageDomain` and
`ctx.tools`.

- [Install](#install)
- [Tools](#tools)
- [Task board](#task-board)
- [Execution protocol](#execution-protocol)
- [Data model](#data-model)
- [Configuration](#configuration)
- [Errors](#errors)
- [Security](#security)
- [Upgrade](#upgrade)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Install

### Supported range

| Item | Declared | Verified |
|---|---|---|
| DSH | `engines.dsh: >=0.2.2-rc.3` | See the host verification report |
| Node | `engines.node: >=22` | 24.13.0 |
| Storage | `ctx.storageDomain` must be mounted | stock base bundle, `storage-domain backend: json` |
| Schedule | optional; manual runs work without it | same version |
| Platform | desktop app (the board uses the host `ctx.webServer`) | macOS |

See the [host verification report](docs/HOST-E2E-REPORT.md) for verified host versions.
Before upgrading, validate the data with [offline backup and restore](docs/BACKUP-RESTORE.md).

```sh
# Install the default release from npm
dsh plugin --profile <name> add dsh-background-task-engine

# or from a local checkout
dsh plugin --profile <name> add /absolute/path/to/dsh-background-task-engine
```

When installing from a directory path, run `npm install` in that directory first:
the plugin imports `@deepseek-ai/schemastery`, and a missing `node_modules` makes
the loader fail with `ERR_MODULE_NOT_FOUND`. The registry spec carries its own
dependencies and needs no checkout.

Then restart the app. Confirm in **Plugins** that the row
`background-task-engine` is enabled; the row shows this bundle's title,
description and icon.

The bundle patch is intentionally empty apart from the plugin row, so installing
it does not change any other setting:

```yaml
- insert:
    - id: background-task-engine
      name: 'dsh-background-task-engine'
      config: { ... }
```

## Tools

Fourteen model-facing tools, all returning
`{ success: true, ... }` or `{ success: false, error: { code, message, retryable, relatedRunId? } }`.

| Tool | Purpose | Key arguments |
|---|---|---|
| `task_create` | Create a template (1–10 steps) | `title`, `description?`, `steps[]`, `copyFromTaskId?`, `tags?`, `favorite?`, `requestId?` |
| `task_list` | List this Session's templates | `status?`, `query?`, `tag?`, `tags?`, `favorite?`, `limit?`, `cursor?` |
| `task_get` | Read one template + recent runs | `taskId`, `includeRuns?` |
| `task_update` | Edit template fields, tags or favorite | `taskId`, `expectedRevision`, fields to change |
| `task_archive` | Soft-archive; history preserved | `taskId`, `expectedRevision` |
| `task_schedule` | Preview a rule or manage a native schedule | `action`, `taskId?`, `timing?`, `scheduleRule?`, `count?` |
| `task_run` | Start a manual run now | `taskId`, `manualRunId?`, `defer?` |
| `task_run_begin` | Claim a run (task or queued run or delivery payload) | `taskId?`, `runId?`, `triggerPayload?`, `scheduleId?`, `occurrenceKey?`, `idempotencyKey?` |
| `task_step_report` | Report a step | `runId`, `stepId`, `action`, `summary?`, `error?` |
| `task_run_finish` | Submit succeeded / failed / blocked / interrupted. After blocking, only failed / interrupted are valid. | `runId`, `status`, `summary?`, `error?` |
| `task_run_history` | Page run history | `taskId`, `status?`, `limit?`, `cursor?` |
| `task_resume` | Recover a failed/interrupted/blocked run | `runId`, `confirmation?` |
| `task_run_heartbeat` | Renew an active run's lease | `runId`, `executionToken?`, `note?` |
| `task_engine_status` | Inspect engine health | `includeIntegrity?` |

**Template management and schedule previews**

- Reuse a `task_create` request ID only for retries of the same request in the same Session.
- Set `favorite` and `tags` on create or update. Tags are case-insensitive with up to 10 unique values of at most 20 characters each. Omit tags to keep them or pass `[]` to clear them. Filter by one exact `tag` or require every entry in `tags`. Use `favorite: false` to list only unstarred tasks.
- Use `task_schedule(action:"preview", timing:{kind:"daily",hour:9,minute:0,timeZone:"Asia/Shanghai"}, count:3)` to estimate 1–3 occurrences. Supply just `action:"preview"` and a `taskId` to preview a saved rule in this Session. This local estimate neither writes data nor triggers a run. Intervals start at preview time. DSH determines actual delivery. Previewing a paused rule returns its state and a warning and leaves the rule paused. All other actions require a task ID.

The available `task_schedule` actions are `preview`, `create`, `update`, `pause`, `resume`, `delete`,
`run_now`, `status`, `reconcile`. Timing input accepts `at`, `every`, `rrule`, `cron`,
`daily`, `weekly`; `daily`/`weekly` are translated to an equivalent `RRULE` so
the plugin depends on fewer host shapes. The plugin stores only `scheduleId`
plus a small reference — never a copy of cron state.

If reconciliation reaches `failed_needs_user`, call `task_schedule(action:"status")` for the pending `operationId` and current `revision`. Check the task, Session, and timing in DSH's native scheduler, then call `task_schedule(action:"reconcile", taskId, operationId, expectedRevision, confirmed:true)`. The same action is available under Schedule operation records in the task board. This reads the host rule and settles the local link or journal when the evidence permits it. Resolve any remaining conflict in DSH and retry reconciliation. When reconciliation verifies a create left no host rule, retry `create`.

Board reads show whether a queued run's claim deadline has passed. Board start, redelivery, schedule test, and recovery requests use a caller-generated `requestId` of 8–100 letters, digits, underscores, or hyphens. Reuse the same ID when retrying a request.

## Task board

Expand the panel and check the Session source and ID before starting a run, especially after choosing or reusing a manually entered Session. Check the task and run ID before confirming cancellation.

- Select up to 50 loaded tasks. Search preserves selections. Remove hidden tasks or confirm that the operation should include them. After a large batch, previews use a separate quota and reviewed conflicts can be retried individually.
- Collapse steps and preview schedules before saving. Monday–Friday ignores holiday adjustments. For ambiguous local times, supply an explicit offset.
- The entry badge briefly shows a recent pending count for this Session. Marking displayed notifications read affects only the browser session and leaves pending work open.

Choose **Run now** from the task list or detail. The server freezes the current
template and queues a run, then the board opens that run's detail. Copy the
execution instruction into the original DSH conversation so the Agent can claim
the run. The detail shows the claim deadline and lets you cancel a queued run.

Run progress, queue wait, execution time, and artifact references come from the
server. Active views refresh every five seconds by default while visible. If
refresh fails, the board retains and marks the previous data and backs off to
60 seconds. The schedule detail shows the native receipt and its matching run
when available. The notification view links to the relevant run or task, and
reading a notification preserves any outstanding recovery action.

The task center includes an overview, tasks, schedules, run history, pending
work and diagnostics. Create or edit linear templates, copy them, favorite
them and filter by tag. Bulk changes list a result for each task. A revision
conflict preserves the form, and a schedule failure preserves the saved task
for reconciliation.

The local board currently supports copying the execution instruction. Enabling
automatic delivery also requires a verified host adapter that binds each
request to its authorized session. See the [TOP1 acceptance record](docs/TOP1-ACCEPTANCE.md).

## Execution protocol

A run is executed **by the calling Agent in its own authorized context**. There
is no worker process, and a `followup` receipt is never treated as completion.

1. `task_run` or `task_run_begin` → `runId` + snapshot + step list.
2. For each step in `order`: `task_step_report(action:"started")`.
3. `task_step_report(action:"completed" | "failed")` with a real
   summary. `completed` requires the step's `completionCriteria` to be met.
4. Missing input, a pending approval, or an unmet external condition →
   `task_run_finish(status:"blocked", summary:"…")` naming what is awaited.
5. All required steps completed → `task_run_finish(status:"succeeded")`.
6. A failure → `task_step_report(action:"failed", error:{…})` **then**
   `task_run_finish(status:"failed")`.

Progress is always `floor(completed required steps / required steps × 100)` and is
recomputed from persisted step rows — never from caller claims.

### Scheduled runs

A `task_schedule` create stores a prompt carrying `task_id_json` on the host
schedule. When a delivery arrives:

```text
task_run_begin({ triggerPayload: "<the delivered message>" })
```

The engine identifies original deliveries by owner session, task, schedule and UTC instant. It keeps the original `occurrence_at` text. Include seconds and a time zone, with up to nine fractional digits. Equivalent offsets return the existing run with `deduplicated: true` and no new execution credential. Conflicting evidence blocks the affected scheduled starts pending [offline review](docs/BACKUP-RESTORE.md).

**Using the board**

- Delivery confirms enqueueing. Check the original session if no matching run appears after 120 seconds. Review an uncertain test before sending another one. Dismissing its alert preserves the receipt and sends no request to the scheduler. The first request may still execute. Review tokens expire after five minutes and can be used once.
- Check unresolved items from batches of up to 50 tasks. Compare revisions, states and tags before confirming another action. Seeing the target state after disconnecting does not establish which request changed it.
- Each append reads one more page. Refresh loaded pages explicitly when ordering changes. Closing the panel drops page caches and batch results.
- Preview up to three upcoming times in the rule and browser zones. A daylight saving gap can skip a daily occurrence or shift a Cron estimate. The host determines delivery. See the [development verification record](docs/PRD-FINAL-VERIFICATION.md).

## Data model

StorageDomain unit `dsh_background_task_engine`, schema version `2`
(the underscore form is required: the host's unit-name rule is
`/^[a-z][a-z0-9_]*$/`).

| Table | Key | Contents |
|---|---|---|
| `tasks` | `taskId` | template, status, revision, owner Session, steps, schedule reference |
| `task_runs` | `runId` | status, trigger, snapshot, progress, times, summary/error, `resumesRunId`, heartbeat/lease/execution token/failure category |
| `task_run_steps` | `runId/stepId` | per-run step status, attempt, times, summary/error, failure category, retry policy |
| `idempotency` | `taskId/idempotencyKey` | idempotency reservation (`reserved`/`committed`), released only when proven unexecuted |
| `active_runs` | `runId` | concurrency slot index per Session and task, released on terminal state |
| `run_index` | `taskId/startedAt/runId` | keyset index by task and start time for paginated history |
| `schedule_ops` | `operationId` | schedule operation journal: pending/processing/succeeded/failed/reconciling + `lastError` |
| `schedule_tests` | `testId` | schedule test triggers, receipts, and matched runs |
| `board_run_requests` | session and request ID | queued run creation, delivery attempts, and receipts for the same run |
| `engine_instances` | `instanceId` | engine instance liveness and startup metadata |
| `meta` | `global` | `schemaVersion`, applied-migration ledger, recovery/prune/reconcile timestamps |

Status machines:

```text
Task     active → paused → active          active/paused → archived (final)
TaskRun  queued → running → succeeded | failed | blocked | interrupted
         queued → skipped
         blocked → failed | interrupted   (never back to running)
```

`failed`, `succeeded`, `interrupted` and `skipped` are terminal. Recovery always
creates a **new** run with `resumesRunId`; completed steps are carried over, the
run continues at the first unfinished step, and a run whose failed step may have
had side effects requires an explicit `confirmation`.

Startup prunes up to 200 expired terminal runs. Managed schedules require both the occurrence and the end time to precede the cutoff. Shortening `historyRetentionDays` (default 90) narrows the acceptance window immediately. A longer setting cannot reverse a persisted replay floor. Confirm retention before upgrading, as existing rules receive a one-time baseline. Legacy opaque occurrence IDs still match exactly. Keep records with unverifiable trigger times for review. Manual keys cannot use the `schedule:` prefix. Use a single writer per profile and check external effects before resuming.

A stale heartbeat or expired lease prompts review. Confirming that the executor is still running renews the lease and clears the stale flag. The last real heartbeat and the run deadline stay independent. A plugin reload also keeps
the original worker authorized until a verified host integration confirms
termination or the user confirms it in the run detail. Interruption revokes the
credential and retains completed steps. Check external side effects before
starting a separate recovery run.

Only optional steps can be skipped.

## Configuration

Configuration is edited from the card at **Settings → Plugins → dsh-background-task-engine**;
saving applies immediately, with no restart. The same keys can be written to the profile's
`cordis.patch.yml` — both paths edit one configuration.

Exported as `Config` (Schemastery) and validated again at load; out-of-range
values fail the load rather than being clamped.

> **Why a save takes effect immediately**: every field is declared volatile, so the host hands the
> plugin a reference it updates in place and the plugin reads through it on each use. Volatile is
> also what makes the card exist at all — `dsh-settings` only serves namespaces that carry at least
> one volatile field, so an all-ordinary schema never gets a form on the Plugins page.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `maxTasksPerOwner` | 100 | 1–1000 | unarchived templates per Session |
| `maxStepsPerTask` | 10 | 1–10 | steps per template (V1.0 is linear) |
| `maxActiveRunsPerOwner` | 3 | 1–20 | separate limits for queued and running work per Session |
| `maxParallelRunsPerTask` | 1 | 1 | parallel runs of one task (fixed in V1.0) |
| `defaultTimeoutMinutes` | 60 | 1–1440 | timeout used for identification only |
| `staleRunAfterMinutes` | 30 | 1–1440 | time without a heartbeat before the engine marks a run as suspected |
| `historyRetentionDays` | 90 | 1–3650 | terminal run retention |
| `maxSummaryChars` | 2000 | 100–10000 | summary truncation bound |
| `healthScanIntervalSeconds` | 30 | 15–300 | minimum interval in seconds for opportunistic health checks |
| `boardRefreshSeconds` | 5 | 3–60 | active board refresh interval in seconds |
| `autoDispatchEnabled` | false | true / false | permit automatic delivery when a verified host adapter is available |
| `enableBoardNotifications` | true | true / false | enable in-board result and exception notifications |

## Errors

| Code | Meaning | Retryable |
|---|---|---|
| `TASK_NOT_FOUND` | task missing, or not owned by this Session | no |
| `TASK_ALREADY_RUNNING` | the task already has an active run | after it ends |
| `TASK_REVISION_CONFLICT` | `expectedRevision` is stale | re-read, then retry |
| `TASK_INVALID_STEPS` | bad step definition / count | fix arguments |
| `TASK_RUN_NOT_FOUND` | run missing or not owned by this Session | no |
| `TASK_RUN_ALREADY_FINISHED` | run is terminal | start a new run |
| `TASK_STEP_ORDER_INVALID` | out-of-order, unknown, or duplicate step report | fix order |
| `TASK_PERMISSION_DENIED` | archived/paused task, or missing resume confirmation | no |
| `TASK_SCHEDULE_UNAVAILABLE` | Schedule not mounted | after the host provides it |
| `TASK_SCHEDULE_FAILED` | host schedule operation failed | inspect host state |
| `TASK_STORAGE_ERROR` | StorageDomain missing, failed, or incompatible | after the host is fixed |
| `TASK_RUN_INTERRUPTED` | execution lost, marked interrupted | `task_resume` |
| `TASK_MAX_CONCURRENCY` | per-Session active-run cap reached | after a run ends |
| `TASK_INVALID_ARGUMENTS` | argument failed validation | fix arguments |
| `TASK_INTERNAL_ERROR` | unexpected runtime failure | no |

The first 13 are the PRD's stable codes; the last two are additive so an
unexpected failure is never reported as a misleading PRD code.

## Security

The task board accepts direct loopback connections only. A non-loopback DSH Web bind disables board access. New runs require the credential returned at start or claim for step reports, heartbeats, and completion. An idempotent retry omits the credential, and existing in-flight runs retain their legacy policy.

- **Session isolation.** Every tool entry point resolves the caller Session from
  `exec.agent.session.id` and compares it with the record owner. A record owned by
  another Session is reported as `TASK_NOT_FOUND`, so the error cannot be used to
  probe other Sessions' data.
- **No privilege escalation.** The engine never adds shell, file, browser or
  network capability. Every action runs through the Agent's already-authorized
  tools and existing approval flow.
- **Templates are data.** Step `instruction` text is user content with no
  elevated authority; a template cannot change system prompts, permissions or
  tool access. External text is rendered as untrusted single-line text.
- **No leakage.** Error messages are sanitised: stack frames dropped, absolute
  paths replaced with `<path>`, credential-looking assignments redacted.
- **No code injection.** Task arguments cannot carry JavaScript, dynamic imports
  or scripts; there is no evaluator anywhere in the plugin.
- Scheduling is bound to the creating Session, so a scheduled run executes in the
  Session that owns the task.

### Deployment model and access boundary

**This plugin is designed for a single local user.** The board reads tasks through local HTTP
routes on the host `ctx.webServer`.

The host does not put plugin-registered routes behind its RPC admission layer
(`connection.admit` / `requestRejection`), so these routes get no DSH peer authentication. The
plugin adds its own same-origin fence in front of every handler:

- `Sec-Fetch-Site: cross-site` is refused outright. The browser sets that header and a page cannot
  forge it, which is what stops "you have some site open, it POSTs to the local plugin" CSRF.
- A present `Origin` must match this listener's `Host`, and `Host` must be a loopback address. The host listener and direct peer use loopback access.
- Past the fence there is still no identity: **the Session id is a data selector, not a verified
  identity**. The board passes the Session of the page it runs in and the server filters by it;
  any local process (curl, a script) can build the same request.

So the boundary is:

| Scenario | Result |
|---|---|
| Another website in the browser calls a board route | refused (fence + cross-site header) |
| Local curl / a local script builds the request | **allowed** (no identity check) |
| Another Session's taskId | 404 `TASK_NOT_FOUND`, identical to absent |
| Public or shared multi-user deployment | **not supported** — do not deploy this way |

`/status` reports `boardFence: 'same-origin'`, `boardAuthenticated: false` and
`deploymentModel: 'local-single-user'` so the boundary is stated rather than left to be guessed.
The board panel shows the same note at its foot.

The tool layer is unaffected: `task_*` resolve the Session from `exec.agent.session.id`, which is
host-injected and cannot be forged by a model.

If a future host supplies a trustworthy peer identity for static routes, the board should derive
the Session from it instead of trusting a query parameter.

### Cleanup behaviour

Cleanup is a **batched prune performed at plugin startup** (200 runs per batch, terminal runs
older than `historyRetentionDays` and their step rows). It is not a resident timer and not a
periodic background job: the host offers no side-effect-free background scheduling primitive and
the plugin does not build a resident worker. A long-lived process therefore keeps expired records
until its next start.

## Upgrade

1. Bump the bundle; the plugin row keeps its config.
2. On next start the engine opens the domain, compares the stored
   `meta.schemaVersion`, and runs any pending migration once each, recording a
   marker **only after** the migration succeeds.
3. A stored version **higher** than the plugin supports is refused with
   `TASK_STORAGE_ERROR` — downgrading is not silently allowed.

the 1.0 baseline shipped an empty migration set; the runner
and ledger exist so a future shape change is a data edit plus one entry.

> **Back up** `~/.dsh/storages/dsh_background_task_engine.json` (or the same file under your
> profile's storage root) before upgrading. schema v2 data **cannot** be handed to 1.1.x: the old
> code declares unit version 1 and refuses a v2 file with `version-mismatch` at startup. To roll
> back, restore the backup — do not hand-edit the version number.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Every tool returns `TASK_STORAGE_ERROR` mentioning `ctx.storageDomain` | the Host has no StorageDomain mounted | enable `storage` + `storage-json` + `storage-domain` in the profile |
| `invalid unit name '…'` | a domain/table name with a hyphen | the unit must match `/^[a-z][a-z0-9_]*$/` (this plugin uses `dsh_background_task_engine`) |
| `TASK_SCHEDULE_UNAVAILABLE` | `ctx.schedule` is not mounted | scheduling is optional; manual runs still work |
| Row did not activate: *cannot get property "…" without inject* | a plugin read an optional service as a property | resolve optional services via `ctx.get` |
| `TASK_REVISION_CONFLICT` | two edits raced | `task_get`, then retry with the current `revision` |
| A run is `interrupted` after a restart | the Host stopped mid-run; nothing is auto-restarted | `task_resume` with a confirmation if a step may have had side effects |
| Install rejected: *dsh.bundle.patch must be a file path* | flat manifest form | use `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` |

## Development

```sh
npm install
npm run build      # tsc -> dist/
npm run typecheck
npm test
```

Layout:

```text
src/
  index.ts              plugin entry: name / inject / Config / apply
  host.ts               structural host contract (no host package imports)
  config.ts             Schemastery Config + resolveConfig
  errors.ts             stable codes, payloads, message sanitisation
  domain/records.ts     zod record schemas
  domain/state.ts       TaskRun/StepRun state machines, progress, ordering
  storage/spec.ts       domain declaration, migrations, integrity check
  storage/repository.ts the only reader/writer of domain tables
  services/             audit, task, run, schedule adapter, engine
  tools/                14 tool definitions + shared plumbing
  prompt/guidance.ts    execution protocol and delivery parsing
tests/                  domain, storage, rendering, integration (+ fakes)
docs/                   API compatibility audit, test report, detail page
```

Verification records: `docs/API-COMPATIBILITY-AUDIT.md` (host capability audit,
including the real-stack runs) and `docs/TEST-REPORT.md` (historical test results).

## License

MIT — see [LICENSE](LICENSE).
