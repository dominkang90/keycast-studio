// Unit checks for the logic that doesn't need a window: key grouping, zoom, subtitles, WebM patching.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildKeyGroups, visibleGroups, DRAG_LABEL, keepWithoutTyping } from '../src/lib/keys.js';
import { segments, outDuration, srcToOut, outToSrc, mapCues, cutFade, softenCuts } from '../src/lib/timemap.js';
import { autoZoomRegions, zoomCandidates, noZoomReason, cameraAt, CursorTrack, viewRect, easeIn, zoomRect, between } from '../src/lib/zoom.js';
import { shapeSubtitles, toSRT, toVTT, groupWords, wrapLines, cueWords, SUBTITLE_STYLES } from '../src/lib/subtitles.js';
import { drawSubtitle, drawClicks, CLICK_EFFECTS, cutPhase, blurViews, motionShutter } from '../src/lib/compositor.js';
import { HangulComposer, hangulText, jamoForKey } from '../src/lib/hangul.js';
import { readExtension, applyBackground, EXAMPLE_EXTENSION } from '../src/lib/extensions.js';
import { findSilences, busyTimes } from '../src/lib/silence.js';
import { fastHealthAfter, fastSkipped, exportPace } from '../src/lib/export-health.js';
import { tileTimes } from '../src/lib/thumbs.js';

const require = createRequire(import.meta.url);
const { patchWebmDuration, locateInfo } = require('../electron/webm.cjs');

let passed = 0;
function test(name, fn) {
  const fail = (err) => { console.error(`FAIL - ${name}\n${err.stack}`); process.exitCode = 1; };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') r.then(() => { passed++; console.log(`ok - ${name}`); }, fail);
    else { passed++; console.log(`ok - ${name}`); }
  } catch (err) { fail(err); }
}

const ALL = { mode: 'all' };

test('shortcuts only by default: typing hidden, shortcuts and F-keys shown', () => {
  const g = buildKeyGroups([
    { t: 1, type: 'kd', name: 'H', mods: {} },
    { t: 1.1, type: 'kd', name: 'I', mods: {} },
    { t: 2, type: 'kd', name: 'S', mods: { ctrl: true } },
    { t: 4, type: 'kd', name: 'F5', mods: {} },
    { t: 6, type: 'kd', name: 'Esc', mods: {} },
    { t: 8, type: 'kd', name: 'Enter', mods: {} },
  ]);
  assert.deepEqual(g.map((x) => x.items.map((i) => i.keys.join('+')).join(' ')), ['Ctrl+S', 'F5', 'Esc']);
});

test('typing is dropped before saving unless asked for', () => {
  const ev = [
    { type: 'kd', name: 'P', mods: {} }, { type: 'ku', name: 'P' },
    { type: 'kd', name: '1', mods: { shift: true } },
    { type: 'kd', name: 'Space', mods: {} },
    { type: 'kd', name: 'Ctrl', mods: { ctrl: true } }, { type: 'kd', name: 'S', mods: { ctrl: true } },
    { type: 'kd', name: 'Enter', mods: {} }, { type: 'kd', name: 'F5', mods: {} },
    { type: 'md', button: 1, x: 0.5, y: 0.5 },
    // number pad digits, AltGr characters and unknown keys are typing too
    { type: 'kd', name: 'Num 7', mods: {} }, { type: 'kd', name: 'Num .', mods: {} },
    { type: 'kd', name: 'Q', mods: { ctrl: true, alt: true } },
    { type: 'kd', name: 'Key 999', mods: {} },
    { type: 'kd', name: 'Num 1', mods: { alt: true } },
    { type: 'kd', name: 'T', mods: { meta: true } }, { type: 'ku', name: 'T' }, { type: 'ku', name: 'Ctrl' },
  ];
  assert.deepEqual(ev.filter(keepWithoutTyping).map((e) => e.name || e.type), ['Ctrl', 'S', 'Enter', 'F5', 'md', 'T', 'Ctrl']);
});

test('combo with modifiers', () => {
  const g = buildKeyGroups([
    { t: 1, type: 'kd', name: 'Ctrl', mods: { ctrl: true } },
    { t: 1.1, type: 'kd', name: 'Shift', mods: { ctrl: true, shift: true } },
    { t: 1.2, type: 'kd', name: 'S', mods: { ctrl: true, shift: true } },
    { t: 1.3, type: 'ku', name: 'S' }, { t: 1.4, type: 'ku', name: 'Shift' }, { t: 1.4, type: 'ku', name: 'Ctrl' },
  ]);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].items[0].keys, ['Ctrl', 'Shift', 'S']);
});

test('typing merges and shift makes symbols', () => {
  const g = buildKeyGroups([
    { t: 1, type: 'kd', name: 'H', mods: {} },
    { t: 1.1, type: 'kd', name: 'I', mods: {} },
    { t: 1.2, type: 'kd', name: 'Shift' },
    { t: 1.3, type: 'kd', name: '1', mods: { shift: true } },
    { t: 1.35, type: 'ku', name: 'Shift' },
    { t: 5, type: 'kd', name: 'A', mods: {} },
  ], ALL);
  assert.equal(g.length, 2);
  assert.deepEqual(g[0].items.map((i) => i.keys[0]), ['H', 'I', '!']);
});

test('repeats are counted, lone modifier shown, shortcuts mode hides typing', () => {
  const ev = [
    { t: 1, type: 'kd', name: 'Backspace', mods: {} },
    { t: 1.05, type: 'kd', name: 'Backspace', repeat: true, mods: {} },
    { t: 1.1, type: 'kd', name: 'Backspace', repeat: true, mods: {} },
    { t: 3, type: 'kd', name: 'Win' }, { t: 3.1, type: 'ku', name: 'Win' },
  ];
  const g = buildKeyGroups(ev, ALL);
  assert.equal(g[0].items[0].count, 3);
  assert.deepEqual(g[1].items[0].keys, ['Win']);
  assert.equal(buildKeyGroups(ev, { mode: 'shortcuts' }).length, 0);
});

