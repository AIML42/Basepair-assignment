import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ProgressBar, StatusBadge } from '../components/Status';
import { api } from '../lib/api';
import { duration, formatDuration, timeAgo, useNow } from '../lib/format';
import { useStartRun } from '../lib/hooks';
import { isActiveRun } from '../types';

export function PipelinesPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ['pipelines'], queryFn: api.listPipelines });
  const startRun = useStartRun();
  const now = useNow(true, 1000);

  const counts = { running: 0, failed: 0, succeeded: 0 };
  for (const p of data ?? []) {
    const s = p.latestRun?.status;
    if (s && isActiveRun(s)) counts.running++;
    else if (s === 'failed') counts.failed++;
    else if (s === 'succeeded') counts.succeeded++;
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Pipelines</h1>
          <p className="muted">Status reflects each pipeline’s most recent execution.</p>
        </div>
        <Link to="/pipelines/new" className="btn btn-primary">
          New pipeline
        </Link>
      </div>

      {data && data.length > 0 && (
        <div className="stats">
          <div className="stat">
            <span className="stat-n">{data.length}</span>
            <span className="stat-l">pipelines</span>
          </div>
          <div className="stat">
            <span className="stat-n c-running">{counts.running}</span>
            <span className="stat-l">active now</span>
          </div>
          <div className="stat">
            <span className="stat-n c-succeeded">{counts.succeeded}</span>
            <span className="stat-l">last run succeeded</span>
          </div>
          <div className="stat">
            <span className="stat-n c-failed">{counts.failed}</span>
            <span className="stat-l">last run failed</span>
          </div>
        </div>
      )}

      {isLoading && <div className="card skeleton" style={{ height: 240 }} />}
      {error && <div className="callout callout-error">Could not load pipelines: {(error as Error).message}</div>}
      {data && data.length === 0 && (
        <div className="empty card">
          <h2>No pipelines yet</h2>
          <p className="muted">Define a set of tasks and their dependencies, then run it.</p>
          <Link to="/pipelines/new" className="btn btn-primary">
            Create your first pipeline
          </Link>
        </div>
      )}

      {data && data.length > 0 && (
        <div className="card table-card">
          <table className="table pipelines-table">
            <thead>
              <tr>
                <th>Pipeline</th>
                <th>Last run</th>
                <th className="hide-sm">Progress</th>
                <th className="hide-sm">When</th>
                <th className="hide-sm">Duration</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {data.map((p) => {
                const r = p.latestRun;
                const active = r ? isActiveRun(r.status) : false;
                return (
                  <tr key={p.id}>
                    <td>
                      <Link to={`/pipelines/${p.id}`} className="row-title">
                        {p.name}
                      </Link>
                      <div className="muted small">
                        {p.taskCount} task{p.taskCount === 1 ? '' : 's'} · {p.runCount} run{p.runCount === 1 ? '' : 's'}
                      </div>
                    </td>
                    <td>
                      {r ? (
                        <Link to={`/runs/${r.id}`} className="plain-link">
                          <StatusBadge status={r.status} />
                        </Link>
                      ) : (
                        <StatusBadge status="never" />
                      )}
                    </td>
                    <td className="hide-sm">{r ? <ProgressBar progress={r.progress} /> : <span className="muted">—</span>}</td>
                    <td className="hide-sm muted">{r ? timeAgo(r.createdAt, now) : '—'}</td>
                    <td className="hide-sm mono">{r ? formatDuration(duration(r.startedAt, r.finishedAt, now)) : '—'}</td>
                    <td className="actions">
                      <button
                        className="btn btn-sm"
                        disabled={startRun.isPending && startRun.variables === p.id}
                        onClick={() => startRun.mutate(p.id)}
                        title={active ? 'A run is already in progress; this will queue another' : 'Queue a new run'}
                      >
                        <PlayIcon /> Run
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export const PlayIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
    <path d="M3 1.5v9l7.5-4.5z" fill="currentColor" />
  </svg>
);
