import { createHash, timingSafeEqual } from 'node:crypto';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import * as z from 'zod';
import { createMcp } from './mcp.ts';
import type { GoogleAuth } from './google-auth.ts';
import { DateString, NoteBody, TodoTitle } from './schemas.ts';
import { UserError, type Store } from './store.ts';
import type { Views } from './views.ts';

interface Options { store: Store; views: Views; sync: () => Promise<void>; token: string; port: number; devPort?: number; webRoot?: string; google?: GoogleAuth }

const sha = (s: string) => createHash('sha256').update(s).digest();
const Ids = z.array(z.string()).max(10).default([]);

export function createApp({ store, views, sync, token, port, devPort, webRoot, google }: Options) {
  const app = new Hono();
  const hosts = new Set([port, ...(devPort ? [devPort] : [])].flatMap((p) => [`127.0.0.1:${p}`, `localhost:${p}`]));

  // Being on localhost doesn't keep web pages out. The Host check stops DNS rebinding, and the
  // Origin check stops other sites from posting here.
  app.use(async (c, next) => {
    if (!hosts.has(c.req.header('host') ?? '')) return c.json({ error: 'Unexpected Host header' }, 403);
    const origin = c.req.header('origin');
    if (origin !== undefined && ![...hosts].some((h) => origin === `http://${h}`)) return c.json({ error: 'Unexpected Origin header' }, 403);
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    if (!c.req.path.startsWith('/mcp')) {
      c.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    }
  });

  const mcp = createMcp(store, views);
  const expected = sha(`Bearer ${token}`);
  app.all('/mcp', (c) => {
    if (!timingSafeEqual(sha(c.req.header('authorization') ?? ''), expected)) {
      return c.json({ error: 'Missing or wrong token. Run yarn setup in the worklog folder for the right command.' }, 401);
    }
    return mcp.fetch(c.req.raw);
  });

  const body = async <T extends z.ZodType>(c: { req: { json(): Promise<unknown> } }, schema: T): Promise<z.output<T>> => {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) throw new UserError(z.prettifyError(parsed.error));
    return parsed.data;
  };

  app.get('/api/overview', (c) => c.json(views.overview()));
  app.get('/api/feed', (c) => {
    const { limit, mine, bots } = c.req.query();
    return c.json(views.feed({ limit: Math.min(Math.max(Number(limit) || 60, 1), 2000), mine: mine !== '0', bots: bots === '1' }));
  });
  app.get('/api/search', (c) => c.json(views.search(c.req.query('q') ?? '')));
  app.post('/api/sync', async (c) => (await sync(), c.json(views.overview())));

  app.get('/api/workstreams/:id', (c) => c.json(views.workstream(c.req.param('id'))));
  app.post('/api/workstreams', async (c) => {
    const { title } = await body(c, z.object({ title: TodoTitle }));
    return c.json(views.workstream(store.addWorkstream(title)));
  });
  app.patch('/api/workstreams/:id', async (c) => {
    store.updateWorkstream(c.req.param('id'), await body(c, z.object({ title: TodoTitle.optional(), archived: z.boolean().optional() })));
    return c.json(views.workstream(c.req.param('id')));
  });

  app.post('/api/notes', async (c) => {
    const { body: text, about } = await body(c, z.object({ body: NoteBody, about: Ids }));
    return c.json(store.addNote(text, 'me', about));
  });
  app.patch('/api/notes/:id', async (c) => {
    store.updateNote(c.req.param('id'), (await body(c, z.object({ body: NoteBody }))).body);
    return c.json({ ok: true });
  });
  app.post('/api/todos', async (c) => {
    const { title, due, about } = await body(c, z.object({ title: TodoTitle, due: DateString.nullable().default(null), about: Ids }));
    return c.json(store.addTodo(title, due, 'me', about));
  });
  app.patch('/api/todos/:id', async (c) => {
    const patch = await body(c, z.object({ title: TodoTitle.optional(), due: DateString.nullable().optional(), done: z.boolean().optional() }));
    return c.json(store.updateTodo(c.req.param('id'), patch));
  });
  for (const kind of ['notes', 'todos']) {
    app.delete(`/api/${kind}/:id`, (c) => (store.remove(c.req.param('id')!), c.json({ ok: true })));
  }

  const Pair = z.object({ a: z.string(), b: z.string() });
  app.post('/api/links', async (c) => {
    const { a, b } = await body(c, Pair);
    store.link(a, b);
    return c.json({ ok: true });
  });
  app.delete('/api/links', async (c) => {
    const { a, b } = await body(c, Pair);
    store.unlink(a, b);
    return c.json({ ok: true });
  });

  if (google) {
    app.get('/auth/google', (c) => c.redirect(google.start()));
    app.get('/auth/google/callback', async (c) => {
      const { state = '', code = '', error = '' } = c.req.query();
      try {
        await google.finish({ state, code, error });
      } catch (e) {
        return c.text(`Google sign-in didn't finish: ${(e as Error).message}\n\nGo back to http://127.0.0.1:${port} to try again.`, 400);
      }
      await sync();
      return c.redirect('/');
    });
  }

  app.all('/api/*', (c) => c.json({ error: 'No such endpoint' }, 404));
  if (webRoot) app.use(serveStatic({ root: webRoot }));

  app.onError((e, c) => {
    if (e instanceof UserError) return c.json({ error: e.message }, 400);
    console.error(e);
    return c.json({ error: 'Something went wrong. The terminal running Worklog has the details.' }, 500);
  });
  return app;
}
