// Auto-zoom on clicks and the smoothed camera that follows the cursor.
// Positions are normalised (0..1) across the recorded screen; times are seconds.

export const ZOOM_DEFAULTS = { enabled: true, scale: 1.8, follow: true, ramp: 0.55, feel: 'smooth', motionBlur: 0.5 };

let idSeq = 1;
export function newId(prefix = 'z') {
  return `${prefix}${Date.now().toString(36)}${(idSeq++).toString(36)}`;
}

export function clicksOf(events) {
  return events.filter((e) => e.type === 'md' && e.x !== null && e.x !== undefined && e.x >= 0 && e.x <= 1 && e.y >= 0 && e.y <= 1);
}

const onScreen = (e) => e.x !== null && e.x !== undefined && e.x >= 0 && e.x <= 1 && e.y >= 0 && e.y <= 1;
const TEXT_KEYS = new Set(['Space', 'Backspace', 'Delete', 'Enter', 'Tab']);
/** A key press that types text (not a shortcut, not a lone modifier). */
function typedKey(e) {
  if (e.type !== 'kd' || e.modifier) return false;
  const m = e.mods || {};
  if (m.ctrl || m.alt || m.meta) return false;
  return e.hangul || TEXT_KEYS.has(e.name) || String(e.name || '').length === 1;
}

/** Spans of typing: from recorded keys, or the 'ty' spans kept when typing itself is not saved. */
function typingSpans(events) {
  const spans = [];
  for (const e of events) {
    if (e.type === 'ty') { spans.push({ t: e.t, end: e.end ?? e.t }); continue; }
    if (!typedKey(e)) continue;
    const last = spans[spans.length - 1];
    if (last && e.t - last.end < 1.5) last.end = Math.max(last.end, e.t);
    else spans.push({ t: e.t, end: e.t });
  }
  return spans.sort((a, b) => a.t - b.t);
}

/**
 * What the pointer did, as zoom candidates with a weight:
 *  mark 4 (the "zoom in here" shortcut), type 2.5 (a click followed by typing: the box is
 *  zoomed while typed in), double 2, drag 1.5 (selecting text, moving something), click 1.
 * `work` (normalised) is the part of the screen apps use; clicks outside it (taskbar, menu bar,
 * dock) switch apps and do not zoom. Marks always count.
 */
export function zoomCandidates(events, work = null) {
  const inWork = (c) => !work || (c.x >= work.x - 0.002 && c.x <= work.x + work.w + 0.002 && c.y >= work.y - 0.002 && c.y <= work.y + work.h + 0.002);
  const sorted = [...events].sort((a, b) => a.t - b.t);
  const typing = typingSpans(sorted);
  const downs = sorted.filter((e) => e.type === 'md');
  const out = [];
  for (const e of sorted) {
    if (e.type === 'zm' && onScreen(e)) { out.push({ t: e.t, x: e.x, y: e.y, w: 4, kind: 'mark' }); continue; }
    if (e.type !== 'md' || !onScreen(e) || !inWork(e)) continue;
    const prev = out[out.length - 1];
    // The second press of a double click strengthens the first instead of adding another.
    if (prev && prev.kind !== 'mark' && e.t - prev.t < 0.45 && Math.hypot(e.x - prev.x, e.y - prev.y) < 0.02) {
      if (prev.kind === 'click') { prev.kind = 'double'; prev.w = 2; }
      continue;
    }
    const nextDown = downs.find((d) => d.t > e.t)?.t ?? Infinity;
    const up = sorted.find((u) => u.type === 'mu' && u.t >= e.t && u.t <= nextDown && onScreen(u));
    const c = { t: e.t, x: e.x, y: e.y, w: 1, kind: 'click' };
    if (up && up.t - e.t > 0.15 && Math.hypot(up.x - e.x, up.y - e.y) > 0.03) {
      Object.assign(c, { kind: 'drag', w: 1.5, x: (e.x + up.x) / 2, y: (e.y + up.y) / 2, end: up.t });
    }
    // Typing that starts soon after the click and before the next one: an input box.
    const typed = typing.find((s) => s.t >= e.t - 0.05 && s.t - e.t < 1.5 && s.t < nextDown);
    if (typed && c.kind !== 'drag') Object.assign(c, { kind: 'type', w: 2.5, end: typed.end });
    out.push(c);
  }
  return out;
}

/**
 * Build zoom regions from what the pointer did: nearby candidates share one region, centred on
 * their weighted middle, so a double click or an input box outweighs a stray click nearby.
 */