test('Hangul: the Korean layout composes syllables like the Windows IME', () => {
  const split = (s) => s.split(' ').flatMap((w) => (['Space', 'Backspace'].includes(w) ? [w] : [...w]));
  const cases = {
    dkssudgktpdy: '안녕하세요', gksrmf: '한글', rhkd: '광', dlfrdj: '읽어', ekfr: '닭', qkfqdk: '밟아', dho: '왜', dmlwk: '의자',
    'rk Space sk': '가 나', 'gksrmf Backspace': '한그', 'gksrmf Backspace Backspace Backspace': '한', 'rkskd Backspace': '가나', rt: 'ㄱㅅ',
  };
  for (const [keys, want] of Object.entries(cases)) assert.equal(hangulText(split(keys)), want, keys);
  assert.equal(hangulText(['^r', 'k', '^t', 'm']), '까쓰');
  assert.equal(jamoForKey('Q', true), 'ㅃ');
  assert.equal(jamoForKey('F1'), null);
  const h = new HangulComposer();
  for (const j of 'ㄷㅏㄹㄱ') h.type(j);
  h.backspace();
  assert.deepEqual(h.labels(), ['달']);
});

test('Hangul typing shows growing syllables and follows the IME state', () => {
  const kd = (t, name, hangul) => ({ t, type: 'kd', name, hangul });
  const ev = [...'GKSRMF'].map((k, i) => kd(1 + i * 0.1, k, true));
  const g = buildKeyGroups(ev, { ...ALL });
  assert.equal(g.length, 1);
  const at = (t) => visibleGroups(g, t, { ...ALL, hold: 5 })[0].items.map((it) => it.keys[0]).join('');
  assert.equal(at(1.05), 'ㅎ');
  assert.equal(at(1.25), '한');
  assert.equal(at(1.55), '한글');
  // English mode (no hangul flag) keeps the letters, and 'off' ignores the flag.
  assert.equal(buildKeyGroups([...'GKS'].map((k, i) => kd(i * 0.1, k)), ALL)[0].items.length, 3);
  assert.equal(buildKeyGroups(ev, { ...ALL, hangul: 'off' })[0].items[0].keys[0], 'G');
  // 'always' reads older recordings without the flag; Backspace edits the text.
  const old = buildKeyGroups([kd(0, 'R'), kd(0.1, 'K'), kd(0.2, 'Backspace'), kd(0.3, 'H'), kd(0.4, 'Space'), kd(0.5, 'S'), kd(0.6, 'K')], { ...ALL, hangul: 'always' });
  assert.equal(visibleGroups(old, 0.7, { ...ALL, hold: 5 })[0].items.map((it) => it.keys[0]).join('|'), '고|Space|나');
  // Shortcuts mode still shows shortcuts only.
  assert.equal(buildKeyGroups(ev, { mode: 'shortcuts' }).length, 0);
});

test('visible groups fade out', () => {
  const g = buildKeyGroups([{ t: 1, type: 'kd', name: 'A', mods: {} }], ALL);
  assert.equal(visibleGroups(g, 0.5).length, 0);
  assert.equal(visibleGroups(g, 1.5).length, 1);
  assert.equal(visibleGroups(g, 10).length, 0);
});

test('zoom regions merge nearby clicks and camera eases', () => {
  const ev = [
    { t: 2, type: 'md', x: 0.2, y: 0.2 }, { t: 2.5, type: 'md', x: 0.25, y: 0.22 }, { t: 9, type: 'md', x: 0.8, y: 0.8 },
  ];
  const z = autoZoomRegions(ev, 20, 2);
  assert.equal(z.length, 2);
  const cur = new CursorTrack(ev);
  assert.equal(cameraAt(0, z, cur).scale, 1);
  assert.ok(cameraAt(2.5, z, cur).scale > 1.9);
  const v = viewRect(cameraAt(2.5, z, cur));
  assert.ok(v.x >= 0 && v.x + v.w <= 1);
});

test('subtitles split sentences, drop hallucinations, srt', () => {
  const subs = shapeSubtitles([
    { timestamp: [0, 4], text: ' 안녕하세요. 오늘은 단축키를 보여 드릴게요. ' },
    { timestamp: [4, 6], text: ' 시청해주셔서 감사합니다.' },
    { timestamp: [6, 9], text: 'Press Control S to save the file, then open the terminal.' },
  ]);
  assert.equal(subs.length, 3);
  assert.equal(subs[0].text, '안녕하세요.');
  assert.ok(subs[0].end <= subs[1].start);
  const srt = toSRT(subs);
  assert.ok(srt.startsWith('1\r\n00:00:00,000 --> '));
  assert.equal(wrapLines('짧은 자막').length, 1);
  assert.equal(wrapLines('이 문장은 한 줄에 다 들어가지 않을 만큼 꽤 길게 쓴 자막입니다').length, 2);
});

test('camera glides from one zoom to the next without jumping', () => {
  const regions = [
    { id: 'a', start: 1, end: 4, scale: 2, x: 0.2, y: 0.2 },
    { id: 'b', start: 3.8, end: 7, scale: 2.5, x: 0.8, y: 0.7 },
  ];
  // While zoomed in, the point the camera looks at must move a little at a time.
  let prev = cameraAt(2, regions, null, { enabled: true, ramp: 0.55 });
  let worst = 0;
  for (let t = 2; t <= 6; t += 1 / 60) {
    const c = cameraAt(t, regions, null, { enabled: true, ramp: 0.55 });
    assert.ok(c.scale > 1.9, `stays zoomed in at ${t.toFixed(2)}: ${c.scale}`);
    worst = Math.max(worst, Math.abs(c.x - prev.x), Math.abs(c.y - prev.y));
    prev = c;
  }
  assert.ok(worst < 0.04, `largest step between frames ${worst}`);
  const at = (r) => { const z = zoomRect(r); return z.x + z.w / 2; };
  assert.ok(Math.abs(cameraAt(2.5, regions, null, { enabled: true }).x - at(regions[0])) < 1e-4);
  assert.ok(Math.abs(cameraAt(6, regions, null, { enabled: true }).x - at(regions[1])) < 1e-4);
});

