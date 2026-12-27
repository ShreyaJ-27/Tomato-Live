// The live demo. The backend decides everything that matters: who gets an offer, which status
// is legal, what the ETA is. This file only plays the people: customers who order, a payment
// provider, kitchens, and riders whose phones send positions.
import { call, newArea, sendPayment, sleep } from './api.js';
import { gap, HOMES, KITCHENS, LENGTH, pointAt, toCity, toMap } from './road.js';

const RIDERS = 8;
const START = [0.02, 0.13, 0.24, 0.36, 0.47, 0.58, 0.71, 0.86];
export const RIDER_COLOURS = ['tomato', 'pink', 'white'];
const IDLE_MS = 8 * 60_000;

export const world = {
  state: 'starting', // starting, ready, paused, offline, eval-off
  near: null,
  riders: START.map((t, i) => ({
    i, t, wander: (i % 2 ? 1 : -1) * (0.3 + (i % 3) * 0.1), dir: i % 2 ? 1 : -1, moving: true,
    id: null, token: null, stops: [], carrying: 0, pinged: 0, busy: false,
  })),
  kitchens: [], customers: [], menu: [],
  orders: [], // newest first
  focus: null, // the order the ticket and the customer screen follow
  offer: null, // the focus order's open offer
  rush: null,
};

const watchers = new Set();
export const watch = (fn) => { watchers.add(fn); fn(); };
export const changed = () => { for (const fn of watchers) fn(); };

// ------------------------------------------------------------------ starting

export async function start() {
  world.state = 'starting';
  changed();
  for (let attempt = 0; ; attempt += 1) {
    try {
      const area = await newArea({
        riders: RIDERS, restaurants: KITCHENS.length, customers: HOMES.length,
        places: (near) => KITCHENS.map((k) => toMap(near, k)),
      });
      world.near = area.near;
      world.kitchens = area.restaurants;
      world.customers = area.customers;
      world.riders.forEach((rider, i) => Object.assign(rider, area.riders[i], { stops: [], carrying: 0, pinged: 0 }));
      const menu = await call('GET', `/api/restaurants/${area.restaurants[0].id}/menu`);
      world.menu = menu.body.items ?? [];
      await Promise.all(world.riders.map(ping));
      world.state = 'ready';
      changed();
      return;
    } catch (error) {
      world.state = error.message === 'eval-off' ? 'eval-off' : 'offline';
      changed();
      if (world.state === 'eval-off') return;
      await sleep(Math.min(15_000, 2000 * (attempt + 1))); // a sleeping free server needs about a minute
    }
  }
}

// ------------------------------------------------------------------ orders

/** `auto` orders play themselves. The rest wait for someone to press each button. */
export async function placeOrder({ kitchen, home, items, auto = false, focus = true }) {
  const customer = world.customers[home];
  const { status, body } = await call('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: { restaurant_id: world.kitchens[kitchen].id, items, drop: toMap(world.near, HOMES[home]) },
  });
  if (status !== 201) return null;
  const order = {
    id: body.id, total: body.total, status: body.status, items: body.items,
    kitchen, home, customer, auto, rider: null, accepts: new Set(), since: Date.now(), view: null, reached: null,
  };
  world.orders.unshift(order);
  if (world.orders.length > 40) world.orders.pop();
  if (focus) follow(order);
  changed();
  if (auto) void playKitchen(order);
  return order;
}

export async function pay(order) {
  const { status } = await sendPayment(order);
  if (status === 200) await refresh(order);
  return status === 200;
}

