// The four live screens. Each is redrawn from `world` whenever something changes.
import { adminToken, call } from './api.js';
import { createFlatMap } from './flatmap.js';
import { HOMES, KITCHENS } from './road.js';
import {
  accept, cancelBy, changed, completeStop, decline, finishForMe, markReady, nextStop, pay, placeOrder, watch, world,
} from './world.js';

const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const button = (act, label, kind = 'act', extra = '') => `<button type="button" class="${kind}" data-act="${act}" ${extra}>${label}</button>`;
const nameItems = (order) => order.items.map((i) => esc(i.name) + (i.quantity > 1 ? ` × ${i.quantity}` : '')).join(', ');
const finished = (order) => ['DELIVERED', 'CANCELLED'].includes(order.status);

/**
 * Only touches the page when the HTML really changed, and keeps keyboard focus where it was.
 * `big` is the large number on top. It changes every second, so it is written on its own:
 * redrawing the whole card would replace a button while someone is pressing it.
 */
function render(box, html, big) {
  if (box.dataset.html !== html) redraw(box, html);
  const number = box.querySelector('.big');
  if (number && number.textContent !== big) number.textContent = big;
}
function redraw(box, html) {
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.act : null;
  box.innerHTML = html;
  box.dataset.html = html;
  if (focused) (box.querySelector(`[data-act="${focused}"]`) ?? box.querySelector('button'))?.focus({ preventScroll: true });
}

