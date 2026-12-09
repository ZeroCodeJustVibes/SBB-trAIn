import { searchStations } from './api.js';
import { plan } from './planner.js';

const $ = (id) => document.getElementById(id);
const MIN = 60_000;

// ---------------------------------------------------------------- state & settings

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('train.' + k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem('train.' + k, JSON.stringify(v)); },
};

const state = {
  from: store.get('from', null),   // {id?, name, lat, lon}
  to: store.get('to', null),
  when: 'now',
  speed: store.get('speed', 5),
  walkEnd: store.get('walkEnd', 15),
  walkStart: store.get('walkStart', 5),
  recent: store.get('recent', []),
};
let abort = null;

// ---------------------------------------------------------------- formatting

const fmtTime = (ms) => new Date(ms).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Zurich' });
const fmtDur = (ms) => {
  const m = Math.round(ms / MIN);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function kindOf(category) {
  const c = (category || '').toUpperCase();
  if (c === 'T' || c === 'TRAM') return { cls: 'tram', ico: '🚊' };
  if (['B', 'BUS', 'NFB', 'KB', 'EXB', 'NB', 'TX'].includes(c)) return { cls: 'bus', ico: '🚌' };
  if (['BAT', 'FAE', 'BAV'].includes(c)) return { cls: 'boat', ico: '⛴' };
  if (['FUN', 'PB', 'GB', 'SL', 'LB'].includes(c)) return { cls: 'train', ico: '🚡' };
  if (c === 'M') return { cls: 'train', ico: 'Ⓜ' };
  return { cls: 'train', ico: '🚆' };
}
const stationIcon = (icon) => ({ train: '🚆', tram: '🚊', bus: '🚌' }[icon] || '•');

function walkLink(from, to) {
  if (from?.lat == null || to?.lat == null) return '';
  const u = `https://www.google.com/maps/dir/?api=1&origin=${from.lat},${from.lon}&destination=${to.lat},${to.lon}&travelmode=walking`;
  return ` · <a href="${u}" target="_blank" rel="noopener">map</a>`;
}

// ---------------------------------------------------------------- autocomplete

function setupAutocomplete(key) {
  const input = $(key);
  const list = $(`${key}-suggest`);
  let items = [];
  let active = -1;
  let timer = null;
  let seq = 0;

  const render = () => {
    list.innerHTML = items.map((s, i) =>
      `<li role="option" data-i="${i}" class="${i === active ? 'active' : ''}">
        <span class="ico">${s.recent ? '🕘' : stationIcon(s.icon)}</span>${esc(s.name)}
        ${s.recent ? '<span class="hint">recent</span>' : ''}</li>`).join('');
  };
  const choose = (s) => {
    state[key] = { id: s.id, name: s.name, lat: s.lat, lon: s.lon };
    input.value = s.name;
    items = []; render();
    store.set(key, state[key]);
    state.recent = [state[key], ...state.recent.filter((r) => r.id !== s.id)].slice(0, 6);
    store.set('recent', state.recent);
  };
  const showRecent = () => {
    items = state.recent.filter((r) => r.id).map((r) => ({ ...r, recent: true }));
    active = -1; render();
  };

  input.addEventListener('focus', () => { if (!input.value.trim()) showRecent(); else input.select(); });
  input.addEventListener('input', () => {
    state[key] = null;
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { showRecent(); return; }
    items = []; render();
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const res = await searchStations(q);
        if (my !== seq) return;
        items = res.slice(0, 8); active = -1; render();
      } catch { /* ignore, user keeps typing */ }
    }, 220);
  });
  input.addEventListener('keydown', (e) => {
    if (!items.length) return;
    if (e.key === 'ArrowDown') { active = (active + 1) % items.length; render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = (active - 1 + items.length) % items.length; render(); e.preventDefault(); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(items[Math.max(active, 0)]); }
    else if (e.key === 'Escape') { items = []; render(); }
  });
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li');
    if (li) { e.preventDefault(); choose(items[+li.dataset.i]); }
  });
  input.addEventListener('blur', () => setTimeout(() => { items = []; render(); }, 150));

  return {
    /** If the user typed but didn't pick, take the best match. */
    async resolve() {
      if (state[key]) return state[key];
      const q = input.value.trim();
      if (!q) return null;
      const [best] = await searchStations(q);
      if (best) choose(best);
      return state[key];
    },
  };
}

// ---------------------------------------------------------------- results rendering

function chain(o) {
  const parts = [];
  if (o.startWalk) parts.push(`<span class="chip walk">🚶 ${o.startWalk.minutes}′</span>`);
  for (const l of o.legs) {
    if (l.type === 'ride') {
      const k = kindOf(l.category);
      parts.push(`<span class="chip ${k.cls}">${k.ico} ${esc(l.line)}</span>`);
    } else if (l.minutes) parts.push(`<span class="chip walk">🚶 ${l.minutes}′</span>`);
  }
  if (o.endWalk) parts.push(`<span class="chip walk">🚶 ${o.endWalk.minutes}′</span>`);
  return parts.join('<span class="sep">›</span>');
}

