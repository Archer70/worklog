import type { ItemInput } from '../../shared/types.ts';
import { localDate } from '../views.ts';
import type { Store } from '../store.ts';
import type { Connector } from './types.ts';

/** An invented week at an invented company. Times are relative to when the server started. */
const started = Date.now();
const ago = (hours: number) => new Date(started - hours * 3_600_000).toISOString();
const at = (hour: number, minute = 0) => {
  const d = new Date(started);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const day = (offset: number) => localDate(new Date(started + offset * 86_400_000));

const ticket = (key: string, title: string, status: string, hours: number, extra: Partial<ItemInput> = {}): ItemInput => ({
  source: 'jira', externalId: key, kind: 'ticket', title, status, container: key.split('-')[0], person: 'Priya Raman', mine: true,
  statusCategory: status === 'To do' ? 'todo' : status === 'Done' ? 'done' : 'in_progress',
  url: `https://example.atlassian.net/browse/${key}`, updatedAt: ago(hours), ...extra,
});
const pr = (repo: string, n: number, title: string, status: string, hours: number, extra: Partial<ItemInput> = {}): ItemInput => ({
  source: 'github', externalId: `example/${repo}#${n}`, kind: 'pr', title, status, container: `example/${repo}`, person: 'you', mine: true,
  statusCategory: status === 'Merged' ? 'done' : 'in_progress',
  url: `https://github.com/example/${repo}/pull/${n}`, updatedAt: ago(hours), ...extra,
});
const event = (id: string, title: string, start: string, end: string, extra: Partial<ItemInput> = {}): ItemInput => ({
  source: 'gcal', externalId: id, kind: 'event', title, startsAt: start, endsAt: end, mine: true, updatedAt: ago(48), ...extra,
});

const jira = [
  ticket('SHIP-412', 'Retry failed label prints without duplicating charges', 'In review', 3, {
    body: 'Carriers bill per label. A retry after a timeout must reuse the original idempotency key.',
  }),
  ticket('SHIP-398', 'Show customs value in the order currency', 'In progress', 20),
  ticket('SHIP-377', 'Move address validation off the legacy service', 'In progress', 24 * 8, {
    body: 'The legacy service is switched off at the end of next quarter.',
  }),
  ticket('OPS-88', 'Alert when the label queue backs up', 'To do', 30),
];
const github = [
  pr('labels', 1204, 'Reuse idempotency key when a label print is retried', 'Changes requested', 2, {
    branch: 'SHIP-412-label-retry', attention: ['changes_requested'],
    body: 'Keeps the first key for 24 hours so a retry cannot buy a second label.',
  }),
  pr('storefront', 871, 'SHIP-412: tell the customer when a label is delayed', 'Approved', 26, { branch: 'ship-412-delay-banner' }),
  pr('storefront', 866, 'Format customs value with the order currency', 'Draft', 21, {
    branch: 'feature/ship-398-customs-currency', attention: ['ci_failing'],
  }),
  pr('devtools', 59, 'Cache Docker layers between CI runs', 'Waiting for review', 24 * 6, { branch: 'ci-layer-cache' }),
  pr('labels', 1209, 'Drop support for the v1 webhook payload', 'Waiting for review', 5, {
    person: 'mateo-ruiz', mine: false, branch: 'remove-v1-webhooks', attention: ['review_requested'],
  }),
];
const gcal = [
  event('standup', 'Shipping standup', at(9, 30), at(9, 45)),
  event('customs', 'Customs currency walkthrough', at(11), at(11, 30), { person: 'Lena Fischer' }),
  event('retro', 'SHIP-412 rollout plan', at(14), at(14, 45), { person: 'Priya Raman' }),
  event('oneonone', '1:1 with Priya', at(16), at(16, 30), { person: 'Priya Raman' }),
];

export const demoConnectors: Connector[] = [
  { source: 'jira', fetch: async () => jira },
  { source: 'github', fetch: async () => github },
  { source: 'gcal', fetch: async () => gcal },
];

export function seedDemoNotes(store: Store) {
  store.addNote('Carrier support says keys expire after 24 hours, not 7 days. Worth a comment in the code.', 'me', ['jira:SHIP-412']);
  store.addNote(
    'Reproduced the duplicate charge: the worker builds a new key on each attempt in print_job.ts. The fix is to store it on the job row.',
    'claude', ['github:example/labels#1204'],
  );
  store.addNote('Blocked until the platform team picks a replacement vendor.', 'me', ['jira:SHIP-377']);
  const notes = store.recentNotes(3);
  const age = store.db.prepare('UPDATE notes SET created_at = ?1, updated_at = ?1 WHERE id = ?2');
  for (const n of notes) age.run(ago(n.author === 'claude' ? 4 : n.body.startsWith('Blocked') ? 24 * 7 : 6), n.id);
  store.addTodo('Reply to review comments on the retry PR', day(0), 'me', ['github:example/labels#1204']);
  store.addTodo('Add a test for a retry after key expiry', day(1), 'claude', ['jira:SHIP-412']);
  const vendor = store.addTodo('Ask platform for a vendor decision', day(-1), 'me', ['jira:SHIP-377']);
  store.db.prepare('UPDATE todos SET created_at = ? WHERE id = ?').run(ago(24 * 7), vendor.id);
  store.addTodo('Book travel for the offsite', day(5), 'me');
  const done = store.addTodo('Write up the duplicate charge for support', null, 'me', ['jira:SHIP-412']);
  store.updateTodo(done.id, { done: true });
}
