import { LineChart, sparkline } from './chart.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => Date.now() / 1000;
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

const state = {
  nodes: new Map(),
  settings: null,
  meta: {},
  wsOk: false,
  spark: new Map(), // id -> { points, since, until, bucket, at, range }
  insights: null,   // last /api/insights response
  page: { name: null },
};

const INTERVALS = [2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const RANGES = ['1h', '6h', '24h', '7d', '30d', '90d'];
const ACCENTS = [
  ['#3e6ae1', 'Blue'], ['#e8eaed', 'Silver'], ['#e82127', 'Red'],
  ['#2fbf71', 'Green'], ['#f2a93b', 'Amber'], ['#9b6bff', 'Violet'],
];
const PRESSURE = { hPa: 1, kPa: 0.1, inHg: 0.0295299830714, mmHg: 0.750061683 };
const P_DIGITS = { hPa: 1, kPa: 2, inHg: 2, mmHg: 1 };

const ICON = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2.5"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v8"/><path d="M6.3 7.3a8 8 0 1 0 11.4 0"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  wind: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h11a3 3 0 1 0-3-3"/><path d="M3 12h16a3 3 0 1 1-3 3"/><path d="M3 16h7"/></svg>',
  drop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11Z"/></svg>',
  rise: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 17 17 5"/><path d="M8 5h9v9"/></svg>',
  fall: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7l12 12"/><path d="M17 10v9H8"/></svg>',
  steady: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15"/><path d="m14 7 5 5-5 5"/></svg>',
  closed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M12 3v18M5 12h14"/></svg>',
};

// Categorical series colours (CSS vars, stepped per theme in app.css). Colour
// follows the node: each selected node keeps its slot until it is deselected.
const SERIES = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];

// ---------------------------------------------------------------------------
// Units & formatting
// ---------------------------------------------------------------------------
const S = () => state.settings;
const U = {
  t: (c) => (c == null ? null : S().temp_unit === 'F' ? c * 9 / 5 + 32 : c),
  tBack: (v) => (v == null ? null : S().temp_unit === 'F' ? (v - 32) * 5 / 9 : v),
  tDelta: (c) => (S().temp_unit === 'F' ? c * 9 / 5 : c),
  tDeltaBack: (v) => (S().temp_unit === 'F' ? v * 5 / 9 : v),
  tUnit: () => (S().temp_unit === 'F' ? '°F' : '°C'),
  p: (h) => (h == null ? null : h * PRESSURE[S().pressure_unit]),
  pDelta: (h) => h * PRESSURE[S().pressure_unit],
  pDeltaBack: (v) => v / PRESSURE[S().pressure_unit],
  pUnit: () => S().pressure_unit,
  pDigits: () => P_DIGITS[S().pressure_unit],
};
// U+2212 minus reads better than a hyphen at light font weights
const num = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d).replace(/^-/, '\u2212'));
const dbm = (v) => (v == null ? '—' : String(v).replace(/^-/, '\u2212'));
const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

function dewPoint(t, h) {
  if (t == null || h == null || h <= 0) return null;
  const a = 17.62, b = 243.12;
  const g = Math.log(h / 100) + (a * t) / (b + t);
  return (b * g) / (a - g);
}

/** Water vapour density in g/m³ - comparable between rooms at different temperatures. */
function absHumidity(t, h) {
  if (t == null || h == null) return null;
  return (6.112 * Math.exp((17.67 * t) / (t + 243.5)) * h * 2.1674) / (273.15 + t);
}

const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const dayLabel = (s, opts = { month: 'short', day: 'numeric' }) => parseDate(s).toLocaleDateString([], opts);
const timeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } };

function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, now() - ts);
  if (s < 5) return 'now';
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function duration(sec) {
  if (sec == null) return '—';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

const intervalLabel = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${+(s / 60).toFixed(1)}m` : `${+(s / 3600).toFixed(1)}h`);
const hour12 = () => S().time_format === '12h';
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: hour12() });
const dateShort = (ts) => new Date(ts * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
const dateTime = (ts) => (ts ? `${dateShort(ts)}, ${clock(ts)}` : '—');
const axisTime = (ts, span) => (span <= 2 * 86400 ? clock(ts) : dateShort(ts));
const tipTime = (ts) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: hour12() });

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Still up?' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function signal(rssi) {
  if (rssi == null) return { bars: 0, label: '—' };
  if (rssi >= -55) return { bars: 4, label: 'Excellent' };
  if (rssi >= -65) return { bars: 3, label: 'Good' };
  if (rssi >= -75) return { bars: 2, label: 'Fair' };
  return { bars: 1, label: 'Weak' };
}
const barsHtml = (n) => `<span class="bars" aria-hidden="true">${[4, 7, 10, 12].map((h, i) => `<i class="${i < n ? 'on' : ''}" style="height:${h}px"></i>`).join('')}</span>`;

const humidityLabel = (h) => (h == null ? '' : h < 30 ? 'Dry' : h <= 60 ? 'Comfortable' : h <= 70 ? 'Humid' : 'Very humid');
const dewLabel = (d) => (d == null ? '' : d < 10 ? 'Crisp' : d < 16 ? 'Comfortable' : d < 18 ? 'Sticky' : d < 21 ? 'Muggy' : 'Oppressive');

function alertsFor(n) {
  const out = [];
  const { alerts: a, last: l } = n;
  const T = (c) => `${num(U.t(c))}°`;
  if (l.t != null && a.t_max != null && l.t > a.t_max) out.push({ dir: 'up', text: `Above ${T(a.t_max)}` });
  if (l.t != null && a.t_min != null && l.t < a.t_min) out.push({ dir: 'down', text: `Below ${T(a.t_min)}` });
  if (l.h != null && a.h_max != null && l.h > a.h_max) out.push({ dir: 'up', text: `RH above ${num(a.h_max, 0)}%` });
  if (l.h != null && a.h_min != null && l.h < a.h_min) out.push({ dir: 'down', text: `RH below ${num(a.h_min, 0)}%` });
  return out;
}

// ---------------------------------------------------------------------------
// Climate insights (numbers come from /api/insights; wording lives here so units apply)
// ---------------------------------------------------------------------------
const TREND = {
  rising_fast: { icon: 'rise', label: 'Rising fast', hint: 'Clearing, possibly windy' },
  rising: { icon: 'rise', label: 'Rising', hint: 'Settled weather ahead' },
  steady: { icon: 'steady', label: 'Steady', hint: 'No change expected' },
  falling: { icon: 'fall', label: 'Falling', hint: 'Weather may turn' },
  falling_fast: { icon: 'fall', label: 'Falling fast', hint: 'Unsettled weather likely' },
};
const DAMP = { ok: 'Low', elevated: 'Elevated', high: 'High' };
const nodeHref = (id) => `#/node/${encodeURIComponent(id)}`;
const pDeltaText = (d) => `${d > 0 ? '+' : ''}${num(U.pDelta(d), U.pDigits())} ${U.pUnit()}`;

/** The node whose pressure trend stands for the local weather: outdoor first, then any. */
function pressureRef(ins) {
  const withTrend = [...state.nodes.values()]
    .filter((n) => ins.nodes[n.id]?.pressure?.trend)
    .sort((a, b) => (b.outdoor - a.outdoor) || byDisplayName(a, b));
  return withTrend[0] ? { node: withTrend[0], pressure: ins.nodes[withTrend[0].id].pressure } : null;
}

/** Only what is worth acting on right now, most urgent first. */
function insightChips(ins) {
  const out = [];
  for (const n of state.nodes.values()) {
    const i = ins.nodes[n.id];
    if (!i || !n.online) continue;
    if (i.damp && i.damp.level !== 'ok') {
      out.push({ rank: i.damp.level === 'high' ? 0 : 1, cls: i.damp.level === 'high' ? 'crit' : 'warn', icon: 'drop', id: n.id,
        text: `${displayName(n)} · ${DAMP[i.damp.level]} damp risk, ${num(i.damp.hours)} h above ${i.damp.threshold}% in 24 h` });
    }
    if (i.vent?.action === 'open') {
      out.push({ rank: 2, cls: 'info', icon: 'wind', id: n.id,
        text: `${displayName(n)} · Open a window: humidity would drop to ~${num(i.vent.rh_after, 0)}%${i.vent.brief ? ', 5–10 min is enough' : ''}` });
    } else if (i.vent?.action === 'closed') {
      out.push({ rank: 2, cls: '', icon: 'closed', id: n.id, text: `${displayName(n)} · Keep windows closed: it's damper outside` });
    }
  }
  const ref = pressureRef(ins);
  if (ref && ref.pressure.trend !== 'steady') {
    const tr = TREND[ref.pressure.trend];
    out.push({ rank: 3, cls: '', icon: tr.icon, id: ref.node.id, text: `Pressure ${tr.label.toLowerCase()} · ${tr.hint}` });
  }
  return out.sort((a, b) => a.rank - b.rank);
}

// Nodes are known by where they are; the node's own name is the fallback.
const displayName = (n) => n.location || n.name;
const byDisplayName = (a, b) => displayName(a).localeCompare(displayName(b));

const sensorLabel = (s) => (s ? s.toUpperCase().replace('+', ' + ') : 'Unknown sensor');

// ---------------------------------------------------------------------------
// API, toast, theme
// ---------------------------------------------------------------------------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      msg = typeof j.detail === 'string' ? j.detail : (j.detail?.[0]?.msg ?? msg);
    } catch { /* not json */ }
    throw new Error(msg);
  }
  return res.json();
}

