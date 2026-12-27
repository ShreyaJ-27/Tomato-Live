import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireRole } from '../../shared/auth.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors, ORDER_STATUSES, pointSchema } from '../../shared/schemas.js';
import { assertCanView, changeStatus, createOrder, findOrder, toOrderJson } from './orders.js';

const timestamp = z.string().nullable();
export const orderSchema = z.object({
  id: z.uuid(),
  status: z.enum(ORDER_STATUSES),
  total: z.number(),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.uuid(),
  restaurant_id: z.uuid(),
  rider_id: z.uuid().nullable(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), unit_price: z.number() })),
  drop: pointSchema,
  created_at: z.string(),
  promised_at: z.string(),
  paid_at: timestamp,
  accepted_at: timestamp,
  ready_at: timestamp,
  assigned_at: timestamp,
  picked_up_at: timestamp,
  delivered_at: timestamp,
  cancelled_at: timestamp,
});

type Fields = Record<string, unknown>;

/** The brief does not fix the order body, so common spellings of each field are accepted. */
function acceptAliases(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const b = body as Fields;
  const items = Array.isArray(b.items)
    ? b.items.map((item) => {
        if (typeof item !== 'object' || item === null) return item;
        const i = item as Fields;
        return { ...i, quantity: i.quantity ?? i.qty, price: i.price ?? i.unit_price };
      })
    : b.items;
  const flat = b.lat !== undefined && b.lng !== undefined ? { lat: b.lat, lng: b.lng } : undefined;
  return {
    ...b,
    items,
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    drop: b.drop ?? b.dropoff ?? b.delivery ?? b.delivery_location ?? b.location ?? flat,
  };
}

const orderBody = z.object({
  restaurant_id: z.uuid(),
  items: z.array(
    z.object({
      menu_item_id: z.uuid().optional(),
      name: z.string().trim().min(1).max(100).optional(),
      quantity: z.number().int().min(1).max(100).default(1),
      price: z.number().positive().max(100_000).multipleOf(0.01).optional()
        .describe('Ignored when the item is on the menu'),
    }).refine((item) => item.menu_item_id || item.name, 'Each item needs a menu_item_id or a name'),
  ).min(1).max(50),
  drop: pointSchema.optional().describe('Delivery point. Defaults to the customer\'s saved address.'),
});

const params = z.object({ id: z.uuid() });

export async function orderRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post('/api/orders', {
    onRequest: [requireRole('customer'), rateLimit('create-order', 600)],
    // Runs before validation, so the documented schema stays the simple one.
    preValidation: async (request) => {
      request.body = acceptAliases(request.body) as typeof request.body;
    },
    schema: {
      tags: ['Orders'],
      summary: 'Place an order',
      description: 'Repeating a request with the same Idempotency-Key returns the first order with 200.',
      security: [{ bearer: [] }],
      headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(200) }),
      body: orderBody,
      response: { 200: orderSchema, 201: orderSchema, ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (request, reply) => {
    const key = request.headers['idempotency-key'];
    const { order, replayed } = await createOrder(currentUser(request), key, request.body);
    reply.header('Idempotent-Replayed', String(replayed));
    return reply.code(replayed ? 200 : 201).send(await toOrderJson(order));
  });

  app.get('/api/orders/:id', {
    onRequest: [requireRole(), rateLimit('read', 1200)],
    schema: {
      tags: ['Orders'],
      summary: 'Get an order',
      security: [{ bearer: [] }],
      params,
      response: { 200: orderSchema, ...errors(400, 401, 403, 404, 429) },
    },
  }, async (request) => {
    const order = await findOrder(request.params.id);
    assertCanView(currentUser(request), order);
    return toOrderJson(order);
  });

  app.post('/api/orders/:id/status', {
    onRequest: [requireRole(), rateLimit('change-status', 1200)],
    schema: {
      tags: ['Orders'],
      summary: 'Move an order to its next status',
      description: 'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, or CANCELLED where allowed.',
      security: [{ bearer: [] }],
      params,
      body: z.object({ status: z.enum(ORDER_STATUSES) }),
      response: { 200: orderSchema, ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (request) =>
    toOrderJson(await changeStatus(currentUser(request), request.params.id, request.body.status)),
  );
}
