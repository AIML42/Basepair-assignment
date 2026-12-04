import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import { topologicalOrder } from './dag.js';
import type {
  Pipeline,
  PipelineInput,
  PipelineListItem,
  RunDetail,
  RunProgress,
  RunStatus,
  RunSummary,
  TaskDef,
  TaskRun,
  TaskStatus,
} from './domain.js';

interface PipelineRow {
  id: string;
  name: string;
  description: string;
  definition: string;
  created_at: number;
}

export interface RunRow {
  id: string;
  pipeline_id: string;
  pipeline_name: string;
  status: RunStatus;
  definition: string;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface TaskRunRow {
  id: number;
  run_id: string;
  name: string;
  position: number;
  status: TaskStatus;
  attempts: number;
  max_attempts: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  output: string | null;
  logs: string;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

const PROGRESS_SQL = `
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id) AS p_total,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'pending') AS p_pending,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'running') AS p_running,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'succeeded') AS p_succeeded,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'failed') AS p_failed,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'skipped') AS p_skipped,
  (SELECT COUNT(*) FROM task_runs t WHERE t.run_id = r.id AND t.status = 'cancelled') AS p_cancelled`;

type RunRowWithProgress = RunRow & Record<`p_${keyof RunProgress}`, number>;

function toRunSummary(r: RunRowWithProgress): RunSummary {
  return {
    id: r.id,
    pipelineId: r.pipeline_id,
    pipelineName: r.pipeline_name,
    status: r.status,
    error: r.error,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    progress: {
      total: r.p_total,
      pending: r.p_pending,
      running: r.p_running,
      succeeded: r.p_succeeded,
      failed: r.p_failed,
      skipped: r.p_skipped,
      cancelled: r.p_cancelled,
    },
  };
}

function toTaskRun(row: TaskRunRow, def: TaskDef | undefined): TaskRun {
  return {
    id: row.id,
    runId: row.run_id,
    name: row.name,
    type: def?.type ?? 'sleep',
    dependsOn: def?.dependsOn ?? [],
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
    output: row.output,
    logs: row.logs,
  };
}

function toPipeline(row: PipelineRow): Pipeline {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tasks: JSON.parse(row.definition),
    createdAt: row.created_at,
  };
}

/**
 * All SQL lives here. Every state transition is a guarded UPDATE
 * (`WHERE status = <expected>`), so a late or duplicate transition becomes a
 * no-op instead of overwriting a newer state.
 */
export class Store {
  constructor(
    readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ---- pipelines ---------------------------------------------------------

  createPipeline(input: PipelineInput): Pipeline {
    const row: PipelineRow = {
      id: randomUUID(),
      name: input.name,
      description: input.description,
      definition: JSON.stringify(input.tasks),
      created_at: this.now(),
    };
    try {
      this.db
        .prepare('INSERT INTO pipelines (id, name, description, definition, created_at) VALUES (@id, @name, @description, @definition, @created_at)')
        .run(row);
    } catch (e) {
      if ((e as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw new ConflictError(`A pipeline named "${input.name}" already exists`);
      }
      throw e;
    }
    return toPipeline(row);
  }

  getPipeline(id: string): Pipeline | null {
    const row = this.db.prepare('SELECT * FROM pipelines WHERE id = ?').get(id) as PipelineRow | undefined;
    return row ? toPipeline(row) : null;
  }

  countPipelines(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM pipelines').get() as { n: number }).n;
  }

  listPipelines(): PipelineListItem[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM runs r WHERE r.pipeline_id = p.id) AS run_count,
                (SELECT r.id FROM runs r WHERE r.pipeline_id = p.id ORDER BY r.seq DESC LIMIT 1) AS latest_run_id
         FROM pipelines p
         ORDER BY p.created_at DESC`,
      )
      .all() as (PipelineRow & { run_count: number; latest_run_id: string | null })[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      taskCount: (JSON.parse(row.definition) as unknown[]).length,
      createdAt: row.created_at,
      runCount: row.run_count,
      latestRun: row.latest_run_id ? this.getRunSummary(row.latest_run_id) : null,
    }));
  }

  deletePipeline(id: string): void {
    this.transaction(() => {
      if (!this.getPipeline(id)) throw new NotFoundError('Pipeline not found');
      const active = this.db
        .prepare("SELECT COUNT(*) AS n FROM runs WHERE pipeline_id = ? AND status IN ('queued','running')")
        .get(id) as { n: number };
      if (active.n > 0) throw new ConflictError('Pipeline has queued or running executions; cancel them first');
      this.db.prepare('DELETE FROM pipelines WHERE id = ?').run(id);
    });
  }

  // ---- runs --------------------------------------------------------------

  /** Snapshots the definition and creates one pending task row per task, atomically. */
  createRun(pipelineId: string): RunSummary {
    const runId = this.transaction(() => {
      const pipeline = this.getPipeline(pipelineId);
      if (!pipeline) throw new NotFoundError('Pipeline not found');
      const ordered = topologicalOrder(pipeline.tasks);
      const id = randomUUID();
      const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM runs').get() as { s: number }).s;
      this.db
        .prepare(
          `INSERT INTO runs (id, seq, pipeline_id, pipeline_name, status, definition, created_at)
           VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(id, seq, pipeline.id, pipeline.name, JSON.stringify(ordered), this.now());
      const insertTask = this.db.prepare(
        "INSERT INTO task_runs (run_id, name, position, status, max_attempts) VALUES (?, ?, ?, 'pending', ?)",
      );
      ordered.forEach((t, i) => insertTask.run(id, t.name, i, t.retries + 1));
      return id;
    });
    return this.getRunSummary(runId)!;
  }

