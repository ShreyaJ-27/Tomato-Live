/** A delivery point about a kilometre away. */
export const randomSpot = (near) => ({
  lat: near.lat + 0.004 + Math.random() * 0.006,
  lng: near.lng + 0.004 + Math.random() * 0.006,
});
