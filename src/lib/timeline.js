// The editing timeline: trim handles and cut-out parts, speed regions, zoom blocks, notes,
// added sound, key marks and subtitle blocks.

import { newId } from './zoom.js';
import { T, lang } from './i18n.js';

const GUTTER = 64;
const RULER = 24;
const TRACK = 28;
// The video row is taller: it carries small pictures of the recording.
const CLIP_TRACK = 46;
// The scroll bar under the rows, shown only while zoomed in.
const SCROLL = 12;
// Zoomed in no further than this many seconds across the row.
const MIN_SPAN = 0.5;
const TRACKS = ['clip', 'speed', 'zoom', 'notes', 'audio', 'keys', 'subs'];
const LABELS = { clip: T('영상'), speed: T('속도'), zoom: T('줌'), notes: T('주석'), audio: T('소리'), keys: T('키'), subs: T('자막') };
// Which list of the project each row shows, and what its blocks are called when selected.
const ROWS = {
  clip: { list: 'cuts', kind: 'cut' },
  speed: { list: 'speeds', kind: 'speed' },
  zoom: { list: 'zooms', kind: 'zoom' },
  notes: { list: 'annotations', kind: 'note' },
  audio: { list: 'audios', kind: 'audio' },
  subs: { list: 'subtitles', kind: 'sub' },
};
// One hue per kind of block. Blocks are a quiet tint with a coloured edge, so the timeline
// reads as a tool and the colour stays in the picture above it.
const COLORS = { speed: '#e3b341', zoom: '#9d8cff', note: '#e58fb1', audio: '#5ac8c8', sub: '#4cc38a' };
const INK = { text: '#ededed', text2: '#a1a1a6', text3: '#85858b', row: '#19191b', rec: '#ff453a', cut: '#e5484d' };
// The fallback font for letters the Latin fonts lack follows the interface language.
const CJK_FONT = { ja: '"Yu Gothic UI", "Meiryo UI"', 'zh-CN': '"Microsoft YaHei UI"', 'zh-TW': '"Microsoft JhengHei UI"' }[lang] || '"Malgun Gothic"';
const UI_FONT = `11.5px "Segoe UI Variable Text", "Segoe UI", ${CJK_FONT}, sans-serif`;
const MONO_FONT = `11px "Cascadia Mono", Consolas, ${CJK_FONT}, monospace`;
const NOTE_NAMES = { text: T('글자'), arrow: T('화살표'), box: T('네모'), image: T('그림'), blur: T('가리기') };

export function listOfKind(project, kind) {
  const row = Object.values(ROWS).find((r) => r.kind === kind);
  return row ? project[row.list] : null;
}