export function autoZoomRegions(events, duration, scale = ZOOM_DEFAULTS.scale, work = null) {
  const regions = [];
  const lead = 0.7;
  const tail = 2.2;
  for (const c of zoomCandidates(events, work)) {
    const last = regions[regions.length - 1];
    const start = Math.max(0, c.t - lead);
    // While typing, stay a moment after the last key; otherwise the usual time after the click.
    const end = Math.min(duration, Math.max(c.t + tail, c.end !== undefined ? c.end + (c.kind === 'type' ? 1 : tail) : 0));
    const far = last ? Math.hypot(c.x - last._cx, c.y - last._cy) > 0.45 : true;
    if (last && start <= last.end + 0.8 && !far) {
      last.end = Math.max(last.end, end);
      last._w += c.w;
      last._cx += ((c.x - last._cx) * c.w) / last._w;
      last._cy += ((c.y - last._cy) * c.w) / last._w;
    } else {
      regions.push({ id: newId(), start, end, scale, auto: true, _cx: c.x, _cy: c.y, _w: c.w });
    }
  }
  return regions
    .filter((r) => r.end - r.start > 0.5)
    .map((r) => ({ id: r.id, start: r.start, end: r.end, scale: r.scale, auto: true, x: r._cx, y: r._cy }));
}

/** Why auto zoom made nothing, for the message under the button: 'pointer', 'clicks', or null. */
export function noZoomReason(events, work = null) {
  if (!events.some((e) => (e.type === 'mm' || e.type === 'md' || e.type === 'zm') && onScreen(e))) return 'pointer';
  return zoomCandidates(events, work).length ? null : 'clicks';
}

export class CursorTrack {
  constructor(events) {
    this.points = events
      .filter((e) => (e.type === 'mm' || e.type === 'md' || e.type === 'mu') && e.x !== null && e.x !== undefined)
      .map((e) => ({ t: e.t, x: e.x, y: e.y }))
      .sort((a, b) => a.t - b.t);
    // Pointer kind changes ('ct' events): arrow, pointer, text, …
    this.kinds = events.filter((e) => e.type === 'ct' && e.cursor).map((e) => ({ t: e.t, kind: e.cursor })).sort((a, b) => a.t - b.t);
    this.springs = new Map();
  }

  /** Pointer kind shown at time t ('arrow' when the recording has none). */
  kindAt(t) {
    const k = this.kinds;
    if (!k.length || t < k[0].t) return k.length && k[0].t < 0.5 ? k[0].kind : 'arrow';
    let lo = 0;
    let hi = k.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (k[mid].t <= t) lo = mid; else hi = mid - 1;
    }
    return k[lo].kind;
  }

  /**
   * Position at t of a pointer pulled toward the recorded one by a spring.
   * The whole path is simulated once per set of values (240 steps a second) and then looked up,
   * so preview, seeking and export always agree.
   * @param {{stiffness:number,damping:number,mass:number}} sp
   */
  springAt(t, sp) {
    if (!this.points.length) return null;
    const key = `${sp.stiffness}|${sp.damping}|${sp.mass}`;
    let path = this.springs.get(key);
    if (!path) {
      const rate = 240;
      const end = this.points[this.points.length - 1].t + 2;
      const n = Math.max(2, Math.ceil(end * rate) + 1);
      const xs = new Float32Array(n);
      const ys = new Float32Array(n);
      const p0 = this.at(0);
      let x = p0.x;
      let y = p0.y;
      let vx = 0;
      let vy = 0;
      const dt = 1 / rate;
      const m = Math.max(0.1, sp.mass);
      for (let i = 0; i < n; i++) {
        const target = this.at(i * dt);
        // Semi-implicit Euler: stable for these stiffness values at 240 Hz.
        vx += ((sp.stiffness * (target.x - x) - sp.damping * vx) / m) * dt;
        vy += ((sp.stiffness * (target.y - y) - sp.damping * vy) / m) * dt;
        x += vx * dt;
        y += vy * dt;
        xs[i] = x;
        ys[i] = y;
      }
      path = { rate, xs, ys };
      if (this.springs.size > 6) this.springs.clear();
      this.springs.set(key, path);
    }
    const f = Math.max(0, Math.min(path.xs.length - 1, t * path.rate));
    const i = Math.floor(f);
    const j = Math.min(path.xs.length - 1, i + 1);
    const k = f - i;
    return { x: path.xs[i] + (path.xs[j] - path.xs[i]) * k, y: path.ys[i] + (path.ys[j] - path.ys[i]) * k };
  }

  get available() {
    return this.points.length > 0;
  }

  at(t) {
    const p = this.points;
    if (!p.length) return null;
    if (t <= p[0].t) return { x: p[0].x, y: p[0].y };
    if (t >= p[p.length - 1].t) return { x: p[p.length - 1].x, y: p[p.length - 1].y };
    let lo = 0;
    let hi = p.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (p[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = p[lo];
    const b = p[hi];
    const k = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
    return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
  }

  /** Seconds since the pointer last moved or clicked, at time t (0 before the first event). */
  idleFor(t) {
    const p = this.points;
    if (!p.length || t <= p[0].t) return 0;
    let lo = 0;
    let hi = p.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid].t <= t) lo = mid; else hi = mid - 1;
    }
    return t - p[lo].t;
  }

  /** Average position around t, so the camera glides instead of shaking. */
  smooth(t, radius = 0.35) {
    if (!this.points.length) return null;
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let dt = -radius; dt <= radius + 1e-9; dt += radius / 4) {
      const q = this.at(t + dt);
      const w = 1 - Math.abs(dt) / (radius * 1.2);
      sx += q.x * w;
      sy += q.y * w;
      n += w;
    }
    return { x: sx / n, y: sy / n };
  }
}