test('zoom and pan start and stop together', () => {
  const regions = [{ id: 'a', start: 1, end: 5, scale: 2, x: 0.8, y: 0.3 }];
  const o = { enabled: true, ramp: 0.55, follow: false, feel: 'smooth' };
  const before = cameraAt(0.99, regions, null, o);
  assert.equal(before.scale, 1);
  // Part way in, both the zoom and the position have moved; once there, neither moves again.
  const mid = cameraAt(1.25, regions, null, o);
  assert.ok(mid.scale > 1.05 && mid.scale < 1.95);
  assert.ok(mid.x > 0.52);
  const a = cameraAt(2.5, regions, null, o);
  const b = cameraAt(4.5, regions, null, o);
  assert.ok(Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.scale - b.scale) < 1e-6 && Math.abs(a.scale - 2) < 1e-3);
});

test('zooming in grows around one fixed point, never pushed back inside', () => {
  const from = { x: 0, y: 0, w: 1 };
  const to = zoomRect({ scale: 2.2, x: 0.85, y: 0.15 });
  // Any point's spot on screen moves along a straight line through the fixed point; the
  // rectangle stays inside the picture all the way.
  const p = { x: to.x / (1 - to.w), y: to.y / (1 - to.w) };
  for (let k = 0; k <= 1.0001; k += 0.05) {
    const r = between(from, to, k);
    assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 1 + 1e-9 && r.y + r.w <= 1 + 1e-9, `inside at ${k}`);
    assert.ok(Math.abs((p.x - r.x) / r.w - p.x) < 1e-9 && Math.abs((p.y - r.y) / r.w - p.y) < 1e-9, `fixed at ${k}`);
  }
  // Even rate: the zoom factor halfway is the geometric middle.
  assert.ok(Math.abs(1 / between(from, to, 0.5).w - Math.sqrt(2.2)) < 1e-9);
});

test('clicks close together stay zoomed in; far apart in time zoom out between', () => {
  const o = { enabled: true, ramp: 0.55, follow: false };
  const near = [{ start: 1, end: 3, scale: 2, x: 0.2, y: 0.2 }, { start: 4.2, end: 6, scale: 2, x: 0.7, y: 0.6 }];
  for (let t = 2; t < 5.5; t += 0.05) assert.ok(cameraAt(t, near, null, o).scale > 1.8, `zoomed at ${t.toFixed(2)}`);
  const far = [{ start: 1, end: 3, scale: 2, x: 0.2, y: 0.2 }, { start: 7, end: 9, scale: 2, x: 0.7, y: 0.6 }];
  assert.ok(cameraAt(5.5, far, null, o).scale < 1.01);
  // A longer trip across takes longer.
  const short = [{ start: 1, end: 3, scale: 2, x: 0.4, y: 0.4 }, { start: 3, end: 6, scale: 2, x: 0.45, y: 0.4 }];
  const settle = (rs) => { let t = 3; while (Math.abs(cameraAt(t, rs, null, o).x - cameraAt(5.9, rs, null, o).x) > 1e-4) t += 0.01; return t - 3; };
  assert.ok(settle(short) < settle([near[0], { start: 3, end: 6, scale: 2, x: 0.9, y: 0.9 }]));
});

test('camera follows the pointer only near the edge of the view', () => {
  const ev = [{ t: 0.5, type: 'md', x: 0.5, y: 0.5 }];
  // Small wiggles around the middle, then a long move to the right.
  for (let i = 0; i < 60; i++) ev.push({ t: 1 + i * 0.05, type: 'mm', x: 0.5 + 0.03 * Math.sin(i), y: 0.5 + 0.03 * Math.cos(i) });
  ev.push({ t: 4.5, type: 'mm', x: 0.95, y: 0.5 }, { t: 7, type: 'mm', x: 0.95, y: 0.5 });
  const cur = new CursorTrack(ev);
  const regions = [{ start: 0, end: 8, scale: 2, x: 0.5, y: 0.5 }];
  const o = { enabled: true, ramp: 0.55, follow: true };
  const a = cameraAt(1.5, regions, cur, o);
  const b = cameraAt(3.5, regions, cur, o);
  assert.ok(Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6, 'still while the pointer stays near the middle');
  assert.ok(cameraAt(7, regions, cur, o).x > 0.7, 'moves over once the pointer goes to the edge');
});

test('a short zoom inside a longer one does not end it early', () => {
  const o = { enabled: true, ramp: 0.55, follow: false };
  const nest = [{ start: 0, end: 10, scale: 1.8, x: 0.5, y: 0.5 }, { start: 3, end: 5, scale: 2, x: 0.6, y: 0.5 }];
  assert.ok(cameraAt(8, nest, null, o).scale > 1.7);
  assert.ok(cameraAt(12, nest, null, o).scale < 1.01);
});

test('zoom works inside a cropped picture', () => {
  const crop = { x: 0.5, y: 0, w: 0.5, h: 1 };
  const o = { enabled: true, ramp: 0.55, follow: false };
  // A click in the middle of the crop is centred on it.
  const mid = cameraAt(3, [{ start: 1, end: 5, scale: 2, x: 0.75, y: 0.5 }], null, o, crop);
  assert.ok(Math.abs(mid.x - 0.75) < 1e-4 && Math.abs(mid.y - 0.5) < 1e-4 && Math.abs(mid.scale - 2) < 1e-3);
  // A click near the crop's left edge stays in view, and the view stays inside the crop.
  const c = cameraAt(3, [{ start: 1, end: 5, scale: 2, x: 0.6, y: 0.5 }], null, o, crop);
  const half = (crop.w / c.scale) / 2;
  assert.ok(c.x - half >= crop.x - 1e-9 && c.x + half <= crop.x + crop.w + 1e-9);
  assert.ok(c.x - half <= 0.6 && 0.6 <= c.x + half);
});

test('sound dips to zero at each cut and nowhere else', () => {
  const p = { durationMs: 4000, cuts: [{ start: 1, end: 1.5 }], speeds: [], settings: { cut: { transition: 'zoom' } } };
  const fade = cutFade(p, segments(p));
  assert.deepEqual(fade.times, [1]);
  const rate = 1000;
  const left = new Float32Array(3500).fill(1);
  const right = new Float32Array(3500).fill(1);
  // In two pieces, as the sound arrives in chunks.
  softenCuts([left.subarray(0, 1005), right.subarray(0, 1005)], 0, rate, fade);
  softenCuts([left.subarray(1005), right.subarray(1005)], 1005, rate, fade);
  assert.equal(left[1000], 0);
  assert.ok(left[990] > 0.4 && left[990] < 0.6 && right[1010] > 0.4 && right[1010] < 0.6);
  assert.equal(left[970], 1);
  assert.equal(left[3000], 1);
  // The dip transition fades for longer.
  assert.ok(cutFade({ ...p, settings: { cut: { transition: 'fade', duration: 0.3 } } }, segments(p)).len > 0.1);
});

