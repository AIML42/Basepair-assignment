import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { RunDetail, ServerEvent } from '../types';

export type LiveStatus = 'connecting' | 'live' | 'reconnecting';

/**
 * Subscribes to the server's SSE stream for the lifetime of the app.
 *
 * - Task/run events are patched straight into the cached run detail, so the
 *   run page updates instantly without a refetch.
 * - Aggregate views (lists, progress counts) are invalidated, batched to at
 *   most one refetch per key every 300ms.
 * - After a reconnect everything is invalidated, so events missed while
 *   disconnected can't leave the UI stale.
 */
export function useLiveUpdates(): LiveStatus {
  const qc = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');

  useEffect(() => {
    const pending = new Map<string, QueryKey>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const invalidate = (key: QueryKey) => {
      pending.set(JSON.stringify(key), key);
      timer ??= setTimeout(() => {
        for (const k of pending.values()) void qc.invalidateQueries({ queryKey: k });
        pending.clear();
        timer = null;
      }, 300);
    };

    let connectedBefore = false;
    const es = new EventSource('/api/events');

    es.addEventListener('hello', () => {
      setStatus('live');
      if (connectedBefore) void qc.invalidateQueries();
      connectedBefore = true;
    });
    es.onerror = () => setStatus('reconnecting'); // EventSource retries on its own

    es.onmessage = (msg) => {
      let event: ServerEvent;
      try {
        event = JSON.parse(msg.data);
      } catch {
        return;
      }
      switch (event.type) {
        case 'task':
          qc.setQueryData<RunDetail>(['run', event.runId], (old) =>
            old && { ...old, tasks: old.tasks.map((t) => (t.id === event.task.id ? event.task : t)) },
          );
          invalidate(['pipeline', event.pipelineId]);
          break;
        case 'run':
          qc.setQueryData<RunDetail>(['run', event.run.id], (old) => old && { ...old, ...event.run });
          invalidate(['pipelines']);
          invalidate(['pipeline', event.run.pipelineId]);
          break;
        case 'pipeline':
          invalidate(['pipelines']);
          break;
      }
    };

    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [qc]);

  return status;
}
