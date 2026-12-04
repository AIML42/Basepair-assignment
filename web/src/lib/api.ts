import type { Pipeline, PipelineDetail, PipelineListItem, RunDetail, RunSummary, TaskDef } from '../types';

export interface ValidationDetail {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details: ValidationDetail[] = [],
  ) {
    super(message);
  }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Cannot reach the server', 0);
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status})`, res.status, data.details ?? []);
  return data as T;
}

export interface PipelinePayload {
  name: string;
  description: string;
  tasks: TaskDef[];
}

export const api = {
  listPipelines: () => call<PipelineListItem[]>('GET', '/api/pipelines'),
  getPipeline: (id: string) => call<PipelineDetail>('GET', `/api/pipelines/${id}`),
  createPipeline: (p: PipelinePayload) => call<Pipeline>('POST', '/api/pipelines', p),
  deletePipeline: (id: string) => call<void>('DELETE', `/api/pipelines/${id}`),
  startRun: (pipelineId: string) => call<RunSummary>('POST', `/api/pipelines/${pipelineId}/runs`),
  getRun: (id: string) => call<RunDetail>('GET', `/api/runs/${id}`),
  cancelRun: (id: string) => call<RunSummary>('POST', `/api/runs/${id}/cancel`),
};
