import type { TaskDef, TaskType } from './domain.js';

export interface TaskContext {
  /** Aborted on timeout, run cancellation or shutdown. Runners must honour it. */
  signal: AbortSignal;
  log: (message: string) => void;
  attempt: number;
}

/** Resolves with a short human-readable output, or throws to fail the attempt. */
export type TaskRunner = (task: TaskDef, ctx: TaskContext) => Promise<string>;

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Simulated work: waits `durationMs`, then fails with probability `failureRate`. */
export const sleepRunner: TaskRunner = async (task, { signal, log }) => {
  if (task.type !== 'sleep') throw new Error('sleepRunner received a non-sleep task');
  const { durationMs, failureRate } = task.config;
  log(`Working for ${durationMs}ms`);
  await abortableSleep(durationMs, signal);
  if (failureRate > 0 && Math.random() < failureRate) {
    throw new Error(`Simulated failure (failureRate=${failureRate})`);
  }
  return `Completed after ${durationMs}ms`;
};

/** Calls a URL; any 2xx (or exactly `expectedStatus`) is success. */
export const httpRunner: TaskRunner = async (task, { signal, log }) => {
  if (task.type !== 'http') throw new Error('httpRunner received a non-http task');
  const { url, method, expectedStatus } = task.config;
  const started = Date.now();
  log(`${method} ${url}`);
  let res: Response;
  try {
    res = await fetch(url, { method, signal, redirect: 'follow' });
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    const cause = (e as { cause?: { message?: string } }).cause?.message;
    throw new Error(`Request to ${url} failed: ${cause ?? (e as Error).message}`);
  }
  const body = method === 'HEAD' ? '' : (await res.text()).slice(0, 300);
  const ok = expectedStatus ? res.status === expectedStatus : res.ok;
  const elapsed = Date.now() - started;
  if (!ok) {
    const expected = expectedStatus ? ` (expected ${expectedStatus})` : '';
    throw new Error(`${method} ${url} returned HTTP ${res.status}${expected} after ${elapsed}ms${body ? `: ${body}` : ''}`);
  }
  return `HTTP ${res.status} in ${elapsed}ms${body ? ` — ${body}` : ''}`;
};

export const defaultRunners: Record<TaskType, TaskRunner> = {
  sleep: sleepRunner,
  http: httpRunner,
};
