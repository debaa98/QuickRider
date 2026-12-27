import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

// bigint columns (money in cents, counts) comfortably fit in a JS number.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(text: string, values?: unknown[]): Promise<pg.QueryResult<T>>;
}
export type Tx = pg.PoolClient;

/** Postgres cancelled one of two transactions that got in each other's way; retrying is safe. */
const RETRYABLE = new Set(['40P01', '40001']);

export class Db implements Queryable {
  readonly pool: pg.Pool;

  constructor(url: string, poolSize: number, onError: (err: Error) => void) {
    this.pool = new pg.Pool({ connectionString: url, max: poolSize, connectionTimeoutMillis: 10_000 });
    this.pool.on('error', onError);
  }

  query<T extends Row = Row>(text: string, values?: unknown[]) {
    return this.pool.query<T>(text, values as any[]);
  }

  async one<T extends Row = Row>(text: string, values?: unknown[]): Promise<T | undefined> {
    return (await this.query<T>(text, values)).rows[0];
  }

  /** Runs `fn` in one transaction. Throwing rolls everything back. */
  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err: any) {
        await client.query('ROLLBACK').catch((e: Error) => (broken = e));
        if (attempt < 4 && RETRYABLE.has(err?.code)) continue;
        throw err;
      } finally {
        client.release(broken);
      }
    }
  }

  close() {
    return this.pool.end();
  }
}

export async function migrate(db: Db): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  await db.tx(async (tx) => {
    // Several instances may boot at once; only one applies migrations.
    await tx.query('SELECT pg_advisory_xact_lock(724001)');
    await tx.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await tx.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await tx.query(await readFile(new URL(file, dir), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
  });
}
