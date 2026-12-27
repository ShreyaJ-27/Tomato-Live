// A live picture of the backend: every request this page sends travels along the noodles.
import { call, sendPayment, stats, watchCalls } from './api.js';
import { refresh, world } from './world.js';

const NS = 'http://www.w3.org/2000/svg';
const ART = {
  browser: '<rect x="14" y="20" width="72" height="48" rx="9" fill="#120a3d"/><rect x="21" y="27" width="58" height="34" rx="4" fill="#2a12f5"/><path d="M4 74h92l-7 11H11z" fill="#4b4380"/><circle cx="50" cy="45" r="11" fill="#ff4a1c"/><path d="M50 36c-3-5-7-4-9-3 5 1 6 5 9 5s4-4 9-5c-2-1-6-2-9 3z" fill="#12924a"/>',
  gate: '<path d="M12 38h76a38 38 0 0 1-76 0z" fill="#ff4a1c"/><rect x="4" y="31" width="92" height="12" rx="6" fill="#120a3d"/><g fill="#fff"><circle cx="34" cy="54" r="4"/><circle cx="50" cy="54" r="4"/><circle cx="66" cy="54" r="4"/><circle cx="42" cy="66" r="4"/><circle cx="58" cy="66" r="4"/></g><path d="M36 22l28-10M36 12l28 10" stroke="#12924a" stroke-width="7" stroke-linecap="round"/>',
  redis: '<path d="M8 82L92 18" stroke="#6b2c1a" stroke-width="6" stroke-linecap="round"/><circle cx="29" cy="66" r="14" fill="#ff4a1c"/><circle cx="50" cy="50" r="14" fill="#ffc02e" stroke="#120a3d" stroke-width="3"/><circle cx="71" cy="34" r="14" fill="#12924a"/>',
  worker: '<rect x="18" y="42" width="64" height="40" rx="12" fill="#2a12f5"/><rect x="6" y="50" width="88" height="10" rx="5" fill="#120a3d"/><rect x="14" y="33" width="72" height="11" rx="5.5" fill="#120a3d"/><circle cx="50" cy="26" r="7" fill="#ff4a1c"/><path d="M34 20c-5-5 5-8 0-14M66 20c-5-5 5-8 0-14" stroke="#ff9bd2" stroke-width="6" fill="none" stroke-linecap="round"/>',
  postgres: '<rect x="22" y="26" width="56" height="62" rx="12" fill="#ff9bd2"/><rect x="17" y="12" width="66" height="18" rx="8" fill="#120a3d"/><rect x="22" y="44" width="56" height="27" fill="#fff"/><path d="M39 57l8 8 15-16" stroke="#12924a" stroke-width="7" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
};
const STATIONS = {
  browser: {
    name: 'Your browser', wide: [0.075, 0.38], tall: [0.5, 0.08], title: 'All the drawing happens here',
    text: () => 'The city, the scooters and the people are played by your own device. The server only hands over files, once, already compressed. A forgotten tab stops calling after eight minutes, and if 3D is not available you get a flat map.',
  },
  gate: {
    name: 'The gate', wide: [0.34, 0.38], tall: [0.5, 0.31], title: 'Checked before anything is touched',
    text: () => `Who are you, may you do this, is the request well formed, and have you asked too often? A no is answered right here, so it costs the orders nothing. ${stats.refused ? `It has refused ${stats.refused} of yours.` : 'It has not refused you yet. Try the buttons above.'}`,
  },
  redis: {
    name: 'Redis', wide: [0.63, 0.17], tall: [0.2, 0.56], title: 'Fast, and allowed to forget',
    text: () => 'Rider positions stop here. Each one replaces the last, so thousands of pings a second never reach the orders. It also holds the queue. If it is wiped, riders report again within seconds and no order is lost.',
  },
  worker: {
    name: 'Dispatch worker', wide: [0.92, 0.45], tall: [0.8, 0.56], title: 'Finds the rider, away from the request',
    text: () => 'When food is ready the kitchen gets its answer at once. The search runs separately and locks the order first, so two workers can never hand out the same one. Every two seconds it also looks for anything that was missed.',
  },
  postgres: {
    name: 'Postgres', wide: [0.63, 0.82], tall: [0.5, 0.84], title: 'Has the last word',
    text: () => 'Orders, riders and payments change together or not at all. A locked row decides who gets an order. Even if the code had a bug, the database itself refuses a second rider or a third order for someone who can carry two.',
  },
};
const PIPES = [['browser', 'gate'], ['gate', 'redis'], ['gate', 'postgres'], ['redis', 'worker'], ['worker', 'postgres']];

/** Which stations a request really visits. */
function routeOf({ method, path }) {
  if (path.endsWith('/location')) return ['browser', 'gate', 'redis'];
  return ['browser', 'gate', 'postgres'];
}