function delayTag(real, planned) {
  if (real == null || planned == null) return '';
  const d = Math.round((real - planned) / MIN);
  return d >= 1 ? ` <span class="delay">+${d}</span>` : '';
}

function detail(o, q) {
  const steps = [];
  const step = (cls, t, html) => steps.push(`<div class="step ${cls}"><div class="t">${t ? fmtTime(t) : ''}</div><div class="rail"></div><div class="what">${html}</div></div>`);

  if (o.startWalk) {
    step('walk', o.leaveAt, `Walk ${o.startWalk.minutes} min to <b>${esc(o.startWalk.to.name)}</b>${walkLink(o.startWalk.from, o.startWalk.to)}`);
  }
  for (const l of o.legs) {
    if (l.type === 'ride') {
      const k = kindOf(l.category);
      const stopsBetween = Math.max(0, l.stops.length - 2);
      step('ride', l.dep, `<b>${esc(l.from.name)}</b>${delayTag(l.dep, l.depPlanned)}
        ${l.depPlatform ? `<span class="muted"> · Pl. ${esc(l.depPlatform)}</span>` : ''}<br>
        <span class="muted">${k.ico} ${esc(l.line)} → ${esc(l.direction)}${stopsBetween ? ` · ${stopsBetween} stop${stopsBetween > 1 ? 's' : ''}` : ''}</span>`);
      step('ride', l.arr, `<b>${esc(l.to.name)}</b>${l.arrPlatform ? `<span class="muted"> · Pl. ${esc(l.arrPlatform)}</span>` : ''}
        ${l.truncated ? '<br><span class="badge good">get off here</span>' : ''}`);
    } else {
      step('walk', l.dep, `Walk ${l.minutes ?? '?'} min to <b>${esc(l.to.name)}</b>${walkLink(l.from, l.to)}`);
    }
  }
  if (o.endWalk) {
    step('walk', o.arriveAt - o.endWalk.minutes * MIN, `Walk ~${o.endWalk.minutes} min to <b>${esc(q.dest.name)}</b>${walkLink(o.endWalk.from, o.endWalk.to)}`);
  }
  step('end', o.arriveAt, `<b>Arrive ${esc(q.dest.name)}</b>`);
  return steps.join('');
}

function renderResults(res, q) {
  const box = $('results');
  if (!res.options.length) {
    box.innerHTML = `<div class="card empty">No connections found. Try allowing more walking or another time.</div>`;
    return;
  }
  const fastest = res.options.find((o) => !o.comparisonOnly);
  const std = res.standard;
  box.innerHTML = res.options.map((o, i) => {
    const badges = [];
    if (o === fastest) badges.push('<span class="badge good">⚡ Fastest arrival</span>');
    if (std && !o.isStandard && o.arriveAt < std.arriveAt) {
      badges.push(`<span class="badge good">${Math.round((std.arriveAt - o.arriveAt) / MIN)} min earlier than SBB app route</span>`);
    }
    if (std && o.isStandard && o.arriveAt === std.arriveAt && o.leaveAt === std.leaveAt) {
      badges.push(`<span class="badge sbb">${o === fastest ? 'Same as SBB app' : 'What the SBB app suggests'}</span>`);
    }
    if (o.walkOnly) badges.push('<span class="badge">Just walk</span>');
    if (o.comparisonOnly) badges.push('<span class="badge">For comparison</span>');

    const lastRide = [...o.legs].reverse().find((l) => l.type === 'ride');
    const firstRide = o.legs.find((l) => l.type === 'ride');
    const sub = [];
    if (o.startWalk || !q.origin.id) sub.push(`Leave <b>${fmtTime(o.leaveAt)}</b>`);
    if (firstRide && o.startWalk) sub.push(`board at <b>${esc(firstRide.from.name)}</b>`);
    if (lastRide && o.endWalk) sub.push(`get off at <b>${esc(lastRide.to.name)}</b>`);
    sub.push(o.transfers === 0 ? 'no changes' : `${o.transfers} change${o.transfers > 1 ? 's' : ''}`);
    if (o.walkTotal) sub.push(`${o.walkTotal} min walking`);
    if (o.sbbSameTrain) {
      sub.push(`SBB app routes this train to arrive <b>${fmtTime(o.sbbSameTrain.arriveAt)}</b>
        (${Math.round((o.sbbSameTrain.arriveAt - o.arriveAt) / MIN)} min later)`);
    }

    return `<article class="card opt ${o === fastest ? 'best' : ''} ${o.comparisonOnly ? 'cmp' : ''}" data-i="${i}">
      <div class="badges">${badges.join('')}</div>
      <div class="times"><span class="big">${fmtTime(o.leaveAt)} → ${fmtTime(o.arriveAt)}</span>
        <span class="dur">${fmtDur(o.arriveAt - o.leaveAt)}</span></div>
      <div class="chain">${o.walkOnly ? `<span class="chip walk">🚶 ${o.endWalk.minutes}′ walk</span>` : chain(o)}</div>
      <div class="sub">${sub.join(' · ')}</div>
      <div class="detail">${detail(o, q)}</div>
    </article>`;
  }).join('') + `<div class="stats">Compared ${res.stats.raw} variants · start: ${esc(res.stats.startStations.join(', '))}
    · end: ${esc(res.stats.endStations.join(', '))}</div>`;
}

