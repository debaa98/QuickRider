import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import type { Db, Queryable } from '../../lib/db.js';

export type JobKind =
  /** Move one READY order forward: offer it, move on from an expired offer, or retry. */
  | 'dispatch'
  /** A rider has room again (delivered, declined, came online): serve who waited longest. */
  | 'rider_free';

/** Runs a job. Return a delay to run again later, or nothing when the job is finished. */
export type JobHandler = (key: string) => Promise<{ retryInMs: number } | void>;

const CHANNEL = 'tomato_jobs';
const LEASE_SECONDS = 30;
const POLL_MS = 500;

/**
 * Adds a job, or wakes the existing one for the same key. Pass the current transaction so the
 * job appears if, and only if, the change that caused it commits.
 */
export async function enqueue(q: Queryable, kind: JobKind, key: string, runAt?: Date): Promise<void> {
  await q.query(
    `INSERT INTO jobs (kind, key, run_at) VALUES ($1, $2, COALESCE($3, clock_timestamp()))
     ON CONFLICT (kind, key) DO UPDATE
       SET run_at = EXCLUDED.run_at, version = jobs.version + 1, attempts = 0`,
    [kind, key, runAt ?? null],
  );
  if (!runAt) await q.query(`SELECT pg_notify('${CHANNEL}', '')`);
}

export async function dropJob(q: Queryable, kind: JobKind, key: string): Promise<void> {
  await q.query('DELETE FROM jobs WHERE kind = $1 AND key = $2', [kind, key]);
}

/**
 * Pulls due jobs with FOR UPDATE SKIP LOCKED, so any number of workers can run side by side.
 * NOTIFY wakes it at once; polling catches delayed jobs, and work left by a crashed worker
 * once its lease runs out.
 */
export class Worker {
  private running = false;
  private active = 0;
  private poked = false;
  private endSleep?: () => void;
  private loopDone: Promise<void> = Promise.resolve();
  private listener?: pg.Client;

  constructor(
    private readonly db: Db,
    private readonly databaseUrl: string,
    private readonly concurrency: number,
    private readonly handlers: Record<JobKind, JobHandler>,
    private readonly log: FastifyBaseLogger,
  ) {}

  start() {
    this.running = true;
    this.loopDone = this.loop();
    void this.listen();
  }

  async stop() {
    this.running = false;
    this.wake();
    await this.loopDone;
    while (this.active > 0) await new Promise((r) => setTimeout(r, 20));
    await this.listener?.end().catch(() => {});
  }

  private async listen() {
    if (!this.running) return;
    const client = new pg.Client({ connectionString: this.databaseUrl });
    let retried = false;
    const reconnect = (err?: Error) => {
      if (retried || !this.running) return;
      retried = true;
      this.log.warn({ err }, 'job listener disconnected; polling until it is back');
      client.end().catch(() => {});
      setTimeout(() => void this.listen(), 2_000);
    };
    client.on('error', reconnect);
    client.on('end', () => reconnect());
    client.on('notification', () => this.wake());
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      this.listener = client;
    } catch (err) {
      reconnect(err as Error);
    }
  }

  private async loop() {
    while (this.running) {
      this.poked = false;
      const free = this.concurrency - this.active;
      let claimed = 0;
      if (free > 0) {
        try {
          const jobs = await this.claim(free);
          claimed = jobs.length;
          for (const job of jobs) void this.run(job);
        } catch (err) {
          this.log.error({ err }, 'could not claim jobs');
        }
      }
      // A full batch means there is probably more; otherwise sleep until poked or polled.
      if (claimed === 0 || claimed < free) await this.sleep(POLL_MS);
      else await this.sleep(5);
    }
  }

  /** Work may have arrived. Remembered even if the loop is busy claiming right now. */
  private wake() {
    this.poked = true;
    this.endSleep?.();
  }

  private async sleep(ms: number) {
    if (this.poked) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.endSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private async claim(limit: number) {
    const { rows } = await this.db.query<{ kind: JobKind; key: string; version: number; attempts: number }>(
      `WITH due AS (
         SELECT kind, key FROM jobs
         WHERE run_at <= clock_timestamp() AND (locked_until IS NULL OR locked_until < clock_timestamp())
         ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j SET locked_until = clock_timestamp() + make_interval(secs => $2), attempts = attempts + 1
       FROM due WHERE j.kind = due.kind AND j.key = due.key
       RETURNING j.kind, j.key, j.version, j.attempts`,
      [limit, LEASE_SECONDS],
    );
    return rows;
  }

  private async run(job: { kind: JobKind; key: string; version: number; attempts: number }) {
    this.active++;
    try {
      let retryInMs: number | undefined;
      let error: string | null = null;
      try {
        retryInMs = (await this.handlers[job.kind](job.key))?.retryInMs;
      } catch (err) {
        this.log.error({ err, job }, 'job failed; will retry');
        error = String(err);
        retryInMs = Math.min(30_000, 250 * 2 ** job.attempts);
      }
      const settled =
        retryInMs === undefined
          ? await this.db.query('DELETE FROM jobs WHERE kind = $1 AND key = $2 AND version = $3', [
              job.kind, job.key, job.version,
            ])
          : await this.db.query(
              `UPDATE jobs SET run_at = clock_timestamp() + make_interval(secs => $4), locked_until = NULL,
                 last_error = $5, attempts = CASE WHEN $5::text IS NULL THEN 0 ELSE attempts END
               WHERE kind = $1 AND key = $2 AND version = $3`,
              [job.kind, job.key, job.version, retryInMs / 1000, error],
            );
      // Someone re-enqueued it while we worked: keep their schedule, just let go of the lease.
      if (settled.rowCount === 0) {
        await this.db.query('UPDATE jobs SET locked_until = NULL WHERE kind = $1 AND key = $2', [job.kind, job.key]);
      }
    } catch (err) {
      this.log.error({ err, job }, 'could not settle job; its lease will expire');
    } finally {
      this.active--;
      this.wake();
    }
  }
}
