import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrange, groupByStatus } from '../src/web/order.ts';

const t = (status: string, statusCategory: 'todo' | 'in_progress' | 'done', updatedAt: string) => ({ status, statusCategory, updatedAt });
const tickets = [
  t('Blocked', 'in_progress', '2022-05-01'), t('Doing', 'in_progress', '2026-01-01'), t('Doing', 'in_progress', '2026-02-01'),
  t('Closed', 'done', '2026-03-01'), t('Backlog', 'todo', '2026-02-15'),
];
const names = (arranged: string[]) => groupByStatus(tickets, arranged).map((g) => g.status);

test('statuses: a stale one sinks within its stage until the user says otherwise', () => {
  assert.deepEqual(names([]), ['Doing', 'Blocked', 'Backlog', 'Closed']);
  assert.deepEqual(names(['Backlog', 'Not here now']), ['Backlog', 'Doing', 'Blocked', 'Closed']);
  assert.equal(groupByStatus(tickets, [])[0].list[0].updatedAt, '2026-02-01');
});

test('statuses: moving one keeps the others, including hidden ones, in order', () => {
  assert.deepEqual(arrange(['a', 'hidden', 'b', 'c'], 'c', 'a', 'before'), ['c', 'a', 'hidden', 'b']);
  assert.deepEqual(arrange(['a', 'hidden', 'b', 'c'], 'a', 'b', 'after'), ['hidden', 'b', 'a', 'c']);
  assert.deepEqual(arrange(['a', 'b'], 'a', 'a', 'after'), ['a', 'b']);
});
