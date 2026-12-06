// Thin client for the public Swiss timetable API (transport.opendata.ch),
// which serves the official SBB / opentransportdata.swiss timetable incl. realtime.

const BASE = 'https://transport.opendata.ch/v1';
const cache = new Map();
const CACHE_MS = 60_000;

async function get(path, params = {}, { signal } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => qs.append(`${k}[]`, x));
    else qs.append(k, v);
  }
  const url = `${BASE}/${path}?${qs}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.data;

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`API ${res.status}`);
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`API error ${res.status}`);
      const data = await res.json();
      cache.set(url, { t: Date.now(), data });
      return data;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** Normalise an API location to {id, name, lat, lon, icon}. API uses x=lat, y=lon. */
export function toStop(loc) {
  if (!loc) return null;
  const c = loc.coordinate || {};
  return {
    id: loc.id,
    name: loc.name,
    lat: c.x ?? null,
    lon: c.y ?? null,
    icon: loc.icon ?? null,
    distance: loc.distance ?? null,
  };
}

export async function searchStations(query, opts) {
  const d = await get('locations', { query, type: 'station' }, opts);
  return (d.stations || []).filter((s) => s.id).map(toStop);
}

/** The API returns the 10 stops nearest to a point. */
export async function nearbyStations(point, opts) {
  const d = await get('locations', { x: point.lat.toFixed(6), y: point.lon.toFixed(6), type: 'station' }, opts);
  return (d.stations || []).filter((s) => s.id).map(toStop);
}

/** Raw connections between two station ids. date 'YYYY-MM-DD', time 'HH:MM'. */
export async function connections({ from, to, date, time, limit = 5 }, opts) {
  const d = await get('connections', { from, to, date, time, limit }, opts);
  return d.connections || [];
}
