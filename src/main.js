// KeyCast Studio renderer entry point. The screens live in ./ui/ (see docs/ARCHITECTURE.md).

import { platform } from './lib/platform.js';
import { T } from './lib/i18n.js';
import { state } from './ui/state.js';
import { showHome } from './ui/home.js';
// imported for what they set up when loaded: recorder commands, dialog focus handling, self-test hook
import './ui/recording.js';
import './ui/dialogs.js';
import './ui/selftest.js';

document.title = T('KeyCast Studio — 키 표시·자막 화면 녹화');

// Closing the window right after an edit must not lose it.
window.addEventListener('beforeunload', () => {
  const ed = state.editor;
  if (ed?.dirty) { ed.dirty = false; platform.saveProject(ed.project).catch(() => {}); }
});

// Opened from the tray or the menu bar: the window settles in with a soft two-note chime.
platform.onSummon(() => {
  const app = document.getElementById('app');
  app.classList.remove('summon');
  void app.offsetWidth; // restart the animation
  app.classList.add('summon');
  try {
    const ctx = new AudioContext();
    [[659.25, 0], [987.77, 0.09]].forEach(([hz, at]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0, ctx.currentTime + at);
      gain.gain.linearRampToValueAtTime(0.07, ctx.currentTime + at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.42);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.45);
    });
    setTimeout(() => ctx.close(), 900);
  } catch { /* no sound device */ }
});

export function launchStudio() { return showHome(); }
