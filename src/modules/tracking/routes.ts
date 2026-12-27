import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { actorOf } from '../../lib/auth.js';
import { getOrder } from '../orders/repo.js';
import { assertCanSee } from '../orders/service.js';
import { isTerminal } from '../orders/stateMachine.js';
import { TrackingStream } from './stream.js';

const HEARTBEAT_MS = 10_000;
/** A client this far behind is gone or stuck; EventSource reconnects and gets a snapshot. */
const MAX_BUFFERED_BYTES = 256 * 1024;

export function trackingRoutes(app: App, ctx: Context) {
  const streams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of streams) close();
  });

  app.get(
    '/api/orders/:id/track',
    {
      config: { auth: ['customer', 'restaurant', 'rider', 'admin'], tokenInQuery: true },
      schema: {
        tags: ['Tracking'],
        summary: 'Follow an order live (Server-Sent Events)',
        description: [
          'A `text/event-stream`. Each event is a default `message` event whose `data` is JSON holding the whole',
          'picture: `type` (`snapshot`, `status`, `location` or `refresh`), `status`, `rider`, `location` {lat, lng},',
          '`eta_seconds`, `eta_minutes`, `eta_at`, `promised_at`, `is_late`, `stops_before_yours`.',
          '',
          'A snapshot comes first, then one event per rider ping and per status change, plus a refresh every 15 s.',
          'The stream ends after DELIVERED or CANCELLED. Browsers, which cannot set headers on an EventSource, may',
          'pass the token as `?access_token=`.',
        ].join('\n'),
        params: z.object({ id: z.string() }),
        querystring: z.object({ access_token: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const order = await getOrder(ctx.db, req.params.id);
      await assertCanSee(ctx, actorOf(req), order);
      // An EventSource reconnects when the stream ends; 204 is how the spec says "stop".
      if (isTerminal(order.status) && req.headers['last-event-id']) return reply.code(204).send();

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'access-control-allow-origin': '*',
      });
      res.write('retry: 2000\n\n');

      let eventId = 0;
      const stream = new TrackingStream(
        ctx,
        order.id,
        (update) => {
          if (res.writableLength > MAX_BUFFERED_BYTES) return end();
          res.write(`id: ${Date.now()}-${++eventId}\ndata: ${JSON.stringify(update)}\n\n`);
        },
        () => end(),
      );
      const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
      const end = () => {
        if (!streams.delete(end)) return;
        clearInterval(heartbeat);
        stream.close();
        res.end();
      };
      streams.add(end);
      res.on('close', end);
      res.on('error', end);
      await stream.start().catch((err) => {
        req.log.error({ err }, 'could not start tracking');
        end();
      });
    },
  );
}