let toastTimer;
function toast(msg, err = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('err', err);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function applyTheme() {
  const s = S();
  const root = document.documentElement;
  root.dataset.theme = s.theme;
  root.style.setProperty('--accent', s.accent);
  const n = parseInt(s.accent.slice(1), 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  root.style.setProperty('--accent-ink', lum > 0.6 ? '#111318' : '#ffffff');
  requestAnimationFrame(() => {
    $('meta[name="theme-color"]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim() || '#0a0b0d';
    state.page.chart?.draw();
  });
}

function renderLink() {
  const el = $('#link-state');
  const dot = $('.dot', el), label = $('span', el);
  let cls = '', text = 'Reconnecting';
  if (state.wsOk && state.meta.mqtt) { cls = 'on'; text = 'MQTT · Live'; }
  else if (state.wsOk && state.meta.demo) { cls = 'warn'; text = 'Demo mode'; }
  else if (state.wsOk) { cls = 'off'; text = 'Broker offline'; }
  dot.className = `dot ${cls}`;
  label.textContent = text;
  el.classList.toggle('live', cls === 'on');
}

// ---------------------------------------------------------------------------
// Live connection
// ---------------------------------------------------------------------------
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  let ping;
  ws.onopen = () => {
    state.wsOk = true;
    renderLink();
    ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
  };
  ws.onclose = () => {
    state.wsOk = false;
    clearInterval(ping);
    renderLink();
    setTimeout(connect, 2500);
  };
  ws.onmessage = (e) => {
    try { handle(JSON.parse(e.data)); } catch (err) { console.error(err); }
  };
}

function handle(msg) {
  const page = state.page;
  switch (msg.type) {
    case 'hello':
      state.nodes = new Map(msg.nodes.map((n) => [n.id, n]));
      state.settings = msg.settings;
      state.meta = { ...state.meta, ...msg.meta };
      applyTheme();
      renderLink();
      if (page.name === 'dash') renderDash();
      else if (page.name === 'node') updateNodeLive();
      else if (page.name === 'compare') renderCompareChips();
      else if (page.name === 'compare-empty' && state.nodes.size) route();
      break;
    case 'reading':
    case 'node': {
      const prev = state.nodes.get(msg.node.id);
      state.nodes.set(msg.node.id, msg.node);
      if (page.name === 'dash') {
        if (!prev) renderDash();
        else updateCard(msg.node);
        if (prev && (prev.outdoor !== msg.node.outdoor || prev.online !== msg.node.online)) loadInsights();
      } else if (page.name === 'node' && page.id === msg.node.id) {
        updateNodeLive();
        if (msg.type === 'reading') pushLivePoint(msg.node);
      } else if (page.name === 'compare') {
        if (!prev || displayName(prev) !== displayName(msg.node) || prev.outdoor !== msg.node.outdoor) renderCompareChips();
        renderCompareTable();
      } else if (page.name === 'compare-empty') {
        route(); // first node arrived
      }
      break;
    }
    case 'removed':
      state.nodes.delete(msg.id);
      state.spark.delete(msg.id);
      if (page.name === 'dash') renderDash();
      else if (page.name === 'node' && page.id === msg.id) location.hash = '#/';
      else if (page.name === 'compare') toggleCompare(msg.id, false);
      break;
    case 'settings':
      state.settings = msg.settings;
      applyTheme();
      if (page.name === 'dash') renderDash();
      else if (page.name === 'settings') renderSettings();
      else if (page.name === 'node') { updateNodeLive(); drawChart(); renderClimate(); renderDaily(); loadInsights(); }
      else if (page.name === 'compare') {
        if (!weatherOn()) toggleCompare(WEATHER_ID, false);
        else if (page.slots.includes(WEATHER_ID)) loadCompare([WEATHER_ID]); // the place may have changed
        renderCompareChips();
        drawCompare();
      }
      break;
    case 'meta':
      state.meta = { ...state.meta, ...msg.meta };
      renderLink();
      if (page.name === 'node') updateNodeLive();
      break;
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
function route() {
  state.page.chart?.destroy();
  clearInterval(state.page.timer);
  clearInterval(state.page.reload);
  const h = location.hash.slice(1) || '/';
  if (h.startsWith('/node/')) renderNode(decodeURIComponent(h.slice(6)));
  else if (h === '/settings') renderSettings();
  else if (h === '/compare' || h.startsWith('/compare?')) renderCompare(new URLSearchParams(h.split('?')[1] || ''));
  else renderDash();
  const nav = state.page.name === 'settings' ? 'settings' : state.page.name?.startsWith('compare') ? 'compare' : 'dash';
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === nav));
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
function sortedNodes() {
  const list = [...state.nodes.values()];
  const by = S().sort_by;
  const cmpName = (a, b) => a.name.localeCompare(b.name);
  if (by === 'location') return list.sort((a, b) => a.location.localeCompare(b.location) || cmpName(a, b));
  if (by === 'temperature') return list.sort((a, b) => (b.last.t ?? -999) - (a.last.t ?? -999));
  if (by === 'recent') return list.sort((a, b) => (b.last_seen ?? 0) - (a.last_seen ?? 0));
  return list.sort(cmpName);
}

function heroHtml(nodes) {
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const reporting = nodes.filter((n) => n.online && n.last.t != null);
  // humidity and spread describe the house, so outdoor nodes are left out
  const live = reporting.filter((n) => !n.outdoor);
  const outside = reporting.filter((n) => n.outdoor);
  const temps = live.map((n) => n.last.t);
  const hums = live.map((n) => n.last.h).filter((v) => v != null);
  const hAvg = avg(hums);
  const tOut = avg(outside.map((n) => n.last.t));
  const hOut = avg(outside.map((n) => n.last.h).filter((v) => v != null));
  const lo = temps.length ? Math.min(...temps) : null, hi = temps.length ? Math.max(...temps) : null;
  return `
    <div>
      <div class="eyebrow">${new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</div>
      <div class="big">${greeting()}</div>
      <div class="caption">${!nodes.length ? 'No nodes yet' : reporting.length === nodes.length ? `All ${nodes.length} node${nodes.length === 1 ? ' is' : 's are'} reporting` : `${reporting.length} of ${nodes.length} nodes reporting`}</div>
    </div>
    <div class="summary">
      <div><div class="k">Healthy</div><div class="v">${nodes.filter((n) => n.online).length}<small>/ ${nodes.length}</small></div></div>
      <div><div class="k">Humidity</div><div class="v">${num(hAvg, 0)}<small>%</small></div></div>
      <div><div class="k">Spread</div><div class="v">${lo == null ? '—' : `${num(U.t(lo))}–${num(U.t(hi))}`}<small class="deg">°</small></div></div>
      ${outsideStat(nodes, tOut, hOut)}
    </div>`;
}

/** Outside conditions from the online weather feed, when that is what insights are using. */
const weatherRef = () => (S().insights && state.insights?.outdoor?.source === 'weather' ? state.insights.outdoor : null);
const weatherFrom = (w) => `${w.provider}${w.place ? ` · ${w.place}` : ''}`;

/** Temperature, then RH as a smaller reading marked with a drop (left out when there is none). */
const outsideValue = (t, h) => `<div class="v pair"><span>${num(U.t(t))}<small class="deg">°</small></span>${h == null ? ''
  : `<span class="rh" title="Relative humidity">${ICON.drop}${num(h, 0)}<small>%</small></span>`}</div>`;

function outsideStat(nodes, tOut, hOut) {
  if (nodes.some((n) => n.outdoor)) {
    return `<div><div class="k">Outside</div>${outsideValue(tOut, hOut)}</div>`;
  }
  const w = weatherRef();
  if (!w) return '';
  return `<div title="${esc(`Online weather: ${weatherFrom(w)}, updated ${clock(w.ts)}`)}"><div class="k">Weather</div>${outsideValue(w.t, w.h)}</div>`;
}

async function loadInsights() {
  const page = state.page;
  if (!S().insights) {
    state.insights = null;
    return;
  }
  try {
    state.insights = await api('/api/insights');
    if (state.page !== page) return;
    if (page.name === 'dash') {
      renderInsightStrip();
      const hero = $('#dash-hero');
      if (hero) hero.innerHTML = heroHtml(sortedNodes()); // the weather stat depends on insights
    } else if (page.name === 'node') renderClimate();
  } catch { /* keep showing the last result */ }
}

function renderInsightStrip() {
  const el = $('#insights');
  const ins = state.insights;
  if (!el) return;
  if (!ins?.enabled || !S().insights) { el.classList.add('hidden'); return; }
  const chips = insightChips(ins);
  el.innerHTML = chips.map((c) =>
    `<a class="chip ${c.cls}" href="${nodeHref(c.id)}">${ICON[c.icon]}${esc(c.text)}</a>`).join('');
  el.classList.toggle('hidden', !chips.length);
}

const SPARK_REFRESH = 120; // seconds before loadSparks refetches a card's history

/** A card's sparkline: its history, broken at gaps, ending on the latest reading. */
function sparkFor(n) {
  const sp = state.spark.get(n.id);
  if (!sp) return '<svg class="spark" viewBox="0 0 100 32" aria-hidden="true"></svg>';
  const span = sp.until - sp.since;
  const ts = Math.floor(n.last.ts || 0);
  const until = Math.max(sp.until, ts), since = until - span;
  const gap = Math.max(sp.bucket * 3, (n.interval || 30) * 3, (S().resolution || 0) * 3, 90);
  // buckets are stamped at their start, so the first one usually starts just before the window
  const pts = sp.points.filter(([t]) => t + sp.bucket > since).map(([t, v]) => [t, U.t(v)]);
  return sparkline(pts, since, until, {
    gap,
    live: n.last.t == null ? null : [ts, U.t(n.last.t)],
    // the history can be a refresh old and its last bucket is stamped at its start
    liveGap: gap + sp.bucket + SPARK_REFRESH,
  });
}

function cardHtml(n) {
  const alerts = n.online ? alertsFor(n) : [];
  const dot = n.online ? 'on' : n.last_seen ? 'off' : '';
  const p = n.last.p;
  const dew = dewPoint(n.last.t, n.last.h);
  return `
  <a class="card node-card ${n.online ? '' : 'stale'} ${alerts.length ? 'alert' : ''}" href="#/node/${encodeURIComponent(n.id)}" data-id="${esc(n.id)}">
    <div class="top">
      <div>
        <div class="name">${esc(displayName(n))}</div>
        <div class="loc">${n.outdoor ? '<span class="tag">Outdoor</span>' : ''}${esc(n.location ? n.name : n.id)}</div>
      </div>
      ${alerts.length
        ? `<span class="chip warn">${ICON.alert}${esc(alerts[0].text)}</span>`
        : `<div class="seen"><i class="dot ${dot}"></i><span data-seen="${n.online && !n.sleeping ? n.last_seen ?? '' : ''}">${n.sleeping ? 'Sleeping' : n.online ? ago(n.last_seen) : 'Offline'}</span></div>`}
    </div>
    <div class="temp"><span>${num(U.t(n.last.t))}</span><span class="unit">${U.tUnit()}</span></div>
    <div class="metrics">
      <div class="metric"><div class="k">Humidity</div><div class="v">${num(n.last.h, 0)}<small>%</small></div></div>
      ${p != null
        ? `<div class="metric"><div class="k">Pressure</div><div class="v">${num(U.p(p), U.pUnit() === 'hPa' ? 0 : U.pDigits())}<small>${U.pUnit()}</small></div></div>`
        : `<div class="metric"><div class="k">Dew pt</div><div class="v">${num(U.t(dew))}<small class="deg">°</small></div></div>`}
      ${p != null
        ? `<div class="metric"><div class="k">Dew pt</div><div class="v">${num(U.t(dew))}<small class="deg">°</small></div></div>`
        : `<div class="metric"><div class="k">Signal</div><div class="v">${dbm(n.rssi)}<small>dBm</small></div></div>`}
    </div>
    ${sparkFor(n)}
    <div class="foot"><span>${esc(sensorLabel(n.sensor))}</span><span>${n.interval ? `every ${intervalLabel(n.interval)}` : ''}</span></div>
  </a>`;
}

function emptyHtml() {
  const host = location.hostname || 'this-pi';
  return `
  <section class="card empty">
    <span class="mark" aria-hidden="true"></span>
    <div class="eyebrow">No nodes yet</div>
    <h2 style="margin-top:8px">Waiting for the first report</h2>
    <p>Nodes appear here automatically the moment they publish to the broker. To add one:</p>
    <ol>
      <li>Flash an ESP32-C3 with the <code>murmur-node</code> firmware.</li>
      <li>Join its Wi-Fi network <code>Murmur-XXXXXX</code> from your phone.</li>
      <li>Pick the sensor, enter your Wi-Fi, and set the broker to <code>${esc(host)}</code> port <code>1883</code>.</li>
    </ol>
  </section>`;
}

function renderDash() {
  // also called in place (new node, settings, reconnect), so stop the last render's timers
  clearInterval(state.page.timer);
  clearInterval(state.page.reload);
  state.page = { name: 'dash' };
  const view = $('#view');
  const nodes = sortedNodes();
  if (!nodes.length) {
    view.innerHTML = emptyHtml();
    return;
  }
  view.innerHTML = `
    <section class="dash-hero" id="dash-hero">${heroHtml(nodes)}</section>
    <div class="insights hidden" id="insights" aria-label="Climate insights"></div>
    <div class="section-title"><h2>Nodes</h2><span class="mono faint">${nodes.length} REGISTERED · TREND ${S().spark_range.toUpperCase()}</span></div>
    <div class="grid" id="grid">${nodes.map(cardHtml).join('')}</div>
    <svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
      <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" style="stop-color:var(--accent);stop-opacity:.28"/>
        <stop offset="1" style="stop-color:var(--accent);stop-opacity:0"/>
      </linearGradient></defs></svg>`;
  renderInsightStrip();
  loadSparks();
  loadInsights();
  state.page.timer = setInterval(() => {
    $$('[data-seen]').forEach((el) => { if (el.dataset.seen && el.textContent !== 'Offline') el.textContent = ago(+el.dataset.seen); });
    loadSparks();
  }, 5000);
  state.page.reload = setInterval(loadInsights, 60000);
}

function updateCard(n) {
  const el = $(`.node-card[data-id="${CSS.escape(n.id)}"]`);
  if (el) el.outerHTML = cardHtml(n);
  const hero = $('#dash-hero');
  if (hero) hero.innerHTML = heroHtml([...state.nodes.values()]);
}

async function loadSparks() {
  const range = S().spark_range;
  const stale = [...state.nodes.values()].filter((n) => {
    const sp = state.spark.get(n.id);
    return !sp || sp.range !== range || now() - sp.at > SPARK_REFRESH;
  });
  await Promise.all(stale.map(async (n) => {
    try {
      const h = await api(`/api/nodes/${encodeURIComponent(n.id)}/history?range=${range}&points=60`);
      state.spark.set(n.id, { points: h.points.map((p) => [p[0], p[1]]), since: h.since, until: h.until, bucket: h.bucket, at: now(), range });
      const el = $(`.node-card[data-id="${CSS.escape(n.id)}"] .spark`);
      if (el) el.outerHTML = sparkFor(n);
    } catch { /* node may have been removed */ }
  }));
}

// ---------------------------------------------------------------------------
// Node detail
// ---------------------------------------------------------------------------
const G = { min: -10, max: 40, r: 84, cx: 100, cy: 100 };
const polar = (deg, r) => [G.cx + r * Math.cos((deg * Math.PI) / 180), G.cy + r * Math.sin((deg * Math.PI) / 180)];

function gaugeSvg() {
  const [sx, sy] = polar(135, G.r), [ex, ey] = polar(45, G.r);
  const ticks = [];
  for (let i = 0; i <= 50; i++) {
    const a = 135 + (270 * i) / 50;
    const major = i % 10 === 0;
    const [x1, y1] = polar(a, G.r + 9), [x2, y2] = polar(a, G.r + (major ? 15 : 12));
    ticks.push(`<line class="tick ${major ? 'major' : ''}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`);
  }
  const arc = `M${sx.toFixed(2)} ${sy.toFixed(2)} A${G.r} ${G.r} 0 1 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`;
  return `
    <svg viewBox="0 0 200 200" role="img" aria-label="Temperature gauge">
      ${ticks.join('')}
      <path class="track" d="${arc}" pathLength="100"/>
      <path class="value" id="g-value" d="${arc}" pathLength="100" stroke-dasharray="100 100" stroke-dashoffset="100"/>
      <circle class="knob" id="g-knob" r="6" cx="${sx.toFixed(2)}" cy="${sy.toFixed(2)}"/>
      <text class="scale" id="g-lo" x="${sx - 2}" y="${sy + 22}" text-anchor="middle"></text>
      <text class="scale" id="g-hi" x="${ex + 2}" y="${ey + 22}" text-anchor="middle"></text>
    </svg>`;
}

function nodeHtml(n) {
  const id = esc(n.id);
  const r = state.page.range;
  return `
  <a class="back" href="#/">${ICON.back}All nodes</a>
  <header class="node-head">
    <div>
      <div class="eyebrow">${id}</div>
      <h1 id="n-name">${esc(n.location || n.name)}</h1>
      <div class="sub" id="n-sub"></div>
    </div>
    <div class="head-actions">
      <button class="btn" data-cmd="identify" title="Blink the node's LED for 10 seconds">${ICON.pulse}Identify</button>
      <button class="btn" data-cmd="read" title="Take a reading now">${ICON.refresh}Read now</button>
    </div>
  </header>

  <section class="card hero">
    <div class="gauge-wrap">
      <div class="gauge">
        ${gaugeSvg()}
        <div class="readout">
          <div class="eyebrow">Temperature</div>
          <div class="t"><span id="g-temp">—</span><span class="unit" id="g-unit"></span></div>
          <div class="lbl eyebrow" id="g-sub"></div>
        </div>
      </div>
    </div>
    <div class="tiles" id="tiles"></div>
  </section>

  <section class="card chart-card">
    <div class="chart-head">
      <div class="seg" id="metric-seg">
        <button data-metric="t">Temperature</button>
        <button data-metric="h">Humidity</button>
        <button data-metric="p">Pressure</button>
      </div>
      <div class="seg mono" id="range-seg">
        ${RANGES.map((x) => `<button data-range="${x}" class="${x === r ? 'on' : ''}">${x.toUpperCase()}</button>`).join('')}
      </div>
    </div>
    <div class="chart-wrap" id="chart">
      <canvas aria-label="History chart"></canvas>
      <div class="tip"></div>
      <div class="chart-empty hidden">No readings in this window yet</div>
    </div>
    <div class="stats" id="stats"></div>
  </section>

  <section class="card card-pad ${S().insights ? '' : 'hidden'}" id="climate-card" style="margin-top:14px">
    <h3>Climate</h3>
    <div class="ins-grid" id="climate"></div>
  </section>

  <section class="card card-pad" style="margin-top:14px">
    <div class="card-head">
      <h3>By day</h3>
      <div class="seg" id="day-seg">
        <button data-dm="t" class="on">Temperature</button>
        <button data-dm="h">Humidity</button>
      </div>
    </div>
    <div class="records" id="records"></div>
    <div class="heat-box"><div class="heat-wrap" id="heat"></div><div class="tip" id="heat-tip"></div></div>
    <div class="heat-foot" id="heat-foot"></div>
  </section>

  <div class="two-col">
    <section class="card card-pad">
      <h3>Device</h3>
      <div class="slider">
        <div class="slider-head">
          <div><div class="label">Report interval</div><div class="hint faint" id="iv-hint" style="font-size:12.5px">Pushed to the node over MQTT</div></div>
          <div class="val" id="iv-val"></div>
        </div>
        <input type="range" id="iv" min="0" max="${INTERVALS.length - 1}" step="1">
        <div class="ticks"><span>2s</span><span>30s</span><span>5m</span><span>1h</span></div>
      </div>
      <div class="row" style="margin-top:18px;border-top:1px solid var(--line);padding-top:14px">
        <div><div class="label">Battery mode</div><div class="hint" id="battery-hint"></div></div>
        <label class="switch"><input type="checkbox" id="battery" aria-label="Battery mode"><span></span></label>
      </div>
      <div class="row" style="margin-top:18px;border-top:1px solid var(--line);padding-top:14px">
        <div><div class="label">Status LED</div><div class="hint">Blink on every report</div></div>
        <label class="switch"><input type="checkbox" id="led"><span></span></label>
      </div>
      <div class="btn-row" style="margin-top:6px">
        <button class="btn danger" data-cmd="reboot">${ICON.power}Reboot node</button>
      </div>
      <dl class="kv" id="kv"></dl>
    </section>

    <section class="card card-pad">
      <h3>Configuration</h3>
      <form id="cfg" autocomplete="off">
        <div class="form-grid">
          <div class="field"><label for="f-name">Name</label><input class="input" id="f-name" name="name" maxlength="48" required></div>
          <div class="field"><label for="f-loc">Location</label><input class="input" id="f-loc" name="location" maxlength="48" placeholder="e.g. Upstairs"></div>
        </div>
        <div class="row" style="margin-top:16px">
          <div><div class="label">Outdoor sensor</div><div class="hint">Left out of the dashboard's humidity and spread, and used as the outside reference for ventilation advice</div></div>
          <label class="switch"><input type="checkbox" name="outdoor" aria-label="Outdoor sensor"><span></span></label>
        </div>
        <div class="form-sub">Calibration offset</div>
        <div class="form-grid three">
          <div class="field"><label>Temp</label><div class="input-unit"><input class="input" name="t_off" type="number" step="0.1"><span data-u="t"></span></div></div>
          <div class="field"><label>Humidity</label><div class="input-unit"><input class="input" name="h_off" type="number" step="0.5"><span>%</span></div></div>
          <div class="field"><label>Pressure</label><div class="input-unit"><input class="input" name="p_off" type="number" step="0.1"><span data-u="p"></span></div></div>
        </div>
        <div class="form-sub">Alert thresholds</div>
        <div class="form-grid">
          <div class="field"><label>Temp min</label><div class="input-unit"><input class="input" name="t_min" type="number" step="0.5" placeholder="Off"><span data-u="t"></span></div></div>
          <div class="field"><label>Temp max</label><div class="input-unit"><input class="input" name="t_max" type="number" step="0.5" placeholder="Off"><span data-u="t"></span></div></div>
          <div class="field"><label>Humidity min</label><div class="input-unit"><input class="input" name="h_min" type="number" step="1" min="0" max="100" placeholder="Off"><span>%</span></div></div>
          <div class="field"><label>Humidity max</label><div class="input-unit"><input class="input" name="h_max" type="number" step="1" min="0" max="100" placeholder="Off"><span>%</span></div></div>
        </div>
        <div class="form-actions">
          <button type="reset" class="btn ghost">Revert</button>
          <button type="submit" class="btn primary">Save changes</button>
        </div>
      </form>
    </section>
  </div>

  <section class="card card-pad" style="margin-top:14px">
    <h3>Data</h3>
    <div class="row">
      <div><div class="label">Export readings</div><div class="hint">CSV with raw values in °C, %RH and hPa</div></div>
      <div class="btn-row">
        <select class="input" id="exp-range" style="width:auto;height:38px">
          ${['24h', '7d', '30d', '90d', '1y'].map((x) => `<option value="${x}" ${x === '30d' ? 'selected' : ''}>Last ${x}</option>`).join('')}
        </select>
        <a class="btn" id="exp-btn" href="/api/nodes/${encodeURIComponent(n.id)}/export.csv?range=30d">${ICON.download}Download</a>
      </div>
    </div>
    <div class="row">
      <div><div class="label">Past glitches</div><div class="hint" id="gl-hint">Stored readings that jumped and came straight back</div></div>
      <div class="btn-row">
        <button class="btn" id="gl-scan">Scan</button>
        <button class="btn danger hidden" id="gl-remove"></button>
      </div>
    </div>
    <ul class="gl-list hidden" id="gl-list"></ul>
    <div class="row">
      <div><div class="label">Forget node</div><div class="hint">Deletes its history. It re-registers if it reports again.</div></div>
      <button class="btn danger" id="forget">Forget</button>
    </div>
  </section>`;
}

function renderNode(id) {
  const n = state.nodes.get(id);
  const view = $('#view');
  if (!n) {
    state.page = { name: 'missing' };
    view.innerHTML = `<a class="back" href="#/">${ICON.back}All nodes</a><section class="card empty"><h2>Node not found</h2><p>It may have been forgotten.</p></section>`;
    return;
  }
  state.page = { name: 'node', id, metric: 't', range: store.get('murmur.range', '24h'), hist: null, daily: null, dayMetric: 't' };
  if (!RANGES.includes(state.page.range)) state.page.range = '24h';
  view.innerHTML = nodeHtml(n);
  fillConfigForm(n);
  updateNodeLive();
  bindNode();
  state.page.chart = new LineChart($('#chart'), {
    fmtValue: (v) => v.toFixed(2).replace(/\.?0+$/, '') || '0',
    fmtAxisTime: axisTime,
    fmtTipTime: tipTime,
  });
  loadHistory();
  renderClimate();
  loadInsights();
  loadDaily();
  state.page.timer = setInterval(() => {
    const el = $('#n-seen');
    const cur = state.nodes.get(id);
    if (el && cur) el.textContent = ago(cur.last_seen);
  }, 5000);
  state.page.reload = setInterval(() => { loadHistory(); loadInsights(); }, 300000);
}

// -- climate card -------------------------------------------------------------
function renderClimate() {
  const el = $('#climate');
  const n = state.nodes.get(state.page.id);
  if (!el || !n) return;
  $('#climate-card').classList.toggle('hidden', !S().insights);
  if (!S().insights) return;
  const ins = state.insights?.enabled ? state.insights : null;
  const i = ins?.nodes[n.id];
  const tile = (k, v, d, { icon = null, cls = '' } = {}) =>
    `<div class="ins ${cls}"><div class="k">${k}</div><div class="v">${icon ? ICON[icon] : ''}<span>${v}</span></div><div class="d">${d}</div></div>`;
  if (!ins) {
    el.innerHTML = ['Pressure trend', 'Damp risk', 'Ventilation'].map((k) => tile(k, '—', 'Loading…')).join('');
    return;
  }

  let pressure;
  const p = i?.pressure;
  if (!p) pressure = tile('Pressure trend', '—', n.last.p == null ? `Not measured by ${esc(sensorLabel(n.sensor))}` : 'No recent pressure readings');
  else if (!p.trend) pressure = tile('Pressure trend', 'Gathering', 'Needs 3 hours of history');
  else {
    const tr = TREND[p.trend];
    pressure = tile('Pressure trend', tr.label, `${pDeltaText(p.delta_3h)} in 3 h · ${tr.hint}`, { icon: tr.icon });
  }

  let damp;
  const dm = i?.damp;
  if (n.outdoor) damp = tile('Damp risk', '—', 'Not tracked for outdoor nodes');
  else if (!dm) damp = tile('Damp risk', '—', 'No humidity readings in the last 24 h');
  else {
    const span = dm.covered >= 23.5 ? 'the last 24 h' : `${num(dm.covered)} h of data`;
    damp = tile('Damp risk', DAMP[dm.level], `${num(dm.hours)} h above ${dm.threshold}% RH in ${span}`,
      { icon: 'drop', cls: { ok: '', elevated: 'warn', high: 'crit' }[dm.level] });
  }

  let vent;
  const v = i?.vent;
  const ah = (x) => `${num(x)} g/m³`;
  if (n.outdoor) {
    vent = tile('Ventilation', 'Reference', `Indoor nodes are compared against this one · ${ah(absHumidity(n.last.t, n.last.h))}`, { icon: 'wind' });
  } else if (!ins.outdoor) {
    vent = tile('Ventilation', '—', S().weather
      ? 'Waiting for online weather · check the place in Settings'
      : 'Mark a node as outdoor, or turn on online weather in Settings, to get advice');
  } else if (!v) {
    vent = tile('Ventilation', '—', 'Needs a current temperature and humidity reading');
  } else {
    // say where "outside" comes from when it isn't one of the user's own nodes
    const src = ins.outdoor.source === 'weather' ? ` · Outside from ${esc(weatherFrom(ins.outdoor))}` : '';
    if (v.action === 'open') {
      vent = tile('Ventilation', 'Open a window',
        `Outside air would be ~${num(v.rh_after, 0)}% RH at room temperature${v.brief ? ' · It’s much colder out, so 5–10 min is enough' : ''}${src}`, { icon: 'wind' });
    } else if (v.action === 'closed') {
      vent = tile('Ventilation', 'Keep closed', `Outside air holds more moisture: ${ah(v.ah_out)} vs ${ah(v.ah_in)} inside${src}`, { icon: 'closed' });
    } else {
      vent = tile('Ventilation', 'No need', `Inside ${ah(v.ah_in)}, outside ${ah(v.ah_out)} · ~${num(v.rh_after, 0)}% RH if let in${src}`);
    }
  }
  el.innerHTML = pressure + damp + vent;
}

// -- daily records & heatmap ----------------------------------------------------
async function loadDaily() {
  const page = state.page;
  const tz = timeZone();
  try {
    const d = await api(`/api/nodes/${encodeURIComponent(page.id)}/daily?days=371${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`);
    if (state.page !== page) return;
    page.daily = d;
    renderDaily();
  } catch (e) {
    toast(e.message, true);
  }
}

const HEAT = { minCell: 10, maxCell: 18, gap: 3, left: 30, top: 18, bins: 5 };

function renderDaily() {
  const page = state.page;
  const d = page.daily;
  const wrap = $('#heat');
  if (!d || !wrap) return;
  const m = page.dayMetric;
  const col = m === 't' ? { lo: 1, avg: 2, hi: 3 } : { lo: 4, avg: 5, hi: 6 };
  const conv = m === 't' ? U.t : (x) => x;
  const unit = m === 't' ? '°' : '%';
  const digits = m === 't' ? 1 : 0;
  const fmt = (x) => `${num(conv(x), digits)}<small${m === 't' ? ' class="deg"' : ''}>${unit}</small>`;
  const rows = d.days.filter((r) => r[col.avg] != null);
  const byDate = new Map(rows.map((r) => [r[0], r]));

  // records
  const yest = parseDate(d.today); yest.setDate(yest.getDate() - 1);
  const dayCell = (label, r) => `<div><div class="k">${label}</div>${r
    ? `<div class="v">${fmt(r[col.hi])}<span class="lo"> / ${num(conv(r[col.lo]), digits)}${unit}</span></div><div class="d">High / low</div>`
    : '<div class="v">—</div><div class="d">No readings</div>'}</div>`;
  let rHi = null, rLo = null;
  for (const r of rows) {
    if (r[col.hi] != null && (!rHi || r[col.hi] > rHi[col.hi])) rHi = r;
    if (r[col.lo] != null && (!rLo || r[col.lo] < rLo[col.lo])) rLo = r;
  }
  const yearOpt = (s) => (s.slice(0, 4) === d.today.slice(0, 4) ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  const recCell = (label, r, i) => `<div><div class="k">${label}</div>${r
    ? `<div class="v">${fmt(r[i])}</div><div class="d">${dayLabel(r[0], yearOpt(r[0]))}</div>`
    : '<div class="v">—</div><div class="d">&nbsp;</div>'}</div>`;
  $('#records').innerHTML = dayCell('Today', byDate.get(d.today)) + dayCell('Yesterday', byDate.get(isoDate(yest)))
    + recCell('Record high', rHi, col.hi) + recCell('Record low', rLo, col.lo);

  // heatmap: one column per week (Monday first), one cell per day, coloured by the daily average
  const end = parseDate(d.today);
  const yearAgo = new Date(end); yearAgo.setDate(yearAgo.getDate() - 7 * 52);
  const quarter = new Date(end); quarter.setDate(quarter.getDate() - 7 * 12);
  let start = rows.length ? parseDate(rows[0][0]) : end;
  if (start < yearAgo) start = yearAgo;
  if (start > quarter) start = quarter;
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));

  const vals = [];
  const cells = [];
  for (const day = new Date(start); day <= end; day.setDate(day.getDate() + 1)) {
    const key = isoDate(day);
    const r = byDate.get(key);
    if (r) vals.push(r[col.avg]);
    cells.push({ key, r, dow: (day.getDay() + 6) % 7, date: new Date(day) });
  }
  const lo = vals.length ? Math.min(...vals) : 0, hi = vals.length ? Math.max(...vals) : 1;
  const bin = (x) => (hi - lo < 1e-6 ? HEAT.bins - 1 : Math.min(HEAT.bins - 1, Math.floor(((x - lo) / (hi - lo)) * HEAT.bins)));
  // cells grow to fill the card, within limits; narrow screens scroll sideways instead
  const weeks = Math.ceil(cells.length / 7);
  const cell = Math.max(HEAT.minCell, Math.min(HEAT.maxCell, Math.floor((wrap.clientWidth - HEAT.left) / weeks) - HEAT.gap));
  const step = cell + HEAT.gap;
  let week = 0, lastLabel = -9;
  const rects = [], months = [];
  cells.forEach((c, i) => {
    if (i && c.dow === 0) week++;
    const x = HEAT.left + week * step, y = HEAT.top + c.dow * step;
    if (c.date.getDate() === 1 && week - lastLabel >= 3) {
      months.push(`<text class="ml" x="${HEAT.left + week * step}" y="11">${c.date.toLocaleDateString([], { month: 'short' })}</text>`);
      lastLabel = week;
    }
    const cls = c.r ? `c${bin(c.r[col.avg])}` : 'none';
    rects.push(`<rect class="${cls}${c.key === d.today ? ' today' : ''}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.5" data-d="${c.key}"/>`);
  });
  const days = [0, 2, 4].map((dow) => {
    const ref = new Date(2024, 0, 1 + dow); // 1 Jan 2024 was a Monday
    return `<text class="wl" x="0" y="${HEAT.top + dow * step + cell / 2 + 3}">${ref.toLocaleDateString([], { weekday: 'short' })}</text>`;
  });
  const w = HEAT.left + (week + 1) * step, h = HEAT.top + 7 * step;
  wrap.innerHTML = `<svg class="heat" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img"
      aria-label="Daily average ${m === 't' ? 'temperature' : 'humidity'} by day">${months.join('')}${days.join('')}${rects.join('')}</svg>`;
  wrap.scrollLeft = wrap.scrollWidth;

  const binLabel = (i) => num(conv(lo + ((hi - lo) * i) / HEAT.bins), digits);
  $('#heat-foot').innerHTML = vals.length
    ? `<span>Daily average${rows.length ? ` · since ${dayLabel(rows[0][0], yearOpt(rows[0][0]))}` : ''}</span>
       <span class="heat-scale">${binLabel(0)}${unit}${Array.from({ length: HEAT.bins }, (_, i) => `<i class="c${i}"></i>`).join('')}${binLabel(HEAT.bins)}${unit}</span>`
    : '<span>No readings yet</span>';

  // the tooltip sits outside the scrolling wrapper so it is never clipped
  const tip = $('#heat-tip');
  const box = wrap.parentElement;
  const svg = $('svg', wrap);
  svg.addEventListener('pointermove', (e) => {
    const rect = e.target.closest('rect[data-d]');
    if (!rect) { tip.classList.remove('show'); return; }
    const r = byDate.get(rect.dataset.d);
    const when = dayLabel(rect.dataset.d, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    tip.innerHTML = r
      ? `<div class="tv">${fmt(r[col.avg])}</div><div class="tt">${when}</div><div class="tt">${num(conv(r[col.lo]), digits)}–${num(conv(r[col.hi]), digits)}${unit} range</div>`
      : `<div class="tt">${when}</div><div class="tt">No readings</div>`;
    const br = box.getBoundingClientRect(), cr = rect.getBoundingClientRect();
    let left = cr.right - br.left + 8;
    if (left + tip.offsetWidth > br.width) left = cr.left - br.left - tip.offsetWidth - 8;
    const top = cr.top - br.top + cr.height / 2 - tip.offsetHeight / 2;
    tip.style.transform = `translate(${left}px, ${top}px)`;
    tip.classList.add('show');
  });
  svg.addEventListener('pointerleave', () => tip.classList.remove('show'));
}

function updateNodeLive() {
  const page = state.page;
  const n = state.nodes.get(page.id);
  if (!n) return;
  const { t, h, p } = n.last;
  const dew = dewPoint(t, h);
  const sig = signal(n.rssi);

  $('#n-name').textContent = n.location || n.name;
  $('#n-sub').innerHTML = `
    <i class="dot ${n.online ? 'on' : 'off'}"></i><span>${n.sleeping ? 'Sleeping' : n.online ? 'Online' : 'Offline'}</span>
    ${n.outdoor ? '<span class="sep">·</span><span>Outdoor</span>' : ''}
    <span class="sep">·</span><span>Updated <span id="n-seen">${ago(n.last_seen)}</span></span>
    ${n.error ? `<span class="chip crit">${ICON.alert}Sensor: ${esc(n.error)}</span>` : ''}
    ${alertsFor(n).map((a) => `<span class="chip warn">${ICON[a.dir]}${esc(a.text)}</span>`).join('')}`;

  // gauge
  const frac = t == null ? 0 : Math.min(1, Math.max(0, (t - G.min) / (G.max - G.min)));
  $('#g-value').setAttribute('stroke-dashoffset', String(100 - frac * 100));
  const [kx, ky] = polar(135 + 270 * frac, G.r);
  const knob = $('#g-knob');
  knob.setAttribute('cx', kx.toFixed(2));
  knob.setAttribute('cy', ky.toFixed(2));
  knob.style.opacity = t == null ? 0 : 1;
  $('#g-temp').textContent = num(U.t(t));
  $('#g-unit').textContent = U.tUnit();
  $('#g-sub').textContent = dew != null ? `Dew point ${num(U.t(dew))}°` : esc(sensorLabel(n.sensor));
  $('#g-lo').textContent = `${Math.round(U.t(G.min))}°`;
  $('#g-hi').textContent = `${Math.round(U.t(G.max))}°`;

  $('#tiles').innerHTML = `
    <div class="tile">
      <div class="k">Humidity</div>
      <div><div class="v">${num(h)}<small>%</small></div>
      <div class="bar"><i style="width:${h ?? 0}%"></i></div>
      <div class="d">${humidityLabel(h)}</div></div>
    </div>
    <div class="tile">
      <div class="k">Pressure</div>
      <div><div class="v">${num(U.p(p), U.pDigits())}<small>${p == null ? '' : U.pUnit()}</small></div>
      <div class="d">${p == null ? `Not measured by ${esc(sensorLabel(n.sensor))}` : 'Station pressure'}</div></div>
    </div>
    <div class="tile">
      <div class="k">Dew point</div>
      <div><div class="v">${num(U.t(dew))}<small>${U.tUnit()}</small></div>
      <div class="d">${dewLabel(dew)}</div></div>
    </div>
    <div class="tile">
      <div class="k">Signal ${barsHtml(sig.bars)}</div>
      <div><div class="v">${dbm(n.rssi)}<small>dBm</small></div>
      <div class="d">${sig.label}</div></div>
    </div>`;

  // device controls
  const iv = $('#iv');
  // Preserve an active drag, but don't let lingering focus hide saved changes.
  if (iv && !iv.matches(':active')) {
    const idx = INTERVALS.indexOf(n.interval);
    iv.value = idx >= 0 ? idx : INTERVALS.findIndex((x) => x >= (n.interval || 30));
    setIntervalLabel();
  }
  $('#led').checked = n.led;
  $('#battery').checked = !!n.battery;
  $('#battery').disabled = n.battery == null;
  $('#battery-hint').textContent = n.battery == null
    ? 'Update node firmware to enable battery mode'
    : 'Deep sleep between reports. RESET opens a 5-minute window for commands and OTA.';
  $('#iv-hint').textContent = n.battery
    ? 'Sleep duration; 5–15 minutes recommended. Changes apply at the next wake.'
    : 'Pushed to the node over MQTT';
  $$('[data-cmd]').forEach((b) => {
    b.disabled = n.sleeping || !n.online || !state.meta.mqtt;
    b.title = n.sleeping ? 'Press RESET on the node to open a maintenance window' : '';
  });
  $('#kv').innerHTML = [
    ['Sensor', sensorLabel(n.sensor)],
    ['Firmware', n.fw ? `v${n.fw}` : '—'],
    ['Board', n.model || '—'],
    ['IP address', n.ip || '—'],
    ['MAC', n.mac || '—'],
    ['Uptime', duration(n.uptime)],
    ['Ignored readings', ignoredLabel(n.reports)],
    ['First seen', dateTime(n.first_seen)],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');

  $('#metric-seg [data-metric="p"]').disabled = p == null && !(page.hist?.stats.p.avg != null);
  if (page.metric === 'p' && $('#metric-seg [data-metric="p"]').disabled) page.metric = 't';
  $$('#metric-seg button').forEach((b) => b.classList.toggle('on', b.dataset.metric === page.metric));
}

const GLITCH_CH = {
  t: ['Temperature', (v) => `${num(U.t(v))}${U.tUnit()}`],
  h: ['Humidity', (v) => `${num(v)}%`],
  p: ['Pressure', (v) => `${num(U.p(v), U.pDigits())} ${U.pUnit()}`],
};

/** Scan result on the node page: each glitched reading next to the value it jumped from. */
function showGlitches(scan, done) {
  const list = $('#gl-list'), remove = $('#gl-remove');
  $('#gl-hint').textContent = done
    || (scan.count
      ? `Found ${scan.count.toLocaleString()}${scan.more ? ' (more after these; scan again once removed)' : ''}. Review them, then remove.`
      : 'None found');
  remove.textContent = `Remove ${scan.count.toLocaleString()}`;
  remove.classList.toggle('hidden', !scan.count);
  list.classList.toggle('hidden', !scan.count);
  list.innerHTML = scan.readings.map((g) => `<li><span class="faint">${esc(tipTime(g.ts))}</span> ${
    Object.entries(g.channels).map(([k, was]) => {
      const [label, fmt] = GLITCH_CH[k];
      return `${label} ${esc(fmt(g[k]))} <span class="faint">(was ${esc(fmt(was))})</span>`;
    }).join(', ')
  }</li>`).join('') + (scan.count > scan.readings.length
    ? `<li class="faint">and ${(scan.count - scan.readings.length).toLocaleString()} more</li>` : '');
}

function ignoredLabel(r) {
  if (!r || !r.total) return '—';
  const pct = (r.ignored / r.total) * 100;
  return `${r.ignored.toLocaleString()} of ${r.total.toLocaleString()} (${pct < 10 ? pct.toFixed(2) : pct.toFixed(1)}%)`;
}

function setIntervalLabel() {
  const iv = $('#iv');
  const s = INTERVALS[+iv.value];
  const pct = (+iv.value / (INTERVALS.length - 1)) * 100;
  iv.style.setProperty('--fill', `${pct}%`);
  const label = intervalLabel(s);
  $('#iv-val').innerHTML = `${label.slice(0, -1)}<small>${{ s: 'sec', m: 'min', h: 'hr' }[label.slice(-1)]}</small>`;
}

function fillConfigForm(n) {
  const f = $('#cfg');
  f.name.value = n.name;
  f.location.value = n.location;
  f.outdoor.checked = n.outdoor;
  f.t_off.value = round(U.tDelta(n.offsets.t), 2);
  f.h_off.value = round(n.offsets.h, 2);
  f.p_off.value = round(U.pDelta(n.offsets.p), 2);
  f.t_min.value = n.alerts.t_min == null ? '' : round(U.t(n.alerts.t_min), 1);
  f.t_max.value = n.alerts.t_max == null ? '' : round(U.t(n.alerts.t_max), 1);
  f.h_min.value = n.alerts.h_min ?? '';
  f.h_max.value = n.alerts.h_max ?? '';
  $$('[data-u="t"]', f).forEach((el) => (el.textContent = U.tUnit()));
  $$('[data-u="p"]', f).forEach((el) => (el.textContent = U.pUnit()));
}

async function patchNode(body, okMsg) {
  const id = state.page.id;
  try {
    const res = await api(`/api/nodes/${encodeURIComponent(id)}`, { method: 'PATCH', body });
    state.nodes.set(id, res.node);
    if (state.page.name === 'node' && state.page.id === id) updateNodeLive();
    toast(res.pushed === false ? `${okMsg} — node will sync when the broker is back`
      : res.pushed && res.node.sleeping ? `${okMsg} — applies at the next wake` : okMsg);
    return res.node;
  } catch (e) {
    toast(e.message, true);
    return null;
  }
}

function bindNode() {
  const id = state.page.id;
  const enc = encodeURIComponent(id);

  $$('[data-cmd]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.cmd;
    if (action === 'reboot' && !confirm('Reboot this node?')) return;
    b.disabled = true;
    try {
      await api(`/api/nodes/${enc}/command`, { method: 'POST', body: { action } });
      toast({ identify: 'Blinking LED for 10 seconds', read: 'Reading requested', reboot: 'Reboot sent' }[action]);
    } catch (e) { toast(e.message, true); }
    setTimeout(() => {
      if (state.page.name === 'node' && state.page.id === id) updateNodeLive();
    }, 1200);
  }));

  $('#metric-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    state.page.metric = b.dataset.metric;
    $$('#metric-seg button').forEach((x) => x.classList.toggle('on', x === b));
    drawChart();
  });

  $('#range-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.page.range = b.dataset.range;
    store.set('murmur.range', b.dataset.range);
    $$('#range-seg button').forEach((x) => x.classList.toggle('on', x === b));
    loadHistory();
  });

  const iv = $('#iv');
  iv.addEventListener('input', setIntervalLabel);
  iv.addEventListener('change', () => {
    const s = INTERVALS[+iv.value];
    patchNode({ interval: s }, `Interval set to ${intervalLabel(s)}`);
  });

  $('#led').addEventListener('change', (e) => patchNode({ led: e.target.checked }, e.target.checked ? 'Status LED on' : 'Status LED off'));
  $('#battery').addEventListener('change', async (e) => {
    const battery = e.target.checked;
    await patchNode({ battery }, battery ? 'Battery mode saved' : 'Always-on mode saved');
    if (state.page.name === 'node' && state.page.id === id) updateNodeLive();
  });

  const form = $('#cfg');
  form.addEventListener('reset', (e) => { e.preventDefault(); fillConfigForm(state.nodes.get(id)); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (name) => (form[name].value.trim() === '' ? null : parseFloat(form[name].value));
    const t = (name) => (val(name) == null ? null : round(U.tBack(val(name)), 3));
    const body = {
      name: form.name.value.trim(),
      location: form.location.value.trim(),
      outdoor: form.outdoor.checked,
      t_off: round(U.tDeltaBack(val('t_off') ?? 0), 3),
      h_off: val('h_off') ?? 0,
      p_off: round(U.pDeltaBack(val('p_off') ?? 0), 3),
      t_min: t('t_min'), t_max: t('t_max'),
      h_min: val('h_min'), h_max: val('h_max'),
    };
    const before = state.nodes.get(id)?.outdoor;
    const n = await patchNode(body, 'Configuration saved');
    if (n) {
      fillConfigForm(n);
      updateNodeLive();
      if (n.outdoor !== before) loadInsights();
    }
  });

  $('#day-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.page.dayMetric = b.dataset.dm;
    $$('#day-seg button').forEach((x) => x.classList.toggle('on', x === b));
    renderDaily();
  });

  $('#exp-range').addEventListener('change', (e) => {
    $('#exp-btn').href = `/api/nodes/${enc}/export.csv?range=${e.target.value}`;
  });

  let glitches = null; // last scan, kept until removed
  $('#gl-scan').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      glitches = await api(`/api/nodes/${enc}/glitches`);
      showGlitches(glitches);
    } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
  });
  $('#gl-remove').addEventListener('click', async (e) => {
    if (!glitches?.count) return;
    const many = glitches.count === 1 ? 'this reading' : `these ${glitches.count.toLocaleString()} readings`;
    if (!confirm(`Delete ${many} from the history? This can't be undone.`)) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const { removed } = await api(`/api/nodes/${enc}/glitches/remove`, { method: 'POST', body: { ts: glitches.ts } });
      toast(`Removed ${removed.toLocaleString()} glitched reading${removed === 1 ? '' : 's'}`);
      const left = glitches.count - removed; // only if the history changed since the scan
      glitches = null;
      showGlitches({ count: 0, readings: [] }, left > 0
        ? `Removed ${removed.toLocaleString()}; the history changed since the scan, so scan again`
        : 'Removed. Charts and stats now leave them out.');
      state.spark.delete(id); // dashboard sparkline refetches
      loadHistory();
      loadDaily();
      loadInsights();
    } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
  });

  $('#forget').addEventListener('click', async () => {
    const n = state.nodes.get(id);
    if (!confirm(`Forget "${n.name}" and delete all of its history?`)) return;
    try {
      await api(`/api/nodes/${enc}`, { method: 'DELETE' });
      toast('Node forgotten');
      location.hash = '#/';
    } catch (e) { toast(e.message, true); }
  });
}