export async function setStatus(order, actor, status) {
  const result = await call('POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });
  if (result.status === 200) apply(order, result.body);
  else await refresh(order);
  return result;
}

export async function refresh(order) {
  const { status, body } = await call('GET', `/api/orders/${order.id}`, { token: order.customer.token });
  if (status === 200) apply(order, body);
}

function apply(order, body) {
  if (order.status !== body.status) order.since = Date.now();
  order.status = body.status;
  order.payment = body.payment_status;
  if (body.rider_id) order.rider = world.riders.find((r) => r.id === body.rider_id) ?? null;
  if (body.status === 'CANCELLED' || body.status === 'DELIVERED') dropFromRider(order);
  changed();
}

const kitchenOf = (order) => world.kitchens[order.kitchen];
export const markReady = (order) => setStatus(order, kitchenOf(order), 'READY');
export const cancelBy = (order, who) => setStatus(order, who === 'kitchen' ? kitchenOf(order) : order.customer, 'CANCELLED');

async function playKitchen(order) {
  await sleep(900);
  if (!(await pay(order))) return;
  await sleep(1500);
  if (order.status === 'ACCEPTED') await markReady(order);
}

/** Hands a half-finished manual order to the autopilot. */
export function finishForMe(order) {
  order.auto = true;
  if (order.status === 'PLACED') void playKitchen(order);
  else if (order.status === 'ACCEPTED') void markReady(order);
  changed();
}

// ------------------------------------------------------------------ live tracking

let stream;
/** Follows one order over the real SSE stream. The ticket shows only what arrives here. */
export function follow(order) {
  stream?.close();
  world.focus = order;
  world.offer = null;
  const source = new EventSource(`/api/orders/${order.id}/track?token=${order.customer.token}`);
  stream = source;
  source.onmessage = (message) => {
    const view = JSON.parse(message.data);
    order.view = view;
    order.events = (order.events ?? 0) + 1;
    if (view.rider?.lat != null) order.seenAt = toCity(world.near, view.rider);
    if (view.rider) order.rider = world.riders.find((r) => r.id === view.rider.id) ?? order.rider;
    if (order.status !== view.status) { order.status = view.status; order.since = Date.now(); }
    if (view.status === 'DELIVERED' || view.status === 'CANCELLED') {
      source.close(); // or the browser would keep reconnecting to a finished order
      dropFromRider(order);
    }
    changed();
  };
}

// ------------------------------------------------------------------ riders

function ping(rider) {
  rider.pinged = Date.now();
  return call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: toMap(world.near, pointAt(rider.t)) });
}

let polling = false;
/** Asks for offers only while some order is waiting for a rider. */
async function pollOffers() {
  if (polling || world.state !== 'ready') return;
  if (!world.orders.some((o) => o.status === 'READY' && !o.rider)) return;
  polling = true;
  await Promise.all(world.riders.map(async (rider) => {
    const { body } = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const offer of body.offers ?? []) {
      const order = world.orders.find((o) => o.id === offer.order_id);
      if (!order || order.answering === offer.offer_id) continue;
      if (order.offerId !== offer.offer_id) {
        order.offerId = offer.offer_id;
        order.offeredAt = Date.now();
      }
      if (order === world.focus) {
        world.offer = { rider, id: offer.offer_id, expires: Date.parse(offer.expires_at), metres: offer.distance_m, batched: offer.batched };
      }
      if (order.auto && Date.now() - order.offeredAt > 700) void accept(order, rider, offer.offer_id);
    }
  }));
  if (world.offer && world.offer.expires < Date.now()) world.offer = null;
  polling = false;
  changed();
}

export async function accept(order, rider, offerId) {
  order.answering = offerId;
  const { status } = await call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, { token: rider.token });
  order.answering = null;
  if (world.offer?.id === offerId) world.offer = null;
  if (status === 200) {
    order.rider = rider;
    order.accepts.add(rider.id);
    if (!rider.stops.some((s) => s.order === order)) {
      rider.stops.push({ order, to: 'kitchen' }, { order, to: 'home' });
      rider.carrying += 1;
    }
  }
  changed();
  return status;
}

export async function decline(rider, offerId) {
  if (world.offer?.id === offerId) world.offer = null;
  await call('POST', `/api/riders/${rider.id}/offers/${offerId}/decline`, { token: rider.token });
  changed();
}

