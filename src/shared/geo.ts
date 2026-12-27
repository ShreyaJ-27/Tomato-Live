export interface Point {
  lat: number;
  lng: number;
}

/** Straight-line distance in kilometres (haversine formula). */
export function distanceKm(a: Point, b: Point): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A random point within `radiusKm` of `centre`. Used by the test hook and the simulator. */
export function randomNear(centre: Point, radiusKm: number): Point {
  const distance = radiusKm * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  const kmPerDegree = 111.32;
  const lngScale = Math.max(0.01, Math.cos((centre.lat * Math.PI) / 180));
  return {
    lat: Math.max(-85, Math.min(85, centre.lat + (distance * Math.cos(angle)) / kmPerDegree)),
    lng: Math.max(-180, Math.min(180, centre.lng + (distance * Math.sin(angle)) / (kmPerDegree * lngScale))),
  };
}
