// Small pictures of the recording along the timeline's video row, so a scene can be found by eye.
// Frames are read straight from the file (not by seeking a <video>), in time order, at the size
// they are drawn. Pictures already made are kept and reused when the row is drawn again.

import { Input, UrlSource, ALL_FORMATS, CanvasSink } from 'mediabunny';

const MAX_TILES = 48;
const KEEP = 256; // pictures kept across redraws and resizes (a few MB at this size)
const kept = new Map(); // `${url}|${height}|${time}` -> canvas, oldest first

function remember(key, canvas) {
  kept.delete(key);
  kept.set(key, canvas);
  while (kept.size > KEEP) kept.delete(kept.keys().next().value);
}

/**
 * Where the tiles go: their count and the source time each one shows (its middle).
 * The row shows `span` seconds starting at `from` (the whole recording unless the timeline is zoomed in).
 */
export function tileTimes(rowWidth, tileHeight, aspect, span, from = 0) {
  if (!(rowWidth > 0 && tileHeight > 0 && aspect > 0 && span > 0)) return [];
  const n = Math.max(1, Math.min(MAX_TILES, Math.ceil(rowWidth / (tileHeight * aspect))));
  // Times are rounded (a tenth of a second, finer when zoomed far in) so a small resize reuses most pictures.
  const unit = span / n < 0.2 ? 100 : 10;
  return Array.from({ length: n }, (_, i) => Math.round((from + ((i + 0.5) / n) * span) * unit) / unit);
}

export class Filmstrip {
  /**
   * @param {string} url the recording
   * @param {() => void} onChange called when new pictures are ready (draw the timeline again)
   */
  constructor(url, onChange) {
    this.url = url;
    this.onChange = onChange;
    this.aspect = 16 / 9;
    this.tiles = []; // [{ t, canvas|null }]
    this.from = 0; // the stretch of the recording the tiles cover
    this.span = 0;
    this.want = '';
    this.run = 0;
    this.timer = 0;
    this.failed = false;
    this.track = null;
  }

  /** The video track, opened once. null when the file cannot be read this way. */
  async open() {
    if (this.track || this.failed) return this.track;
    try {
      const input = new Input({ source: new UrlSource(this.url), formats: ALL_FORMATS });
      this.input = input;
      this.track = await input.getPrimaryVideoTrack();
      if (!this.track || !(await this.track.canDecode())) throw new Error('no decodable video');
      if (this.track.displayHeight) this.aspect = this.track.displayWidth / this.track.displayHeight;
    } catch {
      this.failed = true;
      this.track = null;
    }
    return this.track;
  }

  /**
   * Asks for tiles filling a row `width` CSS px wide and `height` px tall (device pixels in `dpr`).
   * Cheap to call on every draw: work starts 150 ms after the size stops changing.
   */
  layout(width, height, span, dpr = 1, from = 0) {
    if (this.failed) return;
    const want = `${Math.round(width)}|${Math.round(height)}|${span}|${dpr}|${from}`;
    if (want === this.want) return;
    this.want = want;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fill(width, height, span, dpr, from), 150);
  }

  async fill(width, height, span, dpr, from = 0) {
    const run = ++this.run;
    const track = await this.open();
    if (!track || run !== this.run) return;
    const px = Math.max(8, Math.round(height * dpr));
    const times = tileTimes(width, height, this.aspect, span, from);
    const key = (t) => `${this.url}|${px}|${t}`;
    this.tiles = times.map((t) => ({ t, canvas: kept.get(key(t)) || null }));
    this.from = from;
    this.span = span;
    this.onChange();
    const missing = this.tiles.filter((x) => !x.canvas);
    if (!missing.length) return;
    try {
      const sink = new CanvasSink(track, { height: px, poolSize: 0 });
      let i = 0;
      for await (const wrapped of sink.canvasesAtTimestamps(missing.map((x) => x.t))) {
        if (run !== this.run) return; // a newer size took over
        const tile = missing[i++];
        if (wrapped && tile) {
          tile.canvas = wrapped.canvas;
          remember(key(tile.t), wrapped.canvas);
          // Draw as pictures arrive, but not more often than every few of them.
          if (i % 4 === 0 || i === missing.length) this.onChange();
        }
      }
      this.onChange();
    } catch {
      // A file that cannot be decoded here just has no pictures; the row still works.
      if (run === this.run) { this.failed = true; this.tiles = []; this.onChange(); }
    }
  }

  /** Stops reading and lets go of the file (so the recording can be deleted). */
  dispose() {
    this.run++;
    clearTimeout(this.timer);
    this.failed = true;
    try { this.input?.dispose(); } catch { /* already closed */ }
    this.input = null;
    this.track = null;
  }
}
