import { EventEmitter } from 'node:events';
import type { RunSummary, TaskRun } from './domain.js';

export type ServerEvent =
  | { type: 'run'; run: RunSummary }
  | { type: 'task'; runId: string; pipelineId: string; task: TaskRun }
  | { type: 'pipeline'; action: 'created' | 'deleted'; pipelineId: string };

/** In-process pub/sub that fans state changes out to SSE clients. */
export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: ServerEvent): void {
    this.emitter.emit('event', event);
  }

  subscribe(fn: (event: ServerEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }
}