async function loadHistory() {
  const page = state.page;
  const { id, range } = page;
  try {
    const h = await api(`/api/nodes/${encodeURIComponent(id)}/history?range=${range}&points=360`);
    if (state.page !== page || page.range !== range) return;
    page.hist = h;
    updateNodeLive();
    drawChart();
  } catch (e) {
    toast(e.message, true);
  }
}

const METRIC = {
  t: { idx: 1, conv: (v) => U.t(v), unit: () => U.tUnit(), digits: () => 1 },
  h: { idx: 2, conv: (v) => v, unit: () => '%', digits: () => 1 },
  p: { idx: 3, conv: (v) => U.p(v), unit: () => ` ${U.pUnit()}`, digits: () => U.pDigits() },
};

function drawChart() {
  const page = state.page;
  if (!page.hist || !page.chart) return;
  const n = state.nodes.get(page.id);
  const m = METRIC[page.metric];
  const h = page.hist;
  const pts = h.points.map((p) => [p[0], p[m.idx] == null ? null : m.conv(p[m.idx])]);
  const gap = Math.max(h.bucket * 3, (n?.interval || 30) * 3, (S().resolution || 0) * 3, 90);
  page.chart.setData(pts, {
    since: h.since, until: h.until, gap,
    unit: m.unit(),
    fmtValue: (v) => v.toFixed(m.digits()),
  });

  const st = h.stats[page.metric];
  const d = m.digits();
  const u = m.unit().trim();
  $('#stats').innerHTML = [
    ['Min', st.min], ['Avg', st.avg], ['Max', st.max],
  ].map(([k, v]) => `<div><div class="k">${k}</div><div class="v">${num(v == null ? null : m.conv(v), d)}<small>${u}</small></div></div>`).join('')
    + `<div><div class="k">Samples</div><div class="v">${h.stats.count.toLocaleString()}</div></div>`;
}

