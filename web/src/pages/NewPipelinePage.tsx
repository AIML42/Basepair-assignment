import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { DagView } from '../components/DagView';
import { api, ApiError, type PipelinePayload, type ValidationDetail } from '../lib/api';
import { descendantsOf, findCycle } from '../lib/dag';
import type { TaskDef, TaskType } from '../types';

interface Draft {
  uid: number;
  name: string;
  type: TaskType;
  deps: number[]; // uids, so renaming a task keeps its edges
  retries: number;
  timeoutS: number;
  durationS: number;
  failurePct: number;
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  expectedStatus: string;
}

let uidSeq = 1;
const blank = (name: string, deps: number[] = [], over: Partial<Draft> = {}): Draft => ({
  uid: uidSeq++,
  name,
  type: 'sleep',
  deps,
  retries: 0,
  timeoutS: 60,
  durationS: 2,
  failurePct: 0,
  url: 'https://example.com',
  method: 'GET',
  expectedStatus: '',
  ...over,
});

function exampleDrafts(): Draft[] {
  const a = blank('extract users', [], { durationS: 2 });
  const b = blank('extract orders', [], { durationS: 3 });
  const c = blank('transform', [a.uid, b.uid], { durationS: 2.5, retries: 1, failurePct: 20 });
  const d = blank('load', [c.uid], { durationS: 2 });
  const e = blank('notify', [d.uid], { durationS: 0.5 });
  return [a, b, c, d, e];
}

function toPayload(name: string, description: string, drafts: Draft[]): PipelinePayload {
  const nameOf = new Map(drafts.map((d) => [d.uid, d.name.trim()]));
  return {
    name: name.trim(),
    description: description.trim(),
    tasks: drafts.map((d): TaskDef => {
      const base = {
        name: d.name.trim(),
        dependsOn: d.deps.map((u) => nameOf.get(u)!).filter(Boolean),
        retries: d.retries,
        timeoutMs: Math.round(d.timeoutS * 1000),
      };
      return d.type === 'sleep'
        ? { ...base, type: 'sleep', config: { durationMs: Math.round(d.durationS * 1000), failureRate: d.failurePct / 100 } }
        : {
            ...base,
            type: 'http',
            config: { url: d.url.trim(), method: d.method, ...(d.expectedStatus ? { expectedStatus: Number(d.expectedStatus) } : {}) },
          };
    }),
  };
}

function fromPayload(raw: unknown): { name: string; description: string; drafts: Draft[] } {
  const p = raw as Partial<PipelinePayload>;
  if (!p || typeof p !== 'object' || !Array.isArray(p.tasks)) throw new Error('JSON must be an object with a "tasks" array');
  const drafts = p.tasks.map((t) => {
    const cfg = (t.config ?? {}) as Record<string, unknown>;
    return blank(String(t.name ?? ''), [], {
      type: t.type === 'http' ? 'http' : 'sleep',
      retries: Number(t.retries ?? 0),
      timeoutS: Number(t.timeoutMs ?? 60000) / 1000,
      durationS: Number(cfg.durationMs ?? 1000) / 1000,
      failurePct: Math.round(Number(cfg.failureRate ?? 0) * 100),
      url: String(cfg.url ?? 'https://example.com'),
      method: (cfg.method as Draft['method']) ?? 'GET',
      expectedStatus: cfg.expectedStatus ? String(cfg.expectedStatus) : '',
    });
  });
  const uidByName = new Map(drafts.map((d) => [d.name, d.uid]));
  p.tasks.forEach((t, i) => {
    drafts[i].deps = (t.dependsOn ?? []).map((n) => {
      const uid = uidByName.get(n);
      if (uid === undefined) throw new Error(`Task "${t.name}" depends on unknown task "${n}"`);
      return uid;
    });
  });
  return { name: String(p.name ?? ''), description: String(p.description ?? ''), drafts };
}

/** Same rules as the server, so most mistakes are caught before submitting. */
function localErrors(drafts: Draft[]): string[] {
  const errs: string[] = [];
  const seen = new Set<string>();
  drafts.forEach((d, i) => {
    const n = d.name.trim();
    if (!n) errs.push(`Task #${i + 1} needs a name`);
    else if (seen.has(n)) errs.push(`Duplicate task name "${n}"`);
    seen.add(n);
  });
  const nameOf = new Map(drafts.map((d) => [d.uid, d.name.trim()]));
  const cycle = findCycle(drafts.map((d) => ({ name: d.name.trim(), dependsOn: d.deps.map((u) => nameOf.get(u)!) })));
  if (cycle) errs.push(`Dependency cycle: ${cycle.join(' → ')}`);
  return errs;
}