export class Timeline {
  constructor(canvas, handlers) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.h = handlers;
    this.project = null;
    this.derived = null;
    this.time = 0;
    this.selected = null;
    this.drag = null;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    // 펜·터치 취소나 창 전환으로 포인터를 잃으면 끌기를 끝낸다(안 그러면 버튼을 떼도 블록이 따라온다)
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('lostpointercapture', (e) => this.up(e));
    canvas.addEventListener('dblclick', (e) => this.dbl(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    new ResizeObserver(() => this.render()).observe(canvas);
    // The part of the recording the row shows: from v0, span seconds wide (null = all of it).
    this.v0 = 0;
    this.span = null;
  }

  get duration() { return this.project ? this.project.durationMs / 1000 : 1; }
  get width() { return this.canvas.clientWidth; }
  get inner() { return Math.max(1, this.width - GUTTER - 10); }
  /** Seconds across the row now. */
  get viewSpan() { return Math.min(this.duration, this.span ?? this.duration); }
  get viewStart() { return Math.min(Math.max(0, this.v0), this.duration - this.viewSpan); }
  get zoomed() { return this.viewSpan < this.duration - 1e-6; }
  x(t) { return GUTTER + ((t - this.viewStart) / this.viewSpan) * this.inner; }
  t(x) { return Math.min(this.duration, Math.max(0, this.viewStart + ((x - GUTTER) / this.inner) * this.viewSpan)); }

  /** Shows `span` seconds from `start` (kept inside the recording) and tells the editor. */
  setView(start, span) {
    const dur = this.duration;
    span = Math.min(dur, Math.max(Math.min(MIN_SPAN, dur), span));
    this.span = span >= dur - 1e-6 ? null : span;
    this.v0 = Math.min(Math.max(0, start), dur - span);
    this.h.onView?.(this.zoomLevel);
    this.render();
  }
  /** How far in: 1 = the whole recording fits. */
  get zoomLevel() { return this.duration / this.viewSpan; }
  /** Zooms by `factor` (>1 = in), keeping time `at` (default: the playhead if shown, else the middle) in place. */
  zoomBy(factor, at) {
    const span = this.viewSpan;
    const start = this.viewStart;
    if (at == null) at = this.time >= start && this.time <= start + span ? this.time : start + span / 2;
    const next = span / factor;
    const k = (at - start) / span;
    this.setView(at - k * next, next);
  }
  /** Fits the selected block, or the whole recording when nothing is selected. */
  fit() {
    const it = this.selectedItem();
    if (!it) { this.setView(0, this.duration); return; }
    const len = Math.max(MIN_SPAN, it.end - it.start);
    const pad = len * 0.25;
    this.setView(it.start - pad, len + pad * 2);
  }
  selectedItem() {
    const sel = this.selected;
    if (!sel || !this.project) return null;
    const list = listOfKind(this.project, sel.kind);
    return list?.find((x) => x.id === sel.id) || null;
  }

  wheel(e) {
    if (!this.project) return;
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+wheel (and pinch on a touchpad): zoom around the time under the pointer
      e.preventDefault();
      const r = this.canvas.getBoundingClientRect();
      const x = Math.min(Math.max(e.clientX - r.left, GUTTER), GUTTER + this.inner);
      this.zoomBy(Math.exp(-e.deltaY * 0.0025), this.t(x));
      return;
    }
    if (!this.zoomed) return; // nothing to scroll: let the page scroll
    // wheel or sideways swipe: move along the recording
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!d) return;
    e.preventDefault();
    this.setView(this.viewStart + (d / this.inner) * this.viewSpan, this.viewSpan);
  }

  /** The scroll bar's thumb, in CSS px. */
  scrollThumb() {
    const x0 = GUTTER + (this.viewStart / this.duration) * this.inner;
    const w = Math.max(24, (this.viewSpan / this.duration) * this.inner);
    return { x0: Math.min(x0, GUTTER + this.inner - w), w };
  }
  rowH(name) { return name === 'clip' ? CLIP_TRACK : TRACK; }
  rowY(name) {
    let y = RULER;
    for (const n of this.tracks) { if (n === name) return y; y += this.rowH(n); }
    return y;
  }
  rowAt(y) {
    let top = RULER;
    for (const n of this.tracks) { if (y < top + this.rowH(n)) return n; top += this.rowH(n); }
    return null;
  }

  /** The rows shown: the recording, rows with something in them, and the row the open panel works on. */
  get tracks() {
    const p = this.project;
    if (!p) return TRACKS;
    const used = { speed: p.speeds?.length, zoom: p.zooms?.length, notes: p.annotations?.length, audio: p.audios?.length, keys: this.derived?.groups?.length, subs: p.subtitles?.length };
    const rows = TRACKS.filter((n) => n === 'clip' || used[n]);
    // An empty row the open panel works on goes last, so the other rows do not move when tabs change.
    if (this.focus && TRACKS.includes(this.focus) && !rows.includes(this.focus)) rows.push(this.focus);
    return rows;
  }

  /** Pictures for the video row (see thumbs.js). */
  setFilmstrip(strip) { this.strip = strip; this.render(); }

  setFocus(row) { if (this.focus !== row) { this.focus = row; this.render(); } }

  setData(project, derived) {
    // another recording: show all of it again
    if (project !== this.project) { this.v0 = 0; this.span = null; this.h.onView?.(1); }
    this.project = project;
    this.derived = derived;
    this.render();
  }
  setTime(t) {
    this.time = t;
    // While zoomed in, keep the playhead on screen: turn the page when it runs off the right edge.
    if (this.zoomed && !this.drag) {
      const s = this.viewStart;
      const span = this.viewSpan;
      if (t > s + span || t < s) { this.setView(t - span * 0.1, span); return; }
    }
    this.render();
  }
  select(sel) { this.selected = sel; this.render(); }

  hit(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const row = y < RULER ? 'ruler' : this.zoomed && y >= this.rowsBottom ? 'scroll' : this.rowAt(y);
    const res = { x, y, row, t: this.t(x) };
    const p = this.project;
    if (!p) return res;
    const near = (a) => Math.abs(x - this.x(a)) <= 6;
    if (row === 'clip') {
      if (near(p.trim.start)) res.part = 'trim-start';
      else if (near(p.trim.end)) res.part = 'trim-end';
      if (res.part) return res;
    }
    const def = ROWS[row];
    const list = def ? p[def.list] : null;
    if (list) {
      for (const item of list) {
        if (x >= this.x(item.start) - 5 && x <= this.x(item.end) + 5) {
          res.item = item;
          res.kind = def.kind;
          res.part = near(item.start) ? 'start' : near(item.end) ? 'end' : 'body';
          break;
        }
      }
    }
    return res;
  }

  down(e) {
    if (!this.project) return;
    const h = this.hit(e);
    this.canvas.setPointerCapture(e.pointerId);
    if (h.row === 'scroll') {
      // grab the thumb where it was pressed; a press beside it jumps there first
      const th = this.scrollThumb();
      const grab = h.x >= th.x0 && h.x <= th.x0 + th.w ? h.x - th.x0 : th.w / 2;
      this.drag = { mode: 'pan', grab };
      this.pan(h.x);
      return;
    }
    if (h.row === 'clip' && h.part?.startsWith('trim')) {
      this.drag = { mode: h.part, t0: h.t };
    } else if (h.item) {
      this.selected = { kind: h.kind, id: h.item.id };
      this.h.onSelect?.(this.selected);
      this.drag = { mode: 'item', part: h.part, item: h.item, t0: h.t, start: h.item.start, end: h.item.end, words: h.item.words };
    } else {
      if (ROWS[h.row] && this.selected) {
        this.selected = null;
        this.h.onSelect?.(null);
      }
      this.drag = { mode: 'scrub' };
      this.h.onSeek?.(h.t);
    }
    this.render();
  }

  move(e) {
    const h = this.hit(e);
    if (!this.drag) {
      this.canvas.style.cursor = h.row === 'scroll' ? 'default' : h.part === 'start' || h.part === 'end' || h.part?.startsWith('trim') ? 'ew-resize' : h.item ? 'grab' : 'pointer';
      return;
    }
    const p = this.project;
    const d = this.drag;
    if (d.mode === 'pan') { this.pan(h.x); return; }
    if (d.mode === 'scrub') this.h.onSeek?.(h.t);
    else if (d.mode === 'trim-start') { p.trim.start = Math.min(h.t, p.trim.end - 0.5); this.h.onSeek?.(p.trim.start); d.changed = true; }
    else if (d.mode === 'trim-end') { p.trim.end = Math.max(h.t, p.trim.start + 0.5); this.h.onSeek?.(p.trim.end); d.changed = true; }
    else if (d.mode === 'item') {
      const dt = h.t - d.t0;
      const it = d.item;
      if (d.part === 'start') it.start = Math.min(Math.max(0, d.start + dt), it.end - 0.2);
      else if (d.part === 'end') it.end = Math.max(Math.min(this.duration, d.end + dt), it.start + 0.2);
      else {
        const len = d.end - d.start;
        it.start = Math.min(Math.max(0, d.start + dt), this.duration - len);
        it.end = it.start + len;
      }
      // 자막 낱말 시간도 같이 옮긴다. 길이를 바꾸면 패널에서처럼 낱말 시간을 버린다.
      if (d.words) {
        const shift = it.start - d.start;
        if (d.part === 'body') it.words = d.words.map((w) => ({ ...w, start: w.start + shift, end: w.end + shift }));
        else delete it.words;
      }
      if (it.auto) it.auto = false;
      d.changed = true;
    }
    this.render();
  }

  pan(x) {
    const th = this.scrollThumb();
    const start = ((x - this.drag.grab - GUTTER) / Math.max(1, this.inner - th.w)) * (this.duration - this.viewSpan);
    this.setView(start, this.viewSpan);
  }

  up(e) {
    if (this.drag?.changed) this.h.onChange?.();
    this.drag = null;
    try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  }

  dbl(e) {
    const h = this.hit(e);
    if (!this.project || h.item) return;
    const t = h.t;
    if (h.row === 'zoom') {
      const z = { id: newId(), start: Math.max(0, t - 0.5), end: Math.min(this.duration, t + 2.5), scale: this.project.settings.zoom.scale, auto: false, x: 0.5, y: 0.5 };
      const c = this.derived?.cursor?.at(t);
      if (c) { z.x = c.x; z.y = c.y; }
      this.project.zooms.push(z);
      this.project.zooms.sort((a, b) => a.start - b.start);
      this.selected = { kind: 'zoom', id: z.id };
      this.h.onSelect?.(this.selected);
      this.h.onChange?.();
    } else if (h.row === 'subs') {
      const s = { id: newId('s'), start: t, end: Math.min(this.duration, t + 2.5), text: T('새 자막') };
      this.project.subtitles.push(s);
      this.project.subtitles.sort((a, b) => a.start - b.start);
      this.selected = { kind: 'sub', id: s.id };
      this.h.onSelect?.(this.selected);
      this.h.onChange?.();
    } else if (ROWS[h.row]) {
      // Cut-out parts, speed regions, notes and sound are made by the editor.
      this.h.onAdd?.(ROWS[h.row].kind, t);
    }
    this.render();
  }

  block(item, row, kind, label) {
    const ctx = this.ctx;
    const y = this.rowY(row);
    const sel = this.selected?.kind === kind && this.selected.id === item.id;
    const xs = this.x(item.start);
    const w = Math.max(4, this.x(item.end) - xs);
    const color = COLORS[kind];
    ctx.save();
    roundRect(ctx, xs, y + 4, w, TRACK - 8, 4);
    ctx.globalAlpha = sel ? 0.5 : 0.24;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.clip();
    ctx.fillRect(xs, y + 4, 2, TRACK - 8); // the edge that says what kind of block it is
    ctx.restore();
    if (sel) {
      roundRect(ctx, xs + 0.5, y + 4.5, w - 1, TRACK - 9, 4);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    // Where blocks overlap, only the first one is named: two labels on top of each other read as neither.
    // When zoomed in, a block that starts off the left edge keeps its name at the edge.
    const lx = Math.max(xs, GUTTER);
    const lw = xs + w - lx;
    const free = this.labelEnd[row] ?? -Infinity;
    if (label && lw > 28 && lx >= free) {
      this.labelEnd[row] = lx + Math.min(lw, ctx.measureText(label).width + 16);
      ctx.save();
      ctx.beginPath();
      ctx.rect(lx, y, lw - 4, TRACK);
      ctx.clip();
      ctx.fillStyle = INK.text;
      ctx.fillText(label, lx + 8, y + TRACK / 2);
      ctx.restore();
    }
  }

  /** Lays the recording's pictures along the video row; false when there are none (yet). */
  drawFilmstrip(top, height, W, dpr) {
    const strip = this.strip;
    if (!strip || strip.failed) return false;
    const left = GUTTER;
    const width = W - GUTTER - 10;
    strip.layout(width, height, this.viewSpan, dpr, this.viewStart);
    const tiles = strip.tiles;
    if (!tiles.length || !tiles.some((x) => x.canvas)) return false;
    const ctx = this.ctx;
    ctx.save();
    roundRect(ctx, left, top, width, height, 4);
    ctx.clip();
    // Each picture sits at the stretch of time it stands for, so pictures made for the last view
    // stay in the right place (stretched) while zooming, until the new ones arrive.
    const len = strip.span / tiles.length;
    const tw = (len / this.viewSpan) * this.inner;
    tiles.forEach((tile, i) => {
      const x = this.x(strip.from + i * len);
      if (x > W || x + tw < left) return;
      const c = tile.canvas;
      if (!c) { ctx.fillStyle = 'rgba(237,237,237,0.06)'; ctx.fillRect(x, top, tw, height); return; }
      // cover the tile, keeping the picture's shape
      const k = Math.max(tw / c.width, height / c.height);
      const sw = tw / k;
      const sh = height / k;
      ctx.drawImage(c, (c.width - sw) / 2, (c.height - sh) / 2, sw, sh, x, top, tw + 0.5, height);
    });
    // a thin seam between pictures, and a soft shade so blocks and labels on top stay readable
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    for (let i = 1; i < tiles.length; i++) ctx.fillRect(Math.round(this.x(strip.from + i * len)), top, 1, height);
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fillRect(left, top, width, height);
    ctx.restore();
    return true;
  }

  render() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth;
    const tracks = this.tracks;
    this.rowsBottom = RULER + tracks.reduce((sum, n) => sum + this.rowH(n), 0);
    const zoomed = this.zoomed;
    const H = this.rowsBottom + (zoomed ? SCROLL : 6);
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
      c.style.height = `${H}px`;
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.font = MONO_FONT;
    if (!this.project) return;
    const p = this.project;
    const dur = this.duration;

    // ruler
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const pxPerSec = this.inner / this.viewSpan;
    const step = steps.find((s) => s * pxPerSec >= 70) || 600;
    const v0 = this.viewStart;
    const v1 = v0 + this.viewSpan;
    // everything that moves with time stays inside the rows' area (not over the row names)
    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER - 7, 0, W - GUTTER + 7, H);
    ctx.clip();
    ctx.fillStyle = INK.text3;
    ctx.strokeStyle = 'rgba(237,237,237,0.16)';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (let s = Math.ceil(v0 / step - 1e-6) * step; s <= Math.min(dur, v1) + 1e-6; s += step) {
      const x = this.x(s);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, RULER - 7);
      ctx.lineTo(x + 0.5, RULER);
      ctx.stroke();
      ctx.fillText(fmt(s, step < 1), x + 4, RULER / 2 - 1);
    }
    ctx.restore();
    ctx.font = UI_FONT;

    for (const name of tracks) {
      const y = this.rowY(name);
      ctx.fillStyle = INK.row;
      roundRect(ctx, GUTTER, y + 2, W - GUTTER - 10, this.rowH(name) - 4, 4);
      ctx.fill();
      ctx.fillStyle = INK.text3;
      ctx.textAlign = 'left';
      ctx.fillText(LABELS[name], 16, y + this.rowH(name) / 2);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(GUTTER, 0, W - GUTTER - 10, H);
    ctx.clip();

    // clip with trim, then the parts cut out of it
    {
      const y = this.rowY('clip');
      const CH = CLIP_TRACK;
      const xs = this.x(p.trim.start);
      const xe = this.x(p.trim.end);
      // the recording itself: its pictures (when they can be read), else a neutral bar
      const pictures = this.drawFilmstrip(y + 4, CH - 8, W, dpr);
      ctx.fillStyle = pictures ? 'rgba(237,237,237,0.05)' : 'rgba(237,237,237,0.16)';
      roundRect(ctx, xs, y + 4, xe - xs, CH - 8, 4);
      ctx.fill();
      if (pictures) { ctx.strokeStyle = 'rgba(237,237,237,0.28)'; ctx.stroke(); }
      // two bright handles for the ends
      ctx.fillStyle = INK.text;
      roundRect(ctx, xs, y + 4, 4, CH - 8, 2);
      ctx.fill();
      roundRect(ctx, xe - 4, y + 4, 4, CH - 8, 2);
      ctx.fill();
      // Screen names come from Windows in its own language; show the app's word for a screen instead.
      const label = p.source?.kind === 'screen' ? T('전체 화면') : p.source?.name ? truncate(p.source.name, 40) : T('화면');
      if (pictures) {
        // a small dark tag keeps the name readable on top of the pictures
        const lw = ctx.measureText(label).width + 12;
        ctx.fillStyle = 'rgba(16,16,18,0.72)';
        roundRect(ctx, xs + 8, y + 9, lw, 18, 4);
        ctx.fill();
      }
      ctx.fillStyle = pictures ? INK.text : INK.text2;
      ctx.fillText(label, xs + 14, pictures ? y + 18 : y + CH / 2);
      for (const cut of p.cuts || []) {
        const sel = this.selected?.kind === 'cut' && this.selected.id === cut.id;
        const cx = this.x(cut.start);
        const cw = Math.max(4, this.x(cut.end) - cx);
        ctx.fillStyle = INK.row;
        roundRect(ctx, cx, y + 4, cw, CH - 8, 3);
        ctx.fill();
        ctx.globalAlpha = sel ? 0.6 : 0.34;
        ctx.fillStyle = INK.cut;
        ctx.fill();
        ctx.globalAlpha = 1;
        if (sel) { ctx.strokeStyle = INK.cut; ctx.lineWidth = 1.5; ctx.stroke(); ctx.lineWidth = 1; }
        if (cw > 22) { ctx.fillStyle = INK.text; ctx.fillText('✂', cx + 5, y + CH / 2); }
      }
    }

    this.labelEnd = {};
    for (const r of p.speeds || []) this.block(r, 'speed', 'speed', `${r.speed}×`);
    for (const z of p.zooms) this.block(z, 'zoom', 'zoom', `${z.scale.toFixed(1)}×`);
    for (const a of p.annotations || []) this.block(a, 'notes', 'note', a.type === 'text' ? a.text : NOTE_NAMES[a.type]);
    for (const a of p.audios || []) this.block(a, 'audio', 'audio', `♪ ${a.name || ''}`);

    // key marks
    if (this.derived?.groups) {
      const y = this.rowY('keys');
      for (const g of this.derived.groups) {
        // shortcuts stand out, typing and mouse are quieter
        ctx.fillStyle = g.kind === 'combo' ? INK.text : g.kind === 'mouse' ? INK.text3 : 'rgba(237,237,237,0.34)';
        const xs = this.x(g.start);
        const xe = Math.max(xs + 2, this.x(g.end));
        ctx.fillRect(xs, y + 10, xe - xs, TRACK - 20);
      }
    }

    for (const s of p.subtitles) this.block(s, 'subs', 'sub', s.text);

    // dim what will not be in the video: outside the trim and inside cut-out parts
    ctx.fillStyle = 'rgba(20,20,21,0.66)';
    const rowsH = this.rowsBottom - RULER;
    if (this.x(p.trim.start) > GUTTER) ctx.fillRect(GUTTER, RULER, this.x(p.trim.start) - GUTTER, rowsH);
    if (this.x(p.trim.end) < W - 10) ctx.fillRect(this.x(p.trim.end), RULER, W - 10 - this.x(p.trim.end), rowsH);
    const clipBottom = this.rowY('clip') + CLIP_TRACK;
    for (const cut of p.cuts || []) ctx.fillRect(this.x(cut.start), clipBottom, this.x(cut.end) - this.x(cut.start), this.rowsBottom - clipBottom);
    ctx.restore();

    // the scroll bar: where the shown part sits in the whole recording
    if (zoomed) {
      const th = this.scrollThumb();
      const y = this.rowsBottom + 3;
      ctx.fillStyle = 'rgba(237,237,237,0.08)';
      roundRect(ctx, GUTTER, y, this.inner, SCROLL - 5, 3.5);
      ctx.fill();
      ctx.fillStyle = this.drag?.mode === 'pan' ? 'rgba(237,237,237,0.55)' : 'rgba(237,237,237,0.34)';
      roundRect(ctx, th.x0, y, th.w, SCROLL - 5, 3.5);
      ctx.fill();
      // the playhead's place in the whole recording
      ctx.fillStyle = INK.rec;
      ctx.fillRect(GUTTER + (this.time / dur) * this.inner - 1, y, 2, SCROLL - 5);
    }

    // playhead (only when it is in the part shown)
    const px = this.x(this.time);
    if (px < GUTTER - 1 || px > W - 9) return;

    ctx.strokeStyle = INK.rec;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 2);
    ctx.lineTo(px, this.rowsBottom);
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.fillStyle = INK.rec;
    ctx.beginPath();
    ctx.moveTo(px - 6, 0);
    ctx.lineTo(px + 6, 0);
    ctx.lineTo(px, 8);
    ctx.fill();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function truncate(s, n) { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }

/** "2026-11-27 00:54" in this computer's time (toISOString would give UTC, hours off). */
export function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmt(sec, withMs = false) {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  if (withMs) return `${m}:${r.toFixed(1).padStart(4, '0')}`;
  return `${m}:${String(Math.floor(r)).padStart(2, '0')}`;
}