// ---------------------------------------------------------------- wiring

function setStatus(text, kind = '') {
  const el = $('status');
  el.className = 'status ' + kind;
  el.innerHTML = kind === 'busy' ? `<span class="spin"></span>${esc(text)}` : esc(text);
}

function initControls() {
  const from = setupAutocomplete('from');
  const to = setupAutocomplete('to');
  if (state.from) $('from').value = state.from.name;
  if (state.to) $('to').value = state.to.name;

  // sliders
  for (const k of ['walkEnd', 'walkStart']) {
    const el = $(k);
    el.value = state[k];
    $(k + 'Out').textContent = state[k];
    el.addEventListener('input', () => { state[k] = +el.value; $(k + 'Out').textContent = el.value; store.set(k, state[k]); });
  }
  // speed
  document.querySelectorAll('[data-speed]').forEach((b) => {
    b.classList.toggle('active', +b.dataset.speed === state.speed);
    b.addEventListener('click', () => {
      state.speed = +b.dataset.speed; store.set('speed', state.speed);
      document.querySelectorAll('[data-speed]').forEach((x) => x.classList.toggle('active', x === b));
    });
  });
  // now / later
  document.querySelectorAll('[data-when]').forEach((b) => b.addEventListener('click', () => {
    state.when = b.dataset.when;
    document.querySelectorAll('[data-when]').forEach((x) => x.classList.toggle('active', x === b));
    const dt = $('datetime');
    dt.hidden = state.when !== 'later';
    if (!dt.hidden && !dt.value) {
      const d = new Date(Date.now() + 15 * MIN - new Date().getTimezoneOffset() * MIN);
      dt.value = d.toISOString().slice(0, 16);
    }
  }));
  // swap
  $('swap').addEventListener('click', () => {
    [state.from, state.to] = [state.to, state.from];
    [$('from').value, $('to').value] = [$('to').value, $('from').value];
    store.set('from', state.from); store.set('to', state.to);
  });
  // GPS
  $('locate').addEventListener('click', () => {
    if (!navigator.geolocation) return setStatus('Location not available on this device.', 'error');
    $('locate').classList.add('busy');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        $('locate').classList.remove('busy');
        state.from = { name: 'My location', lat: p.coords.latitude, lon: p.coords.longitude };
        $('from').value = 'My location';
        setStatus('');
      },
      (err) => { $('locate').classList.remove('busy'); setStatus('Could not get your location: ' + err.message, 'error'); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  });
  // open/close result cards
  $('results').addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    e.target.closest('.opt')?.classList.toggle('open');
  });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    abort?.abort();
    abort = new AbortController();
    const btn = $('go');
    btn.disabled = true;
    $('results').innerHTML = '';
    try {
      setStatus('Resolving stations…', 'busy');
      const [o, d] = await Promise.all([from.resolve(), to.resolve()]);
      if (!o) throw new Error('Please choose a start.');
      if (!d || !d.id) throw new Error('Please choose a destination station.');
      if (o.id && o.id === d.id) throw new Error('Start and destination are the same.');

      const isNow = state.when === 'now';
      const departAt = isNow ? Date.now() : new Date($('datetime').value).getTime();
      if (isNaN(departAt)) throw new Error('Please pick a departure time.');
      const q = { origin: o, dest: d, departAt, isNow, maxWalkStart: state.walkStart, maxWalkEnd: state.walkEnd, speed: state.speed };
      const t0 = performance.now();
      const res = await plan(q, { onProgress: (t) => setStatus(t, 'busy'), signal: abort.signal });
      renderResults(res, q);
      setStatus(`Searched ${res.stats.queries} routes in ${((performance.now() - t0) / 1000).toFixed(1)} s.${res.stats.failures ? ` (${res.stats.failures} failed)` : ''}`);
      $('results').querySelector('.opt.best')?.classList.add('open');
    } catch (err) {
      if (err.name !== 'AbortError') setStatus(err.message || String(err), 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

initControls();
