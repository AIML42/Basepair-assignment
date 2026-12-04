import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import type { PipelineInput, RunDetail, TaskDef } from '../src/domain.js';
import { PipelineInputSchema } from '../src/domain.js';
import { EventBus, type ServerEvent } from '../src/events.js';
import { Executor, type ExecutorOptions } from '../src/executor.js';
import { abortableSleep, type TaskRunner } from '../src/runners.js';
import { Store } from '../src/store.js';

type Spec = { name: string; deps?: string[]; ms?: number; fail?: boolean; retries?: number; timeoutMs?: number };

function pipeline(name: string, specs: Spec[]): PipelineInput {
  return PipelineInputSchema.parse({
    name,
    tasks: specs.map((s) => ({
      name: s.name,
      type: 'sleep',
      dependsOn: s.deps ?? [],
      retries: s.retries ?? 0,
      timeoutMs: s.timeoutMs ?? 5000,
      config: { durationMs: s.ms ?? 20, failureRate: s.fail ? 1 : 0 },
    })),
  });
}

/** Deterministic runner that records execution intervals and peak concurrency. */
function recordingRunner() {
  const intervals = new Map<string, { start: number; end: number }>();
  let current = 0;
  let peak = 0;
  const runner: TaskRunner = async (task: TaskDef, { signal }) => {
    if (task.type !== 'sleep') throw new Error('unexpected');
    current++;
    peak = Math.max(peak, current);
    const start = performance.now();
    try {
      await abortableSleep(task.config.durationMs, signal);
      if (task.config.failureRate >= 1) throw new Error(`boom in ${task.name}`);
      return 'ok';
    } finally {
      current--;
      intervals.set(task.name, { start, end: performance.now() });
    }
  };
  return { runner, intervals, peak: () => peak };
}

const executors: Executor[] = [];

function setup(opts: ExecutorOptions = {}, store = new Store(openDb(':memory:'))) {
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const executor = new Executor(store, bus, { retryBaseDelayMs: 5, tickIntervalMs: 0, logger: { info() {}, error() {} }, ...opts });
  executors.push(executor);
  executor.start();
  return { store, executor, events };
}

