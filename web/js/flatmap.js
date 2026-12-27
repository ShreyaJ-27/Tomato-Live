// The same city as a flat drawing: used when 3D is not available, and small on the customer screen.
import { HOMES, KITCHENS, pointAt } from './road.js';
import { world } from './world.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (name, attributes, parent) => {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  parent.append(node);
  return node;
};
const path = `M${Array.from({ length: 160 }, (_, i) => {
  const p = pointAt(i / 160);
  return `${p.x.toFixed(2)} ${p.z.toFixed(2)}`;
}).join('L')}Z`;
const FILL = { tomato: '#ff4a1c', pink: '#ff9bd2', white: '#fff' };

export function createFlatMap(svg, { onlyFocus = false } = {}) {
  svg.setAttribute('viewBox', onlyFocus ? '-14 -9.5 30 21.5' : '-17 -13 34 28');
  el('path', { d: path, fill: 'none', stroke: '#ffc02e', 'stroke-width': 1.3, 'stroke-linejoin': 'round' }, svg);
  const kitchens = KITCHENS.map((k, i) => el('circle', { cx: k.x, cy: k.z, r: 1.4, fill: ['#ff4a1c', '#f79a2e', '#ff9bd2'][i] }, svg));
  const homes = HOMES.map((h) => el('rect', { x: h.x - 0.9, y: h.z - 0.9, width: 1.8, height: 1.8, rx: 0.5, fill: '#fff' }, svg));
  const riders = world.riders.map((_, i) => el('circle', {
    r: 0.75, fill: Object.values(FILL)[i % 3], stroke: '#120a3d', 'stroke-width': 0.28,
  }, svg));

  return function draw() {
    const order = world.focus;
    riders.forEach((dot, i) => {
      const rider = world.riders[i];
      const mine = order?.rider === rider;
      dot.style.display = onlyFocus && !mine ? 'none' : '';
      // On the customer screen the dot is where the server last said the rider was.
      const p = onlyFocus && order?.seenAt ? order.seenAt : pointAt(rider.t);
      dot.setAttribute('cx', p.x.toFixed(2));
      dot.setAttribute('cy', p.z.toFixed(2));
      dot.setAttribute('r', mine ? 1.15 : 0.75);
    });
    kitchens.forEach((dot, i) => { dot.style.opacity = !onlyFocus || order?.kitchen === i ? 1 : 0.25; });
    homes.forEach((dot, i) => { dot.style.opacity = !onlyFocus || order?.home === i ? 1 : 0.25; });
  };
}
