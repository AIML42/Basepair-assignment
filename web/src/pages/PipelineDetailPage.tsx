import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DagView } from '../components/DagView';
import { ProgressBar, StatusBadge } from '../components/Status';
import { useToast } from '../components/Toast';
import { api } from '../lib/api';
import { duration, formatDateTime, formatDuration, shortId, useNow } from '../lib/format';
import { useStartRun } from '../lib/hooks';
import { isActiveRun, type TaskDef } from '../types';
import { PlayIcon } from './PipelinesPage';

function describeTask(t: TaskDef): string {
  if (t.type === 'sleep') {
    const fail = t.config.failureRate > 0 ? ` · ${Math.round(t.config.failureRate * 100)}% failure` : '';
    return `Sleep ${formatDuration(t.config.durationMs)}${fail}`;
  }
  return `${t.config.method} ${t.config.url}${t.config.expectedStatus ? ` → ${t.config.expectedStatus}` : ''}`;
}

export function PipelineDetailPage() {
  const { id = '' } = useParams();
  const { data: p, isLoading, error } = useQuery({ queryKey: ['pipeline', id], queryFn: () => api.getPipeline(id) });
  const startRun = useStartRun({ navigateToRun: true });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const anyActive = p?.runs.some((r) => isActiveRun(r.status)) ?? false;
  const now = useNow(anyActive);

  const del = useMutation({
    mutationFn: () => api.deletePipeline(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['pipelines'] });
      navigate('/');
    },
    onError: (e: Error) => toast({ tone: 'error', message: e.message }),
  });

  if (isLoading) return <div className="page"><div className="card skeleton" style={{ height: 320 }} /></div>;
  if (error || !p)
    return (
      <div className="page">
        <div className="callout callout-error">{(error as Error)?.message ?? 'Pipeline not found'}</div>
      </div>
    );

  return (
    <div className="page">
      <div className="crumbs">
        <Link to="/">Pipelines</Link> <span>/</span> <span>{p.name}</span>
      </div>
      <div className="page-head">
        <div>
          <h1>{p.name}</h1>
          {p.description && <p className="muted">{p.description}</p>}
        </div>
        <div className="btn-row">
          <button
            className="btn btn-ghost-danger"
            disabled={anyActive || del.isPending}
            title={anyActive ? 'Cancel active runs before deleting' : 'Delete pipeline and its history'}
            onClick={() => confirm(`Delete "${p.name}" and all of its run history?`) && del.mutate()}
          >
            Delete
          </button>
          <button className="btn btn-primary" disabled={startRun.isPending} onClick={() => startRun.mutate(p.id)}>
            <PlayIcon /> Run pipeline
          </button>
        </div>
      </div>

      <section className="card">
        <div className="card-head">
          <h2>Graph</h2>
          <span className="muted small">{p.tasks.length} tasks · arrows point from a dependency to the task that waits for it</span>
        </div>
        <DagView nodes={p.tasks} caption={(n) => {
          const t = p.tasks.find((x) => x.name === n)!;
          return t.type === 'sleep' ? formatDuration(t.config.durationMs) : t.config.method;
        }} />
      </section>

      <section className="card table-card">
        <div className="card-head">
          <h2>Executions</h2>
          <span className="muted small">latest 25</span>
        </div>
        {p.runs.length === 0 ? (
          <div className="empty-inline muted">Not run yet. Hit “Run pipeline” to queue the first execution.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th className="hide-sm">Progress</th>
                <th className="hide-sm">Queued</th>
                <th>Duration</th>
              </tr>
            </thead>
            <tbody>
              {p.runs.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => navigate(`/runs/${r.id}`)}>
                  <td>
                    <Link to={`/runs/${r.id}`} className="mono">
                      {shortId(r.id)}
                    </Link>
                  </td>
                  <td>
                    <StatusBadge status={r.status} size="sm" />
                    {r.error && <div className="small c-failed truncate" title={r.error}>{r.error}</div>}
                  </td>
                  <td className="hide-sm">
                    <ProgressBar progress={r.progress} />
                  </td>
                  <td className="hide-sm muted">{formatDateTime(r.createdAt)}</td>
                  <td className="mono">{formatDuration(duration(r.startedAt, r.finishedAt, now))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card table-card">
        <div className="card-head">
          <h2>Tasks</h2>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Task</th>
              <th>Action</th>
              <th className="hide-sm">Depends on</th>
              <th className="hide-sm">Retries</th>
              <th className="hide-sm">Timeout</th>
            </tr>
          </thead>
          <tbody>
            {p.tasks.map((t) => (
              <tr key={t.name}>
                <td className="row-title">{t.name}</td>
                <td className="small truncate" title={describeTask(t)}>
                  <span className="chip">{t.type}</span> {describeTask(t)}
                </td>
                <td className="hide-sm small">{t.dependsOn.length ? t.dependsOn.join(', ') : <span className="muted">—</span>}</td>
                <td className="hide-sm mono">{t.retries}</td>
                <td className="hide-sm mono">{formatDuration(t.timeoutMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
