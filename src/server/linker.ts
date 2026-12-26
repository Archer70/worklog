import type { Item } from '../shared/types.ts';
import type { Store } from './store.ts';

/** Finds things shaped like PROJ-123, in any case, including inside branch names. */
export const ticketKeys = (text: string): string[] => [
  ...new Set((text.match(/(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]+-\d+(?![A-Za-z0-9])/g) ?? []).map((k) => k.toUpperCase())),
];

const STOP = new Set(
  'the and for with from into sync meeting review weekly daily standup call chat team discuss discussion planning about fix add update new'.split(' '),
);
const words = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)));

/**
 * Groups items into workstreams. Runs after every sync and works everything out from
 * scratch, so a renamed branch or retitled PR moves to the right place by itself.
 * Links a person made or dismissed are never touched.
 */
export function relink(store: Store) {
  const items = store.items();
  const tickets = new Map(items.filter((i) => i.kind === 'ticket').map((i) => [i.externalId.toUpperCase(), i]));
  const wanted: Parameters<Store['setAutoLinks']>[0] = [];
  const homes = new Map<string, Item>(); // workstream id -> the item it came from

  const home = (item: Item) => {
    const id = store.anchored(item.id)?.id ?? store.addWorkstream('', item.id);
    if (!homes.has(id)) wanted.push({ x: id, y: item.id, state: 'confirmed' });
    homes.set(id, item);
    return id;
  };
  const known = (text: string) => ticketKeys(text).map((k) => tickets.get(k)).filter((t) => t !== undefined);

  for (const t of tickets.values()) if (t.mine) home(t);

  for (const item of items) {
    if (item.kind !== 'pr' && item.kind !== 'issue') continue;
    // The body often mentions other tickets in passing, so it only counts when nothing else matches.
    let matches = known(`${item.branch} ${item.title}`);
    if (!matches.length) matches = known(item.body);
    matches = matches.filter((t) => t.mine || item.mine);
    if (matches.length) {
      const ids = matches.map(home);
      for (const id of ids) wanted.push({ x: id, y: item.id, state: 'confirmed' });
      const solo = store.anchored(item.id);
      if (solo) store.mergeWorkstream(solo.id, ids[0]); // it had its own before the ticket showed up
    } else if (item.mine) {
      home(item);
    }
  }

  for (const event of items) {
    if (event.kind !== 'event') continue;
    const matches = known(`${event.title} ${event.body}`).filter((t) => t.mine);
    if (matches.length) {
      for (const t of matches) wanted.push({ x: home(t), y: event.id, state: 'confirmed' });
      continue;
    }
    // Shared words are only a hint, so these wait for a yes.
    const title = words(event.title);
    for (const [id, item] of homes) {
      if ([...words(item.title)].filter((w) => title.has(w)).length >= 2) wanted.push({ x: id, y: event.id, state: 'suggested' });
    }
  }

  store.setAutoLinks(wanted);
}
