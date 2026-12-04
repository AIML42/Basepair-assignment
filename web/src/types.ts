// Mirrors server/src/domain.ts DTOs.

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';
export type TaskType = 'sleep' | 'http';

interface TaskDefBase {
  name: string;
  dependsOn: string[];
  retries: number;
  timeoutMs: number;
}
export type TaskDef =
  | (TaskDefBase & { type: 'sleep'; config: { durationMs: number; failureRate: number } })
  | (TaskDefBase & { type: 'http'; config: { url: string; method: 'GET' | 'HEAD' | 'POST'; expectedStatus?: number } });

export interface Pipeline {
  id: string;
  name: string;
  description: string;
  tasks: TaskDef[];
  createdAt: number;
}

export interface RunProgress {
  total: number;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

export interface RunSummary {
  id: string;
  pipelineId: string;
  pipelineName: string;
  status: RunStatus;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  progress: RunProgress;
}

export interface TaskRun {
  id: number;
  runId: string;
  name: string;
  type: TaskType;
  dependsOn: string[];
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  output: string | null;
  logs: string;
}

export interface RunDetail extends RunSummary {
  definition: TaskDef[];
  tasks: TaskRun[];
}

export interface PipelineListItem {
  id: string;
  name: string;
  description: string;
  taskCount: number;
  createdAt: number;
  runCount: number;
  latestRun: RunSummary | null;
}

export interface PipelineDetail extends Pipeline {
  runs: RunSummary[];
}

export type ServerEvent =
  | { type: 'run'; run: RunSummary }
  | { type: 'task'; runId: string; pipelineId: string; task: TaskRun }
  | { type: 'pipeline'; action: 'created' | 'deleted'; pipelineId: string };

export const isActiveRun = (s: RunStatus) => s === 'queued' || s === 'running';
