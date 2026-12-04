# Pipeline Orchestrator

A small workflow-automation system. A **pipeline** is a directed acyclic graph of **tasks**. You define pipelines, queue them for execution, and watch each task run live. Tasks run in dependency order, and independent tasks run concurrently.

- **Backend:** Node 20, TypeScript, Express, SQLite (`better-sqlite3`), Server-Sent Events
- **Frontend:** React 18, Vite, TanStack Query, react-router; hand-written CSS and an SVG DAG renderer (no UI or graph libraries)

---

## Running it

You need **Node ≥ 20.10** (see `.nvmrc`) or **Docker**.

```bash
npm start
```

That one command installs dependencies, builds the UI and starts the server. Open **http://localhost:3000**.

Or with Docker:

```bash
docker compose up --build
```

Then open **http://localhost:3000**. Data persists in a named volume.

On first start, four demo pipelines are seeded so there is something to run straight away:

| Demo | What it shows |
| --- | --- |
| **Nightly ETL** | Fan-in and fan-out. Two extracts run in parallel; the run takes exactly its critical path (~9.5 s), not the sum of its tasks. |
| **Release with flaky tests** | Retries. `integration tests` fails 50% of the time and is retried up to twice, with backoff. |
| **Broken report** | Failure handling. `aggregate` always fails, so its downstream tasks are *skipped*, while the independent `archive raw data` branch still completes. |
| **Service health check** | Real HTTP tasks against this server's own API, including one that expects a 404. |

### Development

```bash
npm install
npm run dev        # API on :3000 (tsx watch) + Vite on :5173 with HMR, proxied /api
npm test           # 26 server tests: DAG validation, executor semantics, API + SSE
npm run typecheck  # server + web
```

### Configuration (env vars)

| Var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_PATH` | `./data/orchestrator.db` | SQLite file (delete it to reset) |
| `MAX_CONCURRENT_TASKS` | `8` | Tasks executing at once, across all runs |
| `MAX_CONCURRENT_RUNS` | `4` | Runs in `running` at once; the rest wait in `queued`, FIFO |
| `SEED_DEMO` | `true` | Seed demo pipelines into an empty database |

---

## Using it

1. **Define** a pipeline under *New pipeline*. You can use the form (each task gets a name, an action, retries, a timeout and "depends on" chips, with a live graph preview) or paste JSON. Dependency chips that would create a cycle are disabled. The server re-validates everything and maps errors back to the offending field.
2. **Queue** it with **Run**, either from the list or from the pipeline page. Queuing twice is fine: runs are independent, and each one snapshots the definition.
3. **Monitor** from the list, which shows every pipeline's latest run status, progress bar, age and duration, all updating live.
4. **Inspect** a run. The run page shows a status-coloured DAG, a Gantt timeline, and a per-task table. The task panel shows status, start and finish times, duration, attempts, the error ("what went wrong"), output and timestamped logs. The first failed task is selected automatically. You can also **cancel** a run that is in progress.

### Task types

Tasks need to *do* something, so there are two built-in actions:

- **`sleep`** (simulated work): waits `durationMs`, then fails with probability `failureRate`. This makes concurrency, retries and failure paths easy to demonstrate.
- **`http`**: makes a `GET`, `HEAD` or `POST` request to a URL. Any 2xx response counts as success, or exactly `expectedStatus` if you set one.

Runners are a single function, `(task, { signal, log, attempt }) => Promise<output>` (see `server/src/runners.ts`). Adding e.g. a shell or container runner means adding a schema variant and a function.

### API

| Method | Path | |
| --- | --- | --- |
| `GET` | `/api/pipelines` | List with each pipeline's latest run summary |
| `POST` | `/api/pipelines` | Create `{ name, description?, tasks: TaskDef[] }` → `201`, `400` with field paths, `409` duplicate name |
| `GET` | `/api/pipelines/:id` | Definition plus the last 25 runs |
| `DELETE` | `/api/pipelines/:id` | `409` if it has queued or running runs |
| `POST` | `/api/pipelines/:id/runs` | Queue a run → `202` and `Location` |
| `GET` | `/api/runs?pipelineId=&limit=` | Run summaries |
| `GET` | `/api/runs/:id` | Run, definition snapshot and per-task state |
| `POST` | `/api/runs/:id/cancel` | `409` if already finished |
| `GET` | `/api/events` | SSE stream of `run`, `task` and `pipeline` events |

```jsonc
// TaskDef
{ "name": "transform", "type": "sleep", "dependsOn": ["extract"],
  "retries": 2, "timeoutMs": 60000,
  "config": { "durationMs": 3000, "failureRate": 0.2 } }
```

---

## Design

```
 React UI ──REST──▶ Express ──▶ Store (SQLite, all SQL) ◀──▶ Executor (scheduler + runners)
    ▲                                                           │
    └──────────── SSE /api/events ◀── EventBus ◀────────────────┘