function pushLivePoint(n) {
  const page = state.page;
  if (!page.chart || !page.hist || !['1h', '6h'].includes(page.range) || !n.last.ts) return;
  const m = METRIC[page.metric];
  const raw = [n.last.t, n.last.h, n.last.p][m.idx - 1];
  page.hist.points.push([Math.floor(n.last.ts), n.last.t, n.last.h, n.last.p]);
  page.hist.until = Math.floor(n.last.ts);
  page.hist.since = page.hist.until - ({ '1h': 3600, '6h': 21600 })[page.range];
  page.chart.push(Math.floor(n.last.ts), raw == null ? null : m.conv(raw));
}

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------
const RANGE_SECS = { '1h': 3600, '6h': 21600, '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400, '90d': 90 * 86400 };
const CMETRIC = {
  t: { label: 'Temperature', val: (p) => p[1], now: (n) => n.last.t, conv: (v) => U.t(v), unit: () => U.tUnit(), digits: () => 1, stat: 't' },
  // absolute humidity (water per m³ of air) compares rooms fairly at different temperatures;
  // the readings it was worked out from are shown on hover
  h: {
    label: 'Humidity', val: (p) => absHumidity(p[1], p[2]), now: (n) => absHumidity(n.last.t, n.last.h), conv: (v) => v,
    unit: () => ' g/m³', digits: () => 1, stat: null, detail: true,
  },
  d: { label: 'Dew point', val: (p) => dewPoint(p[1], p[2]), now: (n) => dewPoint(n.last.t, n.last.h), conv: (v) => U.t(v), unit: () => U.tUnit(), digits: () => 1, stat: null },
  p: { label: 'Pressure', val: (p) => p[3], now: (n) => n.last.p, conv: (v) => U.p(v), unit: () => ` ${U.pUnit()}`, digits: () => U.pDigits(), stat: 'p' },
};

function renderCompare(params) {
  const view = $('#view');
  if (!state.nodes.size) {
    state.page = { name: 'compare-empty' };
    view.innerHTML = emptyHtml();
    return;
  }
  let saved = {};
  try { saved = JSON.parse(store.get('murmur.compare', '{}')) || {}; } catch { /* ignore */ }
  const pick = (k, ok, d) => (ok(params.get(k)) ? params.get(k) : ok(saved[k]) ? saved[k] : d);
  const metric = pick('m', (v) => typeof v === 'string' && Object.hasOwn(CMETRIC, v), 't');
  const range = pick('r', (v) => RANGES.includes(v), '24h');
  // slot i -> node id; holes keep every selected node on its colour
  const slots = Array(SERIES.length).fill(null);
  const listed = params.has('n') ? params.get('n').split(',') : typeof saved.n === 'string' ? saved.n.split(',') : null;
  const usable = (id) => state.nodes.has(id) || (id === WEATHER_ID && weatherOn());
  if (listed) listed.slice(0, SERIES.length).forEach((id, i) => { if (usable(id) && !slots.includes(id)) slots[i] = id; });
  else [...state.nodes.values()].sort(byDisplayName).slice(0, SERIES.length).forEach((n, i) => { slots[i] = n.id; });

  state.page = { name: 'compare', metric, range, slots, data: new Map() };
  view.innerHTML = `
  <header class="settings-head">
    <div class="eyebrow">Analysis</div>
    <h1>Compare</h1>
  </header>
  <section class="card chart-card">
    <div class="chart-head">
      <div class="seg" id="cmp-metric">
        ${Object.entries(CMETRIC).map(([k, v]) => `<button data-metric="${k}" class="${k === metric ? 'on' : ''}">${v.label}</button>`).join('')}
      </div>
      <div class="seg mono" id="cmp-range">
        ${RANGES.map((x) => `<button data-range="${x}" class="${x === range ? 'on' : ''}">${x.toUpperCase()}</button>`).join('')}
      </div>
    </div>
    <div class="node-chips" id="cmp-chips" role="group" aria-label="Nodes to compare"></div>
    <div class="chart-wrap" id="chart">
      <canvas aria-label="Comparison chart"></canvas>
      <div class="tip"></div>
      <div class="chart-empty hidden"></div>
    </div>
    <div class="ctable-wrap"><table class="ctable" id="cmp-table"></table></div>
  </section>`;

  state.page.chart = new LineChart($('#chart'), { fmtValue: (v) => v.toFixed(1), fmtAxisTime: axisTime, fmtTipTime: tipTime });
  renderCompareChips();
  bindCompare();
  syncCompareUrl();
  loadCompare();
  scheduleCompare();
}

const compareIds = () => state.page.slots.filter(Boolean);

function syncCompareUrl() {
  const { slots, metric, range } = state.page;
  let last = slots.length;
  while (last && !slots[last - 1]) last--;
  const ids = slots.slice(0, last);
  const n = ids.map((id) => id ?? '').join(',');
  // encode so the weather line's '+' (and anything odd in a node id) survives the query string
  history.replaceState(null, '', `#/compare?n=${ids.map((id) => (id ? encodeURIComponent(id) : '')).join(',')}&m=${metric}&r=${range}`);
  store.set('murmur.compare', JSON.stringify({ n, m: metric, r: range }));
}

function scheduleCompare() {
  clearInterval(state.page.reload);
  // short windows refresh often enough to feel live; long ones barely move
  state.page.reload = setInterval(() => loadCompare(), ['1h', '6h'].includes(state.page.range) ? 30000 : 300000);
}

function renderCompareChips() {
  const el = $('#cmp-chips');
  if (!el) return;
  const { slots } = state.page;
  const chip = (id, label, tag) => {
    const slot = slots.indexOf(id);
    const on = slot >= 0;
    return `<button class="nchip ${on ? 'on' : ''}" data-id="${esc(id)}" aria-pressed="${on}">
      <i ${on ? `style="background:var(${SERIES[slot]})"` : ''}></i>${esc(label)}${tag ? `<span class="tag">${tag}</span>` : ''}</button>`;
  };
  const chips = [...state.nodes.values()].sort(byDisplayName).map((n) => chip(n.id, displayName(n), n.outdoor ? 'Outdoor' : ''));
  if (weatherOn()) chips.push(chip(WEATHER_ID, weatherLabel(), 'Online'));
  el.innerHTML = chips.join('');
}

// -- the online weather feed as a pseudo-node in Compare -------------------------
// '+' is an MQTT wildcard, so no real node id can contain it
const WEATHER_ID = '+weather';
const weatherOn = () => !!(S().insights && S().weather && S().weather_lat != null);
const weatherLabel = () => `${(S().weather_place || 'Outside').split(',')[0]} weather`;

/** Enough of a node for the chart and table: name, freshness and the latest reading. */
function weatherNode(h) {
  const last = [...h.points].reverse().find((p) => p[1] != null || p[2] != null) ?? [null, null, null, null];
  return {
    id: WEATHER_ID, name: weatherLabel(), location: weatherLabel(), online: true, interval: h.bucket,
    last: { ts: last[0], t: last[1], h: last[2], p: last[3] },
  };
}

function toggleCompare(id, force) {
  const page = state.page;
  if (page.name !== 'compare') return;
  const slot = page.slots.indexOf(id);
  const on = force ?? slot < 0;
  if (!on && slot >= 0) {
    page.slots[slot] = null;
    page.data.delete(id);
  } else if (on && slot < 0) {
    const free = page.slots.indexOf(null);
    if (free < 0) { toast(`Up to ${SERIES.length} nodes at once`, true); return; }
    page.slots[free] = id;
    loadCompare([id]);
  }
  syncCompareUrl();
  renderCompareChips();
  drawCompare();
}

function bindCompare() {
  const page = state.page;
  $('#cmp-metric').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    page.metric = b.dataset.metric;
    $$('#cmp-metric button').forEach((x) => x.classList.toggle('on', x === b));
    syncCompareUrl();
    drawCompare();
  });
  $('#cmp-range').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    page.range = b.dataset.range;
    $$('#cmp-range button').forEach((x) => x.classList.toggle('on', x === b));
    page.data.clear();
    syncCompareUrl();
    scheduleCompare();
    loadCompare();
  });
  $('#cmp-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-id]');
    if (b) toggleCompare(b.dataset.id);
  });
  // hovering a node in the legend or the table brings its line forward
  for (const sel of ['#cmp-chips', '#cmp-table']) {
    const el = $(sel);
    el.addEventListener('pointerover', (e) => {
      const id = e.target.closest('[data-id]')?.dataset.id;
      page.chart.setHighlight(id && page.slots.includes(id) ? id : null);
    });
    el.addEventListener('pointerleave', () => page.chart.setHighlight(null));
  }
}

