import { describe, expect, it } from 'vitest';
import { findDagErrors, topologicalOrder } from '../src/dag.js';
import { PipelineInputSchema } from '../src/domain.js';

const t = (name: string, ...dependsOn: string[]) => ({ name, dependsOn });

describe('findDagErrors', () => {
  it('accepts a diamond', () => {
    expect(findDagErrors([t('a'), t('b', 'a'), t('c', 'a'), t('d', 'b', 'c')])).toEqual([]);
  });

  it('rejects duplicate names, unknown, self and repeated dependencies', () => {
    const errors = findDagErrors([t('a'), t('a'), t('b', 'b'), t('c', 'zzz'), t('d', 'a', 'a')]);
    const messages = errors.map((e) => e.message);
    expect(messages).toContain('Duplicate task name "a"');
    expect(messages).toContain('Task "b" cannot depend on itself');
    expect(messages).toContain('Task "c" depends on unknown task "zzz"');
    expect(messages).toContain('Task "d" lists "a" more than once');
  });

  it('reports the cycle path', () => {
    const [err] = findDagErrors([t('a', 'c'), t('b', 'a'), t('c', 'b'), t('x')]);
    expect(err.message).toMatch(/cycle detected: a → c → b → a/);
  });
});

describe('topologicalOrder', () => {
  it('orders dependencies first and keeps input order for independent tasks', () => {
    const order = topologicalOrder([t('load', 'transform'), t('extract-b'), t('transform', 'extract-a', 'extract-b'), t('extract-a')]);
    expect(order.map((x) => x.name)).toEqual(['extract-b', 'extract-a', 'transform', 'load']);
  });

  it('throws on a cycle', () => {
    expect(() => topologicalOrder([t('a', 'b'), t('b', 'a')])).toThrow(/cycle/);
  });
});

describe('PipelineInputSchema', () => {
  it('applies defaults', () => {
    const parsed = PipelineInputSchema.parse({ name: ' demo ', tasks: [{ name: 'a', type: 'sleep' }] });
    expect(parsed.name).toBe('demo');
    expect(parsed.tasks[0]).toMatchObject({ retries: 0, dependsOn: [], config: { durationMs: 1000, failureRate: 0 } });
  });

  it('surfaces graph errors as validation issues with paths', () => {
    const res = PipelineInputSchema.safeParse({
      name: 'x',
      tasks: [
        { name: 'a', type: 'sleep', dependsOn: ['b'] },
        { name: 'b', type: 'sleep', dependsOn: ['a'] },
      ],
    });
    expect(res.success).toBe(false);
    expect(res.error!.issues[0].message).toMatch(/cycle/);
  });

  it('rejects non-http URLs for http tasks', () => {
    const res = PipelineInputSchema.safeParse({
      name: 'x',
      tasks: [{ name: 'a', type: 'http', config: { url: 'file:///etc/passwd' } }],
    });
    expect(res.success).toBe(false);
  });
});
