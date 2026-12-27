import { buildApp } from './app.js';
import { startDispatchWorker } from './services/dispatch/worker.js';
import { dispatchQueue } from './services/dispatch/queue.js';
import { seedAdmin, seedDemoAccounts } from './services/identity/service.js';
import { startOfflineSweeper } from './services/location/sweeper.js';
import { config } from './shared/config.js';
import { migrate, pool } from './shared/db.js';
import { redis, subscriber } from './shared/redis.js';

await migrate();
if (config.services.includes('identity')) {
  await seedAdmin();
  if (config.evalMode) await seedDemoAccounts();
}

const app = await buildApp();
const stopWorker = config.services.includes('dispatch') ? startDispatchWorker() : async () => {};
const stopSweeper = config.services.includes('location') ? startOfflineSweeper() : () => {};

await app.listen({ port: config.PORT, host: '0.0.0.0' });
console.log(`Tomato Live is on port ${config.PORT} running: ${config.services.join(', ')}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  stopSweeper();
  await app.close(); // finish open requests first
  await stopWorker();
  await dispatchQueue.close();
  await pool.end();
  redis.disconnect();
  subscriber.disconnect();
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void shutdown().then(() => process.exit(0)));
}