async function loadCompare(ids = compareIds()) {
  const page = state.page;
  const { range } = page;
  await Promise.all(ids.map(async (id) => {
    try {
      const h = await api(id === WEATHER_ID
        ? `/api/weather/history?range=${range}`
        : `/api/nodes/${encodeURIComponent(id)}/history?range=${range}&points=360`);
      if (state.page === page && page.range === range && page.slots.includes(id)) page.data.set(id, h);
    } catch (e) {
      // a node may have been removed; the weather service may be unreachable
      if (id === WEATHER_ID && state.page === page && !page.weatherWarned) {
        page.weatherWarned = true; // once per visit, not on every refresh
        toast(e.message, true);
      }
    }
  }));
  if (state.page === page && page.range === range) drawCompare();
}

function compareSeries() {
  const page = state.page;
  const m = CMETRIC[page.metric];
  const out = [];
  page.slots.forEach((id, slot) => {
    const h = id && page.data.get(id);
    const n = h && (id === WEATHER_ID ? weatherNode(h) : state.nodes.get(id));
    if (!h || !n) return;
    out.push({
      id, n, h, label: displayName(n), color: SERIES[slot],
      // nodes' readings are smoothed; the hourly online weather is already smooth, so it is only curved
      smooth: id !== WEATHER_ID, curve: true,
      // the reading's temperature and humidity ride along for the hover tooltip
      points: h.points.map((p) => { const v = m.val(p); return [p[0], v == null ? null : m.conv(v), p[1], p[2]]; }),
    });
  });
  return out;
}

