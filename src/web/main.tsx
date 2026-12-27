import '@fontsource/b612/400.css';
import '@fontsource/b612/700.css';
import './styles.css';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { GOOGLE_SIGN_IN } from '../shared/types.ts';
import type { About, Attention, Feed, FeedEntry, Item, Note, Overview, PlacedItem, SearchHit, TicketRow, Todo, Workstream } from '../shared/types.ts';
import { arrange, groupByStatus } from './order.ts';
import { ago, api, clock, dayLabel, dueLabel, isAllDay, spell } from './api.ts';

/** Runs a change, then refreshes the board. Resolves to false if it failed (and the error is on screen). */
type Act = (change: () => Promise<unknown>) => Promise<boolean>;
const ActContext = createContext<Act>(async () => false);
const useAct = () => useContext(ActContext);

const NEEDS: Record<Attention, string> = {
  review_requested: 'Review requested', changes_requested: 'Changes requested', ci_failing: 'Checks failing', mentioned: 'Mentioned you',
};
const SOURCES = { jira: 'Jira', github: 'GitHub', gcal: 'Calendar' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** example/labels#1204 is mostly noise on a board; labels#1204 says the same. */
const short = (ref: string) => ref.replace(/^[^/\s]+\//, '');

const TABS = [['feed', 'Feed'], ['pulls', 'Pull requests'], ['tickets', 'Tickets']] as const;
type Tab = (typeof TABS)[number][0];

/** The address is #tab or #tab/workstream, so back, refresh and bookmarks all work. */
function useRoute() {
  const read = () => {
    const [tab, id = ''] = location.hash.slice(1).split('/');
    return { tab: TABS.find(([t]) => t === tab)?.[0] ?? 'feed', id } as { tab: Tab; id: string };
  };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const update = () => setRoute(read());
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  const select = (id: string) => { location.hash = id ? `${read().tab}/${id}` : read().tab; };
  return { ...route, select };
}

/** Browser storage can be missing or full. It only holds conveniences, so carry on without it. */
const remembered = {
  get: (key: string) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* fine */ } },
};

