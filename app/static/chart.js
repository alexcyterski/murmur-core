// Minimal, dependency-free charts: a time-series line chart with crosshair
// tooltip (one series or several), and an SVG sparkline for dashboard cards.

const TIME_STEPS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400];
const LABEL_MAX = 14;          // direct-label characters before truncating
const LABEL_SERIES_MAX = 4;    // direct labels only while they stay readable
const LABEL_MIN_WIDTH = 520;   // and only when the chart is wide enough
const READING_DOT_SPACING = 10; // px per reading before smoothed series also show each reading as a dot
const MARKER_TIE_MIN = 10;      // px between a min/max reading and the trend line before a dotted tie joins them

function niceStep(span, count) {
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return step * mag;
}

function cssVar(el, name, fallback) {
  const v = getComputedStyle(el).getPropertyValue(name).trim();
  return v || fallback;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (s) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);

function withAlpha(color, alpha) {
  const ctx = withAlpha.ctx || (withAlpha.ctx = document.createElement('canvas').getContext('2d'));
  ctx.fillStyle = '#000';
  ctx.fillStyle = color;
  const hex = ctx.fillStyle;
  if (hex.startsWith('#')) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  return hex.replace(/rgba?\(([^)]+)\)/, (_, inner) => {
    const [r, g, b] = inner.split(',').map((s) => s.trim());
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  });
}

function nearest(points, t) {
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid][0] < t) lo = mid; else hi = mid; }
  return Math.abs(points[lo][0] - t) <= Math.abs(points[hi][0] - t) ? points[lo] : points[hi];
}

/**
 * Gaussian-weighted moving average over time, so sensor quantisation (e.g. a
 * reading flickering between 20.89 and 20.99) reads as a calm trend. Sigma
 * scales with the typical sample spacing (with an optional floor, so dense
 * short ranges calm down too); samples further apart than `gap` are never
 * blended together. The line still ends exactly on the latest reading: the
 * one-sided average there would otherwise lag a rising or falling trend, so
 * the difference is eased back in over the last few samples.
 */
const SMOOTH_SIGMA = 2;      // in median sample spacings
const SMOOTH_SPAN = 1 / 100; // but at least this share of the visible span

export function smoothPoints(points, gap = Infinity, minSigma = 0) {
  if (points.length < 3) return points;
  const dts = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i][0] - points[i - 1][0];
    if (dt > 0 && dt <= gap) dts.push(dt);
  }
  if (!dts.length) return points;
  dts.sort((a, b) => a - b);
  const sigma = Math.max(SMOOTH_SIGMA * dts[dts.length >> 1], minSigma);
  const reach = 3 * sigma;
  const out = new Array(points.length);
  const span = new Array(points.length); // [min, max] of the readings each average was taken over
  let start = 0; // first index of the current gap-free run
  for (let i = 0; i < points.length; i++) {
    if (i && points[i][0] - points[i - 1][0] > gap) start = i;
    const t = points[i][0];
    let sw = 0, sv = 0, lo = Infinity, hi = -Infinity;
    for (let j = i; j >= start && t - points[j][0] <= reach; j--) {
      const w = Math.exp(-0.5 * ((t - points[j][0]) / sigma) ** 2);
      sw += w; sv += w * points[j][1];
      lo = Math.min(lo, points[j][1]); hi = Math.max(hi, points[j][1]);
    }
    for (let j = i + 1; j < points.length && points[j][0] - t <= reach && points[j][0] - points[j - 1][0] <= gap; j++) {
      const w = Math.exp(-0.5 * ((points[j][0] - t) / sigma) ** 2);
      sw += w; sv += w * points[j][1];
      lo = Math.min(lo, points[j][1]); hi = Math.max(hi, points[j][1]);
    }
    out[i] = [t, sv / sw];
    span[i] = [lo, hi];
  }
  // Ease the end onto the latest reading. Kept within the readings around each point, so an outlier
  // just before the end can't push its neighbours past anything that was actually measured.
  const last = points.length - 1, end = points[last][0];
  const lag = points[last][1] - out[last][1];
  for (let k = last; k >= start && end - points[k][0] <= reach; k--) {
    const v = out[k][1] + lag * Math.exp(-0.5 * ((end - points[k][0]) / sigma) ** 2);
    out[k][1] = Math.min(span[k][1], Math.max(span[k][0], v));
  }
  out[last][1] = points[last][1];
  return out;
}