function drawCompare() {
  const page = state.page;
  if (page.name !== 'compare' || !page.chart) return;
  const m = CMETRIC[page.metric];
  const series = compareSeries();
  const t = now();
  const since = series.length ? Math.min(...series.map((s) => s.h.since)) : t - RANGE_SECS[page.range];
  const until = series.length ? Math.max(...series.map((s) => s.h.until)) : t;
  const bucket = Math.max(1, ...series.map((s) => s.h.bucket));
  const interval = Math.max(30, ...series.map((s) => s.n.interval || 30));
  const gap = Math.max(bucket * 3, interval * 3, (S().resolution || 0) * 3, 90);
  const selected = compareIds().length;
  const emptyEl = $('#chart .chart-empty');
  emptyEl.textContent = !selected ? 'Pick one or more nodes to compare'
    : page.metric === 'p' ? 'None of the selected nodes measured pressure in this window'
      : 'No readings in this window yet';
  const fmtDetail = m.detail ? (p) => `${num(U.t(p[2]))}${U.tUnit()} · ${num(p[3], 0)}% RH` : null;
  page.chart.setSeries(series, { since, until, gap, unit: m.unit(), fmtValue: (v) => v.toFixed(m.digits()), fmtDetail });
  renderCompareTable(series);
}

function renderCompareTable(series = compareSeries()) {
  const el = $('#cmp-table');
  if (!el) return;
  const m = CMETRIC[state.page.metric];
  const d = m.digits();
  const u = m.unit().trim();
  const cell = (v, conv = true) => (v == null ? '<td class="num faint">—</td>'
    : `<td class="num">${num(conv ? m.conv(v) : v, d)}<small>${u}</small></td>`);
  if (!series.length) { el.innerHTML = ''; return; }
  const rows = series.map((s) => {
    let st;
    if (m.stat) st = s.h.stats[m.stat];
    else {
      const vals = s.points.map((p) => p[1]).filter((v) => v != null);
      st = vals.length ? { min: Math.min(...vals), max: Math.max(...vals), avg: vals.reduce((a, b) => a + b, 0) / vals.length } : {};
    }
    const conv = !!m.stat; // derived series are already converted
    const n = state.nodes.get(s.id) ?? s.n;
    const cur = n.online ? m.now(n) : null;
    return `<tr data-id="${esc(s.id)}">
      <td><a href="${s.id === WEATHER_ID ? '#/settings' : nodeHref(s.id)}"><i class="sw" style="background:var(${s.color})"></i>${esc(displayName(n))}</a></td>
      ${cell(cur)}${cell(st.min, conv)}${cell(st.avg, conv)}${cell(st.max, conv)}</tr>`;
  });
  el.innerHTML = `<thead><tr><th>Node</th><th class="num">Now</th><th class="num">Min</th><th class="num">Avg</th><th class="num">Max</th></tr></thead>
    <tbody>${rows.join('')}</tbody>`;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function seg(key, options, cls = '') {
  const cur = S()[key];
  return `<div class="seg ${cls}" data-set="${key}">${options.map(([v, l]) =>
    `<button data-v="${esc(JSON.stringify(v))}" class="${v === cur ? 'on' : ''}">${l}</button>`).join('')}</div>`;
}

function select(key, options) {
  const cur = S()[key];
  return `<select class="input" data-set="${key}" style="width:auto;min-width:160px">${options.map(([v, l]) =>
    `<option value="${esc(JSON.stringify(v))}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
}

function toggle(key, label) {
  return `<label class="switch"><input type="checkbox" data-toggle="${key}" ${S()[key] ? 'checked' : ''} aria-label="${esc(label)}"><span></span></label>`;
}

// -- online weather (settings) --------------------------------------------------
async function loadWeatherStatus(retry = true) {
  const page = state.page;
  const el = $('#wx-status');
  if (!el) return;
  let w;
  try { w = await api('/api/weather'); } catch { return; }
  if (state.page !== page || !$('#wx-status')) return;
  const s = S();
  const node = [...state.nodes.values()].find((n) => n.outdoor && n.online && n.last.t != null && n.last.h != null);
  const place = s.weather_place ? esc(s.weather_place) : '';
  let text;
  if (s.weather_lat == null) text = 'No place set yet: search below';
  else if (node) text = `${place} · Not used while ${esc(displayName(node))} is reporting from outdoors`;
  else if (w.current) text = `${place} · ${num(U.t(w.current.t))}${U.tUnit()}, ${num(w.current.h, 0)}% · updated ${clock(w.current.ts)}`;
  else if (w.error) text = `${place} · Couldn't get the weather: ${esc(w.error)}`;
  else {
    text = `${place} · Fetching…`;
    if (retry) setTimeout(() => loadWeatherStatus(false), 3000); // the server fetches right after a change
  }
  el.innerHTML = text;
}

function bindWeatherSearch() {
  const input = $('#wx-q');
  const list = $('#wx-results');
  if (!input) return;
  let timer = 0, seq = 0, results = [];
  const show = (html) => { list.innerHTML = html; };
  const search = async () => {
    const q = input.value.trim();
    const mine = ++seq;
    if (q.length < 2) { results = []; show(''); return; }
    show('<div class="hint">Searching…</div>');
    try {
      results = (await api(`/api/weather/places?q=${encodeURIComponent(q)}`)).results;
      if (mine !== seq) return; // a newer search is running
      show(results.length
        ? results.map((r, i) => `<button type="button" role="option" data-i="${i}">${esc(r.label)}<span class="faint mono">${r.lat.toFixed(2)}, ${r.lon.toFixed(2)}</span></button>`).join('')
        : '<div class="hint">No matching places</div>');
    } catch (e) {
      if (mine === seq) show(`<div class="hint">${esc(e.message)}</div>`);
    }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 400); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); search(); }
    else if (e.key === 'Escape') { input.value = ''; seq++; show(''); }
  });
  list.addEventListener('click', async (e) => {
    const r = results[e.target.closest('[data-i]')?.dataset.i];
    if (!r) return;
    try {
      state.settings = await api('/api/settings', { method: 'PUT', body: { weather_place: r.label, weather_lat: r.lat, weather_lon: r.lon } });
      renderSettings();
      toast(`Weather place set to ${r.label}`);
    } catch (err) { toast(err.message, true); }
  });
}

function bytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function renderSettings() {
  state.page = { name: 'settings' };
  const s = S();
  const m = state.meta;
  $('#view').innerHTML = `
  <header class="settings-head">
    <div class="eyebrow">Preferences</div>
    <h1>Settings</h1>
  </header>
  <div class="settings">
    <div style="display:grid;gap:14px">
      <section class="card">
        <h3>Units</h3>
        <div class="row"><div class="label">Temperature</div>${seg('temp_unit', [['C', '°C'], ['F', '°F']])}</div>
        <div class="row"><div class="label">Pressure</div>${seg('pressure_unit', [['hPa', 'hPa'], ['inHg', 'inHg'], ['mmHg', 'mmHg'], ['kPa', 'kPa']])}</div>
      </section>
      <section class="card">
        <h3>Appearance</h3>
        <div class="row"><div class="label">Theme</div>${seg('theme', [['dark', 'Dark'], ['light', 'Light'], ['system', 'Auto']])}</div>
        <div class="row"><div class="label">Accent</div>
          <div class="swatches" data-set="accent">${ACCENTS.map(([c, l]) =>
            `<button class="swatch ${c === s.accent ? 'on' : ''}" style="background:${c}" data-v='"${c}"' title="${l}" aria-label="${l}"></button>`).join('')}</div>
        </div>
        <div class="row"><div class="label">Clock</div>${seg('time_format', [['24h', '24-hour'], ['12h', '12-hour']])}</div>
        <div class="row"><div><div class="label">Card trend window</div><div class="hint">Sparkline range on the dashboard</div></div>${seg('spark_range', [['1h', '1H'], ['6h', '6H'], ['24h', '24H']], 'mono')}</div>
        <div class="row"><div class="label">Sort nodes by</div>${select('sort_by', [['name', 'Name'], ['location', 'Location'], ['temperature', 'Temperature'], ['recent', 'Last report']])}</div>
      </section>
      <section class="card">
        <h3>Climate insights</h3>
        <div class="row"><div><div class="label">Insights</div><div class="hint">Pressure trend, damp risk and ventilation advice on the dashboard and node pages</div></div>${toggle('insights', 'Climate insights')}</div>
        <div class="row ${s.insights ? '' : 'hidden'}"><div><div class="label">Online weather</div><div class="hint">When no node is marked outdoor, get outside temperature and humidity from Open-Meteo, and add the weather as a line in Compare. Only the place's coordinates, rounded to about 1 km, are sent: every 15 minutes while it's needed for advice, and when you chart it.</div></div>${toggle('weather', 'Online weather')}</div>
        <div class="row ${s.insights && s.weather ? '' : 'hidden'}">
          <div class="wx">
            <div class="label">Place</div>
            <div class="hint" id="wx-status">${s.weather_place ? esc(s.weather_place) : 'No place set yet'}</div>
            <div class="wx-search">
              <input class="input" id="wx-q" type="search" maxlength="80" autocomplete="off" placeholder="Search a town or city" aria-label="Search for a place">
              <div class="wx-results" id="wx-results" role="listbox" aria-label="Matching places"></div>
            </div>
          </div>
        </div>
      </section>
    </div>
    <div style="display:grid;gap:14px">
      <section class="card">
        <h3>History</h3>
        <div class="row"><div><div class="label">Retention</div><div class="hint">Older readings are purged hourly</div></div>
          ${select('retention_days', [[7, '7 days'], [30, '30 days'], [90, '90 days'], [180, '6 months'], [365, '1 year'], [730, '2 years'], [0, 'Forever']])}</div>
        <div class="row"><div><div class="label">Recording resolution</div><div class="hint">Minimum spacing between stored points</div></div>
          ${select('resolution', [[0, 'Every reading'], [30, '30 seconds'], [60, '1 minute'], [300, '5 minutes'], [900, '15 minutes']])}</div>
        <div class="row"><div><div class="label">Mark offline after</div><div class="hint">Or 3× the node's interval, whichever is longer</div></div>
          ${select('offline_after', [[60, '1 minute'], [180, '3 minutes'], [300, '5 minutes'], [600, '10 minutes'], [1800, '30 minutes']])}</div>
      </section>
      <section class="card">
        <h3>System</h3>
        <div class="row"><div class="label">Broker</div><div class="value">${m.mqtt ? '<span class="chip good">Connected</span>' : m.demo ? '<span class="chip warn">Demo mode</span>' : '<span class="chip crit">Disconnected</span>'}</div></div>
        <div class="row"><div class="label">Endpoint</div><div class="value">mqtt://${esc(m.mqtt_host)}:${m.mqtt_port}</div></div>
        <div class="row"><div class="label">Topic root</div><div class="value">${esc(m.base_topic)}/&lt;node&gt;/…</div></div>
        <div class="row"><div class="label">Stored readings</div><div class="value">${(m.readings ?? 0).toLocaleString()}</div></div>
        <div class="row"><div class="label">Database</div><div class="value">${bytes(m.db_bytes)}</div></div>
        <div class="row"><div class="label">Version</div><div class="value">v${esc(m.version)}</div></div>
        <div class="form-actions"><button class="btn ghost" id="reset">Restore defaults</button></div>
      </section>
    </div>
  </div>`;

  const save = async (key, value) => {
    try {
      state.settings = await api('/api/settings', { method: 'PUT', body: { [key]: value } });
      applyTheme();
      renderSettings();
      toast('Saved');
    } catch (e) { toast(e.message, true); }
  };
  $$('[data-set]').forEach((el) => {
    const key = el.dataset.set;
    if (el.tagName === 'SELECT') el.addEventListener('change', () => save(key, JSON.parse(el.value)));
    else el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) save(key, JSON.parse(b.dataset.v));
    });
  });
  $$('[data-toggle]').forEach((el) => el.addEventListener('change', () => save(el.dataset.toggle, el.checked)));
  bindWeatherSearch();
  if (s.insights && s.weather) loadWeatherStatus();

  $('#reset').addEventListener('click', async () => {
    if (!confirm('Restore all settings to their defaults?')) return;
    state.settings = await api('/api/settings/reset', { method: 'POST' });
    applyTheme();
    renderSettings();
    toast('Defaults restored');
  });
  api('/api/meta').then((meta) => {
    const fresh = JSON.stringify(meta) !== JSON.stringify(state.meta);
    state.meta = meta;
    if (fresh && state.page.name === 'settings') renderSettings();
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  try {
    const [settings, nodes, meta] = await Promise.all([api('/api/settings'), api('/api/nodes'), api('/api/meta')]);
    state.settings = settings;
    state.meta = meta;
    state.nodes = new Map(nodes.map((n) => [n.id, n]));
  } catch (e) {
    $('#view').innerHTML = `<section class="card empty"><h2>Can't reach the Murmur server</h2><p>${esc(e.message)}</p></section>`;
    setTimeout(boot, 3000);
    return;
  }
  applyTheme();
  renderLink();
  window.addEventListener('hashchange', route);
  route();
  connect();
}

boot();
