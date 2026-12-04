import { useMemo } from 'react';
import { computeLevels, type Node } from '../lib/dag';
import type { TaskStatus } from '../types';

const NODE_W = 156;
const NODE_H = 50;
const COL_GAP = 44;
const ROW_GAP = 16;
const PAD = 12;

interface Props {
  nodes: Node[];
  status?: Record<string, TaskStatus>;
  selected?: string | null;
  onSelect?: (name: string) => void;
  /** Extra line under the task name, e.g. a duration. */
  caption?: (name: string) => string | undefined;
  /** Scale the graph down to the container width instead of scrolling. */
  fit?: boolean;
}

interface Placed {
  name: string;
  x: number;
  y: number;
}

/** Layered left-to-right layout; rows ordered by parents' position to limit crossings. */
function layout(nodes: Node[]) {
  const levels = computeLevels(nodes);
  const columns: string[][] = [];
  nodes.forEach((n) => (columns[levels.get(n.name)!] ??= []).push(n.name));
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const row = new Map<string, number>();
  columns.forEach((col, ci) => {
    if (ci > 0) {
      const bary = (name: string) => {
        const deps = byName.get(name)!.dependsOn.filter((d) => row.has(d));
        return deps.length ? deps.reduce((s, d) => s + row.get(d)!, 0) / deps.length : 0;
      };
      col.sort((a, b) => bary(a) - bary(b));
    }
    col.forEach((name, ri) => row.set(name, ri));
  });
  const maxRows = Math.max(1, ...columns.map((c) => c?.length ?? 0));
  const height = PAD * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP;
  const placed = new Map<string, Placed>();
  columns.forEach((col, ci) => {
    const colHeight = col.length * NODE_H + (col.length - 1) * ROW_GAP;
    const top = (height - colHeight) / 2;
    col.forEach((name, ri) =>
      placed.set(name, { name, x: PAD + ci * (NODE_W + COL_GAP), y: top + ri * (NODE_H + ROW_GAP) }),
    );
  });
  const width = PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * COL_GAP;
  return { placed, width, height };
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function DagView({ nodes, status, selected, onSelect, caption, fit }: Props) {
  const { placed, width, height } = useMemo(() => layout(nodes), [nodes]);
  if (!nodes.length) return <div className="dag-empty">Add a task to see the graph</div>;

  return (
    <div className={fit ? undefined : 'dag-scroll'}>
      <svg
        className="dag"
        width={fit ? '100%' : width}
        height={fit ? undefined : height}
        style={fit ? { maxWidth: width, height: 'auto' } : undefined}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Task dependency graph"
      >
        <defs>
          <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="dag-arrow" />
          </marker>
        </defs>
        {nodes.flatMap((n) =>
          n.dependsOn
            .filter((d) => placed.has(d))
            .map((d) => {
              const a = placed.get(d)!;
              const b = placed.get(n.name)!;
              const x1 = a.x + NODE_W;
              const y1 = a.y + NODE_H / 2;
              const x2 = b.x - 2;
              const y2 = b.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              const from = status?.[d];
              return (
                <path
                  key={`${d}->${n.name}`}
                  d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`}
                  className={`dag-edge ${from ? `edge-${from}` : ''}`}
                  markerEnd="url(#arrow)"
                />
              );
            }),
        )}
        {nodes.map((n) => {
          const p = placed.get(n.name)!;
          const st = status?.[n.name];
          const cap = caption?.(n.name);
          return (
            <g
              key={n.name}
              transform={`translate(${p.x},${p.y})`}
              className={`dag-node ${st ? `node-${st}` : 'node-plain'} ${selected === n.name ? 'node-selected' : ''} ${onSelect ? 'node-clickable' : ''}`}
              onClick={onSelect ? () => onSelect(n.name) : undefined}
              tabIndex={onSelect ? 0 : undefined}
              onKeyDown={onSelect ? (e) => (e.key === 'Enter' || e.key === ' ') && onSelect(n.name) : undefined}
            >
              <title>{n.name}{st ? ` — ${st}` : ''}</title>
              <rect width={NODE_W} height={NODE_H} rx={10} className="dag-rect" />
              <rect width={5} height={NODE_H - 16} x={9} y={8} rx={2.5} className="dag-stripe" />
              <text x={24} y={cap || st ? 21 : 30} className="dag-label">
                {truncate(n.name, 18)}
              </text>
              {(cap || st) && (
                <text x={24} y={38} className="dag-caption">
                  {st ?? ''}
                  {st && cap ? ' · ' : ''}
                  {cap ?? ''}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
