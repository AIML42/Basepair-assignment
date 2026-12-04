import { formatDuration } from '../lib/format';
import type { RunDetail } from '../types';

/** Gantt-style view: when each task ran relative to the run's start. */
export function Timeline({ run, now, selected, onSelect }: { run: RunDetail; now: number; selected?: string | null; onSelect?: (n: string) => void }) {
  const starts = run.tasks.map((t) => t.startedAt).filter((x): x is number => x != null);
  const origin = run.startedAt ?? (starts.length ? Math.min(...starts) : null);
  if (origin == null) return <div className="muted small">Nothing has started yet.</div>;
  const end = run.finishedAt ?? now;
  const span = Math.max(end - origin, 1000);
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="timeline">
      <div className="timeline-axis">
        <span />
        <div className="timeline-ticks">
          {ticks.map((f) => (
            <span key={f} style={{ left: `${f * 100}%` }}>
              {formatDuration(f * span)}
            </span>
          ))}
        </div>
      </div>
      {run.tasks.map((t) => {
        const s = t.startedAt;
        const e = t.finishedAt ?? (t.status === 'running' ? now : null);
        const left = s != null ? ((s - origin) / span) * 100 : 0;
        const w = s != null && e != null ? Math.max(((e - s) / span) * 100, 0.6) : 0;
        return (
          <button
            key={t.id}
            type="button"
            className={`timeline-row ${selected === t.name ? 'is-selected' : ''}`}
            onClick={() => onSelect?.(t.name)}
          >
            <span className="timeline-name" title={t.name}>
              {t.name}
            </span>
            <span className="timeline-lane">
              {s != null ? (
                <span
                  className={`timeline-bar bar-${t.status}`}
                  style={{ left: `${left}%`, width: `${Math.min(w, 100 - left)}%` }}
                  title={`${t.status} · ${formatDuration(e != null ? e - s : null)}`}
                />
              ) : (
                <span className="timeline-none">{t.status}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
