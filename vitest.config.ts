import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    fileParallelism: false, // the integration tests share one database
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
      JWT_SECRET: 'test-secret-test-secret',
      WEBHOOK_SECRET: 'whsec_test',
      ADMIN_EMAIL: 'admin@test.dev',
      ADMIN_PASSWORD: 'admin-password',
      EVAL_MODE: 'true',
      GROQ_API_KEY: '',
      OFFER_TTL_SECONDS: '2', // 30 in production; short here so timeouts can be tested
      RIDER_OFFLINE_SECONDS: '4', // 60 in production
      SERVICES: 'all',
    },
  },
});
