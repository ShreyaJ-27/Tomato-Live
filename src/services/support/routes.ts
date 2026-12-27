import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireRole, type User } from '../../shared/auth.js';
import { pool } from '../../shared/db.js';
import { badRequest, notFound } from '../../shared/errors.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors, ORDER_STATUSES } from '../../shared/schemas.js';
import { assertCanView, findOrder, type OrderRow } from '../order/orders.js';
import { isGrounded, templateAnswer } from './answer.js';
import { DELAY_REASONS, type DelayReason } from './delay.js';
import { type Facts, loadFacts } from './facts.js';
import { askModel } from './llm.js';

const reasons = Object.keys(DELAY_REASONS) as [DelayReason, ...DelayReason[]];

/** The order they named, or else their latest one. Access is checked before any fact is read. */
async function resolveOrder(user: User, orderId: string | undefined): Promise<OrderRow> {
  if (orderId) {
    const order = await findOrder(orderId);
    assertCanView(user, order);
    return order;
  }
  if (user.role !== 'customer') throw badRequest('Send an order_id', { field: 'order_id' });
  const { rows } = await pool.query<OrderRow>(
    'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1',
    [user.id],
  );
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

async function answer(question: string, facts: Facts) {
  const reply = await askModel(question, facts);
  if (reply && isGrounded(reply, facts)) {
    return { answer: reply.answer, source: 'model' as const, tools_used: reply.toolsUsed as string[] };
  }
  return {
    answer: templateAnswer(facts),
    source: 'template' as const,
    tools_used: ['get_order_status', 'get_delay_reason'],
  };
}

export async function supportRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post('/api/support/ask', {
    onRequest: [requireRole(), rateLimit('support', 60)],
    preValidation: async (request) => {
      const body = request.body as Record<string, unknown> | null;
      if (body && typeof body === 'object') {
        request.body = {
          question: body.question ?? body.message ?? body.query,
          order_id: body.order_id ?? body.orderId,
        } as typeof request.body;
      }
    },
    schema: {
      tags: ['Support'],
      summary: 'Ask "where is my order?" or "why is it late?"',
      description: 'Uses the caller\'s latest order when order_id is left out. Facts come from live data only.',
      security: [{ bearer: [] }],
      body: z.object({
        question: z.string().trim().min(1).max(500),
        order_id: z.uuid().optional(),
      }),
      response: {
        200: z.object({
          answer: z.string(),
          order_id: z.uuid(),
          status: z.enum(ORDER_STATUSES),
          eta_minutes: z.number().nullable(),
          delay: z.object({ reason: z.enum(reasons), explanation: z.string(), minutes_late: z.number() }),
          tools_used: z.array(z.string()),
          source: z.enum(['model', 'template']),
        }),
        ...errors(400, 401, 403, 404, 429),
      },
    },
  }, async (request) => {
    const order = await resolveOrder(currentUser(request), request.body.order_id);
    const facts = await loadFacts(order);
    return {
      ...(await answer(request.body.question, facts)),
      order_id: facts.order_id,
      status: facts.status,
      eta_minutes: facts.eta_minutes,
      delay: facts.delay,
    };
  });

  app.get('/api/ops/delays', {
    onRequest: [requireRole('admin'), rateLimit('read', 1200)],
    schema: {
      tags: ['Ops'],
      summary: 'Why recent orders are late, by reason (last 24 hours, newest 200 orders)',
      security: [{ bearer: [] }],
      response: {
        200: z.object({
          checked: z.number(),
          by_reason: z.record(z.string(), z.number()),
          orders: z.array(z.object({
            order_id: z.uuid(), status: z.enum(ORDER_STATUSES), reason: z.enum(reasons), minutes_late: z.number(),
          })).describe('Only the orders that are not on time'),
        }),
        ...errors(401, 403),
      },
    },
  }, async () => {
    const { rows } = await pool.query<OrderRow>(
      `SELECT * FROM orders WHERE created_at > now() - interval '24 hours'
        ORDER BY created_at DESC LIMIT 200`,
    );
    const byReason: Record<string, number> = {};
    const late = [];
    // Five at a time: quick enough, and it leaves database connections for live requests.
    for (let i = 0; i < rows.length; i += 5) {
      for (const facts of await Promise.all(rows.slice(i, i + 5).map((order) => loadFacts(order)))) {
        const { reason, minutes_late } = facts.delay;
        byReason[reason] = (byReason[reason] ?? 0) + 1;
        if (reason !== 'ON_TIME') {
          late.push({ order_id: facts.order_id, status: facts.status, reason, minutes_late });
        }
      }
    }
    return { checked: rows.length, by_reason: byReason, orders: late };
  });
}
