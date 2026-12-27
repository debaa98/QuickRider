import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './lib/db.js';
import { ensureAdmin } from './modules/auth/routes.js';
import { startWorker } from './modules/dispatch/runtime.js';

const config = loadConfig();
const { app, ctx } = await buildApp(config);

try {
  await migrate(ctx.db);
  await ensureAdmin(ctx);
  // A worker-only process still listens, so the platform can health-check it.
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  app.log.fatal({ err }, 'could not start');
  process.exit(1);
}
const worker = config.PROCESS_ROLE === 'api' ? undefined : startWorker(ctx);
app.log.info({ role: config.PROCESS_ROLE, evalHooks: config.EVAL_HOOKS }, 'tomato-live is up');

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    // Let running jobs finish, then close connections. Anything cut off is retried from the queue.
    const deadline = setTimeout(() => process.exit(1), 15_000);
    deadline.unref();
    void Promise.resolve(worker?.stop())
      .then(() => app.close())
      .then(() => process.exit(0));
  });
}
