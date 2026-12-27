import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { actorOf } from '../../lib/auth.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { getOrder } from '../orders/repo.js';
import { applyPayment, PaymentEvent } from './service.js';
import { checkSignature, signatureHeader } from './signature.js';

export async function paymentRoutes(app: App, ctx: Context) {
  // Its own scope, because the signature covers the raw bytes: the body must not be parsed first.
  await app.register(async (scope: App) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post(
      '/api/payments/webhook',
      {
        config: { auth: 'public', limit: 'none' },
        schema: {
          tags: ['Payments'],
          summary: 'Payment provider webhook',
          description: [
            'Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`.',
            'Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.',
            '',
            '- Bad, missing or stale (over 5 minutes old) signature: 401, nothing is read or stored.',
            '- Same event id again: 200 with `duplicate: true`, nothing changes.',
            '- Same event id with different content: 409. Amount that is not the order total: 422.',
          ].join('\n'),
          response: {
            200: z.object({
              received: z.literal(true),
              duplicate: z.boolean(),
              outcome: z.string(),
              order_id: z.string().optional(),
              order_status: z.string().optional(),
            }),
          },
        },
      },
      async (req) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const header = req.headers['x-signature'];
        const problem = checkSignature(
          Array.isArray(header) ? header.join(',') : header,
          raw,
          ctx.config.PAYMENT_WEBHOOK_SECRET,
          ctx.config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
        );
        if (problem) {
          req.log.warn({ problem }, 'rejected payment webhook');
          throw problem === 'STALE'
            ? new AppError(401, 'SIGNATURE_EXPIRED', 'The signature timestamp is outside the allowed window')
            : new AppError(401, 'INVALID_SIGNATURE', 'The X-Signature header is missing or wrong');
        }

        let json: any;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          throw badRequest('BAD_REQUEST', 'The body is not valid JSON');
        }
        if (typeof json?.type === 'string' && json.type !== 'payment.succeeded') {
          // Acknowledge what we do not handle, or the provider keeps retrying it.
          return { received: true as const, duplicate: false, outcome: 'IGNORED' };
        }
        const parsed = PaymentEvent.safeParse(json);
        if (!parsed.success) {
          throw new AppError(
            400, 'VALIDATION_ERROR', 'The event is not valid',
            parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
          );
        }
        const result = await applyPayment(ctx, parsed.data);
        return {
          received: true as const,
          duplicate: result.duplicate,
          outcome: result.outcome,
          order_id: result.orderId,
          order_status: result.status,
        };
      },
    );
  });

  if (!ctx.config.MOCK_PAYMENTS) return;
  app.post(
    '/api/payments/mock/pay',
    {
      config: { auth: ['customer'], limit: 'orders' },
      schema: {
        tags: ['Payments'],
        summary: 'Pay with the mock provider',
        description: 'The mock provider "charges" the customer, then calls our webhook over HTTP with a signed event.',
        body: z.object({ order_id: z.string() }),
        response: { 202: z.object({ event_id: z.string(), order_id: z.string(), amount: z.number() }) },
      },
    },
    async (req, reply) => {
      const order = await getOrder(ctx.db, req.body.order_id);
      if (order.customer_id !== actorOf(req).id) throw forbidden('This order belongs to someone else');
      if (order.payment_status !== 'PENDING') throw conflict('ALREADY_PAID', 'This order is already paid');
      if (order.status === 'CANCELLED') throw conflict('ORDER_CANCELLED', 'This order was cancelled');
      const address = app.server.address() as AddressInfo | null;
      if (!address) throw notFound('Webhook address');

      const event: PaymentEvent = {
        id: `evt_${newId()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total_cents / 100 },
      };
      void deliver(ctx, `http://127.0.0.1:${address.port}/api/payments/webhook`, event);
      return reply.code(202).send({ event_id: event.id, order_id: order.id, amount: event.data.amount });
    },
  );
}

/** The provider's side: sign, send, and retry until our webhook says 2xx. */
async function deliver(ctx: Context, url: string, event: PaymentEvent) {
  const body = JSON.stringify(event);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signatureHeader(ctx.config.PAYMENT_WEBHOOK_SECRET, body) },
        body,
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) return;
      ctx.log.warn({ status: res.status, event: event.id }, 'mock provider: webhook refused');
    } catch (err) {
      ctx.log.warn({ err, event: event.id }, 'mock provider: webhook unreachable');
    }
    await sleep(500 * 2 ** attempt);
  }
}
