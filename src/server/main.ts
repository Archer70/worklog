import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { homeDir, loadConfig, mcpToken, portFor } from './config.ts';
import { demoConnectors, seedDemoNotes } from './connectors/demo.ts';
import { configuredConnectors } from './connectors/index.ts';
import { openDb } from './db.ts';
import { openSecrets } from './secrets.ts';
import { createStore } from './store.ts';
import { createSync } from './sync.ts';
import { createViews } from './views.ts';

const demo = process.argv.includes('--demo');
const dev = process.argv.includes('--dev');

const config = loadConfig();
const port = portFor(config, demo);
const dbPath = join(homeDir(), demo ? 'demo.db' : 'worklog.db');
// Demo dates are relative to today, so it starts over each time.
if (demo) for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });

const store = createStore(openDb(dbPath));
const { connectors, google } = demo ? { connectors: demoConnectors, google: undefined } : configuredConnectors(config, openSecrets());
for (const { source } of store.syncState()) if (!connectors.some((c) => c.source === source)) store.forgetSource(source);
const sync = createSync(store, connectors);
const views = createViews(store, { staleAfterDays: config.staleAfterDays, demo });

if (demo) {
  await sync();
  seedDemoNotes(store);
} else {
  void sync(); // the board opens straight away with what it had last time
}
setInterval(sync, config.syncEveryMinutes * 60_000).unref();

const app = createApp({
  store, views, sync, port, google, token: mcpToken(), devPort: dev ? 5173 : undefined,
  webRoot: dev ? undefined : join(import.meta.dirname, '../../dist'),
});
const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
  console.log(`Worklog${demo ? ' demo' : ''} is running at ${dev ? 'http://localhost:5173' : `http://127.0.0.1:${port}`}`);
  console.log(`To connect Claude Code, run yarn setup${demo ? ' --demo' : ''} in another terminal.`);
});
server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE'
    ? `Port ${port} is in use. Worklog may already be running; otherwise change "port" in ${join(homeDir(), 'config.json')}.`
    : e);
  process.exit(1);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    store.db.close();
    process.exit(0);
  });
}