function dropFromRider(order) {
  for (const rider of world.riders) {
    const before = rider.stops.length;
    rider.stops = rider.stops.filter((s) => s.order !== order);
    if (rider.stops.length !== before && rider.carrying > 0) rider.carrying -= 1;
  }
}

/** Collect everything first, then deliver: that is what makes two orders one route. */
export const nextStop = (rider) => rider.stops.find((s) => s.to === 'kitchen') ?? rider.stops[0];
export const stopT = (stop) => (stop.to === 'kitchen' ? KITCHENS[stop.order.kitchen].t : HOMES[stop.order.home].t);

/** The rider at the door presses "Picked up" or "Delivered". */
export async function completeStop(rider) {
  const stop = nextStop(rider);
  if (!stop || rider.busy || Date.now() < (rider.retryAt ?? 0)) return;
  rider.busy = true;
  await ping(rider);
  const result = await setStatus(stop.order, rider, stop.to === 'kitchen' ? 'PICKED_UP' : 'DELIVERED');
  if (result.status !== 200) rider.retryAt = Date.now() + 2500; // do not hammer a server in trouble
  if (stop.to === 'kitchen' && result.status === 200) rider.stops = rider.stops.filter((s) => s !== stop);
  rider.busy = false;
  changed();
}

// ------------------------------------------------------------------ lunch rush

export async function rush(count = 10) {
  if (world.rush?.running || world.state !== 'ready') return;
  world.rush = { count, running: true, orders: [], started: Date.now() };
  changed();
  for (let i = 0; i < count; i += 1) {
    const item = world.menu[i % world.menu.length];
    const order = await placeOrder({
      kitchen: i % 3, home: (i + 1) % 3, items: [{ name: item.name, quantity: 1 }], auto: true, focus: i === 0,
    });
    if (order) world.rush.orders.push(order);
    changed();
    await sleep(450);
  }
  world.rush.running = false;
  changed();
}

// ------------------------------------------------------------------ the clock

let lastAction = Date.now();
const awake = () => {
  lastAction = Date.now();
  if (world.state === 'paused') { world.state = 'ready'; changed(); }
};
for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, awake, { passive: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) awake(); });

let lastPoll = 0;
/** Called on every frame. Slow screens get several small steps, so scooters keep their speed. */
export function tick(seconds) {
  for (let left = Math.min(seconds, 1); left > 0; left -= 0.04) step(Math.min(left, 0.04));
}

function step(dt) {
  if (world.state !== 'ready') return;
  const now = Date.now();
  if (now - lastAction > IDLE_MS && !world.orders.some((o) => o.auto && !['DELIVERED', 'CANCELLED'].includes(o.status))) {
    world.state = 'paused'; // a forgotten tab must not keep a free server busy
    changed();
    return;
  }
  for (const rider of world.riders) {
    const stop = nextStop(rider);
    let speed = rider.wander;
    rider.arrived = false;
    if (stop) {
      const d = gap(rider.t, stopT(stop));
      if (Math.abs(d) < 0.003) {
        speed = 0;
        rider.arrived = true;
        if (stop.order.auto && !rider.busy) void completeStop(rider);
      } else {
        speed = Math.sign(d) * Math.min(3.2, Math.abs(d) * LENGTH * 3 + 0.25);
      }
    } else if (world.offer?.rider === rider) {
      speed = 0; // stops to read the offer
    }
    if (speed) rider.dir = Math.sign(speed);
    rider.moving = speed !== 0;
    rider.t = (rider.t + (speed * dt) / LENGTH + 1) % 1;

    // The brief says every 5 seconds. A rider on a job reports faster, for smoother tracking.
    const every = rider.stops.some((s) => s.order === world.focus) ? 1200 : rider.stops.length ? 2500 : 5000;
    if (now - rider.pinged > every && !rider.busy) void ping(rider);
  }
  if (now - lastPoll > 900) {
    lastPoll = now;
    void pollOffers();
  }
}
