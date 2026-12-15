// Starting, pausing and stopping a recording.

import { platform, isDesktop } from '../lib/platform.js';
import { Recorder } from '../lib/recorder.js';
import { fmt } from '../lib/timeline.js';
import { h, toast, mount, topbar, askConfirm, formatBytes } from './dom.js';
import { state, shortcuts, savedLook, liveOverlaySettings } from './state.js';
import { showHome } from './home.js';
import { openEditor } from './editor.js';
import { applyPresetLook } from './presets.js';
import { T } from '../lib/i18n.js';
// ------------------------------------------------------------------ recording
export async function countdown() {
  const el = h('div', { class: 'countdown' });
  document.body.append(el);
  for (const n of [3, 2, 1]) {
    el.replaceChildren(h('span', {}, n));
    await new Promise((r) => setTimeout(r, 850));
  }
  el.remove();
}

/** Change the screen with a morph: the part named "rec" before and after glides from one shape to the other. */
function morph(update) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { update(); return Promise.resolve(); }
  return document.startViewTransition(update).finished.catch(() => {});
}

// 카운트다운 중(state.recorder가 아직 없을 때) 트레이·버튼으로 또 눌러 녹화가 둘 생기지 않게
let starting = false;
export async function startRecording() {
  if (starting || state.recorder) return;
  const source = state.sources.find((s) => s.id === state.sourceId);
  if (!source) { toast(T('녹화할 화면을 먼저 고르세요.'), true); return; }
  starting = true;
  try { await beginRecording(source); } finally { starting = false; }
}

const GB = 1024 * 1024 * 1024;
async function beginRecording(source) {
  const o = state.options;
  // 디스크가 거의 찼으면 시작하지 않고, 넉넉하지 않으면 한 번 묻는다(4K 화면은 1분에 수백 MB).
  const free = await platform.diskFree().catch(() => null);
  if (free !== null && free < 1 * GB) {
    toast(T('녹화 폴더가 있는 디스크에 남은 공간이 {0}뿐이라 녹화를 시작하지 않았습니다. 공간을 비우고 다시 시도하세요.', formatBytes(free)), true);
    return;
  }
  if (free !== null && free < 5 * GB
    && !(await askConfirm(T('디스크에 남은 공간이 {0}입니다. 긴 녹화는 공간이 모자라 도중에 멈출 수 있습니다. 녹화할까요?', formatBytes(free)), T('녹화'), false))) return;
  if (o.countdown && isDesktop) await countdown();
  const rec = new Recorder({
    source,
    micId: o.micId || null,
    systemAudio: o.systemAudio && state.info?.systemAudio !== false,
    webcamId: o.webcamId || null,
    liveOverlay: o.liveOverlay,
    recordTyping: !!o.recordTyping,
    hideCursor: o.hideCursor !== false && !!state.info?.ffmpeg,
    overlaySettings: liveOverlaySettings(),
    shortcuts: shortcuts(),
    settings: applyPresetLook(savedLook(), o),
    onStatus: (s) => updateRecBar(s),
    onEnded: (project) => finishRecording(project),
    onProblem: (msg) => toast(msg, true),
  });
  state.recorder = rec;
  try {
    // The record button becomes the recording bar (browser) or a small pill that the recording
    // bar window then grows out of (desktop: this window hides once the recording starts).
    const button = document.querySelector('.home .btn.rec');
    if (button) button.style.viewTransitionName = 'rec';
    await morph(() => (isDesktop
      ? mount(h('div', { class: 'rec-morph' }, h('div', { class: 'rec-pill' }, h('div', { class: 'recdot' }), h('b', {}, 'REC'))))
      : showRecBar()));
    await rec.start();
  } catch (err) {
    console.error(err);
    state.recorder = null;
    try { await platform.endRecording(); } catch { /* nothing to undo */ }
    toast(T('녹화를 시작하지 못했습니다: {0}', err.message || err), true);
    showHome();
  }
}

export let recBarTime = null;
export let recBarPause = null;
export function showRecBar() {
  recBarTime = h('b', { style: { fontSize: '28px', fontVariantNumeric: 'tabular-nums' } }, '0:00');
  recBarPause = h('button', { class: 'btn', onclick: () => state.recorder?.togglePause() }, T('일시정지'));
  mount(topbar(), h('div', { class: 'recbar' },
    h('div', { class: 'recdot' }), recBarTime, recBarPause,
    h('button', { class: 'btn rec', style: { height: '36px', fontSize: '14px' }, onclick: stopRecording }, T('■ 멈추고 편집'))));
}
export function updateRecBar(s) {
  if (recBarTime) recBarTime.textContent = fmt(s.elapsedMs / 1000);
  if (recBarPause) recBarPause.textContent = s.paused ? T('다시 시작') : T('일시정지');
}

export async function stopRecording() {
  const rec = state.recorder;
  if (!rec) return;
  try {
    const project = await rec.stop();
    finishRecording(project);
  } catch (err) {
    console.error(err);
    // 찍힌 파일은 지우지 않으므로 녹화 폴더에 남아 있다.
    toast(T('녹화를 저장하지 못했습니다: {0}. 찍힌 파일은 녹화 폴더에 남아 있습니다.', err.message), true);
    state.recorder = null;
    // The recording bar, the live keys and the key listener must not stay behind.
    try { await platform.captureAbort(); await platform.endRecording(); } catch { /* nothing left to close */ }
    showHome();
  }
}

export function finishRecording(project) {
  if (!state.recorder) return;
  state.recorder = null;
  recBarTime = null;
  recBarPause = null;
  const keys = project.events.filter((e) => e.type === 'kd' && !e.repeat).length;
  toast(T('녹화 완료 · {0} · 키 {1}개 기록', fmt(project.durationMs / 1000), keys));
  openEditor(project.id, project);
}

platform.onCommand((cmd) => {
  if (!state.recorder) return;
  if (cmd === 'stop') stopRecording();
  if (cmd === 'toggle-pause') state.recorder.togglePause();
  if (cmd === 'capture-lost') state.recorder.captureLost().catch((err) => console.error(err));
  // 디스크가 거의 찼다: 공간이 남아 있을 때 멈추고 저장해야 지금까지 녹화가 살아남는다.
  if (cmd === 'disk-low') stopRecording().then(() => toast(T('디스크 공간이 거의 없어 녹화를 멈추고 저장했습니다.'), true));
});

