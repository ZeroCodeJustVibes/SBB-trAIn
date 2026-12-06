// Geometry + walking-time helpers. Pure functions, no DOM, no network.

const R = 6371000; // earth radius in metres

/** Great-circle distance in metres between {lat, lon} points. */
export function distanceM(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Streets are not straight lines: real walking distance ≈ 1.25 × straight line. */
export const DETOUR_FACTOR = 1.25;
/** Extra minutes for getting off the platform / onto it. */
export const STATION_BUFFER_MIN = 1;
/** Points closer than this are treated as "the same place" (no walk). */
export const SAME_PLACE_M = 60;

/** Minutes needed to walk between two points (incl. station buffer). 0 if same place. */
export function walkMinutes(a, b, speedKmh) {
  const d = distanceM(a, b);
  if (d <= SAME_PLACE_M) return 0;
  if (!isFinite(d)) return Infinity;
  const perMin = (speedKmh * 1000) / 60;
  return Math.ceil((d * DETOUR_FACTOR) / perMin) + STATION_BUFFER_MIN;
}

/** Largest straight-line radius reachable in `minutes` of walking. */
export function radiusForMinutes(minutes, speedKmh) {
  const usable = Math.max(0, minutes - STATION_BUFFER_MIN);
  return (usable * (speedKmh * 1000)) / 60 / DETOUR_FACTOR;
}

/** Point `m` metres from `p` in direction `bearingDeg`. */
export function offsetPoint(p, m, bearingDeg) {
  const br = (bearingDeg * Math.PI) / 180;
  const dLat = (m * Math.cos(br)) / 111320;
  const dLon = (m * Math.sin(br)) / (111320 * Math.cos((p.lat * Math.PI) / 180));
  return { lat: p.lat + dLat, lon: p.lon + dLon };
}
