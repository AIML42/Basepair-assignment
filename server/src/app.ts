import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { PipelineInputSchema } from './domain.js';
import type { EventBus } from './events.js';
import type { Executor } from './executor.js';
import { ConflictError, NotFoundError, type Store } from './store.js';

export interface AppDeps {
  store: Store;
  executor: Executor;
  bus: EventBus;
  /** Built frontend to serve, if present. */
  staticDir?: string;
  heartbeatMs?: number;
}

const asyncRoute =
  (fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    try {
      Promise.resolve(fn(req, res)).catch(next);
    } catch (e) {
      next(e);
    }
  };

export function createApp({ store, executor, bus, staticDir, heartbeatMs = 15_000 }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const api = express.Router();

  api.get('/health', (_req, res) => {
    res.json({ ok: true, activeTasks: executor.activeTaskCount });
  });

  api.get('/pipelines', (_req, res) => {
    res.json(store.listPipelines());
  });

  api.post(
    '/pipelines',
    asyncRoute((req, res) => {
      const input = PipelineInputSchema.parse(req.body);
      const pipeline = store.createPipeline(input);
      bus.publish({ type: 'pipeline', action: 'created', pipelineId: pipeline.id });
      res.status(201).json(pipeline);
    }),
  );

  api.get('/pipelines/:id', (req, res) => {
    const pipeline = store.getPipeline(req.params.id);
    if (!pipeline) throw new NotFoundError('Pipeline not found');
    res.json({ ...pipeline, runs: store.listRuns({ pipelineId: pipeline.id, limit: 25 }) });
  });

  api.delete('/pipelines/:id', (req, res) => {
    store.deletePipeline(req.params.id);
    bus.publish({ type: 'pipeline', action: 'deleted', pipelineId: req.params.id });
    res.status(204).end();
  });

  api.post('/pipelines/:id/runs', (req, res) => {
    const run = executor.enqueue(req.params.id);
    res.status(202).location(`/api/runs/${run.id}`).json(run);
  });

  api.get('/runs', (req, res) => {
    const pipelineId = typeof req.query.pipelineId === 'string' ? req.query.pipelineId : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    res.json(store.listRuns({ pipelineId, limit: Number.isFinite(limit) ? limit : undefined }));
  });

  api.get('/runs/:id', (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) throw new NotFoundError('Run not found');
    res.json(run);
  });

  api.post('/runs/:id/cancel', (req, res) => {
    if (!store.getRunRow(req.params.id)) throw new NotFoundError('Run not found');
    if (!executor.cancel(req.params.id)) throw new ConflictError('Run has already finished');
    res.json(store.getRunSummary(req.params.id));
  });

  /** Server-Sent Events: every state change is pushed to every client. */
  api.get('/events', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 2000\n\n');
    res.write(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);

    const unsubscribe = bus.subscribe((event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), heartbeatMs);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  api.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use('/api', api);

  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    app.use(express.static(staticDir, { index: false, maxAge: '1h' }));
    app.get('*', (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  } else {
    app.get('/', (_req, res) =>
      res
        .type('text')
        .send('API is running. The UI is not built — run `npm start` from the repo root, or `npm run dev` for hot reload.'),
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      return res.status(400).json({
        error: 'Validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof NotFoundError) return res.status(404).json({ error: err.message });
    if (err instanceof ConflictError) return res.status(409).json({ error: err.message });
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
