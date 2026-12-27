import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

/** Append only. Each entry runs once, and PRAGMA user_version records how far we got. */
const migrations: string[] = [
  `
  CREATE TABLE items (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, external_id TEXT NOT NULL, kind TEXT NOT NULL,
    title TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL, status_category TEXT,
    container TEXT NOT NULL, person TEXT NOT NULL, branch TEXT NOT NULL, mine INTEGER NOT NULL,
    attention TEXT NOT NULL, updated_at TEXT NOT NULL, starts_at TEXT, ends_at TEXT, gone INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX items_branch ON items(branch) WHERE branch <> '';

  -- anchor is the item a workstream was created from; NULL when made by hand
  CREATE TABLE workstreams (
    id TEXT PRIMARY KEY, anchor TEXT UNIQUE, title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE notes (
    id TEXT PRIMARY KEY, body TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE todos (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL, completed_at TEXT
  ) STRICT;

  -- a < b always, so a pair has one row. Dismissed rows stay, so auto-linking cannot bring them back.
  CREATE TABLE links (
    a TEXT NOT NULL, b TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('auto', 'manual')),
    state TEXT NOT NULL CHECK (state IN ('confirmed', 'suggested', 'dismissed')),
    PRIMARY KEY (a, b), CHECK (a < b)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX links_b ON links(b);

  CREATE TABLE sync_state (source TEXT PRIMARY KEY, last_success_at TEXT, error TEXT) STRICT;

  CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, title, body);
  ${(
    [
      ['items', 'title', "external_id || ' ' || branch || ' ' || body"],
      ['notes', "''", 'body'],
      ['todos', 'title', "''"],
      ['workstreams', 'title', "''"],
    ] as const
  )
    .map(([table, title, body]) => {
      const cols = (s: string) => s.replace(/\b(title|external_id|branch|body)\b/g, 'new.$1');
      const insert = `INSERT INTO search VALUES (new.id, ${cols(title)}, ${cols(body)});`;
      const remove = 'DELETE FROM search WHERE id = old.id;';
      return `
  CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN ${insert} END;
  CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
  CREATE TRIGGER ${table}_au AFTER UPDATE ON ${table} BEGIN ${remove} ${insert} END;`;
    })
    .join('')}
  `,
  `
  ALTER TABLE items ADD COLUMN facts TEXT NOT NULL DEFAULT '{}';
  -- What happened to items, as told by their sources. Notes and todos are read from their own tables.
  CREATE TABLE activity (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
    me INTEGER NOT NULL, bot INTEGER NOT NULL, detail TEXT NOT NULL, previous TEXT NOT NULL, body TEXT NOT NULL, url TEXT NOT NULL,
    seen_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX activity_at ON activity(at);
  CREATE INDEX activity_item ON activity(item_id, at);
  `,
];

export function openDb(path: string): Db {
  const existed = path !== ':memory:' && existsSync(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > migrations.length) {
    throw new Error(`${path} was written by a newer version of Worklog. Run git pull, then try again.`);
  }
  if (existed && version > 0 && version < migrations.length) {
    const backup = `${path}.v${version}-${Date.now()}.bak`;
    db.prepare('VACUUM INTO ?').run(backup);
    console.log(`Upgrading the database. A backup of the old one is at ${backup}`);
  }
  for (let v = version; v < migrations.length; v++) {
    transaction(db, () => db.exec(`${migrations[v]}; PRAGMA user_version = ${v + 1};`));
  }
  return db;
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
