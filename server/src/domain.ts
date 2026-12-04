import { z } from 'zod';
import { findDagErrors } from './dag.js';

export const RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TASK_STATUSES = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['succeeded', 'failed', 'skipped', 'cancelled']);
export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['queued', 'running']);

const taskName = z
  .string()
  .trim()
  .min(1, 'Task name is required')
  .max(64, 'Task name must be at most 64 characters')
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, 'Use letters, numbers, spaces, "_", "-" or "."');

const common = {
  name: taskName,
  dependsOn: z.array(z.string().trim()).max(200).default([]),
  /** Extra attempts after the first one fails. */
  retries: z.number().int().min(0).max(5).default(0),
  /** Per-attempt timeout. */
  timeoutMs: z.number().int().min(100).max(600_000).default(60_000),
};

export const SleepConfigSchema = z
  .object({
    durationMs: z.number().int().min(0).max(300_000).default(1000),
    /** Probability (0..1) that an attempt fails — handy for exercising failure paths. */
    failureRate: z.number().min(0).max(1).default(0),
  })
  .strict();

export const HttpConfigSchema = z
  .object({
    url: z
      .string()
      .url('Must be a valid URL')
      .refine((u) => /^https?:\/\//i.test(u), 'Only http(s) URLs are allowed'),
    method: z.enum(['GET', 'HEAD', 'POST']).default('GET'),
    /** If omitted any 2xx counts as success. */
    expectedStatus: z.number().int().min(100).max(599).optional(),
  })
  .strict();

export const TaskDefSchema = z.discriminatedUnion('type', [
  z.object({ ...common, type: z.literal('sleep'), config: SleepConfigSchema.default({}) }),
  z.object({ ...common, type: z.literal('http'), config: HttpConfigSchema }),
]);
export type TaskDef = z.infer<typeof TaskDefSchema>;
export type TaskType = TaskDef['type'];

export const PipelineInputSchema = z
  .object({
    name: z.string().trim().min(1, 'Pipeline name is required').max(100),
    description: z.string().trim().max(500).default(''),
    tasks: z.array(TaskDefSchema).min(1, 'A pipeline needs at least one task').max(200),
  })
  .superRefine((p, ctx) => {
    for (const e of findDagErrors(p.tasks)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: e.path, message: e.message });
    }
  });
export type PipelineInput = z.infer<typeof PipelineInputSchema>;

// ---- DTOs returned by the API ------------------------------------------------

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
  /** Snapshot of the definition at the time the run was queued. */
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
