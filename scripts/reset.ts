import fs from 'fs';
import path from 'path';
import { db } from '../src/db';

// The seed was written against this schema version (amounts in euros, as `real`).
// It is loaded right after it, and later migrations then convert the seeded data,
// exactly as they would run on existing production data.
const SEED_SCHEMA_VERSION = '20260101000000';

function sqlFiles(directory: string): string[] {
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => path.join(directory, name));
}

async function runSqlFiles(files: string[]) {
  for (const file of files) {
    await db.query(fs.readFileSync(file, 'utf8'));
  }
}

async function reset() {
  await db.query('drop schema public cascade');
  await db.query('create schema public');

  const migrations = sqlFiles(path.join(__dirname, '..', 'migrations'));
  const isBeforeSeed = (file: string) => path.basename(file).split('_')[0] <= SEED_SCHEMA_VERSION;

  await runSqlFiles(migrations.filter(isBeforeSeed));
  await runSqlFiles(sqlFiles(path.join(__dirname, '..', 'seeds')));
  await runSqlFiles(migrations.filter((file) => !isBeforeSeed(file)));
  await db.end();
}

reset().catch(async (e) => {
  console.error(e);
  await db.end();
  process.exit(1);
});
