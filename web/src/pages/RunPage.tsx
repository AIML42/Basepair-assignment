import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { DagView } from '../components/DagView';
import { ProgressBar, StatusBadge } from '../components/Status';
import { Timeline } from '../components/Timeline';
import { useToast } from '../components/Toast';
import { api } from '../lib/api';
import { duration, formatClock, formatDateTime, formatDuration, shortId, useNow } from '../lib/format';
import { useStartRun } from '../lib/hooks';
import { isActiveRun, type TaskRun } from '../types';
import { PlayIcon } from './PipelinesPage';

export function RunPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const { data: run, isLoading, error } = useQuery({ queryKey: ['run', id], queryFn: () => api.getRun(id) });
  const active = run ? isActiveRun(run.status) : false;
  const now = useNow(active, 250);
  const toast = useToast();
  const rerun = useStartRun({ navigateToRun: true });
  const cancel = useMutation({
    mutationFn: () => api.cancelRun(id),
    onError: (e: Error) => toast({ tone: 'error', message: e.message }),
  });

  const statusByName = useMemo(() => Object.fromEntries((run?.tasks ?? []).map((t) => [t.name, t.status])), [run?.tasks]);
  const tasksByName = useMemo(() => new Map((run?.tasks ?? []).map((t) => [t.name, t])), [run?.tasks]);

  // Default selection: the first failure, otherwise nothing.
  const selectedName = params.get('task') ?? run?.tasks.find((t) => t.status === 'failed')?.name ?? null;
  const selected = selectedName ? tasksByName.get(selectedName) ?? null : null;
  const select = (name: string) =>
    setParams((p) => {
      const next = new URLSearchParams(p);
      if (selectedName === name) next.delete('task');
      else next.set('task', name);
      return next;
    }, { replace: true });

  if (isLoading) return <div className="page"><div className="card skeleton" style={{ height: 360 }} /></div>;
  if (error || !run)
    return (
      <div className="page">
        <div className="callout callout-error">{(error as Error)?.message ?? 'Run not found'}</div>
      </div>
    );

  const taskDuration = (t: TaskRun) => duration(t.startedAt, t.finishedAt, now);

  return (
    <div className="page">
      <div className="crumbs">
        <Link to="/">Pipelines</Link> <span>/</span> <Link to={`/pipelines/${run.pipelineId}`}>{run.pipelineName}</Link>{' '}
        <span>/</span> <span className="mono">run {shortId(run.id)}</span>
      </div>

      <div className="page-head">
        <div>
          <h1 className="title-with-badge">
            {run.pipelineName} <StatusBadge status={run.status} />
          </h1>
          <div className="meta">
            <span>
              <b>Queued</b> {formatDateTime(run.createdAt)}
            </span>
            <span>
              <b>Started</b> {formatClock(run.startedAt)}
            </span>
            <span>
              <b>{run.finishedAt ? 'Finished' : 'Elapsed'}</b>{' '}
              <span className="mono">{formatDuration(duration(run.startedAt, run.finishedAt, now))}</span>
            </span>
            <ProgressBar progress={run.progress} />
          </div>
        </div>
        <div className="btn-row">
          {active && (
            <button className="btn btn-ghost-danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel run
            </button>
          )}
          <button className="btn btn-primary" disabled={rerun.isPending} onClick={() => rerun.mutate(run.pipelineId)}>
            <PlayIcon /> Run again
          </button>
        </div>
      </div>

      {run.status === 'failed' && run.error && (
        <div className="callout callout-error">
          <b>Run failed.</b> {run.error}. Downstream tasks were skipped; independent branches ran to completion.
        </div>
      )}
      {run.status === 'queued' && (
        <div className="callout">Waiting for a free execution slot. It will start automatically.</div>
      )}

      <div className="run-grid">
        <div className="run-main">
          <section className="card">
            <div className="card-head">
              <h2>Graph</h2>
              <span className="muted small">click a task for details</span>
            </div>
            <DagView
              nodes={run.definition}
              status={statusByName}
              selected={selectedName}
              onSelect={select}
              caption={(n) => {
                const t = tasksByName.get(n);
                return t?.startedAt ? formatDuration(taskDuration(t)) : undefined;
              }}
            />
          </section>

          <section className="card">
            <div className="card-head">
              <h2>Timeline</h2>
            </div>
            <Timeline run={run} now={now} selected={selectedName} onSelect={select} />
          </section>

          <section className="card table-card">
            <div className="card-head">
              <h2>Tasks</h2>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Status</th>
                  <th className="hide-sm">Started</th>
                  <th>Duration</th>
                  <th className="hide-sm">Attempts</th>
                </tr>
              </thead>
              <tbody>
                {run.tasks.map((t) => (
                  <tr key={t.id} className={`clickable ${selectedName === t.name ? 'is-selected' : ''}`} onClick={() => select(t.name)}>
                    <td>
                      <div className="row-title">{t.name}</div>
                      {t.error && (
                        <div className={`small truncate ${t.status === 'failed' ? 'c-failed' : 'muted'}`} title={t.error}>
                          {t.error}
                        </div>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={t.status} size="sm" />
                    </td>
                    <td className="hide-sm mono small">{formatClock(t.startedAt)}</td>
                    <td className="mono small">{formatDuration(taskDuration(t))}</td>
                    <td className="hide-sm mono small">
                      {t.attempts}/{t.maxAttempts}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>

        <aside className="run-side">
          <section className="card sticky">
            {selected ? (
              <TaskDetail task={selected} now={now} onClose={() => select(selected.name)} />
            ) : (
              <div className="muted small empty-inline">Select a task in the graph, timeline or table to see its timing, output and logs.</div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

function TaskDetail({ task, now, onClose }: { task: TaskRun; now: number; onClose: () => void }) {
  return (
    <div className="task-detail">
      <div className="card-head">
        <h2 className="truncate" title={task.name}>{task.name}</h2>
        <button className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Close task details">
          ✕
        </button>
      </div>
      <dl className="kv">
        <dt>Status</dt>
        <dd>
          <StatusBadge status={task.status} size="sm" />
        </dd>
        <dt>Type</dt>
        <dd>{task.type}</dd>
        <dt>Depends on</dt>
        <dd>{task.dependsOn.length ? task.dependsOn.join(', ') : '—'}</dd>
        <dt>Started</dt>
        <dd className="mono">{formatClock(task.startedAt)}</dd>
        <dt>Finished</dt>
        <dd className="mono">{formatClock(task.finishedAt)}</dd>
        <dt>Duration</dt>
        <dd className="mono">{formatDuration(duration(task.startedAt, task.finishedAt, now))}</dd>
        <dt>Attempts</dt>
        <dd className="mono">
          {task.attempts} of {task.maxAttempts}
        </dd>
      </dl>
      {task.error && (
        <>
          <h3>{task.status === 'failed' ? 'What went wrong' : 'Reason'}</h3>
          <div className={`callout ${task.status === 'failed' ? 'callout-error' : ''}`}>{task.error}</div>
        </>
      )}
      {task.output && (
        <>
          <h3>Output</h3>
          <pre className="pre">{task.output}</pre>
        </>
      )}
      <h3>Logs</h3>
      <pre className="pre logs">{task.logs || 'No logs yet.'}</pre>
    </div>
  );
}
