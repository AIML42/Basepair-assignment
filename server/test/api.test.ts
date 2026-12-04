import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { EventBus } from '../src/events.js';
import { Executor } from '../src/executor.js';
import type { TaskRunner } from '../src/runners.js';
import { Store } from '../src/store.js';

const quick: TaskRunner = async (task) => {
  if (task.type === 'sleep' && task.config.failureRate >= 1) throw new Error('nope');
  return 'ok';
};

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function build() {
  const store = new Store(openDb(':memory:'));
  const bus = new EventBus();
  const executor = new Executor(store, bus, { tickIntervalMs: 0, runners: { sleep: quick }, logger: { info() {}, error() {} } });
  executor.start();
  cleanup.push(() => executor.stop());
  return { app: createApp({ store, executor, bus }), store, bus };
}

const demo = {
  name: 'demo',
  tasks: [
    { name: 'a', type: 'sleep' },
    { name: 'b', type: 'sleep', dependsOn: ['a'] },
  ],
};

async function waitTerminal(app: ReturnType<typeof build>['app'], runId: string) {
  for (let i = 0; i < 200; i++) {
    const res = await request(app).get(`/api/runs/${runId}`);
    if (!['queued', 'running'].includes(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('run did not finish');
}

describe('API', () => {
  it('creates, lists and runs a pipeline end to end', async () => {
    const { app } = build();
    const created = await request(app).post('/api/pipelines').send(demo).expect(201);
    expect(created.body.tasks).toHaveLength(2);

    const queued = await request(app).post(`/api/pipelines/${created.body.id}/runs`).expect(202);
    expect(queued.headers.location).toBe(`/api/runs/${queued.body.id}`);

    const run = await waitTerminal(app, queued.body.id);
    expect(run.status).toBe('succeeded');
    expect(run.tasks.map((t: { name: string; status: string }) => [t.name, t.status])).toEqual([
      ['a', 'succeeded'],
      ['b', 'succeeded'],
    ]);

    const list = await request(app).get('/api/pipelines').expect(200);
    expect(list.body[0]).toMatchObject({ name: 'demo', taskCount: 2, runCount: 1, latestRun: { status: 'succeeded' } });

    const detail = await request(app).get(`/api/pipelines/${created.body.id}`).expect(200);
    expect(detail.body.runs).toHaveLength(1);
  });

  it('returns field-level validation errors for invalid graphs', async () => {
    const { app } = build();
    const res = await request(app)
      .post('/api/pipelines')
      .send({ name: 'bad', tasks: [{ name: 'a', type: 'sleep', dependsOn: ['ghost'] }] })
      .expect(400);
    expect(res.body.details).toEqual([{ path: 'tasks.0.dependsOn.0', message: 'Task "a" depends on unknown task "ghost"' }]);
  });

  it('rejects malformed JSON and duplicate names', async () => {
    const { app } = build();
    await request(app).post('/api/pipelines').set('Content-Type', 'application/json').send('{oops').expect(400);
    await request(app).post('/api/pipelines').send(demo).expect(201);
    const dup = await request(app).post('/api/pipelines').send({ ...demo, name: 'DEMO' }).expect(409);
    expect(dup.body.error).toMatch(/already exists/);
  });

  it('404s unknown resources and 409s cancelling a finished run', async () => {
    const { app } = build();
    await request(app).get('/api/runs/nope').expect(404);
    await request(app).post('/api/pipelines/nope/runs').expect(404);
    const p = await request(app).post('/api/pipelines').send(demo);
    const run = await request(app).post(`/api/pipelines/${p.body.id}/runs`);
    await waitTerminal(app, run.body.id);
    await request(app).post(`/api/runs/${run.body.id}/cancel`).expect(409);
  });

  it('streams state changes over SSE', async () => {
    const { app } = build();
    const server = http.createServer(app).listen(0);
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
    server.closeAllConnections && cleanup.push(() => server.closeAllConnections());
    const { port } = server.address() as AddressInfo;

    const received: string[] = [];
    const sse = await new Promise<http.IncomingMessage>((resolve) =>
      http.get(`http://127.0.0.1:${port}/api/events`, resolve),
    );
    expect(sse.headers['content-type']).toMatch(/text\/event-stream/);
    sse.setEncoding('utf8');
    sse.on('data', (chunk: string) => received.push(chunk));

    const p = await request(app).post('/api/pipelines').send(demo);
    const run = await request(app).post(`/api/pipelines/${p.body.id}/runs`);
    await waitTerminal(app, run.body.id);
    await new Promise((r) => setTimeout(r, 20));
    sse.destroy();

    const events = received
      .join('')
      .split('\n\n')
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice(6)));
    expect(events.some((e) => e.type === 'pipeline' && e.action === 'created')).toBe(true);
    expect(events.filter((e) => e.type === 'run').at(-1).run.status).toBe('succeeded');
    expect(events.some((e) => e.type === 'task' && e.task.name === 'b' && e.task.status === 'succeeded')).toBe(true);
  });

  it('refuses to delete a pipeline with an active run', async () => {
    const { app, store } = build();
    const p = await request(app).post('/api/pipelines').send(demo);
    // Create a queued run directly, bypassing the executor, so it stays active.
    store.createRun(p.body.id);
    await request(app).delete(`/api/pipelines/${p.body.id}`).expect(409);
  });
});
