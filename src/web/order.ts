import type { StatusCategory } from '../shared/types.ts';

export interface Group<T> { status: string; category: StatusCategory; list: T[] }
interface Sortable { status: string; statusCategory: StatusCategory | null; updatedAt: string }
const RANK = { in_progress: 0, todo: 1, done: 2 };

/**
 * Tickets by status. Statuses the user has arranged come first, in their order. The rest go by
 * stage, then by whichever moved most recently, so a pile nobody touches sinks.
 */
export function groupByStatus<T extends Sortable>(tickets: T[], arranged: string[]): Group<T>[] {
  const groups = new Map<string, Group<T>>();
  for (const t of [...tickets].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const g = groups.get(t.status);
    if (g) g.list.push(t);
    else groups.set(t.status, { status: t.status, category: t.statusCategory ?? 'todo', list: [t] });
  }
  const place = (g: Group<T>) => { const n = arranged.indexOf(g.status); return n < 0 ? arranged.length : n; };
  return [...groups.values()].sort((a, b) =>
    place(a) - place(b) || RANK[a.category] - RANK[b.category] || b.list[0].updatedAt.localeCompare(a.list[0].updatedAt));
}

/** Puts `moved` just before or after `target`. Statuses that are filtered out of view keep their place. */
export function arrange(order: string[], moved: string, target: string, where: 'before' | 'after'): string[] {
  if (moved === target) return order;
  const rest = order.filter((s) => s !== moved);
  rest.splice(rest.indexOf(target) + (where === 'after' ? 1 : 0), 0, moved);
  return rest;
}
