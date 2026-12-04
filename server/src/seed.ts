import { PipelineInputSchema } from './domain.js';
import type { Store } from './store.js';

const sleep = (name: string, durationMs: number, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({
  name,
  type: 'sleep',
  dependsOn,
  config: { durationMs, failureRate: 0, ...(extra.config as object) },
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'config')),
});

/** Demo pipelines so a fresh install has something to look at. */
export function seedDemoPipelines(store: Store, baseUrl: string): number {
  if (store.countPipelines() > 0) return 0;
  const demos = [
    {
      name: 'Nightly ETL',
      description: 'Two extracts run in parallel, then transform, then load and cache refresh fan out.',
      tasks: [
        sleep('extract users', 2500),
        sleep('extract orders', 3500),
        sleep('transform', 3000, ['extract users', 'extract orders']),
        sleep('load warehouse', 2500, ['transform']),
        sleep('refresh cache', 1500, ['transform']),
        sleep('notify', 500, ['load warehouse', 'refresh cache']),
      ],
    },
    {
      name: 'Release with flaky tests',
      description: 'Integration tests fail ~50% of the time and are retried up to 2 times.',
      tasks: [
        sleep('build', 2000),
        sleep('unit tests', 2500, ['build']),
        sleep('lint', 1200, ['build']),
        sleep('integration tests', 3000, ['unit tests'], { retries: 2, config: { failureRate: 0.5 } }),
        sleep('publish docs', 1500, ['build']),
        sleep('deploy', 2000, ['integration tests', 'lint']),
        sleep('smoke test', 1000, ['deploy']),
      ],
    },
    {
      name: 'Broken report',
      description: 'Always fails at "aggregate": downstream tasks are skipped, the independent archive branch still completes.',
      tasks: [
        sleep('fetch data', 1500),
        sleep('aggregate', 2000, ['fetch data'], { config: { failureRate: 1 } }),
        sleep('render pdf', 1000, ['aggregate']),
        sleep('email report', 500, ['render pdf']),
        sleep('archive raw data', 3000, ['fetch data']),
      ],
    },
    {
      name: 'Service health check',
      description: 'Real HTTP tasks against this server.',
      tasks: [
        { name: 'ping api', type: 'http', config: { url: `${baseUrl}/api/health` } },
        { name: 'list pipelines', type: 'http', config: { url: `${baseUrl}/api/pipelines` } },
        { name: 'missing route returns 404', type: 'http', config: { url: `${baseUrl}/api/nope`, expectedStatus: 404 } },
        sleep('report', 500, ['ping api', 'list pipelines', 'missing route returns 404']),
      ],
    },
  ];
  for (const demo of demos) store.createPipeline(PipelineInputSchema.parse(demo));
  return demos.length;
}