test('clicks on the taskbar do not make a zoom', () => {
  const ev = [{ t: 2, type: 'md', x: 0.43, y: 0.985 }, { t: 8, type: 'md', x: 0.5, y: 0.5 }];
  // Taskbar 48 px at the bottom of a 1800 px screen.
  const work = { x: 0, y: 0, w: 1, h: 1752 / 1800 };
  const z = autoZoomRegions(ev, 20, 1.8, work);
  assert.equal(z.length, 1);
  assert.ok(z[0].start > 7 && Math.abs(z[0].y - 0.5) < 1e-9);
  // Without the work area (older recordings) both clicks still zoom.
  assert.equal(autoZoomRegions(ev, 20, 1.8).length, 2);
});

test('timeline rows stay put when the open panel adds an empty row', async () => {
  const { Timeline } = await import('../src/lib/timeline.js');
  const tl = Object.create(Timeline.prototype);
  tl.project = { speeds: [], zooms: [{}], annotations: [], audios: [], subtitles: [] };
  tl.derived = { groups: [{}] };
  tl.focus = null;
  assert.deepEqual(tl.tracks, ['clip', 'zoom', 'keys']);
  tl.focus = 'speed';
  assert.deepEqual(tl.tracks, ['clip', 'zoom', 'keys', 'speed']);
  tl.focus = 'zoom';
  assert.deepEqual(tl.tracks, ['clip', 'zoom', 'keys']);
});

test('recording names use this computer\'s time', async () => {
  const { localStamp } = await import('../src/lib/timeline.js');
  assert.equal(localStamp(new Date(2026, 10, 27, 0, 54, 13)), '2026-11-27 00:54');
  assert.equal(localStamp(new Date(2026, 0, 5, 9, 7)), '2026-01-05 09:07');
});

test('classic camera is still there', () => {
  const regions = [{ start: 1, end: 4, scale: 2, x: 0.2, y: 0.2 }];
  assert.ok(Math.abs(cameraAt(2.5, regions, null, { enabled: true, feel: 'classic' }).x - 0.2) < 1e-9);
});

test('cut-out parts and speed regions map times', () => {
  const p = { durationMs: 20000, trim: { start: 2, end: 18 }, cuts: [{ start: 5, end: 8 }], speeds: [{ start: 10, end: 14, speed: 2 }] };
  const segs = segments(p);
  // kept: 2-5 (1x), 8-10 (1x), 10-14 (2x), 14-18 (1x) => 3 + 2 + 2 + 4 = 11 s
  assert.equal(segs.length, 4);
  assert.ok(Math.abs(outDuration(segs) - 11) < 1e-9);
  assert.ok(Math.abs(srcToOut(segs, 6) - 3) < 1e-9); // inside the cut: where the next piece begins
  assert.ok(Math.abs(srcToOut(segs, 12) - 6) < 1e-9);
  assert.ok(Math.abs(outToSrc(segs, 6) - 12) < 1e-9);
  assert.ok(Math.abs(outToSrc(segs, 3.5) - 8.5) < 1e-9);
  const cues = mapCues([{ start: 4, end: 9, text: 'a' }, { start: 5.5, end: 7, text: 'gone' }], segs);
  assert.equal(cues.length, 1);
  assert.ok(Math.abs(cues[0].start - 2) < 1e-9 && Math.abs(cues[0].end - 4) < 1e-9);
  assert.equal(segments({ durationMs: 5000, trim: { start: 0, end: 5 } }).length, 1);
});

test('drag, wheel and the custom key filter', () => {
  const ev = [
    { t: 1, type: 'kd', name: 'Alt', mods: { alt: true } },
    { t: 1.1, type: 'md', button: 1, x: 0.2, y: 0.2 },
    { t: 1.2, type: 'mm', x: 0.4, y: 0.4 },
    { t: 1.3, type: 'mu', button: 1, x: 0.4, y: 0.4 },
    { t: 1.4, type: 'ku', name: 'Alt' },
    { t: 3, type: 'wh', rotation: 1, x: 0.4, y: 0.4 },
    { t: 5, type: 'kd', name: 'A', mods: {} },
  ];
  const g = buildKeyGroups(ev, { mode: 'all', showMouse: true });
  assert.deepEqual(g[0].items[0].keys, ['Alt', DRAG_LABEL]);
  assert.ok(g[1].items[0].keys[0].includes('↓'));
  assert.equal(g.length, 3);
  const only = buildKeyGroups(ev, { mode: 'custom', allowed: ['Alt'], showMouse: true });
  assert.equal(only.length, 1);
  assert.equal(buildKeyGroups(ev, { mode: 'all', showMouse: false }).length, 2); // lone Alt + A
});

test('word times cover the cue in order; text without spaces is cut', () => {
  const w = cueWords({ start: 2, end: 6, text: '안녕하세요 오늘은 단축키를' });
  assert.deepEqual(w.map((x) => x.text), ['안녕하세요', '오늘은', '단축키를']);
  assert.equal(w[0].start, 2);
  assert.ok(Math.abs(w[2].end - 6) < 1e-9);
  for (let i = 1; i < w.length; i++) assert.ok(w[i].start >= w[i - 1].start && Math.abs(w[i].start - w[i - 1].end) < 1e-9);
  const ja = cueWords({ start: 0, end: 3, text: '今日はショートカットを紹介します' });
  assert.ok(ja.length >= 4 && ja.every((x) => x.text.length <= 3));
  assert.equal(ja.map((x) => x.text).join(''), '今日はショートカットを紹介します');
  assert.ok(!ja[1].space);
  const given = cueWords({ start: 0, end: 2, text: 'a b', words: [{ text: 'a', start: 0, end: 0.5 }, { text: 'b', start: 1, end: 2 }] });
  assert.equal(given[1].start, 1);
});

