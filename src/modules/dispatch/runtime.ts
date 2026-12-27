import type { Context } from '../../context.js';
import { dispatchOrder, serveFreeRider } from './dispatcher.js';
import { Worker } from './queue.js';

const SWEEP_MS = 5_000;

/** Starts the background side: the dispatch worker and the offline sweeper. */
export function startWorker(ctx: Context): { stop(): Promise<void> } {
  const worker = new Worker(
    ctx.db,
    ctx.config.DATABASE_URL,
    ctx.config.WORKER_CONCURRENCY,
    {
      dispatch: async (orderId) => {
        const result = await dispatchOrder(ctx, orderId);
        if (result.state === 'waiting') return { retryInMs: result.retryInMs };
      },
      rider_free: (riderId) => serveFreeRider(ctx, riderId),
    },
    ctx.log.child({ module: 'worker' }),
  );
  worker.start();

  const sweeper = setInterval(() => {
    ctx.locations
      .sweepOffline()
      .then((ids) => ids.length > 0 && ctx.log.info({ riders: ids.length }, 'riders went offline'))
      .catch((err) => ctx.log.warn({ err }, 'offline sweep failed'));
  }, SWEEP_MS);

  return {
    async stop() {
      clearInterval(sweeper);
      await worker.stop();
    },
  };
}
