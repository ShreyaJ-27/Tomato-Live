/** Checks the settings in .env by using each one. Run it before starting: npm run check */
import { templateAnswer, isGrounded } from '../src/services/support/answer.js';
import { DELAY_REASONS } from '../src/services/support/delay.js';
import type { Facts } from '../src/services/support/facts.js';
import { askModel } from '../src/services/support/llm.js';
import { config } from '../src/shared/config.js';
import { pool, transaction } from '../src/shared/db.js';
import { redis, subscriber } from '../src/shared/redis.js';

let failed = false;
async function check(name: string, work: () => Promise<string>): Promise<void> {
  try {
    console.log(`OK    ${name}: ${await work()}`);
  } catch (error) {
    failed = true;
    console.log(`FAIL  ${name}: ${(error as Error).message || (error as { code?: string }).code}`);
  }
}

await check('Postgres', async () => {
  await pool.query('SELECT 1');
  const started = performance.now();
  for (let i = 0; i < 5; i += 1) await pool.query('SELECT 1');
  const ms = Math.round((performance.now() - started) / 5);
  const { host = '' } = new URL(config.DATABASE_URL);
  const region = /aws-\d+-([a-z0-9-]+)\.pooler/.exec(host)?.[1];
  const advice = region && region !== 'ap-southeast-1'
    ? `. WARNING: it is in ${region}, but Render will run in Singapore (ap-southeast-1)` : '';
  return `connected, ${ms} ms per query from here${advice}`;
});
await check('Postgres transactions', async () => {
  const [one, two] = await transaction((tx) => Promise.all([
    tx.query<{ n: number }>('SELECT 1 AS n'), tx.query<{ n: number }>('SELECT 2 AS n'),
  ]));
  if (one.rows[0]?.n !== 1 || two.rows[0]?.n !== 2) throw new Error('Answers came back wrong. Set DB_PIPELINE=false');
  return 'queries sent together come back in order';
});
await check('Redis', async () => {
  if ((await redis.ping()) !== 'PONG') throw new Error('no answer');
  const version = /redis_version:(\S+)/.exec(await redis.info('server'))?.[1] ?? 'unknown';
  if (Number(version.split('.')[0]) < 7 && !version.startsWith('6.2')) throw new Error(`version ${version} is too old, use 6.2 or newer`);
  return `connected, version ${version}`;
});
await check('Groq', async () => {
  if (!config.GROQ_API_KEY) return 'no key, so support will answer from templates';
  const facts = {
    order_id: '00000000-0000-4000-8000-000000000000', status: 'READY', total: 249, refund_due: false,
    rider_assigned: true, rider_online: true, eta_minutes: 14, timeline: [],
    delay: { reason: 'RESTAURANT_SLOW', explanation: DELAY_REASONS.RESTAURANT_SLOW, minutes_late: 6 },
  } as Facts;
  const reply = await askModel('Where is my order and why is it late?', facts);
  if (!reply) throw new Error('no usable answer (see the message above). Support will use templates');
  const grounded = isGrounded(reply, facts);
  return `${config.GROQ_MODEL} called ${reply.toolsUsed.join(', ')}; ` +
    (grounded ? `answer passed the check: "${reply.answer}"` : `answer failed the check, so users would see: "${templateAnswer(facts)}"`);
});

await pool.end();
redis.disconnect();
subscriber.disconnect();
console.log(failed ? '\nFix the FAIL lines above.' : '\nAll good.');
process.exit(failed ? 1 : 0);
