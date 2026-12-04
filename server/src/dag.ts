/**
 * Pure graph helpers for pipeline definitions. A task "depends on" other
 * tasks; edges therefore point dependency -> dependent.
 */

export interface DagNode {
  name: string;
  dependsOn: string[];
}

export interface DagError {
  path: (string | number)[];
  message: string;
}

/** Structural validation: duplicate names, dangling/self/duplicate deps, cycles. */
export function findDagErrors(tasks: DagNode[]): DagError[] {
  const errors: DagError[] = [];
  const index = new Map<string, number>();

  tasks.forEach((task, i) => {
    if (index.has(task.name)) {
      errors.push({ path: ['tasks', i, 'name'], message: `Duplicate task name "${task.name}"` });
    } else {
      index.set(task.name, i);
    }
  });

  tasks.forEach((task, i) => {
    const seen = new Set<string>();
    task.dependsOn.forEach((dep, j) => {
      const path = ['tasks', i, 'dependsOn', j];
      if (dep === task.name) {
        errors.push({ path, message: `Task "${task.name}" cannot depend on itself` });
      } else if (!index.has(dep)) {
        errors.push({ path, message: `Task "${task.name}" depends on unknown task "${dep}"` });
      } else if (seen.has(dep)) {
        errors.push({ path, message: `Task "${task.name}" lists "${dep}" more than once` });
      }
      seen.add(dep);
    });
  });

  // Cycle detection only makes sense once every edge points at a real node.
  if (errors.length === 0) {
    const cycle = findCycle(tasks);
    if (cycle) {
      errors.push({ path: ['tasks'], message: `Dependency cycle detected: ${cycle.join(' → ')}` });
    }
  }
  return errors;
}

/** Returns one cycle as a path (first element repeated at the end), or null. */
export function findCycle(tasks: DagNode[]): string[] | null {
  const deps = new Map(tasks.map((t) => [t.name, t.dependsOn]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (name: string): string[] | null => {
    const s = state.get(name);
    if (s === 'done') return null;
    if (s === 'visiting') return [...stack.slice(stack.indexOf(name)), name];
    state.set(name, 'visiting');
    stack.push(name);
    for (const dep of deps.get(name) ?? []) {
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    state.set(name, 'done');
    return null;
  };

  for (const t of tasks) {
    const found = visit(t.name);
    if (found) return found;
  }
  return null;
}

/**
 * Kahn's algorithm, stable with respect to the input order so that the
 * execution order of independent tasks matches how the user wrote them.
 * Throws if the graph is not a DAG (callers validate first).
 */
export function topologicalOrder<T extends DagNode>(tasks: T[]): T[] {
  const position = new Map(tasks.map((t, i) => [t.name, i]));
  const indegree = new Map(tasks.map((t) => [t.name, new Set(t.dependsOn).size]));
  const dependents = new Map<string, string[]>(tasks.map((t) => [t.name, []]));
  for (const t of tasks) for (const d of new Set(t.dependsOn)) dependents.get(d)?.push(t.name);

  const ready = tasks.filter((t) => indegree.get(t.name) === 0).map((t) => t.name);
  const out: T[] = [];
  while (ready.length) {
    ready.sort((a, b) => position.get(a)! - position.get(b)!);
    const name = ready.shift()!;
    out.push(tasks[position.get(name)!]);
    for (const child of dependents.get(name)!) {
      const left = indegree.get(child)! - 1;
      indegree.set(child, left);
      if (left === 0) ready.push(child);
    }
  }
  if (out.length !== tasks.length) throw new Error('Pipeline definition contains a cycle');
  return out;
}