test('pointer spring settles on the target and kinds are looked up by time', () => {
  const c = new CursorTrack([
    { t: 0, type: 'mm', x: 0.1, y: 0.1 }, { t: 1, type: 'mm', x: 0.9, y: 0.5 },
    { t: 0.2, type: 'ct', cursor: 'arrow' }, { t: 1.5, type: 'ct', cursor: 'pointer' }, { t: 3, type: 'ct', cursor: 'text' },
  ]);
  const sp = { stiffness: 170, damping: 26, mass: 1 };
  const mid = c.springAt(1, sp);
  assert.ok(mid.x < c.at(1).x, 'the spring lags behind a moving pointer');
  const end = c.springAt(2.5, sp);
  assert.ok(Math.abs(end.x - 0.9) < 0.01 && Math.abs(end.y - 0.5) < 0.01, 'and settles where it stopped');
  assert.deepEqual(c.springAt(1, sp), mid, 'the same answer every time (export = preview)');
  assert.equal(c.kindAt(0.1), 'arrow');
  assert.equal(c.kindAt(2), 'pointer');
  assert.equal(c.kindAt(9), 'text');
  assert.equal(new CursorTrack([]).kindAt(1), 'arrow');
});

test('pointer rest time', () => {
  const c = new CursorTrack([{ t: 1, type: 'mm', x: 0.1, y: 0.1 }, { t: 2, type: 'mm', x: 0.2, y: 0.2 }]);
  assert.equal(c.idleFor(0.5), 0);
  assert.equal(c.idleFor(1.5), 0.5);
  assert.equal(c.idleFor(5), 3);
});

test('every subtitle style and click effect draws without errors', () => {
  const calls = [];
  const ctx = new Proxy({ measureText: (s) => ({ width: String(s).length * 10 }), createRadialGradient: () => ({ addColorStop() {} }) }, {
    get: (o, k) => (k in o ? o[k] : (...a) => calls.push(k)),
    set: (o, k, v) => { o[k] = v; return true; },
  });
  const subs = [{ id: 'a', start: 1, end: 4, text: '이 문장은 자막 스타일을 시험하려고 조금 길게 적은 문장입니다' }];
  for (const st of SUBTITLE_STYLES) {
    for (const position of ['bottom', 'middle', 'top']) {
      for (const anim of ['none', 'fade', 'rise', 'pop']) {
        const used = drawSubtitle(ctx, 1920, 1080, 2, subs, { enabled: true, style: st.id, position, anim, size: 1 }, 1);
        assert.equal(used > 0, position === 'bottom');
      }
    }
  }
  assert.ok(calls.includes('fillText'));
  const rect = { x: 0, y: 0, w: 1920, h: 1080 };
  const view = { x: 0, y: 0, w: 1, h: 1 };
  for (const e of CLICK_EFFECTS) {
    drawClicks(ctx, 1.2, [{ t: 1, x: 0.5, y: 0.5, button: 1 }, { t: 1.1, x: 0.4, y: 0.4, button: 2 }], rect, view, { effect: e.id, color: '#ffd33d' }, 1, 1);
  }
});

test('extensions keep only valid data and copy their values into the project', () => {
  const ext = readExtension('mine', {
    name: 'Pack', version: '2', author: 'me',
    backgrounds: [
      { name: 'G', gradient: ['#112233', 'red', '#445566'], angle: 999 },
      { name: 'Pic', image: 'sea.jpg' },
      { name: 'Escape', image: '../../secret.png' },
      { name: 'Blob', base: '#000000', blobs: [[0.5, 0.5, 0.4, '#ff0000'], [1, 1, 1, 'nope']] },
      { gradient: ['#000000', '#ffffff'] },
    ],
    keyThemes: [{ name: 'K', face: '#abcdef', borderWidth: 99, capStyle: 'weird' }],
    cursorPacks: [{ name: 'C', fill: '#00ff00', glow: 'javascript:alert(1)' }],
    clickEffects: [{ name: 'E', effect: 'boom', size: 9 }],
    subtitleStyles: [{ name: 'S', style: 'pop', position: 'side' }],
    unknown: [{ name: 'x' }],
  });
  assert.equal(ext.name, 'Pack');
  assert.deepEqual(ext.backgrounds.map((b) => b.name), ['G', 'Pic', 'Blob']);
  assert.deepEqual(ext.backgrounds[0].stops, ['#112233', '#445566']);
  assert.equal(ext.backgrounds[0].angle, 360);
  assert.equal(ext.backgrounds[1].image, '/_extensions/mine/sea.jpg');
  assert.equal(ext.backgrounds[2].blobs.length, 1);
  assert.equal(ext.keyThemes[0].custom.borderWidth, 6);
  assert.equal(ext.keyThemes[0].custom.capStyle, 'raised');
  assert.equal(ext.cursorPacks[0].look.glow, null);
  assert.equal(ext.clickEffects[0].values.effect, 'ripple');
  assert.equal(ext.clickEffects[0].values.clickSize, 2.5);
  assert.equal(ext.subtitleStyles[0].values.position, 'bottom');
  assert.equal(ext.count, 7);
  const frame = { background: 'aurora' };
  applyBackground(frame, ext.backgrounds[0]);
  assert.deepEqual(frame, { background: 'custom', custom: { kind: 'gradient', stops: ['#112233', '#445566'], angle: 360 } });
  ext.backgrounds[0].stops.push('#ffffff');
  assert.equal(frame.custom.stops.length, 2, 'the project gets its own copy');
  assert.equal(readExtension('ex', EXAMPLE_EXTENSION).count, 11);
});

// Talk, pause, talk: a 1 kHz tone at speech level with faint noise in between.
function talkAndPause(parts, rate = 16000) {
  const total = parts.reduce((s, [d]) => s + d, 0);
  const out = new Float32Array(Math.round(total * rate));
  let i = 0;
  let seed = 7;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  for (const [d, talk] of parts) {
    for (let n = 0; n < Math.round(d * rate); n++, i++) out[i] = talk ? 0.3 * Math.sin((2 * Math.PI * 1000 * n) / rate) : 0.002 * noise();
  }
  return out;
}

