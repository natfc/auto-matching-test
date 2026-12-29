import { Pool, types } from 'pg';

// bigint (int8) is returned as a string by default, to avoid silent precision loss.
// Money is stored in integer cents, far below 2^53: convert to number, but fail loudly
// rather than lose precision if a value is ever out of the safe range.
types.setTypeParser(types.builtins.INT8, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`int8 value out of safe integer range: ${value}`);
  }
  return n;
});

export const db = new Pool({
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
  database: process.env.PGDATABASE ?? 'matching',
});
