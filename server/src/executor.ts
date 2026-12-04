import type { TaskDef, TaskStatus, TaskType } from './domain.js';
import { TERMINAL_TASK_STATUSES } from './domain.js';
import type { EventBus } from './events.js';
import { abortableSleep, defaultRunners, type TaskRunner } from './runners.js';
import type { RunRow, Store, TaskRunRow } from './store.js';

export interface ExecutorOptions {
  /** Max tasks executing at once across all runs. */
  maxConcurrentTasks?: number;
  /** Max runs in the "running" state at once; the rest stay queued (FIFO). */
  maxConcurrentRuns?: number;
  /** Retry backoff: base * 2^(attempt-1). */
  retryBaseDelayMs?: number;
  /** Safety-net rescheduling interval. 0 disables it. */
  tickIntervalMs?: number;
  runners?: Partial<Record<TaskType, TaskRunner>>;
  logger?: Pick<Console, 'info' | 'error'>;
}

class TimeoutError extends Error {}
class CancelledError extends Error {}
class ShutdownError extends Error {}

const FAILED_UPSTREAM: ReadonlySet<TaskStatus> = new Set(['failed', 'skipped', 'cancelled']);

interface ActiveTask {
  runId: string;
  controller: AbortController;
}

/**
 * Event-driven DAG scheduler.
 *
 * `schedule()` is synchronous and idempotent: it reads state from SQLite,
 * applies transitions in a transaction, and dispatches ready tasks. It is
 * called whenever something changes (run queued, task finished, cancel) plus
 * on a slow safety tick. Because Node runs it to completion without
 * interleaving, and because every DB transition is guarded on the expected
 * current status, a task can never be dispatched twice nor have a terminal
 * state overwritten.
 */