const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
/**
 * How a zoom moves in: smooth (slow start and end), quick (gets there fast, then settles)
 * or spring (goes a little past and comes back). Zooming out is always smooth.
 * "classic" is the v2.7 camera, for anyone who preferred it.
 */
export const ZOOM_FEELS = ['smooth', 'quick', 'spring', 'classic'];
export function easeIn(k, feel) {
  if (feel === 'quick') return k >= 1 ? 1 : 1 - Math.pow(2, -10 * k);
  if (feel === 'spring') {
    const c = 1.6;
    return 1 + (c + 1) * Math.pow(k - 1, 3) + c * Math.pow(k - 1, 2);
  }
  return ease(k);
}

/**
 * Camera at time t: zoom factor and the normalised point it looks at.
 * `crop` (normalised, optional) is the part of the recording the camera works inside.
 */
export function cameraAt(t, regions, cursor, opts = ZOOM_DEFAULTS, crop = null) {
  if (!opts.enabled || !regions.length) return { scale: 1, x: 0.5, y: 0.5 };
  if (opts.feel === 'classic') return classicCamera(t, regions, cursor, opts);
  const c = crop || FULL_CROP;
  const plan = cameraPlan(regions, cursor, opts, c);
  const f = Math.max(0, Math.min(plan.n - 1, t * PLAN_RATE));
  const i = Math.floor(f);
  const j = Math.min(plan.n - 1, i + 1);
  const k = f - i;
  const lerp = (a) => a[i] + (a[j] - a[i]) * k;
  const w = lerp(plan.w);
  // Back to the whole recording's coordinates, the way the compositor expects them.
  return { scale: 1 / w, x: c.x + (lerp(plan.x) + w / 2) * c.w, y: c.y + (lerp(plan.y) + w / 2) * c.h };
}

// ------------------------------------------------------------------ camera plan (v2.8)
// The camera is one rectangle (x, y = top-left, w = width = height, all inside the crop).
// Every move goes from one rectangle to another along a path where the picture grows or
// shrinks around one fixed point at an even rate, so zoom and pan start and stop together,
// nothing slides sideways, and the rectangle never has to be pushed back inside the picture.
// The whole path is worked out once per set of zooms and then looked up, so preview,
// seeking and export agree.

const PLAN_RATE = 60;
const FULL_CROP = { x: 0, y: 0, w: 1, h: 1 };
const FULL = { x: 0, y: 0, w: 1 };
/** Zooms closer together than this (seconds) stay zoomed in and move across instead of going out and in. */
export const CHAIN_GAP = 2;
const plans = new WeakMap();
const NO_CURSOR = {};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** The rectangle a zoom looks at: the zoom point ends up most of the way toward the middle. */
export function zoomRect(r, crop = FULL_CROP) {
  const w = clamp(1 / Math.max(1, r.scale || 1), 0.05, 1);
  const place = (c) => {
    const f = 0.5 + (c - 0.5) * 0.4; // where across the screen the point ends up
    return clamp(c - f * w, 0, 1 - w);
  };
  const cx = clamp(((r.x ?? 0.5) - crop.x) / crop.w, 0, 1);
  const cy = clamp(((r.y ?? 0.5) - crop.y) / crop.h, 0, 1);
  return { x: place(cx), y: place(cy), w };
}