export function NewPipelinePage() {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>(() => [blank('first task')]);
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [json, setJson] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [serverErrors, setServerErrors] = useState<ValidationDetail[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const payload = useMemo(() => toPayload(name, description, drafts), [name, description, drafts]);
  const errors = useMemo(() => localErrors(drafts), [drafts]);
  const previewNodes = useMemo(() => {
    // Only render names that are unique and non-empty so the preview never breaks mid-edit.
    const seen = new Set<string>();
    return payload.tasks.filter((t) => t.name && !seen.has(t.name) && seen.add(t.name));
  }, [payload]);

  const create = useMutation({
    mutationFn: (p: PipelinePayload) => api.createPipeline(p),
    onSuccess: (p) => {
      void qc.invalidateQueries({ queryKey: ['pipelines'] });
      navigate(`/pipelines/${p.id}`);
    },
    onError: (e: Error) => {
      setSubmitError(e.message);
      setServerErrors(e instanceof ApiError ? e.details : []);
    },
  });

  const update = (uid: number, patch: Partial<Draft>) => setDrafts((ds) => ds.map((d) => (d.uid === uid ? { ...d, ...patch } : d)));
  const remove = (uid: number) =>
    setDrafts((ds) => ds.filter((d) => d.uid !== uid).map((d) => ({ ...d, deps: d.deps.filter((x) => x !== uid) })));
  const toggleDep = (uid: number, dep: number) =>
    setDrafts((ds) =>
      ds.map((d) => (d.uid !== uid ? d : { ...d, deps: d.deps.includes(dep) ? d.deps.filter((x) => x !== dep) : [...d.deps, dep] })),
    );
  const addTask = () => {
    const last = drafts.at(-1);
    let n = drafts.length + 1;
    while (drafts.some((d) => d.name === `task ${n}`)) n++;
    setDrafts((ds) => [...ds, blank(`task ${n}`, last ? [last.uid] : [])]);
  };

  const switchMode = (next: 'form' | 'json') => {
    if (next === mode) return;
    if (next === 'json') {
      setJson(JSON.stringify(payload, null, 2));
      setJsonError(null);
      setMode('json');
    } else {
      try {
        const parsed = fromPayload(JSON.parse(json));
        setName(parsed.name);
        setDescription(parsed.description);
        setDrafts(parsed.drafts);
        setJsonError(null);
        setMode('form');
      } catch (e) {
        setJsonError((e as Error).message);
      }
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setServerErrors([]);
    if (mode === 'json') {
      try {
        create.mutate(JSON.parse(json));
      } catch (err) {
        setJsonError((err as Error).message);
      }
      return;
    }
    if (errors.length) return;
    create.mutate(payload);
  };

  const fieldError = (i: number) => serverErrors.filter((d) => d.path.startsWith(`tasks.${i}.`) || d.path === `tasks.${i}`);
  const nameOf = new Map(drafts.map((d) => [d.uid, d.name.trim() || '(unnamed)']));

  return (
    <form className="page" onSubmit={submit}>
      <div className="crumbs">
        <Link to="/">Pipelines</Link> <span>/</span> <span>New</span>
      </div>
      <div className="page-head">
        <div>
          <h1>New pipeline</h1>
          <p className="muted">Tasks with no dependency between them run in parallel.</p>
        </div>
        <div className="segmented" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'form'} className={mode === 'form' ? 'on' : ''} onClick={() => switchMode('form')}>
            Form
          </button>
          <button type="button" role="tab" aria-selected={mode === 'json'} className={mode === 'json' ? 'on' : ''} onClick={() => switchMode('json')}>
            JSON
          </button>
        </div>
      </div>

      <div className="builder">
        <div className="builder-main">
          {mode === 'json' ? (
            <section className="card">
              <div className="card-head">
                <h2>Definition</h2>
                <span className="muted small">POST /api/pipelines body</span>
              </div>
              <textarea className="input code" rows={28} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
              {jsonError && <div className="callout callout-error">{jsonError}</div>}
            </section>
          ) : (
            <>
              <section className="card">
                <div className="field">
                  <label htmlFor="p-name">Name</label>
                  <input id="p-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Nightly ETL" required maxLength={100} />
                </div>
                <div className="field">
                  <label htmlFor="p-desc">Description <span className="muted">(optional)</span></label>
                  <input id="p-desc" className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
                </div>
              </section>

              <section className="card">
                <div className="card-head">
                  <h2>Graph preview</h2>
                  <span className="muted small">updates as you edit</span>
                </div>
                <DagView nodes={previewNodes} />
              </section>

              <div className="section-head">
                <h2>Tasks</h2>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDrafts(exampleDrafts())}>
                  Load example
                </button>
              </div>

              {drafts.map((d, i) => {
                const blocked = descendantsOf(
                  drafts.map((x) => ({ name: String(x.uid), dependsOn: x.deps.map(String) })),
                  String(d.uid),
                );
                const others = drafts.filter((x) => x.uid !== d.uid);
                const errs = fieldError(i);
                return (
                  <section className={`card task-card ${errs.length ? 'has-error' : ''}`} key={d.uid}>
                    <div className="task-card-head">
                      <span className="task-index">{i + 1}</span>
                      <input
                        className="input task-name"
                        aria-label="Task name"
                        value={d.name}
                        onChange={(e) => update(d.uid, { name: e.target.value })}
                        placeholder="Task name"
                        maxLength={64}
                      />
                      <select className="input" aria-label="Task type" value={d.type} onChange={(e) => update(d.uid, { type: e.target.value as TaskType })}>
                        <option value="sleep">Simulated work</option>
                        <option value="http">HTTP request</option>
                      </select>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => remove(d.uid)} disabled={drafts.length === 1} aria-label={`Remove ${d.name}`}>
                        Remove
                      </button>
                    </div>

                    <div className="grid-fields">
                      {d.type === 'sleep' ? (
                        <>
                          <NumField label="Duration (s)" value={d.durationS} min={0} max={300} step="any" onChange={(v) => update(d.uid, { durationS: v })} />
                          <NumField label="Failure chance (%)" value={d.failurePct} min={0} max={100} step="any" onChange={(v) => update(d.uid, { failurePct: v })} />
                        </>
                      ) : (
                        <>
                          <div className="field span-2">
                            <label>URL</label>
                            <input className="input" type="url" value={d.url} onChange={(e) => update(d.uid, { url: e.target.value })} />
                          </div>
                          <div className="field">
                            <label>Method</label>
                            <select className="input" value={d.method} onChange={(e) => update(d.uid, { method: e.target.value as Draft['method'] })}>
                              <option>GET</option>
                              <option>HEAD</option>
                              <option>POST</option>
                            </select>
                          </div>
                          <div className="field">
                            <label>Expected status</label>
                            <input className="input" inputMode="numeric" placeholder="any 2xx" value={d.expectedStatus} onChange={(e) => update(d.uid, { expectedStatus: e.target.value.replace(/\D/g, '').slice(0, 3) })} />
                          </div>
                        </>
                      )}
                      <NumField label="Retries" value={d.retries} min={0} max={5} step={1} onChange={(v) => update(d.uid, { retries: v })} />
                      <NumField label="Timeout (s)" value={d.timeoutS} min={0.1} max={600} step="any" onChange={(v) => update(d.uid, { timeoutS: v })} />
                    </div>

                    <div className="field">
                      <label>Depends on</label>
                      {others.length === 0 ? (
                        <div className="muted small">Add more tasks to define dependencies.</div>
                      ) : (
                        <div className="chips">
                          {others.map((o) => {
                            const on = d.deps.includes(o.uid);
                            const wouldCycle = !on && blocked.has(String(o.uid));
                            return (
                              <button
                                type="button"
                                key={o.uid}
                                className={`chip-toggle ${on ? 'on' : ''}`}
                                disabled={wouldCycle}
                                title={wouldCycle ? `"${nameOf.get(o.uid)}" already depends on this task — that would create a cycle` : undefined}
                                onClick={() => toggleDep(d.uid, o.uid)}
                                aria-pressed={on}
                              >
                                {nameOf.get(o.uid)}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {errs.map((e) => (
                      <div key={e.path + e.message} className="field-error">{e.message}</div>
                    ))}
                  </section>
                );
              })}
              <button type="button" className="btn btn-dashed" onClick={addTask}>
                + Add task
              </button>
            </>
          )}
        </div>

        <aside className="builder-side">
          <section className="card sticky">
            <div className="card-head">
              <h2>Summary</h2>
            </div>
            {mode === 'form' ? (
              <dl className="kv">
                <dt>Tasks</dt>
                <dd>{payload.tasks.length}</dd>
                <dt>Entry points</dt>
                <dd>{payload.tasks.filter((t) => t.dependsOn.length === 0).length} (start in parallel)</dd>
                <dt>Validation</dt>
                <dd className={errors.length ? 'c-failed' : 'c-succeeded'}>{errors.length ? `${errors.length} problem${errors.length > 1 ? 's' : ''}` : 'Looks good'}</dd>
              </dl>
            ) : (
              <div className="muted small">The server validates the JSON when you create the pipeline.</div>
            )}
            {mode === 'form' && errors.length > 0 && (
              <ul className="error-list">
                {errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            )}
            {submitError && (
              <div className="callout callout-error">
                <b>{submitError}</b>
                {serverErrors.length > 0 && (
                  <ul>
                    {serverErrors.map((d) => (
                      <li key={d.path + d.message}>
                        {d.path && <code>{d.path}</code>} {d.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <button type="submit" className="btn btn-primary btn-block" disabled={create.isPending || (mode === 'form' && errors.length > 0)}>
              {create.isPending ? 'Creating…' : 'Create pipeline'}
            </button>
          </section>
        </aside>
      </div>
    </form>
  );
}

function NumField(props: { label: string; value: number; min: number; max: number; step: number | "any"; onChange: (v: number) => void }) {
  return (
    <div className="field">
      <label>{props.label}</label>
      <input
        className="input"
        type="number"
        value={Number.isFinite(props.value) ? props.value : ''}
        min={props.min}
        max={props.max}
        step={props.step}
        onChange={(e) => props.onChange(e.target.value === '' ? NaN : Number(e.target.value))}
      />
    </div>
  );
}