export class Executor {
  private readonly active = new Map<number, ActiveTask>();
  private readonly runners: Record<TaskType, TaskRunner>;
  private readonly maxTasks: number;
  private readonly maxRuns: number;
  private readonly retryBaseDelayMs: number;
  private readonly tickIntervalMs: number;
  private readonly log: Pick<Console, 'info' | 'error'>;
  private ticker: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    opts: ExecutorOptions = {},
  ) {
    this.runners = { ...defaultRunners, ...opts.runners };
    this.maxTasks = opts.maxConcurrentTasks ?? 8;
    this.maxRuns = opts.maxConcurrentRuns ?? 4;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 1000;
    this.tickIntervalMs = opts.tickIntervalMs ?? 5000;
    this.log = opts.logger ?? console;
  }

  get activeTaskCount(): number {
    return this.active.size;
  }

  start(): void {
    this.stopped = false;
    const requeued = this.store.requeueInterruptedTasks();
    if (requeued.length) this.log.info(`[executor] re-queued ${requeued.length} task(s) interrupted by a restart`);
    if (this.tickIntervalMs > 0) {
      this.ticker = setInterval(() => this.schedule(), this.tickIntervalMs);
      this.ticker.unref();
    }
    this.schedule();
  }

  /**
   * Stops dispatching and aborts in-flight tasks *without* recording a
   * terminal state, so they are re-queued on next start.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    for (const { controller } of this.active.values()) controller.abort(new ShutdownError('Server shutting down'));
    const deadline = Date.now() + 5000;
    while (this.active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  }

  enqueue(pipelineId: string) {
    const run = this.store.createRun(pipelineId);
    this.bus.publish({ type: 'run', run });
    this.schedule();
    return this.store.getRunSummary(run.id)!;
  }

  cancel(runId: string): boolean {
    const row = this.store.getRunRow(runId);
    if (!row || !this.store.cancelRun(runId)) return false;
    // Pending tasks were cancelled in the same transaction; emit them.
    for (const t of this.store.taskRunsFor(runId)) if (t.status === 'cancelled') this.emitTask(row, t.id);
    for (const { runId: id, controller } of this.active.values()) {
      if (id === runId) controller.abort(new CancelledError('Run was cancelled'));
    }
    this.emitRun(runId);
    this.schedule();
    return true;
  }

  schedule(): void {
    if (this.stopped) return;
    try {
      this.scheduleUnsafe();
    } catch (e) {
      // Never let a scheduling bug crash the process; the safety tick retries.
      this.log.error('[executor] scheduling pass failed', e);
    }
  }

  private scheduleUnsafe(): void {
    const changedRuns = new Set<string>();
    const changedTasks: Array<{ run: RunRow; taskId: number }> = [];
    const ready: Array<{ run: RunRow; task: TaskRunRow; def: TaskDef }> = [];

    this.store.transaction(() => {
      // 1. Promote queued runs (FIFO) while there is run capacity.
      const free = this.maxRuns - this.store.countRunsWithStatus('running');
      if (free > 0) {
        for (const run of this.store.runsWithStatus('queued', free)) {
          if (this.store.markRunStarted(run.id)) changedRuns.add(run.id);
        }
      }

      // 2. For each running run: propagate skips, collect ready tasks, finalize.
      for (const run of this.store.runsWithStatus('running')) {
        const defs = JSON.parse(run.definition) as TaskDef[]; // topologically sorted
        const tasks = this.store.taskRunsFor(run.id);
        const byName = new Map(tasks.map((t) => [t.name, t]));

        // Topological order means one pass is enough for skips to cascade.
        for (const def of defs) {
          const task = byName.get(def.name)!;
          if (task.status !== 'pending') continue;
          const blocker = def.dependsOn.map((d) => byName.get(d)!).find((d) => FAILED_UPSTREAM.has(d.status));
          if (blocker) {
            const reason = `Skipped because upstream task "${blocker.name}" ${blocker.status === 'skipped' ? 'was skipped' : blocker.status}`;
            if (this.store.markTaskSkipped(task.id, reason)) {
              task.status = 'skipped';
              changedTasks.push({ run, taskId: task.id });
              changedRuns.add(run.id);
            }
          } else if (def.dependsOn.every((d) => byName.get(d)!.status === 'succeeded')) {
            ready.push({ run, task, def });
          }
        }

        if (tasks.every((t) => TERMINAL_TASK_STATUSES.has(t.status))) {
          const failed = tasks.filter((t) => t.status === 'failed').map((t) => t.name);
          const error = failed.length
            ? `${failed.length} task${failed.length > 1 ? 's' : ''} failed: ${failed.join(', ')}`
            : null;
          if (this.store.finishRun(run.id, failed.length ? 'failed' : 'succeeded', error)) changedRuns.add(run.id);
        }
      }
    });

    for (const { run, taskId } of changedTasks) this.emitTask(run, taskId);
    for (const id of changedRuns) this.emitRun(id);

    // 3. Dispatch ready tasks (oldest run first) up to the global task limit.
    for (const { run, task, def } of ready) {
      if (this.active.size >= this.maxTasks) break;
      this.dispatch(run, task, def);
    }

    // A run that finished frees a run slot; one that started may have work.
    if (changedRuns.size && [...changedRuns].some((id) => this.store.getRunRow(id)?.status !== 'running')) {
      if (this.store.countRunsWithStatus('queued') > 0) queueMicrotask(() => this.schedule());
    }
  }

  private dispatch(run: RunRow, task: TaskRunRow, def: TaskDef): void {
    if (!this.store.markTaskStarted(task.id)) return;
    const controller = new AbortController();
    this.active.set(task.id, { runId: run.id, controller });
    this.emitTask(run, task.id);
    this.emitRun(run.id);

    void this.execute(run, task.id, def, controller)
      .catch((e) => {
        // execute() handles its own errors; this is a last-resort guard so a
        // bug can't leave the task stuck in "running" forever.
        this.log.error(`[executor] task ${task.id} crashed`, e);
        this.store.finishTask(task.id, 'failed', { error: `Internal executor error: ${(e as Error).message}` });
      })
      .finally(() => {
        this.active.delete(task.id);
        this.emitTask(run, task.id);
        this.emitRun(run.id);
        this.schedule();
      });
  }

  private async execute(run: RunRow, taskId: number, def: TaskDef, controller: AbortController): Promise<void> {
    const runner = this.runners[def.type];
    const maxAttempts = def.retries + 1;
    const log = (msg: string) => {
      this.store.appendLog(taskId, msg);
      this.emitTask(run, taskId);
    };
    let lastError = 'Unknown error';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (controller.signal.aborted) break;
      this.store.recordAttempt(taskId, attempt);
      log(`Attempt ${attempt}/${maxAttempts} started`);
      try {
        const output = await this.runAttempt(runner, def, controller.signal, attempt, log);
        log(`Attempt ${attempt} succeeded`);
        this.store.finishTask(taskId, 'succeeded', { output });
        return;
      } catch (e) {
        if (controller.signal.aborted) break;
        lastError = e instanceof Error ? e.message : String(e);
        log(`Attempt ${attempt} failed: ${lastError}`);
        if (attempt < maxAttempts) {
          const delay = this.retryBaseDelayMs * 2 ** (attempt - 1);
          log(`Retrying in ${delay}ms`);
          try {
            await abortableSleep(delay, controller.signal);
          } catch {
            break;
          }
        }
      }
    }

    const reason = controller.signal.reason;
    if (reason instanceof ShutdownError) {
      // Leave it "running"; requeueInterruptedTasks() picks it up on restart.
      return;
    }
    if (controller.signal.aborted) {
      log('Cancelled');
      this.store.finishTask(taskId, 'cancelled', { error: 'Run was cancelled while this task was running' });
      return;
    }
    this.store.finishTask(taskId, 'failed', {
      error: maxAttempts > 1 ? `${lastError} (gave up after ${maxAttempts} attempts)` : lastError,
    });
  }

  /** One attempt with its own timeout, linked to the task-level abort signal. */
  private runAttempt(
    runner: TaskRunner,
    def: TaskDef,
    parent: AbortSignal,
    attempt: number,
    log: (msg: string) => void,
  ): Promise<string> {
    const ac = new AbortController();
    const onParentAbort = () => ac.abort(parent.reason);
    parent.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => ac.abort(new TimeoutError(`Timed out after ${def.timeoutMs}ms`)), def.timeoutMs);

    // Race the runner against the signal so a runner that ignores abort can't hang us.
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => reject(ac.signal.reason);
      ac.signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => runner(def, { signal: ac.signal, log, attempt }))
        .then(resolve, reject)
        .finally(() => ac.signal.removeEventListener('abort', onAbort));
    }).finally(() => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    });
  }

  private emitTask(run: RunRow, taskId: number): void {
    const task = this.store.getTaskRun(taskId);
    if (task) this.bus.publish({ type: 'task', runId: run.id, pipelineId: run.pipeline_id, task });
  }

  private emitRun(runId: string): void {
    const run = this.store.getRunSummary(runId);
    if (run) this.bus.publish({ type: 'run', run });
  }
}