/** Rectangle part way (k) from a to b, growing or shrinking around one fixed point. */
export function between(a, b, k) {
  const la = Math.log(a.w);
  const lb = Math.log(b.w);
  const w = Math.exp(la + (lb - la) * k);
  if (Math.abs(lb - la) < 0.03) return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, w };
  // x and y follow w along a straight line: that is exactly a zoom around one fixed point.
  const s = (w - a.w) / (b.w - a.w);
  return { x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s, w };
}

const centreGap = (a, b) => Math.hypot(a.x + a.w / 2 - (b.x + b.w / 2), a.y + a.w / 2 - (b.y + b.w / 2)) / ((a.w + b.w) / 2);

/** How long a move takes: longer for a bigger change, scaled by the "확대 속도" setting. */
export function moveTime(a, b, ramp = 0.55) {
  const s = Math.hypot(Math.log(b.w / a.w), centreGap(a, b));
  return clamp(ramp * (0.5 + 0.9 * s), ramp * 0.6, ramp * 2.4);
}

/** Where the camera is headed over time: zoom rectangles, and the whole picture in between. */
function targets(regions, crop) {
  const rs = regions.filter((r) => r.end > r.start).slice().sort((a, b) => a.start - b.start);
  const out = [];
  // Latest end so far: a short zoom inside a longer one must not end the longer one early.
  let chainEnd = -Infinity;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    const next = rs[i + 1];
    chainEnd = Math.max(chainEnd, r.end);
    out.push({ t: r.start, rect: zoomRect(r, crop) });
    // The next zoom starts soon (or already overlaps): stay zoomed in until it takes over.
    if (next && next.start - chainEnd < CHAIN_GAP) continue;
    out.push({ t: chainEnd, rect: FULL });
    chainEnd = -Infinity;
  }
  return out;
}

function cameraPlan(regions, cursor, opts, crop) {
  const ramp = opts.ramp ?? 0.55;
  const follow = !!(opts.follow && cursor && cursor.available);
  const key = `${opts.feel}|${ramp}|${follow}|${crop.x},${crop.y},${crop.w},${crop.h}|` +
    regions.map((r) => `${r.start},${r.end},${r.scale},${r.x},${r.y}`).join(';');
  const owner = cursor || NO_CURSOR;
  let byKey = plans.get(owner);
  if (!byKey) plans.set(owner, (byKey = new Map()));
  const hit = byKey.get(key);
  if (hit) return hit;

  const marks = targets(regions, crop);
  const end = (marks.length ? marks[marks.length - 1].t : 0) + ramp * 2.4 + 1;
  const n = Math.max(2, Math.ceil(end * PLAN_RATE) + 1);
  const X = new Float32Array(n);
  const Y = new Float32Array(n);
  const W = new Float32Array(n);
  const dt = 1 / PLAN_RATE;
  let shown = { ...FULL };
  let move = null;
  let held = FULL;
  let mi = 0;
  // Following the pointer while zoomed in: the camera only moves once the pointer gets near
  // the edge of what is shown, and then catches up smoothly (a damped spring).
  let gx = 0.5;
  let gy = 0.5;
  let cx = 0.5;
  let cy = 0.5;
  let vx = 0;
  let vy = 0;
  const omega = 4.5;
  for (let i = 0; i < n; i++) {
    const t = i * dt;
    while (mi < marks.length && marks[mi].t <= t + 1e-9) {
      const m = marks[mi++];
      const to = m.rect;
      const from = { ...shown };
      // Far apart at the same zoom: step back a little on the way across.
      const lift = from.w < 0.999 && to.w < 0.999 ? Math.min(0.5, Math.max(0, 0.25 * (centreGap(from, to) - 1.2))) : 0;
      move = { from, to, t0: m.t, d: moveTime(from, to, ramp), into: to.w < 0.999, lift };
    }
    if (move) {
      const raw = Math.max(0, (t - move.t0) / move.d);
      if (raw >= 1) {
        held = move.to;
        shown = { ...held };
        move = null;
        gx = cx = held.x + held.w / 2;
        gy = cy = held.y + held.w / 2;
        vx = vy = 0;
      } else {
        const k = move.into ? easeIn(raw, opts.feel) : ease(raw);
        let r = between(move.from, move.to, k);
        if (move.lift) {
          const w = Math.min(1, r.w * (1 + move.lift * Math.sin(Math.PI * raw)));
          r = { x: r.x + r.w / 2 - w / 2, y: r.y + r.w / 2 - w / 2, w };
        }
        const w = clamp(r.w, 0.05, 1);
        shown = { x: clamp(r.x, 0, 1 - w), y: clamp(r.y, 0, 1 - w), w };
      }
    } else if (follow && held.w < 0.999) {
      const w = held.w;
      const p = cursor.smooth(t, 0.3);
      if (p) {
        const px = clamp((p.x - crop.x) / crop.w, 0, 1);
        const py = clamp((p.y - crop.y) / crop.h, 0, 1);
        const zone = w * 0.3;
        if (px > gx + zone) gx = px - zone; else if (px < gx - zone) gx = px + zone;
        if (py > gy + zone) gy = py - zone; else if (py < gy - zone) gy = py + zone;
        gx = clamp(gx, w / 2, 1 - w / 2);
        gy = clamp(gy, w / 2, 1 - w / 2);
      }
      vx += (omega * omega * (gx - cx) - 2 * omega * vx) * dt;
      vy += (omega * omega * (gy - cy) - 2 * omega * vy) * dt;
      cx += vx * dt;
      cy += vy * dt;
      shown = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - w / 2, 0, 1 - w), w };
    }
    X[i] = shown.x;
    Y[i] = shown.y;
    W[i] = shown.w;
  }
  const plan = { n, x: X, y: Y, w: W };
  if (byKey.size > 8) byKey.clear();
  byKey.set(key, plan);
  return plan;
}