test('quiet parts are found, padded, and short pauses stay', () => {
  const s = talkAndPause([[1, true], [2, false], [1, true], [0.5, false], [1, true], [1.5, false]]);
  const { cuts, clear } = findSilences(s, 16000, { minGap: 1, pad: 0.25 });
  assert.ok(clear);
  // the 2 s pause (padded on both sides) and the quiet end (no pad at the very end); the 0.5 s pause stays
  assert.equal(cuts.length, 2, JSON.stringify(cuts));
  assert.ok(Math.abs(cuts[0].start - 1.25) < 0.05 && Math.abs(cuts[0].end - 2.75) < 0.05, JSON.stringify(cuts[0]));
  assert.ok(Math.abs(cuts[1].start - 5.75) < 0.05 && Math.abs(cuts[1].end - 7) < 0.05, JSON.stringify(cuts[1]));
  // the microphone starting 0.5 s after the picture moves everything
  const late = findSilences(s, 16000, { minGap: 1, pad: 0.25, offset: 0.5 }).cuts;
  assert.ok(Math.abs(late[0].start - 1.75) < 0.05);
});

test('quiet parts with typing or clicks are kept', () => {
  const s = talkAndPause([[1, true], [4, false], [1, true]]);
  const busy = busyTimes([{ t: 3, type: 'kd', name: 'A' }, { t: 3.2, type: 'ku', name: 'A' }, { t: 3.3, type: 'md', button: 1 }], 0.5);
  assert.deepEqual(busy.map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]), [[2.5, 3.8]]);
  const { cuts } = findSilences(s, 16000, { minGap: 1, pad: 0.25, busy });
  assert.equal(cuts.length, 2, JSON.stringify(cuts));
  assert.ok(cuts[0].end <= 2.5 && cuts[1].start >= 3.8, JSON.stringify(cuts));
});

test('a recording without clear talk gets no cuts', () => {
  assert.equal(findSilences(new Float32Array(16000 * 3), 16000).cuts.length, 0);
  assert.equal(findSilences(talkAndPause([[3, true]]), 16000).cuts.length, 0);
});

test('cut transitions play only around real cuts', () => {
  const project = { durationMs: 10000, trim: { start: 0, end: 10 }, cuts: [{ start: 4, end: 6 }], speeds: [{ start: 7, end: 9, speed: 2 }] };
  const segs = segments(project);
  const zoom = { transition: 'zoom', duration: 0.4 };
  assert.equal(cutPhase(3.9, segs, zoom).k, 0); // a push-in plays after the cut only
  assert.ok(Math.abs(cutPhase(6.0, segs, zoom).k - 1) < 1e-6);
  assert.ok(Math.abs(cutPhase(6.2, segs, zoom).k - 0.5) < 1e-6);
  assert.equal(cutPhase(6.5, segs, zoom).k, 0);
  const fade = { transition: 'fade', duration: 0.4 };
  assert.ok(Math.abs(cutPhase(3.9, segs, fade).k - 0.5) < 1e-6);
  assert.equal(cutPhase(3.9, segs, fade).side, -1);
  // a speed change is not a cut, nor are the start and end of the video
  assert.equal(cutPhase(7.0, segs, fade).k, 0);
  assert.equal(cutPhase(0.05, segs, fade).k, 0);
  assert.equal(cutPhase(9.95, segs, fade).k, 0);
  assert.equal(cutPhase(6.0, segs, { transition: 'none' }).k, 0);
});

test('zoom feels start at 0 and end at 1; spring goes past', () => {
  for (const feel of ['smooth', 'quick', 'spring']) {
    assert.ok(Math.abs(easeIn(0, feel)) < 1e-6, feel);
    assert.ok(Math.abs(easeIn(1, feel) - 1) < 1e-3, feel);
  }
  assert.ok(easeIn(0.3, 'quick') > easeIn(0.3, 'smooth'));
  assert.ok(Math.max(...[0.5, 0.6, 0.7, 0.8, 0.9].map((k) => easeIn(k, 'spring'))) > 1.05);
});

test('export: a failed fast route is skipped for 3, 6, 12, then 14 days; a success forgets it', () => {
  const day = 864e5;
  let e = null;
  const gaps = [];
  for (let i = 0; i < 5; i++) { e = fastHealthAfter(e, false, 0); gaps.push(e.until / day); }
  assert.deepEqual(gaps, [3, 6, 12, 14, 14]);
  assert.equal(fastSkipped(e, 13 * day), true);
  assert.equal(fastSkipped(e, 14 * day), false);
  assert.equal(fastSkipped(null, 0), false);
  assert.equal(fastHealthAfter(e, true, 0), null);
});

test('export: speed and time left appear once there is enough to tell', () => {
  assert.equal(exportPace(0.01, 60, 10), null);
  assert.equal(exportPace(0.5, 60, 1), null);
  const p = exportPace(0.5, 60, 10); // 30 s of video in 10 s
  assert.equal(p.speed, 3);
  assert.equal(p.left, 10);
});

test('timeline pictures: enough tiles to fill the row, each at its middle time', () => {
  const t = tileTimes(800, 38, 16 / 10, 60); // 800 px row, 38 px tall, 16:10 recording, one minute
  assert.equal(t.length, Math.ceil(800 / (38 * 1.6)));
  assert.equal(t[0], Math.round((0.5 / t.length) * 600) / 10);
  assert.ok(t.every((x, i) => i === 0 || x > t[i - 1]));
  assert.ok(t[t.length - 1] < 60);
  assert.equal(tileTimes(100000, 10, 1, 10).length, 48); // never more than 48
  assert.deepEqual(tileTimes(0, 38, 1.6, 60), []);
  assert.deepEqual(tileTimes(800, 38, 1.6, 0), []);
});

test('timeline pictures follow a zoomed-in view', () => {
  const t = tileTimes(800, 38, 1.6, 10, 30); // 10 s shown, starting at 0:30
  assert.ok(t[0] > 30 && t[t.length - 1] < 40);
  const fine = tileTimes(800, 38, 1.6, 0.5, 2); // half a second across: finer than a tenth
  assert.equal(new Set(fine).size, fine.length);
});

