import type { About, Feed, Item, Note, Overview, SearchHit, Todo, Workstream } from '../shared/types.ts';
import { ticketKeys } from './linker.ts';
import { typeOf, UserError, type Store, type WorkstreamRow } from './store.ts';

const DAY = 86_400_000;
export const isOpen = (i: Item) => !i.gone && i.statusCategory !== 'done';
/** Calendar date in this machine's time zone. */
export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const defined = <T>(xs: (T | undefined)[]) => xs.filter((x): x is T => x !== undefined);
const byNewest = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);

export type Views = ReturnType<typeof createViews>;

export function createViews(store: Store, opts: { staleAfterDays: number; demo: boolean }) {
  function build(ws: WorkstreamRow): Workstream {
    const direct = store.linked(ws.id);
    const items = defined(direct.filter((id) => typeOf(id) === 'item').map(store.item));
    // Notes and todos count whether they hang off the workstream or one of its items.
    const attached = new Set([...direct, ...items.flatMap((i) => store.linked(i.id))]);
    const pick = (type: string) => [...attached].filter((id) => typeOf(id) === type);
    const notes = defined<Note>(pick('note').map(store.note)).sort((a, b) => byNewest(a.updatedAt, b.updatedAt));
    const todos = defined<Todo>(pick('todo').map(store.todo)).sort(
      (a, b) => Number(!!a.completedAt) - Number(!!b.completedAt) || (a.due ?? '9').localeCompare(b.due ?? '9'),
    );
    const tickets = items.filter((i) => i.kind === 'ticket');
    const code = items.filter((i) => i.kind === 'pr' || i.kind === 'issue');
    const work = [...tickets, ...code];
    const activity = [
      ...work.map((i) => i.updatedAt),
      ...notes.map((n) => n.updatedAt),
      ...todos.map((t) => t.completedAt ?? t.createdAt),
      ...(ws.anchor ? [] : [ws.createdAt]),
    ].sort(byNewest);
    const lastActivityAt = activity[0] ?? ws.createdAt;
    const open = !ws.archived && (work.some(isOpen) || !work.length || todos.some((t) => !t.completedAt));
    return {
      id: ws.id,
      label: ws.anchor ? (store.item(ws.anchor)?.externalId ?? null) : null,
      title: ws.title, archived: ws.archived, open,
      stale: open && Date.now() - Date.parse(lastActivityAt) > opts.staleAfterDays * DAY,
      needsMe: work.some((i) => isOpen(i) && i.attention.length > 0),
      lastActivityAt, tickets, code,
      events: items.filter((i) => i.kind === 'event').sort((a, b) => (a.startsAt ?? '').localeCompare(b.startsAt ?? '')),
      suggested: defined(store.linked(ws.id, 'suggested').map(store.item)).filter((i) => !i.gone),
      notes, todos,
    };
  }

  const nameOf = (ws: WorkstreamRow): About => ({
    id: ws.id, label: (ws.anchor && store.item(ws.anchor)?.externalId) || ws.title,
  });
  /** The workstreams something belongs to, directly or through an item. */
  function homesOf(id: string): About[] {
    if (typeOf(id) === 'workstream') return [nameOf(store.workstream(id)!)];
    const near = store.linked(id);
    const ids = new Set([...near, ...near.filter((n) => typeOf(n) === 'item').flatMap((n) => store.linked(n))]);
    return defined([...ids].filter((n) => typeOf(n) === 'workstream').map(store.workstream)).map(nameOf);
  }
  function aboutOf(id: string): About[] {
    const homes = homesOf(id);
    if (homes.length) return homes;
    return defined(store.linked(id).map(store.item)).map((i) => ({ id: i.id, label: i.externalId }));
  }

  const place = (i: Item) => ({ ...i, workstream: homesOf(i.id)[0] ?? null });

  const views = {
    workstream(id: string): Workstream {
      const ws = store.workstream(id);
      if (!ws) throw new UserError(`There is no workstream with the id "${id}".`);
      return build(ws);
    },

    overview(): Overview {
      const items = store.items();
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      return {
        demo: opts.demo,
        staleAfterDays: opts.staleAfterDays,
        needsMe: items
          .filter((i) => isOpen(i) && i.attention.length)
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)) // longest waiting first
          .map(place),
        pullRequests: items
          .filter((i) => i.kind === 'pr' && !i.gone && (isOpen(i) || i.facts.mergedAt))
          .sort((a, b) => byNewest(a.updatedAt, b.updatedAt)).map(place),
        tickets: items
          .filter((i) => i.kind === 'ticket' && i.mine && !i.gone)
          .sort((a, b) => byNewest(a.updatedAt, b.updatedAt))
          .map((i) => {
            const workstream = homesOf(i.id)[0] ?? null;
            const ws = workstream && build(store.workstream(workstream.id)!);
            return {
              ...i, workstream, statusSince: store.statusSince(i.id), code: ws?.code ?? [],
              openTodos: ws?.todos.filter((t) => !t.completedAt).length ?? 0, latestNote: ws?.notes[0] ?? null,
            };
          }),
        workstreams: store.workstreams().map(build).filter((w) => w.open)
          .sort((a, b) => byNewest(a.lastActivityAt, b.lastActivityAt)),
        today: items
          .filter((i) => i.kind === 'event' && !i.gone && i.startsAt && Date.parse(i.startsAt) < +end &&
            Date.parse(i.endsAt ?? i.startsAt) > +start)
          .sort((a, b) => a.startsAt!.localeCompare(b.startsAt!)),
        todos: store.openTodos().map((t) => ({ ...t, about: aboutOf(t.id) })),
        notes: store.recentNotes(8).map((n) => ({ ...n, about: aboutOf(n.id) })),
        sources: store.syncState(),
      };
    },

    feed(query: { limit: number; mine: boolean; bots: boolean }): Feed {
      const found = store.activity({ ...query, limit: query.limit + 1 });
      return {
        more: found.length > query.limit,
        entries: found.slice(0, query.limit).map(({ itemId, ...entry }) => {
          // A note or todo is shown against the ticket or pull request it is about.
          const subject = !itemId ? undefined : typeOf(itemId) === 'item' ? store.item(itemId)
            : defined(store.linked(itemId).map((id) => store.item(typeOf(id) === 'workstream' ? (store.workstream(id)?.anchor ?? '') : id)))[0];
          return {
            ...entry,
            item: subject ? { id: subject.id, ref: subject.externalId, title: subject.title, url: subject.url } : null,
            workstream: itemId ? (homesOf(itemId)[0] ?? null) : null,
          };
        }),
      };
    },

    search(query: string, limit = 20): SearchHit[] {
      return defined(
        store.searchIds(query, limit).map((id): SearchHit | undefined => {
          const type = typeOf(id);
          const workstream = homesOf(id)[0] ?? null;
          if (type === 'item') {
            const i = store.item(id);
            return i && { id, type, title: i.title, detail: [i.externalId, i.status].filter(Boolean).join(', '), url: i.url, workstream };
          }
          if (type === 'note') {
            const n = store.note(id);
            return n && { id, type, title: n.body.slice(0, 200), detail: n.author === 'claude' ? 'Note by Claude' : 'Note', url: '', workstream };
          }
          if (type === 'todo') {
            const t = store.todo(id);
            return t && { id, type, title: t.title, detail: t.completedAt ? 'Done' : 'Todo', url: '', workstream };
          }
          const w = store.workstream(id);
          return w && { id, type, title: w.title, detail: 'Workstream', url: '', workstream };
        }),
      );
    },

    /**
     * Turns whatever a coding session has to hand into an id: an id, a ticket key, owner/repo#12,
     * a URL, or a git branch. A branch with no PR yet still works if it names a ticket.
     */
    resolve(ref: string, repo?: string): string {
      const text = ref.trim();
      if (store.exists(text)) return text;
      const byKey = store.item(`jira:${text.toUpperCase()}`) ?? store.item(`github:${text}`) ?? store.itemByUrl(text.replace(/\/$/, ''));
      if (byKey) return byKey.id;
      const branch = text.replace(/^refs\/heads\//, '');
      let hits = store.itemsByBranch(branch);
      if (repo) hits = hits.filter((i) => i.container.toLowerCase() === repo.toLowerCase());
      if (hits.length > 1) {
        const open = hits.filter(isOpen);
        if (open.length) hits = open;
      }
      if (hits.length === 1) return hits[0].id;
      if (hits.length > 1) {
        throw new UserError(`"${ref}" matches several: ${hits.map((i) => i.externalId).join(', ')}. Use one of those instead.`);
      }
      for (const key of ticketKeys(text)) {
        const ticket = store.item(`jira:${key}`);
        if (ticket) return ticket.id;
      }
      throw new UserError(
        `Nothing matches "${ref}". Use a ticket key, owner/repo#number, a URL, a git branch or an id, or search first.`,
      );
    },

    resolveWorkstream(ref: string, repo?: string): Workstream {
      const id = views.resolve(ref, repo);
      const home = homesOf(id)[0];
      if (!home) throw new UserError(`"${ref}" was found (${id}), but it isn't part of a workstream.`);
      return views.workstream(home.id);
    },
  };
  return views;
}
