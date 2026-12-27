import { log, stats, watchCalls } from './api.js';
import { startBehind } from './behind.js';
import { startConsole } from './console.js';
import { createFlatMap } from './flatmap.js';
import { startLab } from './lab.js';
import { startSeats } from './seats.js';
import { changed, placeOrder, rush, start, tick, watch, world } from './world.js';

const $ = (id) => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ------------------------------------------------------------------ the city, in 3D or flat

const canvas = $('scene');
let draw = () => {};
let seen = true;

function useFlatMap() {
  canvas.hidden = true;
  $('flat').removeAttribute('hidden');
  draw = createFlatMap($('flat'));
}
const options = new URLSearchParams(location.search); // ?flat and ?3d force a map, for testing
async function chooseMap() {
  if (options.has('flat')) return useFlatMap();
  try {
    const { createCity } = await import('./city.js');
    draw = createCity(canvas, calm, options.has('3d') ? () => {} : useFlatMap);
    canvas.addEventListener('webglcontextlost', (event) => { event.preventDefault(); useFlatMap(); });
  } catch (error) {
    console.info('3D is not available, using the flat map.', error.message);
    useFlatMap();
  }
}
new IntersectionObserver(([entry]) => { seen = entry.isIntersecting; }).observe($('city'));

let last = performance.now();
let mini = () => {};
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.max(0, (now - last) / 1000);
  last = now;
  tick(dt);
  if (seen) draw(Math.min(dt, 0.5), now / 1000);
  mini();
}

// ------------------------------------------------------------------ the ticket

const LABEL = { PLACED: 'Placed', ACCEPTED: 'Cooking', READY: 'Ready', PICKED_UP: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
const STEP = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4, CANCELLED: -1 };

function sentence(order) {
  switch (order.status) {
    case 'PLACED': return 'Waiting for the payment. The kitchen cannot start before it.';
    case 'ACCEPTED': return 'Paid. The kitchen is cooking.';
    case 'READY':
      if (order.rider) return 'A rider accepted and is on the way to the kitchen.';
      return world.offer ? 'Offered to the nearest free rider. They have 30 seconds.' : 'Food is ready. Looking for the nearest free rider.';
    case 'PICKED_UP': return 'Picked up. The ETA falls as the rider moves.';
    case 'DELIVERED': return 'Delivered. The rider is free for the next order.';
    default: return 'Cancelled. Any payment is marked for refund.';
  }
}

function showTicket() {
  const order = world.focus;
  let [eta, status, text, fine, step] = ['Open', 'Riders online', 'Eight riders are sending positions. Cook an order to see who gets it.', '', -1];
  if (world.state === 'starting') [eta, status, text] = ['Hello', '', 'Setting the table. A free server that was asleep needs up to a minute.'];
  if (world.state === 'offline') [eta, status, text] = ['One sec', '', 'The server is not answering yet. Trying again by itself.'];
  if (world.state === 'eval-off') [eta, status, text] = ['Closed', '', 'Test users are switched off on this server (EVAL_MODE), so the demo cannot run.'];
  if (world.state === 'paused') [eta, status, text] = ['Paused', '', 'Nobody touched the page for a while, so it stopped calling the server. Click anywhere to go on.'];
  const { rush: run } = world;
  if (world.state === 'ready' && run) {
    const done = run.orders.filter((o) => o.status === 'DELIVERED').length;
    const twice = run.orders.filter((o) => o.accepts.size > 1).length;
    const over = done === run.count && !run.running;
    [eta, status] = [`${done} of ${run.count}`, over ? 'All delivered' : 'Lunch rush'];
    text = over ? 'Every order arrived.' : 'Ten orders, eight riders with room for two each.';
    fine = `Orders given to two riders: ${twice}`;
    step = Math.floor((done / run.count) * 5) - 1;
  } else if (world.state === 'ready' && order) {
    const minutes = order.view?.eta_minutes;
    eta = order.status === 'DELIVERED' ? 'Here' : order.status === 'CANCELLED' ? 'Stopped' : minutes == null ? '…' : `${minutes} min`;
    status = LABEL[order.status];
    text = sentence(order);
    step = STEP[order.status];
    fine = order.events ? `${order.events} live update${order.events === 1 ? '' : 's'} from the server` : '';
  }
  const set = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
  set('t-eta', eta);
  set('t-status', status);
  set('t-text', text);
  set('t-fine', fine);
  [...$('t-steps').children].forEach((bar, i) => bar.classList.toggle('on', i <= step));
  const ready = world.state === 'ready' || world.state === 'paused';
  $('cook').disabled = !ready;
  $('rush').disabled = !ready || !!world.rush?.running;
}

