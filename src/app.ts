import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler,
} from 'fastify-type-provider-zod';
import { config, type ServiceName } from './shared/config.js';
import { pool } from './shared/db.js';
import { AppError } from './shared/errors.js';
import { redis } from './shared/redis.js';
import { siteRoutes } from './site.js';
import { dispatchRoutes } from './services/dispatch/routes.js';
import { identityRoutes } from './services/identity/routes.js';
import { locationRoutes } from './services/location/routes.js';
import { orderRoutes } from './services/order/routes.js';
import { paymentRoutes, webhookDocs } from './services/payment/routes.js';
import { supportRoutes } from './services/support/routes.js';
import { trackingRoutes } from './services/tracking/routes.js';

const ROUTES: Record<ServiceName, FastifyPluginAsync> = {
  identity: identityRoutes,
  order: orderRoutes,
  payment: paymentRoutes,
  location: locationRoutes,
  dispatch: dispatchRoutes,
  tracking: trackingRoutes,
  support: supportRoutes,
};

export async function buildApp(services: ServiceName[] = config.services): Promise<FastifyInstance> {
  const app = Fastify({
    // Only warnings and errors: a log line per ping would cost more CPU than the ping.
    logger: config.NODE_ENV === 'test' ? false : { level: 'warn' },
    trustProxy: true,
    // A base URL pasted with a slash at the end gives "//api/orders". Accept it.
    routerOptions: { ignoreDuplicateSlashes: true, ignoreTrailingSlash: true },
    bodyLimit: 100_000,
    genReqId: () => crypto.randomUUID(),
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('user', null);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id);
    reply.header('Access-Control-Allow-Origin', '*'); // tokens travel in headers, not cookies
    if (request.method === 'OPTIONS') {
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      return reply.code(204).send();
    }
  });
  app.options('*', { schema: { hide: true } }, async (_request, reply) => reply.code(204).send());

  handleErrors(app);
  await addDocs(app);

  app.get('/api', { schema: { hide: true } }, async () => ({
    name: 'Tomato Live', docs: '/docs', health: '/health', services,
  }));
  // The uptime monitor calls /health, so it stays cheap. /health/ready checks the databases.
  app.get('/health', { schema: { tags: ['Health'], summary: 'Is the process up?' } }, async () => ({ status: 'ok' }));
  app.get('/health/ready', { schema: { tags: ['Health'], summary: 'Can it reach Postgres and Redis?' } },
    async (_request, reply) => {
      const works = (check: Promise<unknown>) => check.then(() => true, () => false);
      const [postgres, redisUp] = await Promise.all([works(pool.query('SELECT 1')), works(redis.ping())]);
      return reply.code(postgres && redisUp ? 200 : 503).send({ postgres, redis: redisUp });
    });

  for (const service of services) await app.register(ROUTES[service]);
  if (services.includes('identity')) await app.register(siteRoutes); // the demo site, at /
  return app;
}

/** Turns every failure into {"error": {"code", "message", "details", "request_id"}}. */
function handleErrors(app: FastifyInstance): void {
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const respond = (status: number, code: string, message: string, details: Record<string, unknown> = {}) =>
      reply.code(status).type('application/json')
        .serializer((body: unknown) => JSON.stringify(body))
        .send({ error: { code, message, details, request_id: request.id } });

    if (error instanceof AppError) return respond(error.status, error.code, error.message, error.details);
    if (hasZodFastifySchemaValidationErrors(error)) {
      const issues = error.validation.map((issue) => ({
        field: issue.instancePath.replace(/^\//, '').replaceAll('/', '.') || '(root)',
        message: issue.message,
      }));
      return respond(400, 'VALIDATION_ERROR', 'The request is not valid', { issues });
    }
    // Fastify's own client errors: broken JSON, wrong content type, body too large.
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      return respond(error.statusCode, 'BAD_REQUEST', error.message);
    }
    request.log.error(error);
    return respond(500, 'INTERNAL_ERROR', 'Something went wrong on our side'); // no internals leak out
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({
      error: {
        code: 'NOT_FOUND', message: `No route for ${request.method} ${request.url.split('?')[0]}`,
        details: {}, request_id: request.id,
      },
    }),
  );
}

async function addDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', version: '1.0.0', description: 'Order dispatch and live tracking' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: (route) => jsonSchemaTransform(
      route.url === '/api/payments/webhook'
        ? { ...route, schema: { ...route.schema, headers: webhookDocs.headers, body: webhookDocs.body } }
        : route,
    ),
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}
