import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, requireRole, tokenFromQuery } from '../../shared/auth.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors } from '../../shared/schemas.js';
import { assertCanView, findOrder } from '../order/orders.js';
import { closeAllStreams, streamOrder } from './stream.js';

export async function trackingRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  app.addHook('preClose', async () => closeAllStreams());

  app.get('/api/orders/:id/track', {
    onRequest: [tokenFromQuery, requireRole(), rateLimit('track', 300)],
    schema: {
      tags: ['Tracking'],
      summary: 'Follow an order live (Server-Sent Events)',
      description:
        'Each event is a JSON object: {"type", "order_id", "status", "rider": {"id", "lat", "lng", ' +
        '"online", "last_seen"}, "eta_seconds", "eta_minutes", "eta_at", "at"}. ' +
        'type is snapshot, status, rider_assigned, location or rider_offline. ' +
        'The stream closes after DELIVERED or CANCELLED. ' +
        'Browsers can pass the token as ?token= because EventSource cannot set headers.',
      security: [{ bearer: [] }],
      params: z.object({ id: z.uuid() }),
      querystring: z.object({ token: z.string().optional() }),
      produces: ['text/event-stream'],
      response: { ...errors(400, 401, 403, 404, 429) },
    },
  }, async (request, reply) => {
    assertCanView(currentUser(request), await findOrder(request.params.id));
    reply.hijack(); // from here on we write to the socket ourselves
    await streamOrder(request.params.id, reply.raw);
  });
}
