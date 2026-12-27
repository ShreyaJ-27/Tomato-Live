import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ROLES } from '../../shared/auth.js';
import { config } from '../../shared/config.js';
import { pool } from '../../shared/db.js';
import { notFound } from '../../shared/errors.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors, pointSchema } from '../../shared/schemas.js';
import { createEvalActors, login, register } from './service.js';

const session = z.object({ id: z.uuid(), role: z.enum(ROLES), token: z.string() });
const count = z.number().int().min(0).max(1000).default(0);
const price = z.number().positive().max(100_000);

const registerBody = z
  .object({
    role: z.enum(['customer', 'restaurant', 'rider']),
    name: z.string().trim().min(1).max(100),
    email: z.email().max(200),
    password: z.string().min(8).max(200),
    location: pointSchema.optional().describe('Required for restaurants. A customer\'s saved address.'),
    capacity: z.number().int().min(1).max(10).default(2).describe('Riders only'),
    prep_minutes: z.number().int().min(1).max(180).default(15).describe('Restaurants only'),
    menu: z.array(z.object({ name: z.string().trim().min(1).max(100), price })).max(100).default([])
      .describe('Restaurants only'),
  })
  .refine((body) => body.role !== 'restaurant' || body.location, {
    message: 'A restaurant needs a location',
    path: ['location'],
  });

export async function identityRoutes(instance: FastifyInstance): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();

  app.post('/api/auth/register', {
    onRequest: rateLimit('auth', 60),
    schema: {
      tags: ['Identity'],
      summary: 'Create a customer, restaurant or rider account',
      body: registerBody,
      response: { 201: session, ...errors(400, 409, 429) },
    },
  }, async (request, reply) => reply.code(201).send(await register(request.body)));

  app.post('/api/auth/login', {
    onRequest: rateLimit('auth', 60),
    schema: {
      tags: ['Identity'],
      summary: 'Sign in and get a token',
      body: z.object({ email: z.email(), password: z.string().min(1).max(200) }),
      response: { 200: session, ...errors(400, 401, 429) },
    },
  }, async (request) => login(request.body.email, request.body.password));

  app.get('/api/restaurants/:id/menu', {
    schema: {
      tags: ['Identity'],
      summary: 'A restaurant\'s menu',
      params: z.object({ id: z.uuid() }),
      response: {
        200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string(), price: z.number() })) }),
        ...errors(400, 404),
      },
    },
  }, async (request) => {
    const restaurant = await pool.query('SELECT 1 FROM restaurants WHERE id = $1', [request.params.id]);
    if (restaurant.rowCount === 0) throw notFound('Restaurant');
    const { rows } = await pool.query<{ id: string; name: string; price: number }>(
      'SELECT id, name, price FROM menu_items WHERE restaurant_id = $1 ORDER BY name',
      [request.params.id],
    );
    return { items: rows };
  });

  // The route does not exist at all unless the flag is on.
  if (config.evalMode) {
    const actor = z.object({ id: z.uuid(), token: z.string() });
    app.post('/api/eval/actors', {
      schema: {
        tags: ['Test hooks'],
        summary: 'Create riders, restaurants and customers with tokens (EVAL_MODE only)',
        body: z.object({
          riders: count,
          restaurants: count,
          customers: count,
          near: pointSchema.optional(),
          rider_capacity: z.number().int().min(1).max(10).default(2),
          restaurant_locations: z.array(pointSchema).max(50).optional()
            .describe('Optional exact places, used by the demo site. Otherwise random, near the point.'),
        }),
        response: {
          200: z.object({
            riders: z.array(actor.extend({ capacity: z.number() })),
            restaurants: z.array(actor),
            customers: z.array(actor),
          }),
          ...errors(400),
        },
      },
    }, async (request) => createEvalActors(request.body));
  }
}
