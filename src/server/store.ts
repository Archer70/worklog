import { randomBytes } from 'node:crypto';
import type { Author, FeedEntry, History, Item, ItemInput, Note, Source, SourceStatus, Todo } from '../shared/types.ts';
import { transaction, type Db } from './db.ts';

/** A request that can't be carried out as asked. The message is safe to show. */
export class UserError extends Error {}

type Row = Record<string, any>;
type LinkState = 'confirmed' | 'suggested' | 'dismissed';

const now = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
const pair = (x: string, y: string): [string, string] => (x < y ? [x, y] : [y, x]);

/** Ids carry their type: note_…, todo_…, ws_…, and otherwise source:externalId for items. */
export const typeOf = (id: string) =>
  id.startsWith('note_') ? 'note' : id.startsWith('todo_') ? 'todo' : id.startsWith('ws_') ? 'workstream' : 'item';

const toItem = (r: Row): Item => ({
  id: r.id, source: r.source, externalId: r.external_id, kind: r.kind, title: r.title, body: r.body, url: r.url,
  status: r.status, statusCategory: r.status_category, container: r.container, person: r.person, branch: r.branch,
  mine: !!r.mine, attention: JSON.parse(r.attention), updatedAt: r.updated_at, startsAt: r.starts_at, endsAt: r.ends_at,
  facts: JSON.parse(r.facts), gone: !!r.gone,
});
type Entry = Omit<FeedEntry, 'item' | 'workstream'> & { itemId: string | null };
const own = (kind: Entry['kind'], r: Row, at: string, body: string): Entry => ({
  id: `${kind}:${r.id}`, kind, at, seenAt: at, actor: 'You', me: true, bot: false, viaClaude: r.author === 'claude' && kind !== 'todo_done',
  detail: '', previous: '', body, url: '', itemId: r.id,
});
const toNote = (r: Row): Note => ({ id: r.id, body: r.body, author: r.author, createdAt: r.created_at, updatedAt: r.updated_at });
const toTodo = (r: Row): Todo => ({
  id: r.id, title: r.title, due: r.due, author: r.author, createdAt: r.created_at, completedAt: r.completed_at,
});

export interface WorkstreamRow { id: string; anchor: string | null; title: string; archived: boolean; createdAt: string }
const toWorkstream = (r: Row): WorkstreamRow => ({
  id: r.id, anchor: r.anchor, title: r.title, archived: !!r.archived, createdAt: r.created_at,
});

// An anchored workstream has an empty title until someone renames it, and shows its item's current title.
const WORKSTREAMS = `SELECT w.id, w.anchor, w.archived, w.created_at, coalesce(nullif(w.title, ''), i.title, w.id) AS title
  FROM workstreams w LEFT JOIN items i ON i.id = w.anchor`;

export type Store = ReturnType<typeof createStore>;