export function startSeats($) {
  const cart = { kitchen: 0, counts: {} };
  const drawMini = createFlatMap($('mini'), { onlyFocus: true });
  let working = ''; // the button that is waiting for the server
  const lock = (act) => (working === act ? 'disabled' : '');

  // ---------------------------------------------------------------- customer
  function customer() {
    const order = world.focus;
    const ordering = !order || finished(order);
    $('mini').toggleAttribute('hidden', ordering || !order?.view?.rider);
    $('chat').hidden = !order;
    if (world.state !== 'ready' && !order) return render($('customer-main'), '<p>Opening the kitchens…</p>');

    if (order && !finished(order)) {
      const minutes = order.view?.eta_minutes;
      const wait = {
        PLACED: 'Pay to send it to the kitchen.',
        ACCEPTED: 'Paid. The kitchen is cooking.',
        READY: order.rider ? 'Your rider is heading to the kitchen.' : 'Ready. Finding the nearest rider.',
        PICKED_UP: 'Your rider has it.',
      }[order.status];
      let html = `<div class="big"></div><p>${wait}</p>
        <div class="card"><b>${nameItems(order)}</b>${rupees(order.total)} from ${KITCHENS[order.kitchen].name}</div>`;
      if (order.status === 'PLACED' && !order.auto) {
        html += button('pay', `Pay ${rupees(order.total)}`, 'act turn', lock('pay')) + button('cancel', 'Cancel order', 'quiet', lock('cancel'));
      } else if (!order.auto) {
        html += button('finish', 'Play the rest for me', 'quiet');
      }
      return render($('customer-main'), html, minutes == null ? '…' : `${minutes} min`);
    }

    const total = world.menu.reduce((sum, item) => sum + item.price * (cart.counts[item.id] ?? 0), 0);
    let html = order ? `<p>${order.status === 'DELIVERED' ? 'Delivered. Hungry again?' : 'Cancelled. Try something else?'}</p>` : '<p>Pick a kitchen and a meal.</p>';
    html += `<div class="pick">${KITCHENS.map((k, i) => button(`kitchen-${i}`, k.name, '', `aria-pressed="${cart.kitchen === i}"`)).join('')}</div>`;
    html += world.menu.map((item) => {
      const n = cart.counts[item.id] ?? 0;
      return `<div class="item"><span>${esc(item.name)}<br>${rupees(item.price)}</span><div class="count">
        <button type="button" data-act="less-${item.id}" aria-label="One less ${esc(item.name)}" ${n ? '' : 'disabled'}>−</button><output>${n}</output>
        <button type="button" data-act="more-${item.id}" aria-label="One more ${esc(item.name)}">+</button></div></div>`;
    }).join('');
    html += `<div class="push"></div>${button('order', total ? `Order for ${rupees(total)}` : 'Add a meal to order', 'act', total && working !== 'order' ? '' : 'disabled')}`;
    render($('customer-main'), html);
  }

  // ---------------------------------------------------------------- kitchen
  function kitchen() {
    const orders = world.orders.filter((o) => !finished(o)).slice(0, 4);
    if (!orders.length) return render($('kitchen-main'), '<p>No orders yet. New ones appear here the moment a customer places them.</p>');
    render($('kitchen-main'), orders.map((o) => {
      const text = {
        PLACED: 'Waiting for the payment',
        ACCEPTED: `Paid ${rupees(o.total)}. Cook it, then mark it ready`,
        READY: o.rider ? 'A rider is coming for it' : 'Looking for a rider',
        PICKED_UP: 'Collected',
      }[o.status];
      const act = o.status === 'ACCEPTED' && !o.auto
        ? button(`ready-${o.id}`, 'Mark ready', 'act turn', lock(`ready-${o.id}`)) + button(`refuse-${o.id}`, 'Cancel and refund', 'quiet', lock(`refuse-${o.id}`)) : '';
      return `<div class="card"><b>${nameItems(o)}</b>${KITCHENS[o.kitchen].name}. ${text}${act}</div>`;
    }).join(''));
  }

  // ---------------------------------------------------------------- rider
  function rider() {
    const box = $('rider-main');
    const { offer, focus } = world;
    if (offer) {
      const left = Math.max(0, Math.ceil((offer.expires - Date.now()) / 1000));
      const manual = focus && !focus.auto;
      return render(box, `<div class="big"></div><p>Rider ${offer.rider.i + 1} was nearest and has 30 seconds. After that the next rider gets it.</p>
        <div class="card"><b>${offer.metres} m away</b>${offer.batched ? 'On the same route as another order' : `${offer.rider.carrying} of 2 slots used`}</div>
        ${manual ? button('accept', 'Accept offer', 'act turn', lock('accept')) + button('decline', 'Decline', 'quiet', lock('decline')) : '<p>Accepting by itself.</p>'}`, `0:${String(left).padStart(2, '0')}`);
    }
    const current = focus && !finished(focus) ? focus.rider : null;
    const stop = current && nextStop(current);
    if (!stop) {
      const busy = world.riders.filter((r) => r.stops.length).length;
      const text = focus?.status === 'READY' && !focus.rider ? 'Finding the nearest free rider.' : 'An offer shows up here when a kitchen marks food ready.';
      return render(box, `<div class="big"></div><p>${text}</p><div class="card"><b>Every 5 seconds</b>each phone sends its position. Silent for 60 seconds means offline.</div>`, `${world.state === 'ready' ? 8 - busy : '–'} free`);
    }
    const pick = stop.to === 'kitchen';
    const place = pick ? KITCHENS[stop.order.kitchen].name : `the ${HOMES[stop.order.home].name.toLowerCase()}`;
    render(box, `<div class="big"></div><p>${current.arrived ? `At ${place}.` : `Riding to ${place}.`}</p>
      <div class="card"><b>${nameItems(stop.order)}</b>${current.carrying} of 2 slots used</div>
      ${stop.order.auto ? '<p>Riding by itself.</p>' : button('stop', pick ? 'Picked up' : 'Delivered', current.arrived ? 'act turn' : 'act', current.arrived && working !== 'stop' ? '' : 'disabled')}`, `Rider ${current.i + 1}`);
  }

  // ---------------------------------------------------------------- ops
  const REASON = {
    ON_TIME: 'On time', PAYMENT_PENDING: 'Not paid yet', RESTAURANT_SLOW: 'Kitchen slow', NO_RIDER_AVAILABLE: 'No rider free',
    OFFERS_TIMED_OUT: 'Riders not answering', RIDER_OFFLINE: 'Rider offline', RIDER_SLOW: 'Rider slow', CANCELLED: 'Cancelled',
  };
  let report = null;
  let opsVisible = false;
  let loading = false;
  async function loadOps() {
    if (!opsVisible || loading || world.state !== 'ready' || document.hidden) return;
    loading = true;
    const token = await adminToken();
    if (token) {
      const at = `lat=${world.near.lat}&lng=${world.near.lng}`;
      const [delays, surge] = await Promise.all([
        call('GET', '/api/ops/delays', { token }), call('GET', `/api/ops/surge?${at}`, { token }),
      ]);
      if (delays.status === 200 && surge.status === 200) report = { delays: delays.body, surge: surge.body };
    }
    loading = false;
    ops();
  }
  function ops() {
    if (!report) return render($('ops-main'), '<p>Signing in as the demo admin…</p>');
    const { delays, surge } = report;
    const reasons = Object.entries(delays.by_reason).sort((a, b) => b[1] - a[1]).slice(0, 5);
    render($('ops-main'), `<p>Last ${delays.checked} orders in 24 hours, from everyone testing.</p>
      ${reasons.map(([key, n]) => `<div class="reason ${key === 'ON_TIME' ? 'fine-one' : ''}"><span>${REASON[key] ?? esc(key)}</span><b>${n}</b><i style="width:${Math.max(4, (n / delays.checked) * 100)}%"></i></div>`).join('')}
      <div class="card push"><b>${surge.active ? 'Surge is on' : 'No surge near you'}</b>${surge.waiting_orders} waiting, ${surge.free_slots} free slots</div>
      ${button('ops', 'Refresh', 'act')}`);
  }
  new IntersectionObserver(([entry]) => {
    opsVisible = entry.isIntersecting;
    void loadOps();
  }).observe(document.querySelector('.phone.ops'));
  setInterval(() => void loadOps(), 15_000);

  // ---------------------------------------------------------------- pressing things
  const byId = (id) => world.orders.find((o) => o.id === id);
  const ACTIONS = {
    order: async () => {
      const items = world.menu.filter((i) => cart.counts[i.id]).map((i) => ({ name: i.name, quantity: cart.counts[i.id] }));
      world.rush = null;
      if (await placeOrder({ kitchen: cart.kitchen, home: cart.kitchen, items })) {
        cart.counts = {};
      }
    },
    pay: () => pay(world.focus),
    cancel: () => cancelBy(world.focus, 'customer'),
    finish: () => finishForMe(world.focus),
    accept: () => world.offer && accept(world.focus, world.offer.rider, world.offer.id),
    decline: () => world.offer && decline(world.offer.rider, world.offer.id),
    stop: () => completeStop(world.focus.rider),
    ops: () => loadOps(),
    ready: (id) => markReady(byId(id)),
    refuse: (id) => cancelBy(byId(id), 'kitchen'),
    kitchen: (i) => { cart.kitchen = Number(i); },
    more: (id) => { cart.counts[id] = Math.min(9, (cart.counts[id] ?? 0) + 1); },
    less: (id) => { cart.counts[id] = Math.max(0, (cart.counts[id] ?? 0) - 1); },
  };
  $('phones').addEventListener('click', async (event) => {
    const act = event.target.closest('[data-act]')?.dataset.act;
    if (!act || working) return;
    const cut = act.indexOf('-');
    const [name, value] = cut < 0 ? [act] : [act.slice(0, cut), act.slice(cut + 1)];
    working = act;
    draw();
    try { await ACTIONS[name](value); } finally { working = ''; }
    changed();
  });

  // ---------------------------------------------------------------- asking the AI
  let asking = false;
  async function ask(question) {
    const order = world.focus;
    if (!question.trim() || !order || asking) return;
    asking = true;
    const box = $('answer');
    box.hidden = false;
    box.textContent = 'Looking at your order…';
    const { status, body } = await call('POST', '/api/support/ask', { token: order.customer.token, body: { question, order_id: order.id } });
    box.textContent = status === 200 ? body.answer : status === 429 ? 'That was a lot of questions. Try again in a minute.' : 'Support did not answer. Try again.';
    if (status === 200) {
      const note = document.createElement('small');
      note.textContent = body.source === 'model' ? 'Written by AI, checked against the order' : 'Written from the order itself';
      box.append(note);
    }
    asking = false;
  }
  $('chat').addEventListener('click', (event) => {
    const question = event.target.closest('[data-ask]')?.dataset.ask;
    if (question) void ask(question);
  });
  $('ask').addEventListener('submit', (event) => {
    event.preventDefault();
    void ask($('question').value);
    $('question').value = '';
  });

  // ---------------------------------------------------------------- tabs, on phones
  const tabs = [...document.querySelectorAll('.tabs button')];
  const show = (seat) => {
    $('phones').dataset.show = seat;
    for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.seat === seat));
  };
  for (const tab of tabs) tab.addEventListener('click', () => show(tab.dataset.seat));

  let answered = ''; // which order and step the last AI answer was about
  function draw() {
    const now = `${world.focus?.id} ${world.focus?.status}`;
    if (now !== answered) {
      answered = now;
      if (!asking) $('answer').hidden = true;
    }
    customer();
    kitchen();
    rider();
    for (const tab of tabs) {
      tab.classList.toggle('wants', !!document.querySelector(`.phone.${tab.dataset.seat} .turn`));
    }
  }
  ops();
  watch(draw);
  setInterval(() => { if (world.offer || world.focus?.rider) draw(); }, 400); // the countdown, and arriving
  return () => { if (!$('mini').hasAttribute('hidden')) drawMini(); };
}