/**
 * Monotone cubic interpolation (Fritsch–Carlson, as d3.curveMonotoneX) over
 * screen-space [x, y] points: smooth bends that never overshoot the data.
 * Returns [x0, y0, [[c1x, c1y, c2x, c2y, x, y], ...]].
 */
function monotoneCurve(xy) {
  const n = xy.length;
  const sign = (v) => (v < 0 ? -1 : 1);
  const h = [], s = [];
  for (let i = 0; i < n - 1; i++) {
    h[i] = xy[i + 1][0] - xy[i][0];
    s[i] = h[i] ? (xy[i + 1][1] - xy[i][1]) / h[i] : 0;
  }
  const m = new Array(n);
  for (let i = 1; i < n - 1; i++) {
    const p = h[i - 1] + h[i] ? (s[i - 1] * h[i] + s[i] * h[i - 1]) / (h[i - 1] + h[i]) : 0;
    m[i] = (sign(s[i - 1]) + sign(s[i])) * Math.min(Math.abs(s[i - 1]), Math.abs(s[i]), 0.5 * Math.abs(p)) || 0;
  }
  m[0] = n > 2 ? (3 * s[0] - m[1]) / 2 : s[0];
  m[n - 1] = n > 2 ? (3 * s[n - 2] - m[n - 2]) / 2 : s[0];
  const segs = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = h[i] / 3;
    const [x0, y0] = xy[i], [x1, y1] = xy[i + 1];
    segs.push([x0 + dx, y0 + dx * m[i], x1 - dx, y1 - dx * m[i + 1], x1, y1]);
  }
  return [xy[0][0], xy[0][1], segs];
}

export class LineChart {
  /**
   * @param {HTMLElement} host   element containing a <canvas> and a .tip
   * @param {object} opts        { fmtValue(v) -> string, unit, fmtAxisTime(ts, span), fmtTipTime(ts) }
   */
  constructor(host, opts) {
    this.host = host;
    this.canvas = host.querySelector('canvas');
    this.tip = host.querySelector('.tip');
    this.empty = host.querySelector('.chart-empty');
    this.ctx = this.canvas.getContext('2d');
    this.opts = opts;
    this.series = [];
    this.hover = null;
    this.highlight = null;
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(host);
    this._onMove = (e) => this.onMove(e);
    this._onLeave = () => {
      this.hover = null;
      this.tip?.classList.remove('show');
      this.draw();
    };
    this.canvas.addEventListener('pointermove', this._onMove);
    this.canvas.addEventListener('pointerdown', this._onMove);
    this.canvas.addEventListener('pointerleave', this._onLeave);
  }

  destroy() {
    this.ro.disconnect();
    this.canvas.removeEventListener('pointermove', this._onMove);
    this.canvas.removeEventListener('pointerdown', this._onMove);
    this.canvas.removeEventListener('pointerleave', this._onLeave);
  }

  /** Single smoothed series in the accent colour, with area fill and min/max labels. */
  setData(points, domain) {
    this.setSeries([{ id: '', points, fill: true, markers: true, smooth: true }], domain);
  }

  /**
   * series: [{ id, label?, color? ('--css-var' or a colour), points: [[ts, v|null], ...], fill?, markers?, smooth?, curve? }]
   * domain: { since, until, gap (seconds that breaks a line), unit?, fmtValue?, fmtDetail? }
   * A point may carry extra data after its value; `fmtDetail(point)` turns it into a secondary
   * line under that series' value in the hover tooltip (null for none).
   * A `smooth` series draws a smoothed copy (`points`) of its readings (`raw`); the axis, hover
   * tooltip and min/max labels always use the readings themselves. `curve` draws curves without averaging.
   */
  setSeries(series, { since, until, gap, unit, fmtValue, fmtDetail = null }) {
    this.since = since;
    this.until = until;
    this.gap = gap;
    this.series = series.map((s) => this.prepare({ ...s, raw: s.points.filter((p) => p[1] != null && Number.isFinite(p[1])) }));
    if (unit !== undefined) this.opts.unit = unit;
    if (fmtValue) this.opts.fmtValue = fmtValue;
    this.opts.fmtDetail = fmtDetail;
    this.hover = null;
    this.tip?.classList.remove('show');
    if (this.empty) this.empty.classList.toggle('hidden', this.series.some((s) => s.points.length));
    this.draw();
  }

