export interface Node {
  name: string;
  dependsOn: string[];
}

/** Longest-path layering: a task sits one column right of its deepest dependency. */
export function computeLevels(nodes: Node[]): Map<string, number> {
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const level = (name: string): number => {
    const known = levels.get(name);
    if (known !== undefined) return known;
    if (visiting.has(name)) return 0; // cycle: caller reports it separately
    visiting.add(name);
    const deps = (byName.get(name)?.dependsOn ?? []).filter((d) => byName.has(d));
    const l = deps.length ? 1 + Math.max(...deps.map(level)) : 0;
    visiting.delete(name);
    levels.set(name, l);
    return l;
  };
  nodes.forEach((n) => level(n.name));
  return levels;
}

export function findCycle(nodes: Node[]): string[] | null {
  const deps = new Map(nodes.map((n) => [n.name, n.dependsOn]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (name: string): string[] | null => {
    if (state.get(name) === 2) return null;
    if (state.get(name) === 1) return [...stack.slice(stack.indexOf(name)), name];
    state.set(name, 1);
    stack.push(name);
    for (const d of deps.get(name) ?? []) {
      if (!deps.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(name, 2);
    return null;
  };
  for (const n of nodes) {
    const c = visit(n.name);
    if (c) return c;
  }
  return null;
}

/** Every task that (transitively) depends on `name`. */
export function descendantsOf(nodes: Node[], name: string): Set<string> {
  const out = new Set<string>();
  const stack = [name];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const n of nodes) {
      if (n.dependsOn.includes(cur) && !out.has(n.name)) {
        out.add(n.name);
        stack.push(n.name);
      }
    }
  }
  return out;
}
