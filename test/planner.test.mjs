import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optionsFromLegs, rankOptions, parseTime, zurichDateTime, plan } from '../www/js/planner.js';
import { walkMinutes, distanceM } from '../www/js/geo.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-07T08:00:00+01:00');
const at = (m) => T0 + m * MIN;

// A line A -> B -> C -> D going east; destination X is 300 m from B but far from D.
const A = { id: 'A', name: 'A', lat: 47.0, lon: 8.0 };
const B = { id: 'B', name: 'B', lat: 47.0, lon: 8.05 };
const C = { id: 'C', name: 'C', lat: 47.0, lon: 8.10 };
const D = { id: 'D', name: 'D', lat: 47.0, lon: 8.15 };
const X = { id: 'X', name: 'X', lat: 47.0027, lon: 8.05 }; // ~300 m north of B

function ride(from, to, stops, dep, arr) {
  return { type: 'ride', line: 'S1', category: 'S', from, to, dep, arr, depPlanned: dep, arrPlanned: arr, stops };
}

test('geo: distance and walking minutes', () => {
  assert.ok(Math.abs(distanceM(B, X) - 300) < 10);
  const w = walkMinutes(B, X, 5); // 300m*1.25 / 83.3 m/min = 4.5 -> 5 + 1 buffer
  assert.equal(w, 6);
  assert.equal(walkMinutes(B, B, 5), 0);
});

test('parseTime handles API offsets; zurichDateTime formats for the API', () => {
  assert.equal(parseTime('2026-12-07T08:00:00+0100'), T0);
  assert.deepEqual(zurichDateTime(T0), { date: '2026-12-07', time: '08:00' });
  assert.deepEqual(zurichDateTime(Date.parse('2026-07-01T06:30:00Z')), { date: '2026-07-01', time: '08:30' });
});

test('getting off early and walking is found from a passing train', () => {
  const stops = [
    { stop: A, dep: at(0) }, { stop: B, arr: at(5), dep: at(6) },
    { stop: C, arr: at(10), dep: at(11) }, { stop: D, arr: at(15) },
  ];
  const legs = [ride(A, D, stops, at(0), at(15))];
  const ctx = { origin: { point: A }, startStop: A, startWalk: 0, dest: { id: 'X', name: 'X', point: X }, maxWalkEnd: 10, speed: 5 };
  const opts = optionsFromLegs(legs, ctx);
  assert.equal(opts.length, 1, 'only B is within walking distance');
  assert.equal(opts[0].endStop.id, 'B');
  assert.equal(opts[0].arriveAt, at(5 + 6));
  assert.equal(opts[0].legs[0].truncated, true);
});

test('ranking prefers earliest arrival and drops dominated options', () => {
  const mk = (leave, arrive, extra = {}) => ({
    legs: [{ type: 'ride', line: 'L' + leave + arrive, dep: at(leave) }], leaveAt: at(leave), departAt: at(leave),
    arriveAt: at(arrive), transfers: 0, walkTotal: 0, endStop: { id: 'E' + arrive }, ...extra,
  });
  const standard = mk(0, 40, { isStandard: true });
  const walkWin = mk(0, 30, { walkTotal: 8 });
  const dominated = mk(-5, 45); // leaves earlier, arrives later than standard
  const { options, standard: std } = rankOptions([standard, walkWin, dominated]);
  assert.equal(options[0], options.find((o) => o.arriveAt === at(30)));
  assert.ok(!options.some((o) => o.arriveAt === at(45)));
  assert.equal(std.arriveAt, at(40));
});

test('options you can no longer catch are hidden', () => {
  const o = { legs: [{ type: 'ride', line: 'S', dep: at(0) }], leaveAt: at(0), arriveAt: at(10), transfers: 0, walkTotal: 0, endStop: { id: 'E' } };
  assert.equal(rankOptions([o], { notBefore: at(1) }).options.length, 0);
});

