import type { RunProgress, RunStatus, TaskStatus } from '../types';

type AnyStatus = RunStatus | TaskStatus | 'never';

const LABELS: Record<AnyStatus, string> = {
  queued: 'Queued',
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
  never: 'Never run',
};

export function StatusBadge({ status, size = 'md' }: { status: AnyStatus; size?: 'sm' | 'md' }) {
  return (
    <span className={`badge badge-${status} badge-${size}`}>
      <span className="badge-dot" aria-hidden />
      {LABELS[status]}
    </span>
  );
}

const SEGMENTS: Array<keyof Omit<RunProgress, 'total'>> = ['succeeded', 'failed', 'skipped', 'cancelled', 'running', 'pending'];

export function ProgressBar({ progress }: { progress: RunProgress }) {
  const done = progress.succeeded + progress.failed + progress.skipped + progress.cancelled;
  const title = SEGMENTS.filter((k) => progress[k] > 0)
    .map((k) => `${progress[k]} ${k}`)
    .join(', ');
  return (
    <div className="progress" title={title}>
      <div className="progress-track">
        {SEGMENTS.map((k) =>
          progress[k] > 0 && k !== 'pending' ? (
            <span key={k} className={`progress-seg seg-${k}`} style={{ flexGrow: progress[k] }} />
          ) : null,
        )}
        {progress.pending > 0 && <span className="progress-seg seg-pending" style={{ flexGrow: progress.pending }} />}
      </div>
      <span className="progress-label">
        {done}/{progress.total}
      </span>
    </div>
  );
}
