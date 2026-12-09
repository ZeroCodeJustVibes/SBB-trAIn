// The routing brain.
//
// The SBB app routes you to the exact stop you typed. Often it is faster to
//   (a) get off a train at an earlier/other station and walk the rest, or
//   (b) walk at the start to a station with a faster train.
// We search all of these and rank purely by "when am I at my destination".
//
// Strategy (all with real timetable + realtime data):
//   1. Find stations within the allowed walking radius of origin and destination.
//   2. Query connections  origin-candidates -> destination   (start walk)
//                         origin -> destination-candidates   (end walk)
//   3. For every train/bus in every result, check every stop it passes: if that stop
//      is within walking distance of the destination, "get off here + walk" is an option.
//   4. Rank by arrival at the real destination, drop dominated options.

import { distanceM, walkMinutes, radiusForMinutes, offsetPoint } from './geo.js';
import * as defaultApi from './api.js';

const MIN = 60_000;

// ---------------------------------------------------------------- time helpers

const zFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Zurich',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** ms -> {date:'YYYY-MM-DD', time:'HH:MM'} in Swiss local time (what the API expects). */
export function zurichDateTime(ms) {
  const p = Object.fromEntries(zFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** API timestamp string ("2026-12-06T21:22:00+0100") -> ms. */
export function parseTime(s) {
  if (!s) return null;
  const fixed = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const t = Date.parse(fixed);
  return isNaN(t) ? null : t;
}

// ---------------------------------------------------------------- normalising

function stopFrom(loc) {
  if (!loc) return null;
  const c = loc.coordinate || {};
  return { id: loc.id, name: loc.name, lat: c.x ?? null, lon: c.y ?? null };
}

function depOf(cp) {
  const planned = parseTime(cp.departure);
  const real = parseTime(cp.prognosis?.departure) ?? planned;
  return { planned, time: real };
}
function arrOf(cp) {
  const planned = parseTime(cp.arrival);
  const real = parseTime(cp.prognosis?.arrival) ?? planned;
  return { planned, time: real };
}

function lineName(j) {
  const cat = j.category || '';
  const num = j.number || '';
  if (!num || num === j.name) return cat || j.name || '?';
  return /^(S|SN|R|T|B|BUS|NFB|M|FUN|PB|SL)$/.test(cat) ? `${cat}${num}` : `${cat} ${num}`;
}

/** Normalise one API connection into a list of legs. */
export function normalizeConnection(c) {
  const legs = [];
  for (const s of c.sections || []) {
    const from = stopFrom(s.departure.station || s.departure.location);
    const to = stopFrom(s.arrival.station || s.arrival.location);
    const dep = depOf(s.departure);
    const arr = arrOf(s.arrival);
    if (s.journey) {
      const j = s.journey;
      const stops = (j.passList || []).map((p) => ({
        stop: stopFrom(p.station || p.location),
        arr: arrOf(p).time,
        dep: depOf(p).time,
        platform: p.prognosis?.platform || p.platform || null,
      }));
      legs.push({
        type: 'ride',
        line: lineName(j),
        category: j.category || '',
        direction: j.to,
        operator: j.operator,
        from, to,
        dep: dep.time, depPlanned: dep.planned,
        arr: arr.time, arrPlanned: arr.planned,
        depPlatform: s.departure.prognosis?.platform || s.departure.platform || null,
        arrPlatform: s.arrival.prognosis?.platform || s.arrival.platform || null,
        stops,
      });
    } else {
      // walk between stations inside the API's own connection
      const minutes = s.walk?.duration != null ? Math.round(s.walk.duration / 60) : null;
      // The API sets a walk's "arrival" to the next vehicle's departure; we want the real walk end.
      const walkArr = dep.time != null && minutes != null ? dep.time + minutes * MIN : arr.time;
      legs.push({ type: 'walk', from, to, dep: dep.time, arr: walkArr, minutes, internal: true });
    }
  }
  return legs;
}

// ---------------------------------------------------------------- options

/**
 * Turn one normalised connection into every possible "arrive at destination" option:
 * the full connection, plus "get off at stop X and walk" for each passed stop within range.
 *
 * ctx = { origin:{point,...}, startStop, startWalk, dest:{point,id,name}, maxWalkEnd, speed }
 */
export function optionsFromLegs(legs, ctx) {
  const out = [];
  const rideIdx = legs.map((l, i) => (l.type === 'ride' ? i : -1)).filter((i) => i >= 0);
  if (!rideIdx.length) return out;
  const firstDep = legs[0].dep;
  if (firstDep == null) return out;

  const consider = (stop, arrTime, uptoLegs) => {
    if (arrTime == null || !stop) return;
    const isDest = stop.id && stop.id === ctx.dest.id;
    const w = isDest ? 0 : walkMinutes(stop, ctx.dest.point, ctx.speed);
    if (w > ctx.maxWalkEnd) return;
    out.push(makeOption(uptoLegs, ctx, firstDep, stop, arrTime, w));
  };

  for (const i of rideIdx) {
    const leg = legs[i];
    const before = legs.slice(0, i);
    // every stop after boarding (intermediate stops + final stop of this leg)
    leg.stops.forEach((s, k) => {
      if (k === 0) return;
      const isLast = k === leg.stops.length - 1;
      const t = isLast ? leg.arr : s.arr;
      const cut = { ...leg, to: s.stop, arr: t, arrPlatform: isLast ? leg.arrPlatform : s.platform,
        stops: leg.stops.slice(0, k + 1), truncated: !isLast || i !== legs.length - 1 };
      consider(s.stop, t, [...before, cut]);
    });
  }
  // the connection may end with an internal walk leg
  const last = legs[legs.length - 1];
  // Only accept it when SBB's walk already ends at the destination: stacking our own walk
  // estimate on top of SBB's walk ("walk 19 › walk ~11") is never what you want.
  if (last.type === 'walk' && (last.to?.id === ctx.dest.id || walkMinutes(last.to, ctx.dest.point, ctx.speed) === 0)) {
    consider(last.to, last.arr, legs);
  }
  return out;
}

/** Minutes of walking after the last vehicle (SBB's own footpaths). */
function trailingWalk(legs) {
  let n = 0;
  for (let i = legs.length - 1; i >= 0 && legs[i].type === 'walk'; i--) n += legs[i].minutes || 0;
  return n;
}

function makeOption(legs, ctx, firstDep, endStop, endArr, endWalkMin) {
  const startWalk = ctx.startWalk || 0;
  const rides = legs.filter((l) => l.type === 'ride');
  const usedFullConnection = !legs.some((l) => l.truncated);
  return {
    legs,
    startWalk: startWalk > 0 ? { minutes: startWalk, from: ctx.origin.point, to: ctx.startStop } : null,
    endWalk: endWalkMin > 0 ? { minutes: endWalkMin, from: endStop, to: ctx.dest.point } : null,
    leaveAt: firstDep - startWalk * MIN,
    departAt: firstDep,
    arriveAt: endArr + endWalkMin * MIN,
    endStop,
    transfers: Math.max(0, rides.length - 1),
    walkTotal: startWalk + endWalkMin + legs.reduce((n, l) => n + (l.type === 'walk' ? l.minutes || 0 : 0), 0),
    finalWalk: endWalkMin + trailingWalk(legs),
    // what the SBB app itself would show: straight from your stop to your stop
    isStandard: startWalk === 0 && endWalkMin === 0 && usedFullConnection && ctx.isPrimaryQuery,
  };
}

/** The vehicle you actually board: one card per boarded vehicle. */
function boardKey(o) {
  const r = o.legs.find((l) => l.type === 'ride');
  return r ? `${r.from?.id}|${r.line}|${r.dep}` : 'walk-only';
}

/** Among variants of the same boarded train, which one goes on the card? */
function fasterVariant(a, b) {
  if (a.arriveAt !== b.arriveAt) return a.arriveAt < b.arriveAt;
  const est = (o) => (o.endWalk ? 1 : 0); // SBB's street-routed walk beats our estimate
  if (est(a) !== est(b)) return est(a) < est(b);
  if (a.walkTotal !== b.walkTotal) return a.walkTotal < b.walkTotal;
  if (!!a.isStandard !== !!b.isStandard) return !!a.isStandard;
  return a.transfers < b.transfers;
}

/**
 * Turn all raw options into the cards to show:
 *   1. drop trains you can no longer catch and walks longer than you allowed,
 *   2. one card per boarded train: its fastest way to the destination
 *      (if the SBB app would use that train more slowly, the card remembers that instead
 *      of becoming a second card),
 *   3. drop cards that leave earlier AND arrive later than another card,
 *   4. sort by arrival.
 */
export function rankOptions(all, { notBefore = -Infinity, maxWalkEnd = Infinity, max = 8 } = {}) {
  const catchable = all.filter((o) => o.leaveAt >= notBefore);
  // What the SBB app suggests is the baseline, even if it makes you walk more than you allowed.
  const standards = catchable.filter((o) => o.isStandard).sort((a, b) => a.arriveAt - b.arriveAt);
  const allowed = catchable.filter((o) => (o.finalWalk ?? 0) <= maxWalkEnd);

  const groups = new Map();
  for (const o of allowed) {
    const k = boardKey(o);
    const prev = groups.get(k);
    if (!prev || fasterVariant(o, prev)) groups.set(k, o);
  }
  let cards = [...groups.values()].map((o) => {
    const sbb = standards.find((s) => boardKey(s) === boardKey(o));
    const card = { ...o, isStandard: !!(o.isStandard || (sbb && sbb.arriveAt === o.arriveAt)) };
    if (sbb && sbb.arriveAt > o.arriveAt) card.sbbSameTrain = { arriveAt: sbb.arriveAt };
    return card;
  });

  // A card is pointless if another one lets you leave no earlier and arrive no later
  // (with no more changes and no more walking).
  const dominates = (a, b) =>
    a.arriveAt <= b.arriveAt && a.leaveAt >= b.leaveAt && a.transfers <= b.transfers && a.walkTotal <= b.walkTotal &&
    (a.arriveAt < b.arriveAt || a.leaveAt > b.leaveAt || a.transfers < b.transfers || a.walkTotal < b.walkTotal);
  cards = cards.filter((b) => !cards.some((a) => a !== b && dominates(a, b)));
  cards.sort((a, b) => a.arriveAt - b.arriveAt || b.leaveAt - a.leaveAt || a.transfers - b.transfers || a.walkTotal - b.walkTotal);
  const result = cards.slice(0, max);

  // Show the SBB app's best suggestion for comparison, unless its train already has a card.
  const standard = standards[0] || null;
  if (standard && !result.some((o) => boardKey(o) === boardKey(standard))) {
    result.push({ ...standard, comparisonOnly: true });
    result.sort((a, b) => a.arriveAt - b.arriveAt || b.leaveAt - a.leaveAt);
  }
  return { options: result, standard };
}

// ---------------------------------------------------------------- candidates

const ICON_RANK = { train: 0, tram: 1, bus: 2 };

/** Prefer train stations (fast), then closest; avoid near-duplicate same-type stops. */
export function pickCandidates(stations, center, maxCount, exclude = new Set()) {
  const withD = stations
    .filter((s) => s.lat != null && !exclude.has(s.id))
    .map((s) => ({ ...s, d: distanceM(center, s) }));
  withD.sort((a, b) => (ICON_RANK[a.icon] ?? 3) - (ICON_RANK[b.icon] ?? 3) || a.d - b.d);
  const trains = withD.filter((s) => s.icon === 'train');
  const others = withD.filter((s) => s.icon !== 'train').sort((a, b) => a.d - b.d);
  const picked = [];
  const tooClose = (s) => picked.some((p) => p.icon === s.icon && distanceM(p, s) < 150);
  for (const s of [...trains, ...others]) {
    if (picked.length >= maxCount) break;
    if (!tooClose(s)) picked.push(s);
  }
  return picked;
}

/** Stations within radiusM of point. The API only returns the nearest 10, so widen with a ring. */
export async function stationsAround(point, radiusM, api = defaultApi, signal) {
  if (radiusM < 50) return [];
  const seen = new Map();
  const add = (list) => list.forEach((s) => { if (s.lat != null && !seen.has(s.id)) seen.set(s.id, s); });
  const first = await api.nearbyStations(point, { signal });
  add(first);
  const far = Math.max(0, ...first.map((s) => distanceM(point, s)));
  if (first.length >= 10 && far < radiusM) {
    const ringR = Math.min(radiusM * 0.7, radiusM - far / 2);
    const n = radiusM > 900 ? 8 : 6;
    const pts = Array.from({ length: n }, (_, i) => offsetPoint(point, ringR, (360 / n) * i));
    const lists = await Promise.allSettled(pts.map((p) => api.nearbyStations(p, { signal })));
    lists.forEach((r) => r.status === 'fulfilled' && add(r.value));
  }
  return [...seen.values()].filter((s) => distanceM(point, s) <= radiusM);
}

async function pool(tasks, n) {
  const results = new Array(tasks.length);
  let i = 0;
  const worker = async () => {
    while (i < tasks.length) {
      const k = i++;
      try { results[k] = { ok: true, value: await tasks[k]() }; }
      catch (e) { results[k] = { ok: false, error: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  return results;
}

// ---------------------------------------------------------------- main entry

/**
 * @param {object} q
 *   origin: {id?, name, lat, lon}   station, or current location (no id)
 *   dest:   {id, name, lat, lon}    station
 *   departAt: ms                    "now" or chosen time
 *   isNow: boolean                  hide options you can no longer catch
 *   maxWalkStart, maxWalkEnd: minutes
 *   speed: km/h
 * @param {function} onProgress (text) => void
 */
export async function plan(q, { api = defaultApi, onProgress = () => {}, signal } = {}) {
  const speed = q.speed || 5;
  const originPoint = { lat: q.origin.lat, lon: q.origin.lon };
  const destPoint = { lat: q.dest.lat, lon: q.dest.lon };

  onProgress('Looking for stations within walking distance…');
  const [nearO, nearD] = await Promise.all([
    q.maxWalkStart > 0 || !q.origin.id
      ? stationsAround(originPoint, radiusForMinutes(Math.max(q.maxWalkStart, q.origin.id ? 0 : 10), speed), api, signal)
      : [],
    q.maxWalkEnd > 0 ? stationsAround(destPoint, radiusForMinutes(q.maxWalkEnd, speed), api, signal) : [],
  ]);

  // ---- origin side: list of {stop, walk}
  const originCands = [];
  if (q.origin.id) originCands.push({ stop: { ...q.origin }, walk: 0, primary: true });
  // stops right next to the start station are just its own bus/tram stops: skip them
  const nearOFiltered = q.origin.id
    ? nearO.filter((s) => s.icon === 'train' || distanceM(originPoint, s) > 250)
    : nearO;
  const oPicked = pickCandidates(nearOFiltered, originPoint, q.origin.id ? 3 : 4, new Set([q.origin.id]));
  for (const s of oPicked) {
    const w = walkMinutes(originPoint, s, speed);
    if (q.origin.id ? w <= q.maxWalkStart : true) originCands.push({ stop: s, walk: w });
  }
  if (!q.origin.id && originCands.length) {
    // closest station is the "primary" start when using GPS
    originCands.sort((a, b) => a.walk - b.walk);
    originCands[0].primary = true;
    // GPS: respect the walking limit, but always keep the nearest stop
    for (let i = originCands.length - 1; i > 0; i--) if (originCands[i].walk > Math.max(q.maxWalkStart, 1)) originCands.splice(i, 1);
  }
  if (!originCands.length) throw new Error('No station found near your start point.');
  const primaryO = originCands.find((c) => c.primary);

  // ---- destination side
  const dPicked = pickCandidates(nearD, destPoint, 5, new Set([q.dest.id]))
    .filter((s) => walkMinutes(s, destPoint, speed) <= q.maxWalkEnd);

  const dest = { id: q.dest.id, name: q.dest.name, point: destPoint };
  const tasks = [];
  const at = (walk) => zurichDateTime(q.departAt + walk * MIN);

  for (const oc of originCands) {
    tasks.push(async () => ({
      oc, primaryQuery: oc.primary,
      conns: await api.connections({ from: oc.stop.id, to: q.dest.id, ...at(oc.walk), limit: 5 }, { signal }),
    }));
  }
  for (const ds of dPicked) {
    tasks.push(async () => ({
      oc: primaryO, primaryQuery: false,
      conns: await api.connections({ from: primaryO.stop.id, to: ds.id, ...at(primaryO.walk), limit: 4 }, { signal }),
    }));
  }

  onProgress(`Checking ${tasks.length} route variants (${originCands.length} start × ${dPicked.length + 1} end stations)…`);
  const results = await pool(tasks, 4);

  const all = [];
  let failures = 0;
  for (const r of results) {
    if (!r.ok) { failures++; continue; }
    const { oc, primaryQuery, conns } = r.value;
    for (const c of conns) {
      const legs = normalizeConnection(c);
      // We walked to a nearby stop and SBB then sends us walking again ("walk 5 › walk 6"):
      // pointless, the route from the main start already covers this.
      if (oc.walk > 0 && legs[0]?.type === 'walk') continue;
      const opts = optionsFromLegs(legs, {
        origin: { point: originPoint }, startStop: oc.stop, startWalk: oc.walk,
        dest, maxWalkEnd: q.maxWalkEnd, speed,
        isPrimaryQuery: primaryQuery && !!q.origin.id,
      });
      all.push(...opts);
    }
  }
  if (failures === results.length) throw new Error('Could not reach the timetable service. Check your connection.');

  // Sometimes just walking the whole way wins.
  const walkAll = walkMinutes(originPoint, destPoint, speed);
  if (walkAll <= Math.max(q.maxWalkStart, q.maxWalkEnd)) {
    all.push({
      legs: [], walkOnly: true, startWalk: null,
      endWalk: { minutes: walkAll, from: { ...originPoint, name: q.origin.name }, to: destPoint },
      leaveAt: q.departAt, departAt: q.departAt, arriveAt: q.departAt + walkAll * MIN,
      endStop: { id: q.dest.id, name: q.dest.name }, transfers: 0, walkTotal: walkAll, finalWalk: 0, isStandard: false,
    });
  }

  const notBefore = q.isNow ? Date.now() - MIN : -Infinity;
  const ranked = rankOptions(all, { notBefore, maxWalkEnd: q.maxWalkEnd });
  return {
    ...ranked,
    stats: {
      queries: tasks.length, failures, raw: all.length,
      startStations: originCands.map((c) => c.stop.name),
      endStations: [q.dest.name, ...dPicked.map((s) => s.name)],
    },
  };
}
