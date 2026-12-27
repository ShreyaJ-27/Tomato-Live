import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { config } from './config.js';

// Postgres NUMERIC arrives as a string by default. Our amounts have two decimals
// and stay far below the point where a JS number loses precision.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);

function connectionOptions(): pg.PoolConfig {
  const url = new URL(config.DATABASE_URL);
  const isLocal = ['localhost', '127.0.0.1', 'postgres'].includes(url.hostname);
  url.searchParams.delete('sslmode');
  return {
    connectionString: url.toString(),
    // Traffic is encrypted. The pooler's certificate comes from Supabase's own
    // authority, which Node does not know, so its issuer is not checked.
    ssl: isLocal ? false : { rejectUnauthorized: false },
  };
}

export const pool = new pg.Pool({
  ...connectionOptions(),
  max: config.DB_POOL_SIZE,
  // Send queries without waiting for the previous answer. Postgres still runs them one by one.
  pipeline: config.DB_PIPELINE === 'true',
  connectionTimeoutMillis: 10_000,
});
pool.on('error', (error) => console.error('Idle Postgres connection failed:', error.message));

/** Anything that can run a query: the pool, or one connection inside a transaction. */
export type Db = Pick<pg.PoolClient, 'query'>;

/** Runs `work` in a transaction: commits when it returns, rolls back when it throws. */
export async function transaction<T>(work: (tx: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    // Not awaited: BEGIN and the first query leave together. Queries on one connection
    // always run in the order they were sent, so the first query is still inside.
    const begun = client.query('BEGIN');
    begun.catch(() => undefined);
    const result = await work(client);
    await begun;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Applies each new file in /migrations once. The lock stops two instances migrating together. */
export async function migrate(folder = path.resolve('migrations')): Promise<void> {
  await transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations
         (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = await tx.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(done.rows.map((row) => row.name));
    const files = (await readdir(folder)).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      await tx.query(await readFile(path.join(folder, file), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      console.log(`Applied migration ${file}`);
    }
  });
}