test('timeline zoom: keeps the time under the pointer, stays inside the recording, fits a block', async () => {
  globalThis.ResizeObserver ??= class { observe() {} };
  globalThis.window ??= { devicePixelRatio: 1 };
  const { Timeline } = await import('../src/lib/timeline.js');
  const ctx = new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => ({ width: 10 })), set: (o, k, v) => { o[k] = v; return true; } });
  const canvas = { clientWidth: 1074, width: 0, height: 0, style: {}, getContext: () => ctx, addEventListener() {} };
  let level = 0;
  const tl = new Timeline(canvas, { onView: (l) => { level = l; } });
  const project = { durationMs: 100000, trim: { start: 0, end: 100 }, cuts: [], speeds: [], zooms: [{ id: 'z', start: 40, end: 44, scale: 2 }], annotations: [], audios: [], subtitles: [], settings: {} };
  tl.setData(project, null);
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  assert.ok(near(tl.t(tl.x(25)), 25));
  tl.zoomBy(4, 25); // 4x around 0:25
  assert.ok(near(tl.viewSpan, 25));
  assert.ok(near(tl.x(25), 64 + 0.25 * tl.inner)); // 0:25 stayed where it was on screen
  assert.equal(level, 4);
  tl.setView(90, 25); // past the end: pulled back inside
  assert.ok(near(tl.viewStart, 75));
  tl.zoomBy(1e6); // no further than half a second across
  assert.ok(near(tl.viewSpan, 0.5));
  tl.select({ kind: 'zoom', id: 'z' });
  tl.fit();
  assert.ok(tl.viewStart < 40 && tl.viewStart + tl.viewSpan > 44 && tl.viewSpan < 10);
  tl.setTime(80); // the playhead ran off the shown part: the view follows it
  assert.ok(tl.viewStart <= 80 && tl.viewStart + tl.viewSpan >= 80);
  tl.select(null);
  tl.fit(); // nothing selected: the whole recording again
  assert.equal(tl.zoomed, false);
  assert.equal(level, 1);
});

test('every interface text has an English translation', async () => {
  const { default: en } = await import('../src/i18n/en.js');
  const { readdirSync } = await import('node:fs');
  const root = new URL('../src/', import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const u = new URL(e.name + (e.isDirectory() ? '/' : ''), dir);
      if (e.isDirectory()) { if (e.name !== 'i18n') walk(u); } else if (e.name.endsWith('.js')) files.push(u);
    }
  };
  walk(root);
  const missing = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bT\('((?:[^'\\]|\\.)*)'/g)) {
      const key = m[1].replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
      if (!(key in en)) missing.push(key);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
  // Other languages may lag behind (missing entries show the Korean text), but what they have
  // must keep the same {0} placeholders. The shipped tables are complete today.
  const { LANGUAGE_TABLES, LANGS, matchLanguage } = await import('../src/lib/i18n.js');
  const holes = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
  for (const [code, table] of Object.entries(LANGUAGE_TABLES)) {
    const wrong = Object.keys(table).filter((k) => k in en && holes(table[k]) !== holes(en[k]));
    assert.deepEqual(wrong, [], `${code} changes placeholders`);
  }
  assert.equal(LANGS.length, 12);
  assert.ok(LANGS.every((l) => l.id === 'ko' || LANGUAGE_TABLES[l.id]));
  assert.equal(matchLanguage('zh-HK'), 'zh-TW');
  assert.equal(matchLanguage('pt-PT'), 'pt-BR');
  assert.equal(matchLanguage('sv-SE'), 'en');
});

test('webm duration patch', () => {
  // EBML header, Segment (unknown size) > Info { TimecodeScale 1e6 } > Cluster
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01]);
  const seg = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const info = Buffer.from([0x15, 0x49, 0xa9, 0x66, 0x87, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
  const cluster = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x84, 1, 2, 3, 4]);
  const dir = mkdtempSync(join(tmpdir(), 'kc-'));
  const file = join(dir, 'a.webm');
  writeFileSync(file, Buffer.concat([ebml, seg, info, cluster]));
  return patchWebmDuration(file, 4321).then(() => {
    const out = readFileSync(file);
    const loc = locateInfo(out);
    const body = out.subarray(loc.dataStart, loc.end);
    const i = body.indexOf(Buffer.from([0x44, 0x89, 0x88]));
    assert.ok(i >= 0);
    assert.equal(body.readDoubleBE(i + 3), 4321);
    assert.ok(out.subarray(out.length - 9).equals(cluster));
    rmSync(dir, { recursive: true });
    console.log('ok - webm duration value');
  });
});

console.log(`${passed} checks ran`);

test('every official extension in extensions/ is valid and loses nothing', () => {
  const dir = new URL('../extensions/', import.meta.url);
  const folders = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(folders.length >= 6, 'official packs are present');
  const kinds = ['backgrounds', 'keyThemes', 'cursorPacks', 'clickEffects', 'subtitleStyles'];
  for (const folder of folders) {
    assert.match(folder, /^[a-z0-9-]+$/, `${folder}: folder names are lowercase words joined by -`);
    const json = JSON.parse(readFileSync(new URL(`${folder}/extension.json`, dir), 'utf8'));
    const ext = readExtension(folder, json);
    assert.ok(ext.name && ext.version && ext.author && ext.description, `${folder}: name, version, author and description`);
    for (const k of kinds) assert.equal(ext[k].length, (json[k] || []).length, `${folder}: every ${k} entry is valid`);
    assert.ok(ext.count > 0);
  }
});

test('motion blur: centred shutter, dense views, none when still', () => {
  assert.equal(motionShutter({ motionBlur: 0.5 }, 30), 1 / 60);
  assert.equal(motionShutter({ motionBlur: 0 }, 30), 0);
  assert.equal(motionShutter({ motionBlur: 0.5 }), 0.5 / 60);
  const still = blurViews(() => ({ x: 0.2, y: 0.2, w: 0.5, h: 0.5 }), 1 / 60, 1920);
  assert.equal(still.length, 0);
  // Panning 0.6 of the view per second: 0.01 view in 1/60 s, about 19 px on a 1920 px screen.
  const pan = (dt) => ({ x: 0.2 + 0.3 * dt, y: 0.2, w: 0.5, h: 0.5 });
  const views = blurViews(pan, 1 / 60, 1920);
  assert.ok(views.length >= 2 && views.length <= 16 && views.length % 2 === 0);
  const xs = views.map((v) => v.x).sort((a, b) => a - b);
  assert.ok(Math.abs((xs[0] + xs[xs.length - 1]) / 2 - 0.2) < 1e-9, 'centred on the frame time');
  const gap = ((xs[1] - xs[0]) / 0.5) * 1920;
  assert.ok(gap <= 6.01, `views are close enough to blend (${gap.toFixed(1)} px)`);
  // A fast zoom still gets at most 8 views on each side.
  assert.equal(blurViews((dt) => ({ x: 0, y: 0, w: 1 - dt * 20, h: 1 - dt * 20 }), 1 / 60, 1920).length, 16);
});