async function waitForRun(store: Store, runId: string, timeoutMs = 3000): Promise<RunDetail> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = store.getRun(runId)!;
    if (!['queued', 'running'].includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run still ${run.status}: ${JSON.stringify(run.tasks.map((t) => [t.name, t.status]))}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const statuses = (run: RunDetail) => Object.fromEntries(run.tasks.map((t) => [t.name, t.status]));

afterEach(async () => {
  await Promise.all(executors.splice(0).map((e) => e.stop()));
});

describe('Executor', () => {
  it('respects dependencies and runs independent tasks concurrently', async () => {
    const rec = recordingRunner();
    const { store, executor } = setup({ runners: { sleep: rec.runner } });
    const p = store.createPipeline(
      pipeline('diamond', [
        { name: 'a', ms: 30 },
        { name: 'b', deps: ['a'], ms: 60 },
        { name: 'c', deps: ['a'], ms: 60 },
        { name: 'd', deps: ['b', 'c'], ms: 10 },
      ]),
    );
    const run = await waitForRun(store, executor.enqueue(p.id).id);

    expect(run.status).toBe('succeeded');
    const iv = rec.intervals;
    expect(iv.get('b')!.start).toBeGreaterThanOrEqual(iv.get('a')!.end);
    expect(iv.get('c')!.start).toBeGreaterThanOrEqual(iv.get('a')!.end);
    expect(iv.get('d')!.start).toBeGreaterThanOrEqual(Math.max(iv.get('b')!.end, iv.get('c')!.end));
    // b and c overlap in time
    expect(iv.get('b')!.start).toBeLessThan(iv.get('c')!.end);
    expect(rec.peak()).toBe(2);
    expect(run.progress).toMatchObject({ total: 4, succeeded: 4 });
    for (const t of run.tasks) {
      expect(t.startedAt).not.toBeNull();
      expect(t.finishedAt! >= t.startedAt!).toBe(true);
    }
  });

  it('skips downstream of a failure but lets independent branches finish', async () => {
    const { store, executor } = setup({ runners: { sleep: recordingRunner().runner } });
    const p = store.createPipeline(
      pipeline('partial-failure', [
        { name: 'root' },
        { name: 'bad', deps: ['root'], fail: true },
        { name: 'after-bad', deps: ['bad'] },
        { name: 'after-after', deps: ['after-bad'] },
        { name: 'independent', deps: ['root'], ms: 80 },
      ]),
    );
    const run = await waitForRun(store, executor.enqueue(p.id).id);

    expect(run.status).toBe('failed');
    expect(run.error).toBe('1 task failed: bad');
    expect(statuses(run)).toEqual({
      root: 'succeeded',
      bad: 'failed',
      'after-bad': 'skipped',
      'after-after': 'skipped',
      independent: 'succeeded',
    });
    const byName = Object.fromEntries(run.tasks.map((t) => [t.name, t]));
    expect(byName.bad.error).toBe('boom in bad');
    expect(byName['after-bad'].error).toMatch(/upstream task "bad" failed/);
    expect(byName['after-after'].error).toMatch(/upstream task "after-bad" was skipped/);
  });

  it('retries with backoff and records attempts', async () => {
    let calls = 0;
    const flaky: TaskRunner = async () => {
      calls++;
      if (calls < 3) throw new Error(`transient #${calls}`);
      return 'finally';
    };
    const { store, executor } = setup({ runners: { sleep: flaky } });
    const p = store.createPipeline(pipeline('flaky', [{ name: 'x', retries: 3 }]));
    const run = await waitForRun(store, executor.enqueue(p.id).id);

    expect(run.status).toBe('succeeded');
    expect(run.tasks[0]).toMatchObject({ attempts: 3, maxAttempts: 4, output: 'finally', error: null });
    expect(run.tasks[0].logs).toMatch(/Attempt 1 failed: transient #1/);
    expect(run.tasks[0].logs).toMatch(/Retrying in/);
  });

  it('fails a task after exhausting retries with a clear message', async () => {
    const { store, executor } = setup({ runners: { sleep: recordingRunner().runner } });
    const p = store.createPipeline(pipeline('hopeless', [{ name: 'x', fail: true, retries: 2 }]));
    const run = await waitForRun(store, executor.enqueue(p.id).id);
    expect(run.tasks[0]).toMatchObject({ status: 'failed', attempts: 3 });
    expect(run.tasks[0].error).toBe('boom in x (gave up after 3 attempts)');
  });

  it('times out a runner that ignores its abort signal', async () => {
    const hang: TaskRunner = () => new Promise(() => {});
    const { store, executor } = setup({ runners: { sleep: hang } });
    const p = store.createPipeline(pipeline('hang', [{ name: 'x', timeoutMs: 100 }]));
    const run = await waitForRun(store, executor.enqueue(p.id).id);
    expect(run.status).toBe('failed');
    expect(run.tasks[0].error).toBe('Timed out after 100ms');
    expect(executor.activeTaskCount).toBe(0);
  });

  it('treats a synchronously throwing runner as a task failure', async () => {
    const broken = (() => {
      throw new TypeError('kaboom');
    }) as unknown as TaskRunner;
    const { store, executor } = setup({ runners: { sleep: broken } });
    const p = store.createPipeline(pipeline('sync-throw', [{ name: 'x' }, { name: 'y', deps: ['x'] }]));
    const run = await waitForRun(store, executor.enqueue(p.id).id);
    expect(statuses(run)).toEqual({ x: 'failed', y: 'skipped' });
    expect(run.tasks[0].error).toBe('kaboom');
  });

  it('cancels a running run: in-flight and pending tasks are cancelled, nothing else starts', async () => {
    const rec = recordingRunner();
    const { store, executor } = setup({ runners: { sleep: rec.runner } });
    const p = store.createPipeline(
      pipeline('cancel-me', [
        { name: 'slow', ms: 2000 },
        { name: 'next', deps: ['slow'] },
      ]),
    );
    const { id } = executor.enqueue(p.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.getRun(id)!.tasks[0].status).toBe('running');

    expect(executor.cancel(id)).toBe(true);
    const run = await waitForRun(store, id);
    expect(run.status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 30));
    expect(statuses(store.getRun(id)!)).toEqual({ slow: 'cancelled', next: 'cancelled' });
    expect(rec.intervals.has('next')).toBe(false);
    expect(executor.cancel(id)).toBe(false); // already finished
  });

  it('honours the global task concurrency limit', async () => {
    const rec = recordingRunner();
    const { store, executor } = setup({ maxConcurrentTasks: 2, runners: { sleep: rec.runner } });
    const p = store.createPipeline(pipeline('wide', ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, ms: 30 }))));
    const run = await waitForRun(store, executor.enqueue(p.id).id);
    expect(run.status).toBe('succeeded');
    expect(rec.peak()).toBe(2);
  });

  it('queues runs FIFO beyond the run concurrency limit', async () => {
    const { store, executor } = setup({ maxConcurrentRuns: 1, runners: { sleep: recordingRunner().runner } });
    const p = store.createPipeline(pipeline('serial', [{ name: 'a', ms: 40 }]));
    const first = executor.enqueue(p.id);
    const second = executor.enqueue(p.id);
    expect(store.getRun(first.id)!.status).toBe('running');
    expect(store.getRun(second.id)!.status).toBe('queued');

    const r1 = await waitForRun(store, first.id);
    const r2 = await waitForRun(store, second.id);
    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');
    expect(r2.startedAt!).toBeGreaterThanOrEqual(r1.finishedAt!);
  });

  it('re-queues tasks interrupted by a restart and completes the run', async () => {
    const store = new Store(openDb(':memory:'));
    const p = store.createPipeline(pipeline('restart', [{ name: 'a' }, { name: 'b', deps: ['a'] }]));
    const run = store.createRun(p.id);
    // Simulate a crash mid-task: run running, task "a" running, no worker alive.
    store.markRunStarted(run.id);
    store.markTaskStarted(store.taskRunsFor(run.id)[0].id);

    setup({ runners: { sleep: recordingRunner().runner } }, store);
    const done = await waitForRun(store, run.id);
    expect(done.status).toBe('succeeded');
    expect(done.tasks[0].logs).toMatch(/Server restarted/);
  });

  it('snapshots the definition so a run is unaffected by later pipeline changes', async () => {
    const { store, executor } = setup({ runners: { sleep: recordingRunner().runner } });
    const p = store.createPipeline(pipeline('snap', [{ name: 'a' }]));
    const { id } = executor.enqueue(p.id);
    store.db.prepare('UPDATE pipelines SET definition = ? WHERE id = ?').run('[]', p.id);
    const run = await waitForRun(store, id);
    expect(run.definition.map((d) => d.name)).toEqual(['a']);
    expect(run.status).toBe('succeeded');
  });

  it('publishes run and task events', async () => {
    const { store, executor, events } = setup({ runners: { sleep: recordingRunner().runner } });
    const p = store.createPipeline(pipeline('events', [{ name: 'a' }]));
    const { id } = executor.enqueue(p.id);
    await waitForRun(store, id);
    const runStatuses = events.filter((e) => e.type === 'run').map((e) => (e as { run: { status: string } }).run.status);
    expect(runStatuses[0]).toBe('queued');
    expect(runStatuses).toContain('running');
    expect(runStatuses.at(-1)).toBe('succeeded');
    const taskStatuses = events.filter((e) => e.type === 'task').map((e) => (e as { task: { status: string } }).task.status);
    expect(taskStatuses).toContain('running');
    expect(taskStatuses.at(-1)).toBe('succeeded');
  });
});