function App() {
  const [overview, setOverview] = useState<Overview>();
  const [closed, setClosed] = useState<Workstream>(); // the selected one, when it is no longer in flight
  const [error, setError] = useState('');
  const [offline, setOffline] = useState('');
  const [version, setVersion] = useState(0); // goes up on every refresh, so the feed follows along
  const { tab, id: selected, select } = useRoute();
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const load = useCallback(async () => {
    try {
      const o = await api<Overview>('/overview');
      setOverview(o);
      setVersion((v) => v + 1);
      setOffline('');
      const id = selectedRef.current;
      if (id && !o.workstreams.some((w) => w.id === id)) {
        const w = await api<Workstream>(`/workstreams/${id}`).catch(() => undefined);
        if (selectedRef.current === id) w ? setClosed(w) : select('');
      }
    } catch (e) {
      setOffline((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const refresh = () => { if (!document.hidden) void load(); };
    const timer = setInterval(refresh, 5000);
    addEventListener('focus', refresh);
    return () => { clearInterval(timer); removeEventListener('focus', refresh); };
  }, [load, selected]);

  const act: Act = async (change) => {
    try {
      await change();
      setError('');
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      await load();
    }
  };

  if (!overview) return <p className="boot">{offline || 'Opening Worklog'}</p>;
  const current = selected ? (overview.workstreams.find((w) => w.id === selected) ?? (closed?.id === selected ? closed : undefined)) : undefined;
  const waiting = overview.needsMe.filter((i) => i.kind === 'pr').length;

  return (
    <ActContext value={act}>
      <Header overview={overview} open={select} />
      <nav className="tabs">
        {TABS.map(([id, name]) => (
          <a key={id} href={`#${id}${selected ? `/${selected}` : ''}`} aria-current={tab === id ? 'page' : undefined}>
            {name}{id === 'pulls' && waiting > 0 && <span className="count" title={`${waiting} waiting on you`}>{waiting}</span>}
          </a>
        ))}
      </nav>
      {(offline || error) && (
        <p className="problem" role="alert">
          {offline || error}
          {!offline && <button onClick={() => setError('')}>Dismiss</button>}
        </p>
      )}
      {overview.sources.filter((s) => s.error).map((s) => s.error === GOOGLE_SIGN_IN ? (
        <p className="problem" key={s.source}>
          {s.lastSuccessAt ? `Your Google sign-in has expired. Meetings were last updated ${ago(s.lastSuccessAt)}.` : 'Sign in to Google to see your meetings.'}
          <a className="button" href="/auth/google">Sign in to Google</a>
        </p>
      ) : (
        <p className="problem" key={s.source}>
          {SOURCES[s.source]} couldn't update. {s.error} {s.lastSuccessAt ? `Showing what it had ${ago(s.lastSuccessAt)}.` : ''}
        </p>
      ))}
      <div className={current ? 'layout has-detail' : 'layout'}>
        <main>
          {!overview.sources.length && (
            <p className="empty">Nothing is connected yet. Stop Worklog, run yarn setup, then start it again.</p>
          )}
          {tab === 'feed' && <FeedTab version={version} selected={current?.id} select={select} />}
          {tab === 'pulls' && <PullsTab overview={overview} selected={current?.id} select={select} />}
          {tab === 'tickets' && <TicketsTab overview={overview} selected={current?.id} select={select} />}
        </main>
        <aside>
          {current ? <Detail key={current.id} ws={current} close={() => select('')} /> : <Day overview={overview} open={select} />}
        </aside>
      </div>
    </ActContext>
  );
}

type Selecting = { selected?: string; select: (id: string) => void };

function Header({ overview, open }: { overview: Overview; open: (id: string) => void }) {
  const act = useAct();
  const [busy, setBusy] = useState(false);
  const newest = overview.sources.map((s) => s.lastSuccessAt).filter((t) => t !== null).sort().at(-1);
  return (
    <header className="top">
      <h1>Worklog</h1>
      {overview.demo && <span className="demo">Demo data. It resets when you restart.</span>}
      <Search placeholder="Search everything" shortcut onPick={(hit) => {
        if (hit.workstream) open(hit.workstream.id);
        else if (/^https?:/.test(hit.url)) window.open(hit.url, '_blank', 'noreferrer');
        else open(''); // a loose note or todo: those are listed on the day view
      }} />
      {overview.sources.length > 0 && (
        <button disabled={busy} onClick={async () => { setBusy(true); await act(() => api('/sync', 'POST')); setBusy(false); }}>
          {busy ? 'Refreshing' : 'Refresh'}
          {newest && !busy && <span className="faint"> updated {ago(newest)}</span>}
        </button>
      )}
    </header>
  );
}

const PAGE = 60;

function FeedTab({ version, selected, select }: Selecting & { version: number }) {
  const [feed, setFeed] = useState<Feed>();
  const [limit, setLimit] = useState(PAGE);
  const [mine, setMine] = useState(remembered.get('feed-mine') !== '0');
  const [bots, setBots] = useState(remembered.get('feed-bots') === '1');
  const lastSeen = useLastSeen();

  useEffect(() => {
    let live = true;
    // If this fails, the board's own refresh fails too and says so.
    api<Feed>(`/feed?limit=${limit}&mine=${mine ? 1 : 0}&bots=${bots ? 1 : 0}`).then((f) => { if (live) setFeed(f); }, () => {});
    return () => { live = false; };
  }, [version, limit, mine, bots]);

  if (!feed) return null;
  const days: [string, FeedEntry[]][] = [];
  for (const e of feed.entries) {
    const day = dayLabel(e.at);
    if (days.at(-1)?.[0] === day) days.at(-1)![1].push(e);
    else days.push([day, [e]]);
  }
  const toggle = (key: string, set: (on: boolean) => void) => (e: { target: { checked: boolean } }) => {
    remembered.set(key, e.target.checked ? '1' : '0');
    set(e.target.checked);
  };
  return (
    <>
      <div className="filters">
        <label><input type="checkbox" checked={mine} onChange={toggle('feed-mine', setMine)} /> My own activity</label>
        <label><input type="checkbox" checked={bots} onChange={toggle('feed-bots', setBots)} /> Bots</label>
      </div>
      {days.map(([day, entries]) => (
        <section key={day} className="day">
          <h2>{day}</h2>
          <ol className="feed">
            {entries.map((e) => (
              <FeedRow key={e.id} entry={e} fresh={!!lastSeen && !e.me && e.seenAt > lastSeen} selected={!!selected && e.workstream?.id === selected} select={select} />
            ))}
          </ol>
        </section>
      ))}
      {!feed.entries.length && <p className="empty">Comments, reviews, status changes and your own notes will show up here.</p>}
      {feed.more && <button onClick={() => setLimit(limit + PAGE)}>Show older</button>}
    </>
  );
}

/** When the feed was last on screen. Fixed while you're looking, so new entries stay marked until you come back. */
function useLastSeen(): string | null {
  const [seen, setSeen] = useState(() => remembered.get('feed-seen'));
  useEffect(() => {
    const leave = () => remembered.set('feed-seen', new Date().toISOString());
    const change = () => (document.hidden ? leave() : setSeen(remembered.get('feed-seen')));
    document.addEventListener('visibilitychange', change);
    addEventListener('pagehide', leave);
    return () => { leave(); document.removeEventListener('visibilitychange', change); removeEventListener('pagehide', leave); };
  }, []);
  return seen;
}

/** Entries that are good or bad news, or yours to act on. Everything else stays plain. */
const tone = (e: FeedEntry) =>
  e.kind === 'checks_failed' ? 'bad'
    : e.detail === 'changes_requested' || (e.kind === 'review_requested' && /\byou\b/.test(e.detail)) ? 'flag'
    : e.kind === 'merged' || e.detail === 'approved' ? 'good' : '';

function sentence(e: FeedEntry, subject: ReactNode): ReactNode {
  const strong = (text: string) => <b className={tone(e)}>{text}</b>;
  switch (e.kind) {
    case 'created': return <>created {subject}</>;
    case 'commented': return <>commented on {subject}</>;
    case 'status_changed': return <>moved {subject} to {strong(e.detail)}</>;
    case 'assigned': return <>assigned {subject} to {e.me && e.detail === 'you' ? 'yourself' : e.detail}</>;
    case 'opened': return <>opened {subject}</>;
    case 'reviewed': return e.detail === 'approved' ? <>{strong('approved')} {subject}</> : <>{strong('requested changes')} on {subject}</>;
    case 'review_requested': return <>asked {strong(e.detail)} to review {subject}</>;
    case 'ready_for_review': return <>marked {subject} ready for review</>;
    case 'merged': return <>{strong('merged')} {subject}</>;
    case 'closed': return <>closed {subject}</>;
    case 'reopened': return <>reopened {subject}</>;
    case 'checks_failed': return <>{strong('Checks failed')} on {subject}{e.detail && `: ${e.detail}`}</>;
    case 'note_added': return <>added a note{e.viaClaude && <> through <b className="claude">Claude</b></>}{e.item && <> on {subject}</>}</>;
    case 'todo_added': return <>added a todo{e.viaClaude && <> through <b className="claude">Claude</b></>}{e.item && <> on {subject}</>}</>;
    case 'todo_done': return <>finished a todo{e.item && <> on {subject}</>}</>;
  }
}

function FeedRow({ entry: e, fresh, selected, select }: { entry: FeedEntry; fresh: boolean; selected: boolean; select: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const url = e.url || e.item?.url || '';
  const ref = e.item && short(e.item.ref);
  const subject = ref && (/^https?:/.test(url) ? <a href={url} target="_blank" rel="noreferrer">{ref}</a> : <strong>{ref}</strong>);
  return (
    <li className={`${fresh ? 'fresh' : ''}${selected ? ' selected' : ''}`}>
      <time dateTime={e.at} title={new Date(e.at).toLocaleString()}>{clock(e.at)}</time>
      <div>
        <p className="line">
          {fresh && <span className="sr">New. </span>}
          {e.kind !== 'checks_failed' && <b>{e.me ? 'You' : e.actor}</b>} {sentence(e, subject)}
          {e.item && <span className="faint"> {e.item.title}</span>}
        </p>
        {e.body && (
          <button className={open ? 'body open' : 'body'} aria-expanded={open} onClick={() => setOpen(!open)}>{e.body}</button>
        )}
      </div>
      {e.workstream && (
        <button className="quiet reveal" onClick={() => select(selected ? '' : e.workstream!.id)} aria-label={`Details of ${e.workstream.label}`}>
          {selected ? 'Close' : 'Details'}
        </button>
      )}
    </li>
  );
}

const TWO_WEEKS = 14 * 86_400_000;

function PullsTab({ overview, selected, select }: Selecting & { overview: Overview }) {
  const all = overview.pullRequests;
  const open = all.filter((i) => !i.facts.mergedAt);
  const rest = open.filter((i) => !i.attention.length);
  const groups: [string, PlacedItem[]][] = [
    ['Waiting on you', open.filter((i) => i.attention.length)],
    ['Approved', rest.filter((i) => i.mine && i.status === 'Approved')],
    ['Waiting on others', rest.filter((i) => i.mine && !i.facts.draft && i.status !== 'Approved')],
    ['Your drafts', rest.filter((i) => i.mine && i.facts.draft)],
    ['Others you reviewed', rest.filter((i) => !i.mine)],
    ['Recently merged', all.filter((i) => i.facts.mergedAt && Date.now() - Date.parse(i.facts.mergedAt) < TWO_WEEKS)
      .sort((a, b) => b.facts.mergedAt!.localeCompare(a.facts.mergedAt!))],
  ];
  if (!all.length) return overview.sources.length ? <p className="empty">No open or recently merged pull requests.</p> : null;
  return groups.filter(([, list]) => list.length).map(([name, list]) => (
    <section key={name}>
      <h2>{name} <span className="faint">{list.length}</span></h2>
      <ul className="strips pulls">
        {list.map((i) => <PullRow key={i.id} item={i} selected={!!selected && i.workstream?.id === selected} select={select} />)}
      </ul>
    </section>
  ));
}

function PullRow({ item: i, selected, select }: { item: PlacedItem; selected: boolean; select: (id: string) => void }) {
  const f = i.facts;
  const state = f.mergedAt ? 'quiet' : i.attention.length ? 'needs' : 'moving';
  const ticket = i.workstream && i.workstream.label !== i.externalId ? i.workstream.label : '';
  return (
    <li className={`strip ${state}${selected ? ' selected' : ''}`}>
      {i.workstream && <Cover of={i.title} selected={selected} onClick={() => select(selected ? '' : i.workstream!.id)} />}
      <div className="title">
        <span className="name">{i.title}</span>
        <span className="faint"><ItemLink item={i} />{!i.mine && ` from ${i.person}`}{ticket && ` for ${short(ticket)}`}</span>
      </div>
      <div>
        <span className={i.attention.includes('review_requested') || i.attention.includes('changes_requested') ? 'flag' : f.approvedBy?.length && !f.mergedAt ? 'good' : ''}>
          {i.attention.includes('review_requested') ? 'Your review' : i.status}
        </span>
        {!f.mergedAt && f.checks && <span className={f.checks === 'failing' ? 'bad' : 'faint'}>Checks {f.checks}</span>}
      </div>
      <div className="people">
        {!!f.changesBy?.length && <span>Changes: {f.changesBy.join(', ')}</span>}
        {!!f.approvedBy?.length && <span>Approved: {f.approvedBy.join(', ')}</span>}
        {!f.mergedAt && !!f.waitingOn?.length && f.role !== 'reviewer' && <span className="faint">Asked: {f.waitingOn.join(', ')}</span>}
      </div>
      <div className="end"><time>{ago(f.mergedAt ?? i.updatedAt)}</time></div>
    </li>
  );
}

const Cover = ({ of, selected, onClick }: { of: string; selected: boolean; onClick: () => void }) => (
  <button className="cover" aria-pressed={selected} aria-label={`Details of ${of}`} onClick={onClick} />
);

const AGES = [[30, 'in the last 30 days'], [90, 'in the last 3 months'], [365, 'in the last year'], [0, 'at any time']] as const;
/** The latest sign of life: the ticket itself, its pull requests, or a note on it. */
const touched = (t: TicketRow) => [t.updatedAt, ...t.code.map((i) => i.updatedAt), t.latestNote?.updatedAt ?? ''].sort().at(-1)!;
const list = (key: string): string[] => { try { return JSON.parse(remembered.get(key) ?? '[]'); } catch { return []; } };

function TicketsTab({ overview, selected, select }: Selecting & { overview: Overview }) {
  const act = useAct();
  const [adding, setAdding] = useState(false);
  const [age, setAge] = useState(Number(remembered.get('tickets-age') ?? 90));
  const [project, setProject] = useState(remembered.get('tickets-project') ?? '');
  const [arranged, setArranged] = useState(() => list('tickets-order'));
  const [folded, setFolded] = useState(() => list('tickets-folded'));
  const [dragging, setDragging] = useState('');
  const [over, setOver] = useState('');

  const projects = [...new Set(overview.tickets.map((t) => t.container))].sort();
  const inProject = projects.includes(project) ? overview.tickets.filter((t) => t.container === project) : overview.tickets;
  const shown = age ? inProject.filter((t) => Date.now() - Date.parse(touched(t)) < age * 86_400_000) : inProject;
  const older = inProject.length - shown.length;
  const groups = groupByStatus(shown, arranged);

  const pickAge = (days: number) => { remembered.set('tickets-age', String(days)); setAge(days); };
  const saveOrder = (order: string[]) => { remembered.set('tickets-order', JSON.stringify(order)); setArranged(order); };
  const move = (status: string, target: string, where: 'before' | 'after') => {
    // Start from every status, not just the ones in view, so filtering never scrambles the order.
    const everything = groupByStatus(overview.tickets, arranged).map((g) => g.status);
    saveOrder(arrange([...arranged, ...everything.filter((s) => !arranged.includes(s))], status, target, where));
  };
  const fold = (status: string) => {
    const next = folded.includes(status) ? folded.filter((s) => s !== status) : [...folded, status];
    remembered.set('tickets-folded', JSON.stringify(next));
    setFolded(next);
  };
  const byHand = overview.workstreams.filter((w) => !w.label);
  return (
    <>
      {overview.tickets.length > 0 && (
        <div className="toolbar">
          <label>Active <select value={age} onChange={(e) => pickAge(Number(e.target.value))}>
            {AGES.map(([days, name]) => <option key={days} value={days}>{name}</option>)}
          </select></label>
          {projects.length > 1 && (
            <label>Project <select value={projects.includes(project) ? project : ''} onChange={(e) => { remembered.set('tickets-project', e.target.value); setProject(e.target.value); }}>
              <option value="">all</option>
              {projects.map((name) => <option key={name}>{name}</option>)}
            </select></label>
          )}
          {older > 0 && <span className="faint">{plural(older, 'older ticket')} hidden</span>}
          {arranged.length > 0 && <button className="quiet" onClick={() => saveOrder([])}>Reset order</button>}
        </div>
      )}
      {groups.map(({ status, category, list }, n) => {
        const isFolded = folded.includes(status);
        const after = groups.findIndex((g) => g.status === dragging) < n;
        return (
          <section
            key={status} className={`status${isFolded ? ' folded' : ''}${over === status && dragging !== status ? (after ? ' drop-after' : ' drop-before') : ''}`}
            onDragOver={(e) => { if (dragging) { e.preventDefault(); setOver(status); } }}
            onDrop={(e) => { e.preventDefault(); if (dragging) move(dragging, status, after ? 'after' : 'before'); setDragging(''); setOver(''); }}
          >
            <div
              className="heading grab" draggable title="Drag to reorder"
              onDragStart={(e) => { e.dataTransfer.setData('text/plain', status); e.dataTransfer.effectAllowed = 'move'; setDragging(status); }}
              onDragEnd={() => { setDragging(''); setOver(''); }}
            >
              <h2>
                <button className="fold" aria-expanded={!isFolded} onClick={() => fold(status)}>
                  {status} <span className="faint">{list.length}{category === 'done' && ', finished recently'}</span>
                </button>
              </h2>
              <span className="reveal">
                {n > 0 && <button className="quiet" aria-label={`Move ${status} up`} onClick={() => move(status, groups[n - 1].status, 'before')}>Move up</button>}
                {n < groups.length - 1 && <button className="quiet" aria-label={`Move ${status} down`} onClick={() => move(status, groups[n + 1].status, 'after')}>Move down</button>}
              </span>
            </div>
            {!isFolded && (
              <ul className="strips tickets">
                {list.map((t) => <TicketStrip key={t.id} ticket={t} quietAfter={overview.staleAfterDays} selected={!!selected && t.workstream?.id === selected} select={select} />)}
              </ul>
            )}
          </section>
        );
      })}
      {!overview.tickets.length && overview.sources.some((s) => s.source === 'jira') && <p className="empty">No tickets are assigned to you.</p>}
      {overview.tickets.length > 0 && !shown.length && (
        <p className="empty">Nothing matches these filters. <button onClick={() => pickAge(0)}>Show any age</button></p>
      )}
      <section className="by-hand">
        <div className="heading">
          <h2>Not in Jira <span className="faint">{byHand.length || ''}</span></h2>
          <button className="quiet" onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Add your own'}</button>
        </div>
        {adding && (
          <QuickAdd label="Name this piece of work" button="Add" focus onAdd={(title) => act(async () => {
            const ws = await api<Workstream>('/workstreams', 'POST', { title });
            setAdding(false);
            select(ws.id);
          })} />
        )}
        {byHand.length > 0 && (
          <ul className="strips tickets">
            {byHand.map((w) => (
              <li key={w.id} className={`strip ${w.stale ? 'quiet' : 'moving'}${w.id === selected ? ' selected' : ''}`}>
                <Cover of={w.title} selected={w.id === selected} onClick={() => select(w.id === selected ? '' : w.id)} />
                <Subject title={w.title} note={w.notes[0]} />
                <Code list={w.code} />
                <div className="end"><time>{ago(w.lastActivityAt)}</time><span>{todosLeft(w.todos.filter((t) => !t.completedAt).length)}</span></div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

const todosLeft = (n: number) => (n ? plural(n, 'todo') : '');

function Subject({ title, note, children }: { title: string; note?: Note | null; children?: ReactNode }) {
  return (
    <div className="title">
      <span className="name">{title}</span>
      {children}
      {note && <span className="note"><Who author={note.author} /> {note.body}</span>}
    </div>
  );
}

const Code = ({ list }: { list: Item[] }) => (
  <div className="code">
    {list.map((i) => (
      <span key={i.id} className={i.attention.includes('ci_failing') ? 'bad' : i.attention.length ? 'flag' : ''}>
        <ItemLink item={i} /> {i.attention.length ? NEEDS[i.attention[0]] : i.status}
      </span>
    ))}
  </div>
);

function TicketStrip({ ticket: t, quietAfter, selected, select }: { ticket: TicketRow; quietAfter: number; selected: boolean; select: (id: string) => void }) {
  const done = t.statusCategory === 'done';
  const quiet = !done && Date.now() - Date.parse(touched(t)) > quietAfter * 86_400_000;
  const state = done || quiet ? 'quiet' : t.code.some((i) => i.attention.length) ? 'needs' : 'moving';
  return (
    <li className={`strip ${state}${selected ? ' selected' : ''}`}>
      {t.workstream && <Cover of={t.title} selected={selected} onClick={() => select(selected ? '' : t.workstream!.id)} />}
      <Subject title={t.title} note={done ? null : t.latestNote}>
        <span className="faint">
          <ItemLink item={t} /> {[t.facts.type, t.facts.priority && `${t.facts.priority} priority`].filter(Boolean).join(', ')}
        </span>
      </Subject>
      <Code list={t.code} />
      <div className="end">
        {t.statusSince && !done ? <span title={`In this status since ${new Date(t.statusSince).toLocaleString()}`}>for {spell(t.statusSince)}</span> : <time>{ago(t.updatedAt)}</time>}
        <span>{todosLeft(t.openTodos)}</span>
        {quiet && <span className="faint">Quiet</span>}
      </div>
    </li>
  );
}

function Search({ placeholder, onPick, shortcut, only }: {
  placeholder: string; onPick: (hit: SearchHit) => void; shortcut?: boolean; only?: (hit: SearchHit) => boolean;
}) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>();
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!q.trim()) { setHits(undefined); return; }
    let live = true;
    const timer = setTimeout(async () => {
      const found = await api<SearchHit[]>(`/search?q=${encodeURIComponent(q)}`).catch(() => []);
      if (live) { setHits(only ? found.filter(only) : found); setActive(0); }
    }, 120);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  useEffect(() => {
    if (!shortcut) return;
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); input.current?.focus(); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [shortcut]);

  const pick = (hit: SearchHit) => { setQ(''); input.current?.blur(); onPick(hit); };
  return (
    <div className="search" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setHits(undefined); }}>
      <input
        ref={input} type="search" value={q} placeholder={placeholder} aria-label={placeholder}
        role="combobox" aria-expanded={!!hits} aria-controls={`hits-${placeholder}`} aria-activedescendant={hits?.[active] && `hit-${hits[active].id}`}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setQ('');
          if (!hits?.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive((active + 1) % hits.length); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setActive((active + hits.length - 1) % hits.length); }
          if (e.key === 'Enter') { e.preventDefault(); pick(hits[active]); }
        }}
      />
      {hits && (
        <ul className="hits" id={`hits-${placeholder}`} role="listbox">
          {hits.map((h, n) => (
            <li key={h.id} id={`hit-${h.id}`} role="option" aria-selected={n === active} tabIndex={-1}
              onMouseEnter={() => setActive(n)} onClick={() => pick(h)}>
              <span>{h.title}</span>
              <small>{h.detail}</small>
            </li>
          ))}
          {!hits.length && <li className="none">Nothing matches “{q}”.</li>}
        </ul>
      )}
    </div>
  );
}

const Who = ({ author }: { author: Note['author'] }) => (author === 'claude' ? <b className="claude">Claude</b> : <b>You</b>);

function ItemLink({ item }: { item: Item }) {
  const text = item.kind === 'event' ? item.title : short(item.externalId);
  return /^https?:/.test(item.url) ? <a href={item.url} target="_blank" rel="noreferrer">{text}</a> : <strong>{text}</strong>;
}

function Day({ overview, open }: { overview: Overview; open: (id: string) => void }) {
  const act = useAct();
  return (
    <>
      <section>
        <h2>{new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</h2>
        {overview.today.length ? (
          <ol className="agenda">
            {overview.today.map((e) => (
              <li key={e.id} className={Date.parse(e.endsAt ?? e.startsAt!) < Date.now() ? 'past' : ''}>
                <time>{isAllDay(e) ? 'All day' : clock(e.startsAt!)}</time>
                <span><ItemLink item={e} />{e.person && <span className="faint"> {e.person}</span>}</span>
              </li>
            ))}
          </ol>
        ) : overview.sources.some((s) => s.source === 'gcal') && <p className="empty">No meetings today.</p>}
      </section>
      <section>
        <h2>Todos</h2>
        <TodoList todos={overview.todos} open={open} />
        <QuickAdd label="Add a todo" button="Add" withDate onAdd={(title, due) => act(() => api('/todos', 'POST', { title, due }))} />
      </section>
      <section>
        <h2>Recent notes</h2>
        <NoteList notes={overview.notes} open={open} />
        <NoteBox about={[]} />
      </section>
    </>
  );
}

function Detail({ ws, close }: { ws: Workstream; close: () => void }) {
  const act = useAct();
  const [renaming, setRenaming] = useState(false);
  const patch = (body: object) => act(() => api(`/workstreams/${ws.id}`, 'PATCH', body));
  const link = (id: string, method: 'POST' | 'DELETE') => act(() => api('/links', method, { a: ws.id, b: id }));

  const row = (i: Item) => (
    <li key={i.id}>
      <div>
        <ItemLink item={i} /> {i.kind !== 'event' && i.title}
        <small>
          {i.kind === 'event' && i.startsAt ? `${new Date(i.startsAt).toLocaleDateString()}${isAllDay(i) ? ', all day' : ` at ${clock(i.startsAt)}`}` : i.status}
          {i.attention.map((a) => NEEDS[a]).filter((need) => need !== i.status).map((need) => <b key={need} className="flag"> {need}</b>)}
          {i.gone && ' (no longer reported by its source)'}
        </small>
        {i.branch && <code>{i.branch}</code>}
      </div>
      <button className="quiet" onClick={() => link(i.id, 'DELETE')} aria-label={`Unlink ${i.externalId}`}>Unlink</button>
    </li>
  );

  return (
    <article className="detail">
      <div className="heading">
        <span className="faint">{ws.label ? short(ws.label) : 'Added by hand'}{!ws.open && ', closed'}</span>
        <button className="quiet" onClick={close}>Close</button>
      </div>
      {renaming ? (
        <QuickAdd label="Name" button="Save name" initial={ws.title} focus onAdd={async (title) => {
          const ok = await patch({ title });
          if (ok) setRenaming(false);
          return ok;
        }} />
      ) : <h2 className="big">{ws.title}</h2>}
      <div className="actions">
        <button className="quiet" onClick={() => setRenaming(!renaming)}>{renaming ? 'Cancel' : 'Rename'}</button>
        <button className="quiet" title="Hides this group and its notes. Its ticket and pull requests stay in their tabs." onClick={() => patch({ archived: !ws.archived })}>{ws.archived ? 'Bring back' : 'Put away'}</button>
      </div>

      <ul className="items">{[...ws.tickets, ...ws.code, ...ws.events].map(row)}</ul>
      {ws.suggested.length > 0 && (
        <div className="suggested">
          <h3>Does this belong here?</h3>
          {ws.suggested.map((i) => (
            <p key={i.id}>
              <span>{i.title}{i.startsAt && <span className="faint"> {clock(i.startsAt)}</span>}</span>
              <button onClick={() => link(i.id, 'POST')}>Yes</button>
              <button onClick={() => link(i.id, 'DELETE')}>No</button>
            </p>
          ))}
        </div>
      )}
      <Search placeholder="Link a ticket, pull request or meeting" only={(h) => h.type === 'item' && h.workstream?.id !== ws.id} onPick={(h) => link(h.id, 'POST')} />

      <h3>Todos</h3>
      <TodoList todos={ws.todos} />
      <QuickAdd label="Add a todo" button="Add" withDate onAdd={(title, due) => act(() => api('/todos', 'POST', { title, due, about: [ws.id] }))} />

      <h3>Notes</h3>
      <NoteBox about={[ws.id]} />
      <NoteList notes={ws.notes} />
    </article>
  );
}

function AboutChips({ about, open }: { about?: About[]; open?: (id: string) => void }) {
  return about?.map((a) => a.id.startsWith('ws_') && open
    ? <button key={a.id} className="chip" onClick={() => open(a.id)}>{short(a.label)}</button>
    : <span key={a.id} className="faint">{short(a.label)}</span>);
}

function TodoList({ todos, open }: { todos: (Todo & { about?: About[] })[]; open?: (id: string) => void }) {
  const act = useAct();
  if (!todos.length) return null;
  return (
    <ul className="todos">
      {todos.map((t) => {
        const due = t.due && !t.completedAt ? dueLabel(t.due) : null;
        return (
          <li key={t.id} className={t.completedAt ? 'done' : ''}>
            <label>
              <input type="checkbox" checked={!!t.completedAt} onChange={(e) => {
                const done = e.target.checked;
                void act(() => api(`/todos/${t.id}`, 'PATCH', { done }));
              }} />
              <span>{t.title}{t.author === 'claude' && <small> added by <b className="claude">Claude</b></small>}</span>
            </label>
            <AboutChips about={t.about} open={open} />
            {due && <span className={due.late ? 'due late' : 'due'}>{due.text}</span>}
            <button className="quiet reveal" aria-label={`Delete todo: ${t.title}`} onClick={() => act(() => api(`/todos/${t.id}`, 'DELETE'))}>Delete</button>
          </li>
        );
      })}
    </ul>
  );
}

function NoteList({ notes, open }: { notes: (Note & { about?: About[] })[]; open?: (id: string) => void }) {
  return <ul className="notes">{notes.map((n) => <NoteRow key={n.id} note={n} open={open} />)}</ul>;
}

function NoteRow({ note, open }: { note: Note & { about?: About[] }; open?: (id: string) => void }) {
  const act = useAct();
  const [mode, setMode] = useState<'read' | 'edit' | 'delete'>('read');
  if (mode === 'edit') {
    return <li><NoteForm initial={note.body} button="Save note" cancel={() => setMode('read')} onSave={async (body) => {
      const ok = await act(() => api(`/notes/${note.id}`, 'PATCH', { body }));
      if (ok) setMode('read');
      return ok;
    }} /></li>;
  }
  return (
    <li>
      <p>{note.body}</p>
      <div className="by">
        <Who author={note.author} /> <time>{ago(note.updatedAt)}</time> <AboutChips about={note.about} open={open} />
        {mode === 'delete' ? (
          <span className="confirm">Delete this note?
            <button onClick={() => act(() => api(`/notes/${note.id}`, 'DELETE'))}>Delete</button>
            <button onClick={() => setMode('read')}>Keep</button>
          </span>
        ) : (
          <span className="reveal">
            <button className="quiet" onClick={() => setMode('edit')}>Edit</button>
            <button className="quiet" onClick={() => setMode('delete')}>Delete</button>
          </span>
        )}
      </div>
    </li>
  );
}

function NoteBox({ about }: { about: string[] }) {
  const act = useAct();
  return <NoteForm button="Add note" onSave={(body) => act(() => api('/notes', 'POST', { body, about }))} />;
}

function NoteForm({ initial = '', button, onSave, cancel }: {
  initial?: string; button: string; onSave: (body: string) => Promise<boolean>; cancel?: () => void;
}) {
  const [text, setText] = useState(initial);
  const save = async () => { if (text.trim() && (await onSave(text)) && !cancel) setText(''); };
  return (
    <form className="note-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <textarea value={text} rows={text ? Math.min(12, text.split('\n').length + 2) : 1} placeholder="Write a note" aria-label="Note"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void save(); } }} />
      {(text || cancel) && <div><button className="primary">{button}</button>{cancel && <button type="button" onClick={cancel}>Cancel</button>}</div>}
    </form>
  );
}

function QuickAdd({ label, button, onAdd, withDate, initial = '', focus }: {
  label: string; button: string; onAdd: (text: string, due: string | null) => Promise<boolean>; withDate?: boolean; initial?: string; focus?: boolean;
}): ReactNode {
  const [text, setText] = useState(initial);
  const [due, setDue] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (text.trim() && (await onAdd(text, due || null))) { setText(''); setDue(''); }
  };
  return (
    <form className="quick" onSubmit={submit}>
      <input value={text} placeholder={label} aria-label={label} autoFocus={focus} onChange={(e) => setText(e.target.value)} />
      {withDate && text && <input type="date" value={due} aria-label="Due date" onChange={(e) => setDue(e.target.value)} />}
      {text && <button className="primary">{button}</button>}
    </form>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
