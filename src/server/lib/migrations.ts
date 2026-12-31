/**
 * Database migration runner
 * Applies migrations/NNN_*.sql in order and records each one in schema_migrations
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { PG_CONFIG } from './database-pg.js';

interface Logger {
  info: (msg: string) => void;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same depth from src/server/lib and dist/server/lib
const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

const LOCK_ID = 7203115; // arbitrary, only has to be the same for every instance
const LOCK_TIMEOUT_MS = 10 * 60 * 1000;

const COMMENT = /--[^\n]*|\/\*[\s\S]*?\*\//g;
const TOKEN = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\w*)\$[\s\S]*?\$\1\$|;/g;

/**
 * Split a SQL file into statements, ignoring semicolons in comments, quotes and $$ bodies.
 * Statements have to be sent one by one: CREATE INDEX CONCURRENTLY fails in a
 * multi-statement query. Backslash escapes (E'\'') and nested comments aren't supported.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  const add = (text: string) => {
    if (text.replace(COMMENT, '').trim()) statements.push(text.trim());
  };

  let start = 0;
  for (const match of sql.matchAll(TOKEN)) {
    if (match[0] !== ';') continue;
    add(sql.slice(start, match.index));
    start = match.index + 1;
  }
  add(sql.slice(start));
  return statements;
}

async function listMigrations(): Promise<string[]> {
  const files = await fs.readdir(MIGRATIONS_DIR);
  return files.filter((file) => /^\d+_.*\.sql$/.test(file)).sort();
}

async function tableExists(client: pg.Client, table: string): Promise<boolean> {
  const { rows } = await client.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [table]);
  return rows[0].found;
}

/**
 * Wait for the lock by polling. A blocking pg_advisory_lock() would hold a snapshot that
 * CREATE INDEX CONCURRENTLY in the other instance waits for: a deadlock.
 */
async function acquireLock(client: pg.Client): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_ID]);
    if (rows[0].locked) return;
    if (Date.now() > deadline) throw new Error('Timed out waiting for another instance to finish migrating');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function applyMigration(client: pg.Client, file: string): Promise<void> {
  const statements = splitStatements(await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8'));
  const record = () => client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);

  // Files with their own BEGIN, or statements that can't run in a transaction, run as written
  const managesTransaction = statements.some((statement) =>
    /^(BEGIN|CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY|DROP\s+INDEX\s+CONCURRENTLY)\b/i.test(
      statement.replace(COMMENT, '').trim()
    )
  );

  if (!managesTransaction) await client.query('BEGIN');
  for (const statement of statements) await client.query(statement);
  await record();
  if (!managesTransaction) await client.query('COMMIT');
}

/**
 * Apply every migration that isn't recorded yet.
 * baseline: record migrations up to this number (e.g. "009") as applied without running them,
 * for a database that was migrated by hand.
 */
export async function runMigrations(log: Logger, baseline?: string): Promise<void> {
  const files = await listMigrations();
  if (baseline !== undefined && !files.some((file) => file.startsWith(`${baseline}_`))) {
    throw new Error(`No migration numbered "${baseline}" in ${MIGRATIONS_DIR}`);
  }

  // No timeouts: building an index on a large table can take minutes
  const client = new pg.Client({ ...PG_CONFIG, query_timeout: undefined, statement_timeout: undefined });
  await client.connect();
  try {
    await client.query('SET timezone = "UTC"');
    await acquireLock(client);

    if (!(await tableExists(client, 'schema_migrations'))) {
      if (baseline === undefined && (await tableExists(client, 'tickets'))) {
        throw new Error(
          'This database has tables but no migration history, so it was migrated by hand. ' +
            'Record the last migration you applied first, e.g. npm run migrate -- --baseline 009'
        );
      }
      await client.query(
        'CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())'
      );
    }

    if (baseline !== undefined) {
      const done = files.filter((file) => file.localeCompare(`${baseline}_`) < 0 || file.startsWith(`${baseline}_`));
      await client.query(
        'INSERT INTO schema_migrations (version) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING',
        [done]
      );
      log.info(`Recorded ${done.length} migrations as already applied`);
    }

    const { rows } = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((row) => row.version));
    const pending = files.filter((file) => !applied.has(file));

    for (const file of pending) {
      log.info(`Applying migration ${file}`);
      try {
        await applyMigration(client, file);
      } catch (error) {
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      }
    }
    log.info(pending.length ? `Applied ${pending.length} migrations` : 'Database schema is up to date');
  } finally {
    await client.end(); // also releases the lock and rolls back an open transaction
  }
}