export function startBehind($, calm) {
  const svg = $('pipes');
  const buttons = {};
  let chosen = 'gate';

  for (const [id, station] of Object.entries(STATIONS)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'station';
    button.innerHTML = `<svg viewBox="0 0 100 100" aria-hidden="true">${ART[id]}</svg><span>${station.name}</span>`;
    button.addEventListener('click', () => { chosen = id; tell(); });
    buttons[id] = button;
    $('stations').append(button);
  }
  function tell() {
    const station = STATIONS[chosen];
    const html = `<h3>${station.title}</h3><p>${station.text()}</p>`;
    if ($('station-text').dataset.html !== html) {
      $('station-text').innerHTML = html;
      $('station-text').dataset.html = html;
    }
    for (const [id, button] of Object.entries(buttons)) button.setAttribute('aria-pressed', String(id === chosen));
  }

  // ---- the noodles
  const pipes = {};
  function layout() {
    const width = svg.clientWidth;
    const height = svg.clientHeight;
    if (!width) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.replaceChildren();
    const tall = width < 640;
    const at = (id) => { const [x, y] = STATIONS[id][tall ? 'tall' : 'wide']; return [x * width, y * height]; };
    for (const id of Object.keys(STATIONS)) {
      const [x, y] = at(id);
      Object.assign(buttons[id].style, { left: `${x}px`, top: `${y}px` });
    }
    for (const [from, to] of PIPES) {
      const [x1, y1] = at(from);
      const [x2, y2] = at(to);
      const pipe = document.createElementNS(NS, 'path');
      pipe.setAttribute('d', tall
        ? `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`
        : `M${x1} ${y1}C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`);
      pipe.setAttribute('style', 'fill:none;stroke:#ffc02e;stroke-width:26;stroke-linecap:round');
      svg.append(pipe);
      pipes[`${from}-${to}`] = { pipe, length: pipe.getTotalLength() };
    }
  }

  // ---- the dots
  const dots = [];
  const send = (stops, colour) => {
    if (calm || !visible || dots.length > 40 || !pipes['browser-gate']) return null;
    const node = document.createElementNS(NS, 'circle');
    node.setAttribute('r', 9);
    node.setAttribute('style', `fill:${colour};stroke:#fff;stroke-width:3`);
    svg.append(node);
    const dot = { node, stops, leg: 0, along: 0, waiting: false, answered: false };
    dots.push(dot);
    return dot;
  };
  const flying = new Map();
  watchCalls((entry, done) => {
    if (!done) {
      const dot = send(routeOf(entry), '#2a12f5');
      if (dot) flying.set(entry, dot);
      return;
    }
    const dot = flying.get(entry);
    flying.delete(entry);
    if (dot) {
      dot.answered = true;
      if (entry.status >= 400 || entry.status === 0) dot.refused = true;
    }
    if (entry.path.endsWith('/status') && entry.status === 200) send(['redis', 'worker', 'postgres'], '#ff9bd2');
    numbers();
  });

  let visible = false;
  let last = 0;
  function frame(now) {
    if (visible) requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    for (const dot of [...dots]) {
      const leg = pipes[`${dot.stops[dot.leg]}-${dot.stops[dot.leg + 1]}`];
      if (!leg) { dot.node.remove(); dots.splice(dots.indexOf(dot), 1); continue; }
      dot.along += ((dot.back ? -1.5 : 1) * dt * 620) / leg.length;
      if (!dot.back && dot.along >= 1) {
        const atGate = dot.stops[0] === 'browser' && dot.leg === 0;
        if (atGate && !dot.answered) dot.along = 1; // waits at the gate for the answer
        else if (atGate && dot.refused) {
          dot.back = true;
          dot.node.style.fill = '#ff4a1c';
          dot.node.setAttribute('r', 13);
        } else { dot.leg += 1; dot.along = 0; }
      }
      if (dot.back && dot.along <= 0) dot.leg = 99;
      const p = leg.pipe.getPointAtLength(Math.max(0, Math.min(1, dot.along)) * leg.length);
      dot.node.setAttribute('cx', p.x);
      dot.node.setAttribute('cy', p.y);
    }
  }
  new IntersectionObserver(([entry]) => {
    const now = entry.isIntersecting;
    if (now && !visible) { visible = true; last = performance.now(); requestAnimationFrame(frame); numbers(); }
    visible = now;
  }).observe(svg);

  function numbers() {
    if (!visible) return;
    const times = [...stats.times].sort((a, b) => a - b);
    $('n-sent').textContent = stats.sent;
    $('n-refused').textContent = stats.refused;
    $('n-ms').textContent = times.length ? `${times[times.length >> 1]} ms` : '–';
    $('n-left').textContent = stats.left === null ? '–' : stats.left;
    tell();
  }
  $('send-good').addEventListener('click', () => {
    if (world.focus) void refresh(world.focus);
    else if (world.kitchens[0]) void call('GET', `/api/restaurants/${world.kitchens[0].id}/menu`);
  });
  $('send-bad').addEventListener('click', () => {
    const order = world.focus ?? { id: crypto.randomUUID(), total: 249 };
    void sendPayment(order, { secret: 'a-wrong-guess' });
  });
  new ResizeObserver(layout).observe(svg);
  layout();
  tell();
}