```

### Execution model

- **Queueing a run** is a single transaction. It snapshots the definition (sorted topologically) onto the run and inserts one `pending` row per task. Editing or deleting the pipeline later can't change a run that is already in progress.
- **`schedule()`** is synchronous and idempotent. In one SQLite transaction it:
  1. promotes `queued` runs, FIFO, while run slots are free;
  2. for each running run, walks the tasks in topological order:
     - a pending task with a `failed`, `skipped` or `cancelled` dependency becomes **`skipped`**, and the reason names the upstream task. Walking in topological order lets skips cascade in one pass.
     - a pending task whose dependencies all `succeeded` is **ready**.
  3. finalises a run once every task is terminal: `succeeded` if all succeeded, otherwise `failed` with a summary such as "1 task failed: aggregate".

  It then dispatches ready tasks, oldest run first, up to `MAX_CONCURRENT_TASKS`. It runs whenever something changes (run queued, task finished, cancel), plus on a 5 s safety tick.
- **A task** runs `retries + 1` attempts. Each attempt has its own timeout, and the delay between attempts backs off exponentially (1 s, 2 s, 4 s…). Every attempt, failure and retry is appended to the task's log.
- **Cancel** marks the run and its pending tasks `cancelled` in one transaction, then aborts in-flight tasks through their `AbortController`.

### Failure handling: why state can't be silently corrupted

- **Guarded transitions.** Every status change is `UPDATE … WHERE status = '<expected>'`. A late result (a task finishing just after a cancel, say) or a duplicate dispatch becomes a no-op and can't overwrite a newer state. Task status is also constrained by a `CHECK` at the schema level.
- **Failure is contained.** A failed task skips only its own downstream tasks; independent branches run to completion. The run is marked `failed`, so a partial success is never reported as success.
- **Runners can't wedge the executor.** A runner that throws (even synchronously) fails the attempt. A runner that ignores its abort signal is raced against the timeout, and any unexpected executor error marks the task `failed` with an "Internal executor error" message instead of leaving it `running` forever. Scheduler exceptions are logged and retried on the next tick rather than crashing the process.
- **Crash recovery.** State lives in SQLite (WAL), not in memory. On startup, tasks left `running` by a dead process are put back to `pending`, with a log line saying so, and the run resumes. I tested this with a `kill -9` mid-task. On graceful shutdown (SIGINT/SIGTERM), in-flight tasks are deliberately *not* marked cancelled, so they resume on the next start.
- **Validation at the edge.** zod schemas plus a graph pass reject duplicate names, unknown, self or repeated dependencies, and cycles (reporting the path, e.g. `a → c → b → a`) before anything is stored.

### Live UI

The server pushes every state change over **Server-Sent Events**. The client patches `task` and `run` events straight into the cached run detail, so the run page updates with no refetch. For list views it batches invalidations to at most one refetch per query every 300 ms. After a reconnect, the client refetches everything, so events missed while disconnected can't leave the screen stale. A 30 s background refetch is the last-resort fallback. A *Live / Reconnecting* indicator sits in the header.

---

## Tradeoffs and what I'd do next

| Decision | Why | Cost / what changes at scale |
| --- | --- | --- |
| **SQLite and an in-process executor** in one Node process | Runs anywhere with one command, with no broker or DB server to set up. Transactions and guarded updates give the correctness guarantees cheaply. Node's single thread makes `schedule()` race-free without locks. | Doesn't scale horizontally. For multiple workers I'd move to Postgres and claim tasks with `SELECT … FOR UPDATE SKIP LOCKED`, adding heartbeats and a lease timeout. The guarded-transition design carries over directly. |
| **At-least-once execution** after a crash | Interrupted tasks are simply re-run. That is simple and correct for idempotent tasks. | Non-idempotent tasks could run twice. A real system would expose an idempotency key or attempt id to runners. There is also no cap on crash-loop re-queues. |
| **Fail-slow** (independent branches continue after a failure) | Do as much useful work as possible, and make the failure obvious in the UI. | Some workflows want fail-fast. That would be a per-pipeline policy: abort in-flight tasks and cancel pending ones on the first failure. |
| **Simulated `sleep` and `http` task types** instead of arbitrary shell commands | Executing user-supplied commands is a security problem I didn't want to half-solve. These two cover every orchestration behaviour (parallelism, failure, retry, timeout). | Real work needs sandboxed runners (containers). The runner interface is already isolated for that. `http` tasks can reach any URL, including internal ones (SSRF); that's fine for a local single-user tool but needs an allowlist if this is ever multi-tenant. |
| **SSE** rather than WebSockets | Updates only flow server → client. SSE is plain HTTP, reconnects automatically and needs no library. | One broadcast stream for everything. With many users or pipelines I'd add per-run or per-user topics and server-side filtering. |
| **Pipelines are immutable** (create and delete, no edit) | Runs snapshot their definition anyway; editing adds UI and versioning work without changing the execution model. | Next step would be versioned definitions (`pipeline_versions`), with runs pointing at a version. |
| **No auth** ("my pipelines" = all pipelines) | Out of scope for a local tool. | Add users and `owner_id` scoping on every query. |
| **Logs stored in a column** (capped at 64 KB, tail kept) | Simple, and fine for demo-sized output. | Real logs belong in a log store or object storage, streamed incrementally. |
| **UI verified manually, not by automated tests** | All of the tricky logic (scheduling, failure semantics, SSE) is covered by server tests. The UI was verified by hand in a browser. | I'd add Playwright smoke tests for the define → run → inspect flow. |

Other things I'd add with more time: pipeline scheduling (cron triggers), run parameters, retry or resume of only the failed part of a run, per-run concurrency limits, pagination for run history, and metrics.

## Repository layout

```
server/src
  domain.ts     zod schemas + DTO types
  dag.ts        validation, cycle detection, topological sort
  store.ts      every SQL statement; guarded state transitions
  executor.ts   scheduler, retries, timeouts, cancel, crash recovery
  runners.ts    sleep / http task implementations
  app.ts        REST + SSE routes, error mapping
  seed.ts       demo pipelines
server/test     dag, executor and API/SSE tests (vitest + supertest)
web/src
  pages/        list, builder, pipeline detail, run inspector
  components/   DagView (layered SVG layout), Timeline, Status, Toast
  lib/live.ts   SSE → React Query cache
```