test('word times from speech recognition shape cues and VTT', () => {
  const w = (text, a, b) => ({ text, timestamp: [a, b] });
  const words = [
    w(' 안녕하세요.', 0.5, 1.2), w(' 오늘은', 1.4, 1.8), w(' 화면', 1.9, 2.2), w(' 녹화를', 2.3, 2.8), w(' 해', 2.9, 3.0), w(' 보겠습니다.', 3.0, 3.8),
    w(' 다음', 6.0, 6.3), w(' 장면', 6.4, 6.9), w(' 입니다', 7.0, null),
  ];
  const chunks = groupWords(words);
  assert.deepEqual(chunks.map((c) => c.text), ['안녕하세요.', '오늘은 화면 녹화를 해 보겠습니다.', '다음 장면 입니다']);
  assert.equal(chunks[2].words[2].end, 7.3, 'missing end gets a short length');
  const subs = shapeSubtitles(chunks, { offset: 10 });
  const cue = subs.find((s) => s.text.startsWith('오늘은'));
  assert.ok(cue && cue.words.length === 5, 'cue keeps its words');
  assert.equal(cue.words[1].start, 11.9, 'word times move with the offset');
  assert.equal(cue.words[0].space, false);
  assert.equal(cue.words[1].space, true);
  const cw = cueWords(cue);
  assert.equal(cw[3].start, 12.9, 'highlight uses the real word time');
  const vtt = toVTT(subs, 10);
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /00:00:01\.400 --> 00:00:03\.800\n오늘은 <00:00:01\.900>화면 <00:00:02\.300>녹화를/);
  // Cut-out parts move the word times too.
  const segs = segments({ durationMs: 20000, trim: { start: 0, end: 20 }, cuts: [{ start: 10, end: 11 }] });
  const mapped = mapCues(subs, segs).find((s) => s.text.startsWith('오늘은'));
  assert.equal(mapped.words[1].start, 10.9);
  // A long run of words is cut into readable pieces at word times.
  const long = Array.from({ length: 30 }, (_, i) => w(` 낱말${i}`, i * 0.3, i * 0.3 + 0.25));
  const pieces = shapeSubtitles(groupWords(long));
  assert.ok(pieces.length > 1 && pieces.every((p) => p.text.length <= 40 && p.words[0].start === p.start));
});

test('auto zoom weighs marks, double clicks, drags and typing in a box', () => {
  // The "zoom in here" mark wins the middle over a plain click next to it.
  const mark = autoZoomRegions([{ t: 2, type: 'md', x: 0.2, y: 0.2 }, { t: 2.3, type: 'zm', x: 0.4, y: 0.2 }], 20, 2);
  assert.equal(mark.length, 1);
  assert.ok(Math.abs(mark[0].x - 0.36) < 1e-9, `weighted middle ${mark[0].x}`);
  // A mark outside the work area still counts; a click there does not.
  const work = { x: 0, y: 0, w: 1, h: 0.97 };
  assert.equal(autoZoomRegions([{ t: 2, type: 'zm', x: 0.5, y: 0.99 }, { t: 9, type: 'md', x: 0.5, y: 0.99 }], 20, 2, work).length, 1);
  // A double click is one candidate of weight 2.
  const dbl = zoomCandidates([{ t: 1, type: 'md', x: 0.3, y: 0.3 }, { t: 1.05, type: 'mu', x: 0.3, y: 0.3 }, { t: 1.2, type: 'md', x: 0.301, y: 0.3 }, { t: 1.25, type: 'mu', x: 0.301, y: 0.3 }]);
  assert.deepEqual(dbl.map((c) => c.kind), ['double']);
  // Dragging across selects text: centred between press and release.
  const drag = zoomCandidates([{ t: 1, type: 'md', x: 0.2, y: 0.5 }, { t: 1.6, type: 'mu', x: 0.5, y: 0.5 }]);
  assert.equal(drag[0].kind, 'drag');
  assert.ok(Math.abs(drag[0].x - 0.35) < 1e-9);
  // Typing after a click keeps the box zoomed until a second after the last key.
  const keys = [];
  for (let t = 3; t <= 12; t += 0.4) keys.push({ t, type: 'kd', name: 'A', mods: {} });
  const typed = autoZoomRegions([{ t: 2.5, type: 'md', x: 0.5, y: 0.4 }, ...keys], 30, 2);
  assert.equal(typed.length, 1);
  assert.ok(Math.abs(typed[0].end - 12.8) < 0.01, `ends after typing (${typed[0].end})`);
  // Same with only typing spans kept (typing itself not saved).
  const spans = autoZoomRegions([{ t: 2.5, type: 'md', x: 0.5, y: 0.4 }, { t: 3, type: 'ty', end: 11.8 }], 30, 2);
  assert.ok(Math.abs(spans[0].end - 12.8) < 0.01);
  // Shortcuts are not typing.
  assert.equal(zoomCandidates([{ t: 1, type: 'md', x: 0.5, y: 0.5 }, { t: 1.5, type: 'kd', name: 'S', mods: { ctrl: true } }])[0].kind, 'click');
  // Why nothing was made.
  assert.equal(noZoomReason([{ t: 1, type: 'kd', name: 'A' }]), 'pointer');
  assert.equal(noZoomReason([{ t: 1, type: 'mm', x: 0.5, y: 0.5 }]), 'clicks');
  assert.equal(noZoomReason([{ t: 1, type: 'md', x: 0.5, y: 0.5 }]), null);
  // Typing spans keep silence cutting away from the typing.
  const busy = busyTimes([{ t: 2, type: 'ty', end: 6 }], 0.5);
  assert.equal(busy.length, 1);
  assert.ok(busy[0][0] <= 1.5 && busy[0][1] >= 6.5);
});
