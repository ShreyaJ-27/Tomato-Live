import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { config } from './config.js';
import { forbidden, unauthorized } from './errors.js';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export interface User {
  id: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}

const secret = new TextEncoder().encode(config.JWT_SECRET);

export function signToken(user: User): Promise<string> {
  return new SignJWT({ role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(secret);
}

// Riders send the same token every few seconds. Remembering checked tokens until they
// expire skips repeating the signature maths, a real saving on a small server.
const checked = new Map<string, { user: User; expiresAt: number }>();
const MAX_REMEMBERED = 5000;

async function verifyToken(token: string): Promise<User> {
  const known = checked.get(token);
  if (known && known.expiresAt > Date.now()) return known.user;
  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ['HS256'], requiredClaims: ['sub', 'exp'],
    });
    const user = { id: payload.sub as string, role: payload.role as Role };
    if (checked.size >= MAX_REMEMBERED) checked.clear();
    checked.set(token, { user, expiresAt: payload.exp! * 1000 });
    return user;
  } catch {
    checked.delete(token);
    throw unauthorized('The token is invalid or has expired');
  }
}

/**
 * Route guard: `onRequest: requireRole('rider')`. No roles means any signed-in user.
 * It runs before body validation, so an anonymous caller gets 401 and not a 400.
 */
export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw unauthorized();
    request.user = await verifyToken(token);
    if (roles.length > 0 && !roles.includes(request.user.role)) {
      throw forbidden(`This needs one of these roles: ${roles.join(', ')}`);
    }
  };
}

/** Browsers cannot set headers on an EventSource, so the SSE route also accepts ?token=. */
export async function tokenFromQuery(request: FastifyRequest): Promise<void> {
  const { token } = request.query as { token?: string };
  if (token && !request.headers.authorization) request.headers.authorization = `Bearer ${token}`;
}

/** The signed-in user. Only call it on routes guarded by requireRole. */
export function currentUser(request: FastifyRequest): User {
  if (!request.user) throw unauthorized();
  return request.user;
}

/** Riders may only act as themselves. */
export function assertSelf(user: User, id: string): void {
  if (user.id !== id) throw forbidden('You can only do this for your own account');
}
