import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../shared/config.js';
import { badRequest } from '../../shared/errors.js';
import { rateLimit } from '../../shared/rate-limit.js';
import { errors } from '../../shared/schemas.js';
import { processPayment } from './payments.js';
import { verifySignature } from './signature.js';

/** Shown in /docs only. The route checks the raw text itself, after the signature. */
export const webhookDocs = {
  headers: z.object({ 'x-signature': z.string().describe('t=<unix seconds>,v1=<hex HMAC-SHA256>') }),
  get body() { return eventSchema; },
};

const eventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1),
  data: z.object({ order_id: z.uuid(), amount: z.number().positive() }),
});

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // The signature covers the exact bytes sent. Inside this plugin the body stays a string:
  // parsing it and turning it back into JSON could change spacing and break the signature.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post('/api/payments/webhook', {
    onRequest: rateLimit('webhook', 6000),
    schema: {
      tags: ['Payments'],
      summary: 'Signed events from the payment provider',
      description:
        'Header X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
        'Body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}. ' +
        'A repeated event id returns 200 with duplicate: true and changes nothing.',
      response: {
        200: z.object({ received: z.literal(true), duplicate: z.boolean() }),
        ...errors(400, 401, 404, 422),
      },
    },
  }, async (request) => {
    const rawBody = typeof request.body === 'string' ? request.body : '';
    const header = request.headers['x-signature'];
    verifySignature(Array.isArray(header) ? header[0] : header, rawBody, config.WEBHOOK_SECRET);

    // Only parse once the sender is proven.
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw badRequest('The body is not valid JSON');
    }
    const event = eventSchema.safeParse(json);
    if (!event.success) {
      throw badRequest('The event is not in the expected shape', {
        issues: event.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      });
    }
    if (event.data.type !== 'payment.succeeded') return { received: true as const, duplicate: false };
    return { received: true as const, ...(await processPayment(event.data)) };
  });
}