  getRunRow(id: string): RunRow | null {
    return (this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined) ?? null;
  }

  getRunSummary(id: string): RunSummary | null {
    const row = this.db.prepare(`SELECT r.*, ${PROGRESS_SQL} FROM runs r WHERE r.id = ?`).get(id) as
      | RunRowWithProgress
      | undefined;
    return row ? toRunSummary(row) : null;
  }

  getRun(id: string): RunDetail | null {
    const summary = this.getRunSummary(id);
    if (!summary) return null;
    const definition = JSON.parse(this.getRunRow(id)!.definition) as TaskDef[];
    const defs = new Map(definition.map((d) => [d.name, d]));
    const tasks = this.taskRunsFor(id).map((row) => toTaskRun(row, defs.get(row.name)));
    return { ...summary, definition, tasks };
  }

  listRuns(opts: { pipelineId?: string; limit?: number } = {}): RunSummary[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const rows = (
      opts.pipelineId
        ? this.db
            .prepare(`SELECT r.*, ${PROGRESS_SQL} FROM runs r WHERE r.pipeline_id = ? ORDER BY r.seq DESC LIMIT ?`)
            .all(opts.pipelineId, limit)
        : this.db.prepare(`SELECT r.*, ${PROGRESS_SQL} FROM runs r ORDER BY r.seq DESC LIMIT ?`).all(limit)
    ) as RunRowWithProgress[];
    return rows.map(toRunSummary);
  }

  runsWithStatus(status: RunStatus, limit = 1000): RunRow[] {
    return this.db.prepare('SELECT * FROM runs WHERE status = ? ORDER BY seq LIMIT ?').all(status, limit) as RunRow[];
  }

  countRunsWithStatus(status: RunStatus): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?').get(status) as { n: number }).n;
  }

  markRunStarted(id: string): boolean {
    return (
      this.db
        .prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
        .run(this.now(), id).changes === 1
    );
  }

  finishRun(id: string, status: 'succeeded' | 'failed', error: string | null): boolean {
    return (
      this.db
        .prepare("UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'")
        .run(status, error, this.now(), id).changes === 1
    );
  }

  /** Marks the run and all its not-yet-started tasks cancelled. Returns false if already finished. */
  cancelRun(id: string): boolean {
    return this.transaction(() => {
      const now = this.now();
      const changed = this.db
        .prepare(
          "UPDATE runs SET status = 'cancelled', error = 'Cancelled by user', finished_at = ? WHERE id = ? AND status IN ('queued','running')",
        )
        .run(now, id).changes;
      if (!changed) return false;
      this.db
        .prepare(
          "UPDATE task_runs SET status = 'cancelled', error = 'Run was cancelled before this task started', finished_at = ? WHERE run_id = ? AND status = 'pending'",
        )
        .run(now, id);
      return true;
    });
  }

  // ---- task runs ---------------------------------------------------------

  taskRunsFor(runId: string): TaskRunRow[] {
    return this.db.prepare('SELECT * FROM task_runs WHERE run_id = ? ORDER BY position').all(runId) as TaskRunRow[];
  }

  getTaskRun(id: number): TaskRun | null {
    const row = this.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id) as TaskRunRow | undefined;
    if (!row) return null;
    const defs = JSON.parse(this.getRunRow(row.run_id)!.definition) as TaskDef[];
    return toTaskRun(row, defs.find((d) => d.name === row.name));
  }

  markTaskStarted(id: number): boolean {
    return (
      this.db
        .prepare(
          "UPDATE task_runs SET status = 'running', started_at = ?, finished_at = NULL, attempts = 0, error = NULL WHERE id = ? AND status = 'pending'",
        )
        .run(this.now(), id).changes === 1
    );
  }

  markTaskSkipped(id: number, reason: string): boolean {
    return (
      this.db
        .prepare("UPDATE task_runs SET status = 'skipped', error = ?, finished_at = ? WHERE id = ? AND status = 'pending'")
        .run(reason, this.now(), id).changes === 1
    );
  }

  recordAttempt(id: number, attempt: number): void {
    this.db.prepare("UPDATE task_runs SET attempts = ? WHERE id = ? AND status = 'running'").run(attempt, id);
  }

  appendLog(id: number, message: string): void {
    const line = `${new Date(this.now()).toISOString()}  ${message}\n`;
    // Keep the tail if a task is very chatty.
    this.db.prepare('UPDATE task_runs SET logs = substr(logs || ?, -65536) WHERE id = ?').run(line, id);
  }

  finishTask(
    id: number,
    status: 'succeeded' | 'failed' | 'cancelled',
    result: { output?: string | null; error?: string | null },
  ): boolean {
    return (
      this.db
        .prepare("UPDATE task_runs SET status = ?, output = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'")
        .run(status, result.output ?? null, result.error ?? null, this.now(), id).changes === 1
    );
  }

  /**
   * Crash recovery: tasks left "running" by a previous process have no worker
   * any more. Put them back to pending so the scheduler re-dispatches them
   * (at-least-once semantics). Returns the affected rows.
   */
  requeueInterruptedTasks(): TaskRunRow[] {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM task_runs WHERE status = 'running'").all() as TaskRunRow[];
      for (const row of rows) {
        this.db
          .prepare("UPDATE task_runs SET status = 'pending', started_at = NULL, attempts = 0 WHERE id = ? AND status = 'running'")
          .run(row.id);
        this.appendLog(row.id, 'Server restarted while this task was running; it has been re-queued.');
      }
      return rows;
    });
  }
}
