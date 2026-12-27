import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/**
 * Serves the demo site in /web. It is plain files: the server only sends bytes, already
 * compressed by the build. All drawing and simulating happens in the visitor's browser.
 */
export async function siteRoutes(app: FastifyInstance): Promise<void> {
  await app.register(fastifyStatic, {
    root: path.resolve('web'),
    preCompressed: true,
    cacheControl: false,
    setHeaders(reply, file) {
      // The version is in these file names, so browsers may keep them for a year.
      const permanent = /[\\/](vendor|fonts)[\\/]/.test(file);
      reply.header('Cache-Control', permanent ? 'public, max-age=31536000, immutable' : 'no-cache');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      if (/\.html(\.br|\.gz)?$/.test(file)) {
        reply.header('Content-Security-Policy',
          "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'");
      }
    },
  });
}