/** The camera as it worked up to v2.7, kept as the "예전 방식" choice. */
function classicCamera(t, regions, cursor, opts) {
  const now = rawCamera(t, regions, cursor, opts);
  if (!now.weight) return { scale: 1, x: 0.5, y: 0.5 };
  // Where the camera looks is averaged over a short stretch of time, so moving from one
  // zoom to the next is an unhurried pan. How far it is zoomed in is left as it is.
  let wsum = 0;
  let x = 0;
  let y = 0;
  const span = 0.6;
  for (let i = -4; i <= 4; i++) {
    const dt = (i / 4) * span;
    const c = i === 0 ? now : rawCamera(t + dt, regions, cursor, opts);
    const w = (1 - Math.abs(i) / 5) * c.weight;
    if (w <= 0) continue;
    wsum += w;
    x += w * c.x;
    y += w * c.y;
  }
  return { scale: now.scale, x: x / wsum, y: y / wsum };
}

function rawCamera(t, regions, cursor, opts) {
  const ramp = opts.ramp ?? 0.55;
  // Every region that is active (or easing in or out) pulls on the camera in proportion to
  // how far in it is. Where one zoom hands over to the next the camera glides across
  // instead of jumping from one spot to the other.
  let weight = 0;
  let x = 0;
  let y = 0;
  let extra = 0;
  let top = 0;
  const follow = opts.follow && cursor && cursor.available;
  for (const r of regions) {
    if (t < r.start - 0.001 || t > r.end + ramp) continue;
    let amount;
    if (t < r.start + ramp) amount = easeIn(Math.max(0, (t - r.start) / ramp), opts.feel);
    else if (t > r.end) amount = ease(Math.max(0, 1 - (t - r.end) / ramp));
    else amount = 1;
    if (amount <= 0) continue;
    let tx = r.x;
    let ty = r.y;
    if (follow) {
      const s = cursor.smooth(Math.min(Math.max(t, r.start), r.end), 0.5);
      if (s) {
        tx = r.x * 0.35 + s.x * 0.65;
        ty = r.y * 0.35 + s.y * 0.65;
      }
    }
    weight += amount;
    x += amount * tx;
    y += amount * ty;
    extra += amount * (r.scale - 1);
    top = Math.max(top, amount);
  }
  if (!weight) return { scale: 1, x: 0.5, y: 0.5, weight: 0 };
  return { scale: 1 + (extra / weight) * top, x: x / weight, y: y / weight, weight: Math.min(1, weight) };
}

/** Which part of the source (normalised) is visible for a camera. */
export function viewRect(cam) {
  const w = 1 / cam.scale;
  const h = 1 / cam.scale;
  const x = Math.min(Math.max(cam.x - w / 2, 0), 1 - w);
  const y = Math.min(Math.max(cam.y - h / 2, 0), 1 - h);
  return { x, y, w, h };
}
