/**
 * Command line entry point for database migrations
 *   npm run migrate                      apply pending migrations
 *   npm run migrate -- --baseline 009    first record 001-009 as applied by hand
 */

import 'dotenv/config';
import { parseArgs } from 'util';
import { runMigrations } from './lib/migrations.js';

try {
  const { values } = parseArgs({ options: { baseline: { type: 'string' } } });
  await runMigrations({ info: (msg) => console.log(msg) }, values.baseline);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