let turn = 0;
$('cook').addEventListener('click', async () => {
  $('cook').disabled = true;
  world.rush = null;
  const item = world.menu[turn % world.menu.length];
  await placeOrder({ kitchen: turn % 3, home: turn % 3, items: [{ name: item.name, quantity: 1 }], auto: true });
  turn += 1;
  changed();
});
$('rush').addEventListener('click', () => void rush(10));

// ------------------------------------------------------------------ the list of calls

const tone = (status) => (status >= 200 && status < 300 ? 'good' : status >= 400 || status === 0 ? 'bad' : '');
export function callLine(entry) {
  const li = document.createElement('li');
  const code = document.createElement('b');
  code.className = `code ${entry.status === null ? '' : tone(entry.status)}`;
  code.textContent = entry.status === null ? '…' : entry.status || 'net';
  const what = document.createElement('span');
  what.textContent = `${entry.method} ${entry.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}${entry.code ? ` ${entry.code}` : ''}`;
  const time = document.createElement('span');
  time.textContent = entry.status === null ? '' : `${entry.ms} ms`;
  li.append(code, what, time);
  return li;
}
const panel = $('calls');
const listCalls = () => { if (!panel.hidden) $('calls-list').replaceChildren(...log.map(callLine)); };
const togglePanel = (open) => {
  panel.hidden = !open;
  $('calls-open').setAttribute('aria-expanded', String(open));
  listCalls();
  (open ? $('calls-close') : $('calls-open')).focus();
};
$('calls-open').addEventListener('click', () => togglePanel(panel.hidden));
$('calls-close').addEventListener('click', () => togglePanel(false));
addEventListener('keydown', (event) => { if (event.key === 'Escape' && !panel.hidden) togglePanel(false); });
watchCalls(() => {
  $('calls-count').textContent = stats.sent;
  listCalls();
});

// ------------------------------------------------------------------ go

await chooseMap();
startConsole($);
mini = startSeats($);
const runTest = startLab($, callLine);
startBehind($, calm);

const go = (id) => $(id).scrollIntoView();
const BRIEF = [
  ['M1', 'Accounts, roles, clear errors', 'Four roles with their own tokens. Wrong role 403, no token 401, one error shape.', 'Skip a step', () => { go('lab'); runTest('illegal'); }],
  ['M2', 'Order steps, no duplicate orders', 'Only legal moves work, and one key makes one order.', 'Send it 50 times', () => { go('lab'); runTest('repeat'); }],
  ['M3', 'Rider positions', 'Pings go to Redis only. Silent for 60 seconds means offline.', 'Watch the riders', () => go('city')],
  ['M4', 'Nearest rider, 30 seconds to answer', 'Offers move on after 30 seconds. No order gets two riders and no rider gets too many.', 'Crowd one rider', () => { go('lab'); runTest('crowd'); }],
  ['M5', 'Live tracking with an ETA', 'Status, position and ETA arrive over one open stream.', 'Follow an order', () => { go('city'); $('cook').click(); }],
  ['M6', 'Signed payments', 'Forged, changed, old and repeated events never move an order twice.', 'Forge a payment', () => { go('lab'); runTest('forge'); }],
  ['M7', 'AI support and delay reasons', 'Answers come from the order itself and are checked before you see them.', 'Make it lie', () => { go('lab'); runTest('lie'); }],
  ['Good', 'Race tests and a simulator', 'Automated race tests, and a script with 200 orders and 100 moving riders.', 'Start a small rush', () => { go('city'); $('rush').click(); }],
  ['Bonus', 'Batching, surge, rate limits', 'Two orders on one route, a wider search when it is busy, and limits per user.', 'Hit the limit', () => { go('lab'); runTest('limit'); }],
];
for (const [id, title, text, label, action] of BRIEF) {
  const row = document.createElement('div');
  row.className = 'row';
  row.innerHTML = `<b>${id}</b><strong>${title}</strong><span>${text}</span>`;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', action);
  row.append(button);
  $('rows').append(row);
}

watch(showTicket);
requestAnimationFrame(frame);
void start();
