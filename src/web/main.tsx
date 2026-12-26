import '@fontsource/b612/400.css';
import '@fontsource/b612/700.css';
import './styles.css';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { GOOGLE_SIGN_IN } from '../shared/types.ts';
import type { About, Attention, Item, Note, Overview, SearchHit, Todo, Workstream } from '../shared/types.ts';
import { ago, api, clock, dueLabel, isAllDay } from './api.ts';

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

function useHash(): [string, (id: string) => void] {
  const [hash, setHash] = useState(location.hash.slice(1));
  useEffect(() => {
    const read = () => setHash(location.hash.slice(1));
    addEventListener('hashchange', read);
    return () => removeEventListener('hashchange', read);
  }, []);
  return [hash, (id) => { location.hash = id; }];
}

function App() {
  const [overview, setOverview] = useState<Overview>();
  const [closed, setClosed] = useState<Workstream>(); // the selected one, when it is no longer on the board
  const [error, setError] = useState('');
  const [offline, setOffline] = useState('');
  const [selected, select] = useHash();
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const load = useCallback(async () => {
    try {
      const o = await api<Overview>('/overview');
      setOverview(o);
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
  const moving = overview.workstreams.filter((w) => !w.stale);
  const quiet = overview.workstreams.filter((w) => w.stale);

  return (
    <ActContext value={act}>
      <Header overview={overview} open={select} />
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
          {overview.needsMe.length > 0 && (
            <section>
              <h2>Needs you</h2>
              <ul className="needs">
                {overview.needsMe.map((i) => (
                  <li key={i.id} className={i.attention.includes('ci_failing') ? 'failing' : ''}>
                    <span className="reason">{i.attention.map((a) => NEEDS[a]).join(', ')}</span>
                    <span className="what">
                      <ItemLink item={i} /> {i.title}
                      {!i.mine && <span className="faint"> from {i.person}</span>}
                    </span>
                    {i.workstream
                      ? <button className="chip" onClick={() => select(i.workstream!.id)}>{short(i.workstream.label)}</button>
                      : <span />}
                    <time>{ago(i.updatedAt)}</time>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <InFlightHeading count={moving.length} open={select} />
            {moving.length ? <Strips list={moving} selected={current?.id} select={select} />
              : <p className="empty">
                  {overview.sources.length || overview.workstreams.length
                    ? 'Nothing has moved lately.'
                    : 'Nothing is connected yet. Stop Worklog, run yarn setup, then start it again. You can also add a workstream by hand.'}
                </p>}
          </section>
          {quiet.length > 0 && (
            <section>
              <h2>Gone quiet <span className="faint">no change in {plural(overview.staleAfterDays, 'day')}</span></h2>
              <Strips list={quiet} selected={current?.id} select={select} />
            </section>
          )}
        </main>
        <aside>
          {current ? <Detail key={current.id} ws={current} close={() => select('')} /> : <Day overview={overview} open={select} />}
        </aside>
      </div>
    </ActContext>
  );
}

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

function InFlightHeading({ count, open }: { count: number; open: (id: string) => void }) {
  const act = useAct();
  const [adding, setAdding] = useState(false);
  return (
    <>
      <div className="heading">
        <h2>In flight <span className="faint">{count}</span></h2>
        <button className="quiet" onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Add workstream'}</button>
      </div>
      {adding && (
        <QuickAdd label="Name this piece of work" button="Add workstream" focus onAdd={(title) => act(async () => {
          const ws = await api<Workstream>('/workstreams', 'POST', { title });
          setAdding(false);
          open(ws.id);
        })} />
      )}
    </>
  );
}

function Strips({ list, selected, select }: { list: Workstream[]; selected?: string; select: (id: string) => void }) {
  return <ul className="strips">{list.map((w) => <Strip key={w.id} ws={w} selected={w.id === selected} select={select} />)}</ul>;
}

function Strip({ ws, selected, select }: { ws: Workstream; selected: boolean; select: (id: string) => void }) {
  const left = ws.todos.filter((t) => !t.completedAt).length;
  const note = ws.notes[0];
  const code = ws.code.filter((i) => !(ws.tickets.length === 0 && i.externalId === ws.label));
  const state = ws.needsMe ? 'needs' : ws.stale ? 'quiet' : 'moving';
  const status = ws.tickets[0]?.status ?? ws.code[0]?.status;
  return (
    <li className={`strip ${state}${selected ? ' selected' : ''}`}>
      <button className="cover" aria-pressed={selected} onClick={() => select(selected ? '' : ws.id)} aria-label={`${ws.label ?? ''} ${ws.title}`} />
      <div className="id">
        <strong>{ws.label ? short(ws.label) : 'By hand'}</strong>
        {status && <span>{status}</span>}
      </div>
      <div className="title">
        <span className="name">{ws.title}</span>
        {note && <span className="note"><Who author={note.author} /> {note.body}</span>}
      </div>
      <div className="code">
        {code.map((i) => (
          <span key={i.id} className={i.attention.includes('ci_failing') ? 'flag bad' : i.attention.length ? 'flag' : ''}>
            <ItemLink item={i} /> {i.attention.length ? NEEDS[i.attention[0]] : i.status}
          </span>
        ))}
      </div>
      <div className="end">
        <span>{left ? plural(left, 'todo') : ''}</span>
        <time>{ago(ws.lastActivityAt)}</time>
      </div>
    </li>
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
        ) : <p className="empty">No meetings today.</p>}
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
        <button className="quiet" onClick={() => patch({ archived: !ws.archived })}>{ws.archived ? 'Put back on the board' : 'Take off the board'}</button>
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