test('plan() combines start-walk, end-walk and direct queries with a fake API', async () => {
  // origin station A, destination X (a stop). A train A->B->D; SBB-style route goes to D then bus back to X.
  const station = (s, extra = {}) => ({ id: s.id, name: s.name, coordinate: { x: s.lat, y: s.lon }, ...extra });
  const pass = (s, arr, dep) => ({ station: station(s), arrival: arr, departure: dep, prognosis: {} });
  const iso = (m) => new Date(at(m)).toISOString().replace('.000Z', '+0000');
  const conn = (sections) => ({ sections });
  const sec = (from, to, dep, arr, passList, cat = 'S', num = '1') => ({
    journey: { category: cat, number: num, to: to.name, passList },
    departure: { station: station(from), departure: iso(dep), prognosis: {} },
    arrival: { station: station(to), arrival: iso(arr), prognosis: {} },
  });
  const api = {
    nearbyStations: async (p) => [
      { ...B, icon: 'train', distance: Math.round(distanceM(p, B)) },
      { ...X, icon: 'bus', distance: Math.round(distanceM(p, X)) },
    ],
    connections: async ({ from, to }) => {
      if (from === 'A' && to === 'X') {
        // A -> D by train, then bus D -> X
        return [conn([
          sec(A, D, 0, 15, [pass(A, null, iso(0)), pass(B, iso(5), iso(6)), pass(D, iso(15), null)]),
          sec(D, X, 20, 32, [pass(D, null, iso(20)), pass(X, iso(32), null)], 'B', '7'),
        ])];
      }
      if (from === 'A' && to === 'B') return [conn([sec(A, B, 0, 5, [pass(A, null, iso(0)), pass(B, iso(5), null)])])];
      return [];
    },
  };
  const res = await plan(
    { origin: { ...A }, dest: { ...X }, departAt: at(-1), isNow: false, maxWalkStart: 0, maxWalkEnd: 10, speed: 5 },
    { api },
  );
  const best = res.options[0];
  assert.equal(best.arriveAt, at(11), 'get off at B and walk 6 min');
  assert.equal(res.standard.arriveAt, at(32), 'SBB-style route arrives 21 min later');
});

test('one card per boarded train: variants of the same train are merged into its fastest one', () => {
  const H = { id: 'H', name: 'Horw' }, K = { id: 'K', name: 'Kriens' };
  const train = { type: 'ride', line: 'S4', category: 'S', from: A, to: H, dep: at(0), arr: at(6), stops: [] };
  // SBB app: same train, then walk 10 min (SBB footpath)
  const sbbWalk = { leaveAt: at(0), arriveAt: at(16), transfers: 0, walkTotal: 10, finalWalk: 10, endStop: K, isStandard: true,
    legs: [train, { type: 'walk', from: H, to: K, dep: at(6), arr: at(16), minutes: 10 }] };
  // our estimate for the same walk
  const ourWalk = { leaveAt: at(0), arriveAt: at(16), transfers: 0, walkTotal: 10, finalWalk: 10, endStop: H,
    endWalk: { minutes: 10 }, legs: [train] };
  // same train, then a tram: faster
  const tram = (line) => ({ type: 'ride', line, category: 'T', from: H, to: K, dep: at(8), arr: at(12), stops: [] });
  const viaT8 = { leaveAt: at(0), arriveAt: at(12), transfers: 1, walkTotal: 0, finalWalk: 0, endStop: K, legs: [train, tram('T8')] };
  const viaB33 = { leaveAt: at(0), arriveAt: at(12), transfers: 1, walkTotal: 0, finalWalk: 0, endStop: K, legs: [train, tram('B33')] };
  // a different, later train
  const later = { ...viaT8, leaveAt: at(10), arriveAt: at(22), legs: [{ ...train, dep: at(10) }, tram('T8')] };

  const { options } = rankOptions([sbbWalk, ourWalk, viaT8, viaB33, later]);
  assert.equal(options.length, 2, 'one card per train');
  const first = options[0];
  assert.equal(first.arriveAt, at(12), 'the card shows the fastest variant of that train');
  assert.deepEqual(first.sbbSameTrain, { arriveAt: at(16) }, 'and remembers that the SBB app arrives later with it');
  assert.ok(!options.some((o) => o.comparisonOnly), 'no extra comparison card for a train already shown');
});

test('walking limit applies to SBB footpaths too; over-limit SBB route stays as baseline only', () => {
  const train = (dep) => ({ type: 'ride', line: 'IC', category: 'IC', from: A, to: B, dep: at(dep), arr: at(dep + 30), stops: [] });
  const longWalk = { leaveAt: at(0), arriveAt: at(50), transfers: 0, walkTotal: 20, finalWalk: 20, endStop: X, isStandard: true,
    legs: [train(0), { type: 'walk', from: B, to: X, dep: at(30), arr: at(50), minutes: 20 }] };
  const ok = { leaveAt: at(5), arriveAt: at(45), transfers: 1, walkTotal: 3, finalWalk: 3, endStop: X, legs: [train(5)] };
  const { options, standard } = rankOptions([longWalk, ok], { maxWalkEnd: 15 });
  assert.equal(standard.arriveAt, at(50));
  assert.ok(!options.some((o) => o.finalWalk > 15 && !o.comparisonOnly), 'no regular card over the limit');
});
