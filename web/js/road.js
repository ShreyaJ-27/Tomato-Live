// The noodle road, as plain maths. Both the 3D city and the flat map draw from this.

const POINTS = [
  [-11, -2], [-8, -7], [-2, -7.5], [1, -3.5], [-3, -0.5], [-5.5, 3], [-2, 6.5], [3, 5],
  [4, 0.5], [7, -3], [11, -1.5], [11.5, 4], [7, 8], [1, 10], [-6, 10], [-11, 6],
];
const STEPS = 960;

/** A closed Catmull-Rom curve, sampled and then measured, so equal steps cover equal distance. */
function curve(u) {
  const n = POINTS.length;
  const at = u * n;
  const i = Math.floor(at);
  const f = at - i;
  const [a, b, c, d] = [-1, 0, 1, 2].map((k) => POINTS[(i + k + n) % n]);
  return [0, 1].map((k) => 0.5 * (2 * b[k] + (c[k] - a[k]) * f
    + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * f * f
    + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * f * f * f));
}
const raw = Array.from({ length: STEPS + 1 }, (_, i) => curve((i % STEPS) / STEPS));
const travelled = [0];
for (let i = 1; i <= STEPS; i += 1) {
  travelled.push(travelled[i - 1] + Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]));
}
export const LENGTH = travelled[STEPS];

/** The point a share `t` (0 to 1) of the way round. */
export function pointAt(t) {
  const target = (((t % 1) + 1) % 1) * LENGTH;
  let low = 0;
  let high = STEPS;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (travelled[middle] <= target) low = middle; else high = middle;
  }
  const f = (target - travelled[low]) / (travelled[high] - travelled[low] || 1);
  return { x: raw[low][0] + (raw[high][0] - raw[low][0]) * f, z: raw[low][1] + (raw[high][1] - raw[low][1]) * f };
}

/** Where on the road a building's door is. */
export function nearestT({ x, z }) {
  let best = 0;
  let distance = Infinity;
  for (let i = 0; i < STEPS; i += 1) {
    const p = pointAt(i / STEPS);
    const d = (p.x - x) ** 2 + (p.z - z) ** 2;
    if (d < distance) { distance = d; best = i / STEPS; }
  }
  return best;
}

/** Signed shortest way round from a to b, between -0.5 and 0.5. */
export function gap(a, b) {
  let d = (b - a) % 1;
  if (d > 0.5) d -= 1;
  if (d < -0.5) d += 1;
  return d;
}

const place = (name, x, z) => ({ name, x, z, t: nearestT({ x, z }) });
export const KITCHENS = [place('The Tomato', -8.6, 2.4), place('The Burger', 1.1, 1.4), place('The Donut', -4.6, -3.8)];
export const HOMES = [place('Yellow pepper', 4, -6.6), place('Pink pepper', -1.3, 3.2), place('Red pepper', 14, -4.4)];

// One step in the toy city is 60 metres, so the whole city is about 1.8 km wide.
const METRES = 60;
export const toMap = (near, { x, z }) => ({
  lat: near.lat - (z * METRES) / 111_320,
  lng: near.lng + (x * METRES) / (111_320 * Math.cos((near.lat * Math.PI) / 180)),
});
export const toCity = (near, { lat, lng }) => ({
  x: ((lng - near.lng) * 111_320 * Math.cos((near.lat * Math.PI) / 180)) / METRES,
  z: ((near.lat - lat) * 111_320) / METRES,
});