  /** Emphasise one series (by id) and fade the rest; null clears. */
  setHighlight(id) {
    if (this.highlight === id) return;
    this.highlight = id;
    this.draw();
  }

  /** Append a live point to the first series and slide the window forward. */
  push(ts, value) {
    const s = this.series[0];
    if (!s || value == null) return;
    const span = this.until - this.since;
    this.until = Math.max(this.until, ts);
    this.since = this.until - span;
    s.raw.push([ts, value]);
    while (s.raw.length && s.raw[0][0] < this.since) s.raw.shift();
    this.prepare(s);
    if (this.empty) this.empty.classList.add('hidden');
    this.draw();
  }

  prepare(s) {
    s.points = s.smooth ? smoothPoints(s.raw, this.gap, (this.until - this.since) * SMOOTH_SPAN) : s.raw;
    return s;
  }

  get labelled() { return this.series.some((s) => s.label != null); }

  color(s, accent) {
    if (!s.color) return accent;
    return s.color.startsWith('--') ? cssVar(this.host, s.color, accent) : s.color;
  }

  layout(labelW = 0) {
    const rect = this.host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, rect.width), h = Math.max(1, rect.height);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // With several named series the y axis moves left so the right edge can carry direct labels.
    const pad = this.labelled
      ? { l: 44, r: labelW ? labelW + 22 : 14, t: 18, b: 28 }
      : { l: 8, r: 52, t: 18, b: 28 };
    return { w, h, pad, pw: w - pad.l - pad.r, ph: h - pad.t - pad.b };
  }

  scales(L) {
    const vals = this.series.flatMap((s) => s.raw.map((p) => p[1]));
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (!vals.length) { lo = 0; hi = 1; }
    if (hi - lo < 1e-6) { lo -= 1; hi += 1; }
    const padV = (hi - lo) * 0.15;
    lo -= padV; hi += padV;
    const step = niceStep(hi - lo, 4);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    const x = (ts) => L.pad.l + ((ts - this.since) / (this.until - this.since)) * L.pw;
    const y = (v) => L.pad.t + (1 - (v - lo) / (hi - lo)) * L.ph;
    return { x, y, lo, hi, step };
  }

  segments(points) {
    const segs = [];
    let cur = [];
    for (const p of points) {
      if (cur.length && p[0] - cur[cur.length - 1][0] > this.gap) { segs.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) segs.push(cur);
    return segs;
  }

  draw() {
    const ctx = this.ctx;
    if (this.since == null) { this.layout(); ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); return; }

    const accent = cssVar(this.host, '--accent', '#3e6ae1');
    const line = cssVar(this.host, '--line', 'rgba(255,255,255,.07)');
    const ink2 = cssVar(this.host, '--text-2', '#a2a6ad');
    const ink3 = cssVar(this.host, '--text-3', '#686c74');
    const surface = cssVar(this.host, '--surface', '#141518');
    const mono = cssVar(this.host, '--mono', 'monospace');
    const font = cssVar(this.host, '--font', 'sans-serif');

    // direct labels for a few named series, when there is room for them
    const visible = this.series.filter((s) => s.points.length);
    const width = this.host.getBoundingClientRect().width;
    const direct = this.labelled && visible.length <= LABEL_SERIES_MAX && width >= LABEL_MIN_WIDTH;
    ctx.font = `12px ${font}`;
    const labelW = direct ? Math.max(...visible.map((s) => ctx.measureText(clip(s.label)).width)) + 12 : 0;

    const L = this.layout(labelW);
    ctx.clearRect(0, 0, L.w, L.h);
    const S = this.scales(L);
    this.S = S; this.L = L;
    const yLeft = this.labelled;

    // horizontal grid + y labels (recessive)
    ctx.font = `10.5px ${mono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = yLeft ? 'right' : 'left';
    ctx.lineWidth = 1;
    const decimals = S.step < 1 ? (S.step < 0.1 ? 2 : 1) : 0;
    for (let v = S.lo; v <= S.hi + S.step / 2; v += S.step) {
      const yy = Math.round(S.y(v)) + 0.5;
      ctx.strokeStyle = line;
      ctx.beginPath(); ctx.moveTo(L.pad.l, yy); ctx.lineTo(L.pad.l + L.pw, yy); ctx.stroke();
      ctx.fillStyle = ink3;
      ctx.fillText(v.toFixed(decimals), yLeft ? L.pad.l - 10 : L.pad.l + L.pw + 10, yy);
    }

    // x labels, aligned to local time
    const span = this.until - this.since;
    const tz = -new Date().getTimezoneOffset() * 60;
    const step = TIME_STEPS.find((s) => span / s <= 6) || TIME_STEPS[TIME_STEPS.length - 1];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (let t = Math.ceil((this.since + tz) / step) * step - tz; t <= this.until; t += step) {
      const xx = S.x(t);
      if (xx < L.pad.l + 18 || xx > L.pad.l + L.pw - 18) continue;
      ctx.fillStyle = ink3;
      ctx.fillText(this.opts.fmtAxisTime(t, span), xx, L.h - 8);
      ctx.strokeStyle = line;
      ctx.beginPath(); ctx.moveTo(Math.round(xx) + 0.5, L.pad.t + L.ph); ctx.lineTo(Math.round(xx) + 0.5, L.pad.t + L.ph + 4); ctx.stroke();
    }

    if (!visible.length) return;

    const base = L.pad.t + L.ph;
    ctx.save();
    ctx.beginPath();
    ctx.rect(L.pad.l, 0, L.pw, L.h);
    ctx.clip();
    // the highlighted series is drawn last so it sits on top
    const order = [...visible].sort((a, b) => (a.id === this.highlight) - (b.id === this.highlight));
    for (const s of order) {
      const col = this.color(s, accent);
      ctx.globalAlpha = this.highlight != null && s.id !== this.highlight ? 0.22 : 1;
      let grad = null;
      if (s.fill) {
        grad = ctx.createLinearGradient(0, L.pad.t, 0, base);
        grad.addColorStop(0, withAlpha(col, 0.24));
        grad.addColorStop(1, withAlpha(col, 0));
      }
      for (const seg of this.segments(s.points)) {
        if (seg.length === 1) {
          ctx.fillStyle = col;
          ctx.beginPath(); ctx.arc(S.x(seg[0][0]), S.y(seg[0][1]), 2, 0, Math.PI * 2); ctx.fill();
          continue;
        }
        const xy = seg.map(([t, v]) => [S.x(t), S.y(v)]);
        const path = s.smooth || s.curve
          ? () => {
            const [x0, y0, curves] = monotoneCurve(xy);
            ctx.moveTo(x0, y0);
            for (const c of curves) ctx.bezierCurveTo(...c);
          }
          : () => xy.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        if (grad) {
          ctx.beginPath();
          path();
          ctx.lineTo(S.x(seg[seg.length - 1][0]), base);
          ctx.lineTo(S.x(seg[0][0]), base);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
        }
        ctx.beginPath();
        path();
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      // when readings are far enough apart to tell apart, show them on the smoothed line, in neutral
      // grey so they read as the measurements rather than as part of the trend
      if (s.smooth && s.raw.length && L.pw / s.raw.length >= READING_DOT_SPACING) {
        ctx.fillStyle = ink3;
        for (const [t, v] of s.raw) { ctx.beginPath(); ctx.arc(S.x(t), S.y(v), 2.25, 0, Math.PI * 2); ctx.fill(); }
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    // selective direct labels: min & max of a lone series
    const solo = visible.length === 1 && visible[0].markers ? visible[0] : null;
    if (solo && solo.raw.length > 2 && !this.hover) {
      // the real extremes; when a quantised value repeats, label the one nearest the drawn peak/trough
      const pts = solo.raw, sm = solo.points;
      let mi = 0, ma = 0;
      pts.forEach((p, i) => {
        if (p[1] < pts[mi][1] || (p[1] === pts[mi][1] && sm[i][1] < sm[mi][1])) mi = i;
        if (p[1] > pts[ma][1] || (p[1] === pts[ma][1] && sm[i][1] > sm[ma][1])) ma = i;
      });
      if (pts[ma][1] - pts[mi][1] > S.step * 0.25) {
        const c = { accent: this.color(solo, accent), surface, ink3, mono };
        this.marker(ctx, pts[ma], sm[ma][1], 'MAX', -1, c, L);
        this.marker(ctx, pts[mi], sm[mi][1], 'MIN', 1, c, L);
      }
    }

    if (direct) this.directLabels(ctx, visible, { accent, ink2, font }, L);

    // crosshair
    if (this.hover) {
      const xx = Math.round(S.x(this.hover.t)) + 0.5;
      ctx.strokeStyle = withAlpha(cssVar(this.host, '--text', '#fff'), 0.25);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(xx, L.pad.t); ctx.lineTo(xx, base); ctx.stroke();
      ctx.setLineDash([]);
      for (const { s, p } of this.hover.hits) {
        ctx.beginPath(); ctx.arc(S.x(p[0]), S.y(p[1]), 5, 0, Math.PI * 2);
        ctx.fillStyle = this.color(s, accent); ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = surface; ctx.stroke();
      }
    }
  }

  /** Name each series at the right edge, level with its last point, nudged apart so names never overlap. */
  directLabels(ctx, visible, c, L) {
    const S = this.S;
    const GAP = 15;
    const items = visible
      .map((s) => ({ s, y: S.y(s.points[s.points.length - 1][1]) }))
      .sort((a, b) => a.y - b.y);
    const top = L.pad.t + 6, bottom = L.pad.t + L.ph - 6;
    items.forEach((it, i) => { it.y = Math.max(it.y, top, i ? items[i - 1].y + GAP : top); });
    const over = items.length ? items[items.length - 1].y - bottom : 0;
    if (over > 0) {
      items.forEach((it) => { it.y -= over; });
      for (let i = items.length - 2; i >= 0; i--) items[i].y = Math.min(items[i].y, items[i + 1].y - GAP);
    }
    const x = L.pad.l + L.pw + 10;
    ctx.font = `12px ${c.font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const { s, y } of items) {
      ctx.globalAlpha = this.highlight != null && s.id !== this.highlight ? 0.4 : 1;
      ctx.fillStyle = this.color(s, c.accent);
      ctx.beginPath(); ctx.arc(x + 3, y, 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = c.ink2;
      ctx.fillText(clip(s.label), x + 12, y);
    }
    ctx.globalAlpha = 1;
  }

  /** A min/max reading: ringed dot, value label, and a faint dotted tie to the trend line drawn through it. */
  marker(ctx, [t, v], trend, label, dir, c, L) {
    const S = this.S;
    const xx = S.x(t), yy = S.y(v);
    let ty = yy + dir * 14;
    if (ty < L.pad.t + 4) ty = yy + 16;
    if (ty > L.pad.t + L.ph - 2) ty = yy - 10;
    // only when the line sits clear of the dot, and not where the label was pushed onto that side
    const ly = S.y(trend), dist = ly - yy;
    if (Math.abs(dist) >= MARKER_TIE_MIN && Math.sign(ty - yy) !== Math.sign(dist)) {
      const from = yy + Math.sign(dist) * 5.5, to = ly - Math.sign(dist) * 2;
      ctx.save();
      ctx.strokeStyle = withAlpha(c.ink3, 0.7);
      ctx.lineWidth = 1;
      ctx.setLineDash([1.5, 2.5]);
      ctx.beginPath(); ctx.moveTo(Math.round(xx) + 0.5, from); ctx.lineTo(Math.round(xx) + 0.5, to); ctx.stroke();
      ctx.restore();
    }
    ctx.beginPath(); ctx.arc(xx, yy, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = c.surface; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = c.accent; ctx.stroke();
    const text = `${label} ${this.opts.fmtValue(v)}`;
    ctx.font = `10px ${c.mono}`;
    const tw = ctx.measureText(text).width;
    const tx = Math.min(Math.max(xx, L.pad.l + tw / 2 + 2), L.pad.l + L.pw - tw / 2 - 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = c.ink3;
    ctx.fillText(text, tx, ty);
  }

  onMove(e) {
    const visible = this.series.filter((s) => s.points.length);
    if (!visible.length || !this.S) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const t = this.since + ((px - this.L.pad.l) / this.L.pw) * (this.until - this.since);
    // snap to the closest reading of any series, then collect every series' reading at that time
    const near = visible.map((s) => ({ s, p: nearest(s.raw, t) }));
    const anchor = near.reduce((a, b) => (Math.abs(b.p[0] - t) < Math.abs(a.p[0] - t) ? b : a)).p[0];
    const tol = Math.max(this.gap / 2, ((this.until - this.since) / this.L.pw) * 6);
    const hits = visible
      .map((s) => ({ s, p: nearest(s.raw, anchor) }))
      .filter(({ p }) => Math.abs(p[0] - anchor) <= tol);
    this.hover = { t: anchor, hits };
    this.draw();
    if (!this.tip) return;

    const fmt = this.opts.fmtValue;
    const detail = (p) => { const d = this.opts.fmtDetail?.(p); return d ? `<small class="td">${esc(d)}</small>` : ''; };
    const unit = this.opts.unit ? `<small>${esc(this.opts.unit)}</small>` : '';
    const accent = cssVar(this.host, '--accent', '#3e6ae1');
    if (this.labelled) {
      const rows = [...hits].sort((a, b) => b.p[1] - a.p[1]).map(({ s, p }) =>
        `<div class="tr"><i style="background:${this.color(s, accent)}"></i><span>${esc(s.label)}</span><b>${fmt(p[1])}${unit}</b>${detail(p)}</div>`).join('');
      this.tip.innerHTML = `<div class="tt">${this.opts.fmtTipTime(anchor)}</div>${rows}`;
    } else {
      const d = this.opts.fmtDetail?.(hits[0].p);
      this.tip.innerHTML = `<div class="tv">${fmt(hits[0].p[1])}${unit}</div>${d ? `<div class="tt">${esc(d)}</div>` : ''}<div class="tt">${this.opts.fmtTipTime(anchor)}</div>`;
    }
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    const x = this.S.x(anchor);
    const y = Math.min(...hits.map(({ p }) => this.S.y(p[1])));
    let left = x + 14;
    if (left + tw > this.L.w - 4) left = x - tw - 14;
    const top = Math.max(0, Math.min(y - th - 12, this.L.h - th - 30));
    this.tip.style.transform = `translate(${left}px, ${top}px)`;
    this.tip.classList.add('show');
  }
}

/**
 * Build an inline SVG sparkline (smoothed line + soft area) from [[ts, v], ...].
 * Points are drawn as given (the caller trims them to the window; one starting
 * just before it is clipped at the edge). The line breaks wherever readings are
 * more than `gap` seconds apart. `live`,
 * the node's latest reading, is appended so the line ends on the number shown
 * on the card; it joins the history if it is within `liveGap` of the last point
 * (the history is refetched only now and then, so it needs more slack).
 */
export function sparkline(points, since, until, { gap = Infinity, live = null, liveGap = gap } = {}) {
  const empty = '<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true"></svg>';
  const segs = [];
  let cur = [];
  const add = (p, maxGap) => {
    if (cur.length && p[0] - cur[cur.length - 1][0] > maxGap) { segs.push(cur); cur = []; }
    cur.push(p);
  };
  for (const p of points) if (p[1] != null) add(p, gap);
  if (live && live[1] != null && live[0] >= since && (!cur.length || live[0] > cur[cur.length - 1][0])) add(live, liveGap);
  if (cur.length) segs.push(cur);
  const vals = segs.flat().map((p) => p[1]);
  if (vals.length < 2) return empty;
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi - lo < 0.2) { const m = (hi + lo) / 2; lo = m - 0.1; hi = m + 0.1; }
  const x = (t) => ((t - since) / (until - since)) * 100;
  const y = (v) => 4 + (1 - (v - lo) / (hi - lo)) * 24;
  const f = (n) => n.toFixed(2);
  let line = '', area = '';
  for (const seg of segs) {
    const xy = smoothPoints(seg).map(([t, v]) => [x(t), y(v)]);
    if (xy.length === 1) { line += `M${f(xy[0][0])} ${f(xy[0][1])}h0`; continue; } // a lone reading: a dot (round cap)
    const [x0, y0, curves] = monotoneCurve(xy);
    const d = `M${f(x0)} ${f(y0)}${curves.map((c) => `C${c.map(f).join(' ')}`).join('')}`;
    line += d;
    area += `${d}L${f(xy[xy.length - 1][0])} 32L${f(x0)} 32Z`;
  }
  return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
    <path class="area" d="${area}"/><path class="line" d="${line}"/></svg>`;
}
