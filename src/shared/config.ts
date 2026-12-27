import { z } from 'zod';

export const SERVICE_NAMES = [
  'identity', 'order', 'payment', 'location', 'dispatch', 'tracking', 'support',
] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(3000),
  // "all", or a comma-separated list such as "order,payment".
  SERVICES: z.string().default('all'),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  DB_POOL_SIZE: z.coerce.number().int().min(1).default(12),
  DB_PIPELINE: z.enum(['true', 'false']).default('true'),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET needs at least 16 characters'),
  WEBHOOK_SECRET: z.string().min(1),
  ADMIN_EMAIL: z.string().default(''),
  ADMIN_PASSWORD: z.string().default(''),
  EVAL_MODE: z.enum(['true', 'false']).default('false'),

  // AI support still answers without a key; it uses templates.
  GROQ_API_KEY: z.string().default(''),
  GROQ_MODEL: z.string().default('openai/gpt-oss-20b'),

  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().positive().default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_GIVE_UP_MINUTES: z.coerce.number().positive().default(30),
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).default('true'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment settings:');
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const env = parsed.data;

function parseServices(value: string): ServiceName[] {
  if (value.trim() === 'all') return [...SERVICE_NAMES];
  const names = value.split(',').map((name) => name.trim());
  const unknown = names.filter((name) => !SERVICE_NAMES.includes(name as ServiceName));
  if (unknown.length > 0) throw new Error(`Unknown service in SERVICES: ${unknown.join(', ')}`);
  return names as ServiceName[];
}

export const config = {
  ...env,
  services: parseServices(env.SERVICES),
  evalMode: env.EVAL_MODE === 'true',
  rateLimitEnabled: env.RATE_LIMIT_ENABLED === 'true',
};
