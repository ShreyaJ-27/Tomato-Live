import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertSelf, currentUser, requireRole } from '../../shared/auth.js';
import { config } from '../../shared/config.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors, ORDER_STATUSES, pointSchema } from '../../shared/schemas.js';
import { acceptOffer, declineOffer, openOffers } from './dispatch.js';
import { measureSurge } from './surge.js';

const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });

export async function dispatchRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const riderOnly = [requireRole('rider'), rateLimit('offers', 1200)];

  app.get('/api/riders/:id/offers', {
    onRequest: riderOnly,
    schema: {
      tags: ['Riders'],
      summary: 'Open offers for this rider',
      security: [{ bearer: [] }],
      params: z.object({ id: z.uuid() }),
      response: {
        200: z.object({
          offers: z.array(z.object({
            offer_id: z.uuid(),
            order_id: z.uuid(),
            expires_at: z.string(),
            distance_m: z.number(),
            batched: z.boolean().describe('True when it shares a route with an order this rider holds'),
            restaurant: pointSchema,
            drop: pointSchema,
          })),
        }),
        ...errors(400, 401, 403, 429),
      },
    },
  }, async (request) => {
    assertSelf(currentUser(request), request.params.id);
    const offers = await openOffers(request.params.id);
    return {
      offers: offers.map((offer) => ({
        offer_id: offer.id,
        order_id: offer.order_id,
        expires_at: offer.expires_at.toISOString(),
        distance_m: offer.distance_m,
        batched: offer.batched,
        restaurant: offer.restaurant,
        drop: offer.drop,
      })),
    };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: riderOnly,
    schema: {
      tags: ['Riders'],
      summary: 'Accept an offer within 30 seconds',
      description: 'A late accept returns 409 OFFER_EXPIRED. Repeating a successful accept returns 200 again.',
      security: [{ bearer: [] }],
      params: offerParams,
      response: {
        200: z.object({
          accepted: z.literal(true),
          offer_id: z.uuid(),
          order_id: z.uuid(),
          rider_id: z.uuid(),
          status: z.enum(ORDER_STATUSES),
        }),
        ...errors(400, 401, 403, 404, 409, 429),
      },
    },
  }, async (request) => {
    const { id, offerId } = request.params;
    assertSelf(currentUser(request), id);
    const order = await acceptOffer(id, offerId);
    return { accepted: true as const, offer_id: offerId, order_id: order.id, rider_id: id, status: order.status };
  });

  app.post('/api/riders/:id/offers/:offerId/decline', {
    onRequest: riderOnly,
    schema: {
      tags: ['Riders'],
      summary: 'Decline an offer so the next rider gets it at once',
      security: [{ bearer: [] }],
      params: offerParams,
      response: { 200: z.object({ declined: z.literal(true) }), ...errors(400, 401, 403, 404, 409, 429) },
    },
  }, async (request) => {
    assertSelf(currentUser(request), request.params.id);
    await declineOffer(request.params.id, request.params.offerId);
    return { declined: true as const };
  });

  app.get('/api/ops/surge', {
    onRequest: [requireRole('admin'), rateLimit('read', 1200)],
    schema: {
      tags: ['Ops'],
      summary: 'Waiting orders against free rider slots near a point',
      security: [{ bearer: [] }],
      querystring: z.object({
        lat: z.coerce.number().min(-85).max(85),
        lng: z.coerce.number().min(-180).max(180),
      }),
      response: {
        200: z.object({
          waiting_orders: z.number(), free_slots: z.number(), ratio: z.number(), active: z.boolean(),
        }),
        ...errors(400, 401, 403),
      },
    },
  }, async (request) => measureSurge(request.query, config.DISPATCH_RADIUS_KM));
}
