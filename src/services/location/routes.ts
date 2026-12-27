import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertSelf, currentUser, requireRole } from '../../shared/auth.js';
import { pool } from '../../shared/db.js';
import { notFound } from '../../shared/errors.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors, pointSchema } from '../../shared/schemas.js';
import { getPosition, nearbyRiders, savePing } from './store.js';

const params = z.object({ id: z.uuid() });

export async function locationRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post('/api/riders/:id/location', {
    // One ping every 5 s is 12 a minute, so this leaves plenty of room.
    onRequest: [requireRole('rider'), rateLimit('ping', 600)],
    schema: {
      tags: ['Riders'],
      summary: 'Send the rider\'s position (every 5 seconds)',
      security: [{ bearer: [] }],
      params,
      body: pointSchema,
      response: { 200: z.object({ accepted: z.literal(true) }), ...errors(400, 401, 403, 429) },
    },
  }, async (request) => {
    assertSelf(currentUser(request), request.params.id);
    await savePing(request.params.id, request.body);
    return { accepted: true as const };
  });

  app.get('/api/riders/:id', {
    onRequest: [requireRole('rider', 'admin'), rateLimit('read', 1200)],
    schema: {
      tags: ['Riders'],
      summary: 'Rider state: online, position and load',
      security: [{ bearer: [] }],
      params,
      response: {
        200: z.object({
          id: z.uuid(),
          online: z.boolean(),
          last_seen: z.string().nullable(),
          location: pointSchema.nullable(),
          capacity: z.number(),
          active_orders: z.number(),
          pending_offers: z.number(),
        }),
        ...errors(400, 401, 403, 404, 429),
      },
    },
  }, async (request) => {
    const user = currentUser(request);
    if (user.role === 'rider') assertSelf(user, request.params.id);
    const { rows } = await pool.query<{ capacity: number; active: number; reserved: number }>(
      'SELECT capacity, active, reserved FROM riders WHERE id = $1',
      [request.params.id],
    );
    const rider = rows[0];
    if (!rider) throw notFound('Rider');
    const position = await getPosition(request.params.id);
    return {
      id: request.params.id,
      online: position?.online ?? false,
      last_seen: position?.last_seen.toISOString() ?? null,
      location: position ? { lat: position.lat, lng: position.lng } : null,
      capacity: rider.capacity,
      active_orders: rider.active,
      pending_offers: rider.reserved,
    };
  });

  app.get('/api/ops/riders/nearby', {
    onRequest: [requireRole('admin'), rateLimit('read', 1200)],
    schema: {
      tags: ['Ops'],
      summary: 'Online riders near a point, nearest first',
      security: [{ bearer: [] }],
      querystring: z.object({
        lat: z.coerce.number().min(-85).max(85),
        lng: z.coerce.number().min(-180).max(180),
        radius_km: z.coerce.number().positive().max(50).default(5),
      }),
      response: {
        200: z.object({ riders: z.array(z.object({ id: z.string(), distance_km: z.number() })) }),
        ...errors(400, 401, 403),
      },
    },
  }, async (request) => {
    const { lat, lng, radius_km } = request.query;
    const riders = await nearbyRiders({ lat, lng }, radius_km);
    return { riders: riders.map((r) => ({ id: r.id, distance_km: r.distanceKm })) };
  });
}