export function createStore(db: Db) {
  const one = (sql: string, ...args: any[]) => db.prepare(sql).get(...args) as Row | undefined;
  const all = (sql: string, ...args: any[]) => db.prepare(sql).all(...args) as Row[];
  const run = (sql: string, ...args: any[]) => Number(db.prepare(sql).run(...args).changes);

  const tables = { item: 'items', note: 'notes', todo: 'todos', workstream: 'workstreams' } as const;
  const exists = (id: string) => !!one(`SELECT 1 FROM ${tables[typeOf(id)]} WHERE id = ?`, id);
  const mustExist = (id: string) => {
    if (!exists(id)) throw new UserError(`Nothing here has the id "${id}".`);
  };

  const store = {
    db,
    exists,
    transaction: <T>(fn: () => T) => transaction(db, fn),

    // Items: a cache of what the sources say. Only sync writes to it.
    items: () => all('SELECT * FROM items').map(toItem),
    item: (id: string) => {
      const r = one('SELECT * FROM items WHERE id = ?', id);
      return r && toItem(r);
    },
    replaceItems(source: Source, inputs: ItemInput[]) {
      run('UPDATE items SET gone = 1 WHERE source = ? AND gone = 0', source);
      for (const i of inputs) {
        const cols: Row = {
          id: `${source}:${i.externalId}`, source, external_id: i.externalId, kind: i.kind, title: i.title, body: i.body ?? '',
          url: i.url ?? '', status: i.status ?? '', status_category: i.statusCategory ?? null, container: i.container ?? '',
          person: i.person ?? '', branch: i.branch ?? '', mine: i.mine ? 1 : 0, attention: JSON.stringify(i.attention ?? []),
          updated_at: i.updatedAt, starts_at: i.startsAt ?? null, ends_at: i.endsAt ?? null, facts: JSON.stringify(i.facts ?? {}), gone: 0,
        };
        const names = Object.keys(cols);
        run(
          `INSERT INTO items (${names}) VALUES (${names.map(() => '?')})
           ON CONFLICT (id) DO UPDATE SET ${names.slice(1).map((n) => `${n} = excluded.${n}`)}`,
          ...Object.values(cols),
        );
      }
    },
    recordHistory(source: Source, histories: History[]) {
      const seen = now();
      for (const h of histories) {
        const itemId = `${source}:${h.externalId}`;
        const ids = JSON.stringify(h.entries.map((e) => `${source}:${e.id}`));
        run('DELETE FROM activity WHERE item_id = ? AND at >= ? AND id NOT IN (SELECT value FROM json_each(?))', itemId, h.completeSince, ids);
        for (const e of h.entries) {
          run(
            `INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
               at = excluded.at, actor = excluded.actor, detail = excluded.detail, body = excluded.body, url = excluded.url`,
            `${source}:${e.id}`, itemId, e.kind, e.at, e.actor, e.me ? 1 : 0, e.bot ? 1 : 0, e.detail ?? '', e.previous ?? '', e.body ?? '', e.url ?? '', seen,
          );
        }
      }
    },
    /** Newest first, from every source. `itemId` is a note or todo id for things made here. */
    activity({ limit, mine, bots }: { limit: number; mine: boolean; bots: boolean }): Entry[] {
      const entries = all(
        `SELECT * FROM activity WHERE (? OR me = 0) AND (? OR bot = 0) ORDER BY at DESC, id DESC LIMIT ?`, mine ? 1 : 0, bots ? 1 : 0, limit,
      ).map((r): Entry => ({
        id: r.id, kind: r.kind, at: r.at, seenAt: r.seen_at, actor: r.actor, me: !!r.me, bot: !!r.bot, viaClaude: false,
        detail: r.detail, previous: r.previous, body: r.body, url: r.url, itemId: r.item_id,
      }));
      const author = mine ? '' : `AND author = 'claude'`; // what Claude did is news even when hiding my own
      entries.push(
        ...all(`SELECT * FROM notes WHERE 1 ${author} ORDER BY created_at DESC LIMIT ?`, limit).map((r) => own('note_added', r, r.created_at, r.body)),
        ...all(`SELECT * FROM todos WHERE 1 ${author} ORDER BY created_at DESC LIMIT ?`, limit).map((r) => own('todo_added', r, r.created_at, r.title)),
        ...(mine ? all('SELECT * FROM todos WHERE completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT ?', limit) : [])
          .map((r) => own('todo_done', r, r.completed_at, r.title)),
      );
      return entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
    },
    statusSince: (itemId: string): string | null =>
      one(`SELECT max(at) AS at FROM activity WHERE item_id = ? AND kind IN ('status_changed', 'created')`, itemId)?.at ?? null,
    setSync(source: Source, error: string | null) {
      run(
        `INSERT INTO sync_state VALUES (?, ?, ?) ON CONFLICT (source) DO UPDATE SET
           last_success_at = coalesce(excluded.last_success_at, last_success_at), error = excluded.error`,
        source, error ? null : now(), error,
      );
    },
    /** For a source that has been turned off. Links to its items are kept in case it comes back. */
    forgetSource(source: Source) {
      run('UPDATE items SET gone = 1 WHERE source = ?', source);
      run('DELETE FROM sync_state WHERE source = ?', source);
    },
    syncState: (): SourceStatus[] =>
      all('SELECT * FROM sync_state').map((r) => ({ source: r.source, lastSuccessAt: r.last_success_at, error: r.error })),

    // Links
    linked: (id: string, state: LinkState = 'confirmed'): string[] =>
      all(
        'SELECT b AS id FROM links WHERE a = ? AND state = ? UNION ALL SELECT a FROM links WHERE b = ? AND state = ?',
        id, state, id, state,
      ).map((r) => r.id),
    /** Something the user (or Claude, for them) chose. Beats anything automatic. */
    link(x: string, y: string) {
      if (x === y) throw new UserError('Something cannot be linked to itself.');
      mustExist(x);
      mustExist(y);
      run(
        `INSERT INTO links VALUES (?, ?, 'manual', 'confirmed')
         ON CONFLICT DO UPDATE SET origin = 'manual', state = 'confirmed'`,
        ...pair(x, y),
      );
    },
    unlink(x: string, y: string) {
      run(`UPDATE links SET origin = 'manual', state = 'dismissed' WHERE a = ? AND b = ?`, ...pair(x, y));
    },
    /** Makes the automatic links exactly `wanted`, leaving everything a person decided alone. */
    setAutoLinks(wanted: { x: string; y: string; state: 'confirmed' | 'suggested' }[]) {
      run(`DELETE FROM links WHERE origin = 'auto'`);
      for (const { x, y, state } of wanted) run(`INSERT OR IGNORE INTO links VALUES (?, ?, 'auto', ?)`, ...pair(x, y), state);
    },

    // Workstreams
    workstreams: () => all(WORKSTREAMS).map(toWorkstream),
    workstream: (id: string) => {
      const r = one(`${WORKSTREAMS} WHERE w.id = ?`, id);
      return r && toWorkstream(r);
    },
    addWorkstream(title: string, anchor: string | null = null): string {
      const id = newId('ws');
      run('INSERT INTO workstreams VALUES (?, ?, ?, 0, ?)', id, anchor, title, now());
      return id;
    },
    updateWorkstream(id: string, patch: { title?: string; archived?: boolean }) {
      mustExist(id);
      if (patch.title !== undefined) run('UPDATE workstreams SET title = ? WHERE id = ?', patch.title, id);
      if (patch.archived !== undefined) run('UPDATE workstreams SET archived = ? WHERE id = ?', patch.archived ? 1 : 0, id);
    },
    /** Moves what a person attached to `from` over to `into`, then removes `from`. */
    mergeWorkstream(from: string, into: string) {
      for (const state of ['confirmed', 'dismissed'] as const) {
        for (const other of all(
          `SELECT CASE a WHEN ? THEN b ELSE a END AS id FROM links WHERE (a = ? OR b = ?) AND origin = 'manual' AND state = ?`,
          from, from, from, state,
        )) {
          if (other.id !== into) run(`INSERT OR IGNORE INTO links VALUES (?, ?, 'manual', ?)`, ...pair(other.id, into), state);
        }
      }
      run('DELETE FROM links WHERE a = ? OR b = ?', from, from);
      run('DELETE FROM workstreams WHERE id = ?', from);
    },

    // Notes and todos: the only things here that cannot be fetched again.
    note: (id: string) => {
      const r = one('SELECT * FROM notes WHERE id = ?', id);
      return r && toNote(r);
    },
    recentNotes: (limit: number) => all('SELECT * FROM notes ORDER BY updated_at DESC LIMIT ?', limit).map(toNote),
    addNote(body: string, author: Author, about: string[] = []): Note {
      const id = newId('note');
      const t = now();
      transaction(db, () => {
        run('INSERT INTO notes VALUES (?, ?, ?, ?, ?)', id, body, author, t, t);
        for (const other of about) store.link(id, other);
      });
      return store.note(id)!;
    },
    updateNote(id: string, body: string) {
      mustExist(id);
      run('UPDATE notes SET body = ?, updated_at = ? WHERE id = ?', body, now(), id);
    },
    todo: (id: string) => {
      const r = one('SELECT * FROM todos WHERE id = ?', id);
      return r && toTodo(r);
    },
    openTodos: () =>
      all('SELECT * FROM todos WHERE completed_at IS NULL ORDER BY due IS NULL, due, created_at').map(toTodo),
    addTodo(title: string, due: string | null, author: Author, about: string[] = []): Todo {
      const id = newId('todo');
      transaction(db, () => {
        run('INSERT INTO todos VALUES (?, ?, ?, ?, ?, NULL)', id, title, due, author, now());
        for (const other of about) store.link(id, other);
      });
      return store.todo(id)!;
    },
    updateTodo(id: string, patch: { title?: string; due?: string | null; done?: boolean }): Todo {
      if (typeOf(id) !== 'todo') throw new UserError(`"${id}" is not a todo id. They look like todo_1a2b3c4d5e6f.`);
      mustExist(id);
      if (patch.title !== undefined) run('UPDATE todos SET title = ? WHERE id = ?', patch.title, id);
      if (patch.due !== undefined) run('UPDATE todos SET due = ? WHERE id = ?', patch.due, id);
      if (patch.done !== undefined) {
        run('UPDATE todos SET completed_at = CASE WHEN ? THEN coalesce(completed_at, ?) END WHERE id = ?', patch.done ? 1 : 0, now(), id);
      }
      return store.todo(id)!;
    },
    remove(id: string) {
      if (!['note', 'todo'].includes(typeOf(id))) throw new UserError('Only notes and todos can be deleted.');
      mustExist(id);
      transaction(db, () => {
        run('DELETE FROM links WHERE a = ? OR b = ?', id, id);
        run(`DELETE FROM ${tables[typeOf(id)]} WHERE id = ?`, id);
      });
    },

    searchIds(query: string, limit: number): string[] {
      // Quote each word so FTS5 operators in the query are just text; the last word matches as a prefix.
      const words = query.match(/[\p{L}\p{N}_]+/gu);
      if (!words) return [];
      const match = words.map((w) => `"${w}"`).join(' ') + '*';
      return all('SELECT id FROM search WHERE search MATCH ? ORDER BY bm25(search, 0, 4, 1) LIMIT ?', match, limit).map((r) => r.id);
    },
    itemsByBranch: (branch: string) => all('SELECT * FROM items WHERE branch = ?', branch).map(toItem),
    itemByUrl: (url: string) => {
      const r = one(`SELECT * FROM items WHERE url = ? AND url <> ''`, url);
      return r && toItem(r);
    },
    anchored: (itemId: string) => {
      const r = one(`${WORKSTREAMS} WHERE w.anchor = ?`, itemId);
      return r && toWorkstream(r);
    },
  };
  return store;
}
