import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { actorOf } from '../../lib/auth.js';
import { STATUSES } from '../orders/stateMachine.js';
import { askClaude } from './agent.js';
import { findUngrounded, writeAnswer } from './answer.js';
import { type LookupResult, SupportTools } from './tools.js';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

const Ask = z.object({
  question: z.string().trim().min(1).max(1_000),
  order_id: z.string().max(100).optional().describe('Leave out to ask about your latest order.'),
});

export function supportRoutes(app: App, ctx: Context) {
  const client = ctx.config.ANTHROPIC_API_KEY
    ? new Anthropic({ apiKey: ctx.config.ANTHROPIC_API_KEY, maxRetries: 1 })
    : null;

  app.post(
    '/api/support/ask',
    {
      config: { auth: ['customer', 'restaurant', 'rider', 'admin'], limit: 'support' },
      schema: {
        tags: ['Support'],
        summary: 'Ask about an order in plain words',
        description:
          'Answers from live order data fetched through tool calls (listed in `tool_calls`). `status`, `eta_minutes` ' +
          'and `delay` are read from the database, never from the model. `engine` is `claude` when the model wrote ' +
          'the answer and it passed the grounding check, or `rules` when it was written from the data directly.',
        body: Ask,
        response: {
          200: z.object({
            answer: z.string(),
            order_id: z.string().nullable(),
            status: z.enum(STATUSES).nullable(),
            eta_minutes: z.number().nullable(),
            delay: z
              .object({ is_late: z.boolean(), late_by_minutes: z.number(), reason: z.string().nullable() })
              .nullable(),
            grounded: z.literal(true),
            engine: z.enum(['claude', 'rules']),
            tool_calls: z.array(z.object({ tool: z.string(), input: z.unknown(), result: z.unknown() })),
          }),
        },
      },
      preValidation: async (req) => {
        // Accept the obvious other names for the question; the result is validated right after.
        const b = req.body as Record<string, any> | null;
        if (b && typeof b === 'object') {
          req.body = { question: b.question ?? b.message ?? b.query, order_id: b.order_id ?? b.orderId ?? undefined };
        }
      },
    },
    async (req) => {
      const { question } = req.body;
      const orderId = req.body.order_id ?? UUID.exec(question)?.[0];
      const actor = actorOf(req);

      if (client) {
        const tools = new SupportTools(ctx, actor);
        try {
          const text = await askClaude(client, ctx, tools, question, orderId);
          const facts = lastLookup(tools);
          const problem = !text
            ? 'no answer'
            : !facts
              ? 'answered without looking the order up'
              : facts.found
                ? findUngrounded(text, facts)
                : STATUSES.some((s) => text.includes(s)) && 'states a status for an order that was not found';
          if (!problem) return respond(text!, facts, 'claude', tools);
          req.log.warn({ problem }, 'support answer rejected; answering from the data instead');
        } catch (err) {
          req.log.warn({ err }, 'support model unavailable; answering from the data instead');
        }
      }

      const tools = new SupportTools(ctx, actor);
      const facts = await lookUp(tools, orderId);
      return respond(writeAnswer(question, facts), facts, 'rules', tools);
    },
  );
}

async function lookUp(tools: SupportTools, orderId: string | undefined): Promise<LookupResult | null> {
  if (orderId) return tools.getOrder(orderId);
  const { orders } = await tools.listMyOrders();
  const current = orders.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? orders[0];
  return current ? tools.getOrder(current.order_id) : null;
}

function lastLookup(tools: SupportTools): LookupResult | null {
  const last = tools.findings.findLast((f) => f.tool === 'get_order');
  return last ? (last.result as LookupResult) : null;
}

function respond(answer: string, facts: LookupResult | null, engine: 'claude' | 'rules', tools: SupportTools) {
  const f = facts?.found ? facts : null;
  return {
    answer,
    order_id: f?.order_id ?? null,
    status: f?.status ?? null,
    eta_minutes: f?.eta_minutes ?? null,
    delay: f ? { is_late: f.is_late, late_by_minutes: f.late_by_minutes, reason: f.delay_reason } : null,
    grounded: true as const,
    engine,
    tool_calls: tools.findings,
  };
}
