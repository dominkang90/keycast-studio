// KeyCast Studio — main process.
// Owns windows, screen-source selection, the global keyboard/mouse hook and file storage.
const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, session, protocol,
  dialog, shell, globalShortcut, Menu, systemPreferences, Tray, nativeImage, net,
} = require('electron');

const MAC = process.platform === 'darwin';
/** macOS asks before an app may read every key (Accessibility) and see the screen (Screen Recording). */
function macAccess(prompt = false) {
  if (!MAC) return { accessibility: true, screen: 'granted' };
  return {
    accessibility: systemPreferences.isTrustedAccessibilityClient(prompt),
    screen: systemPreferences.getMediaAccessStatus('screen'),
  };
}
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { Readable } = require('stream');
const { patchWebmDuration } = require('./webm.cjs');
const { labelForKey, MODIFIER_NAMES } = require('./keys.cjs');
const capture = require('./capture.cjs');
const cursorType = require('./cursor-type.cjs');
const imeState = require('./ime-state.cjs');

let uIOhook = null;
try {
  ({ uIOhook } = require('uiohook-napi'));
} catch (err) {
  console.error('Global input hook unavailable:', err);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

const UI_ROOT = path.join(__dirname, '..', 'dist');
const UI_ORIGIN = 'app://local';
let MEDIA_ROOT = '';

// ---------------------------------------------------------------- portable mode
// The portable exe (and any copy with a "KeyCast Data" folder beside it) keeps its settings,
// recordings and saved videos in that folder, so the app can live on a USB stick.
const PORTABLE_FOLDER = 'KeyCast Data';
const DEFAULT_USER_DATA = app.getPath('userData');
const PORTABLE = (() => {
  if (process.env.KEYCAST_MEDIA_ROOT && !process.env.KEYCAST_PORTABLE_DIR) return null; // test runs keep their own folder
  const base = process.env.KEYCAST_PORTABLE_DIR || process.env.PORTABLE_EXECUTABLE_DIR
    || (process.env.APPIMAGE ? path.dirname(process.env.APPIMAGE) : (MAC || !app.isPackaged ? null : path.dirname(process.execPath)));
  if (!base) return null;
  const root = path.join(base, PORTABLE_FOLDER);
  const made = !fs.existsSync(root);
  // Only the portable exe makes the folder; other builds use it when someone put it there.
  if (made && !process.env.PORTABLE_EXECUTABLE_DIR && !process.env.KEYCAST_PORTABLE_DIR) return null;
  try {
    fs.mkdirSync(path.join(root, 'Settings'), { recursive: true });
    fs.accessSync(root, fs.constants.W_OK);
  } catch {
    return null; // a read-only place (a CD, a locked folder): fall back to the usual folders
  }
  return { root, made, settings: path.join(root, 'Settings'), recordings: path.join(root, 'Recordings'), exports: path.join(root, 'Exports') };
})();
if (PORTABLE) {
  // First start of a new portable folder: bring over the settings made before (before the page opens them).
  if (PORTABLE.made) {
    try { fs.cpSync(path.join(DEFAULT_USER_DATA, 'Local Storage'), path.join(PORTABLE.settings, 'Local Storage'), { recursive: true }); } catch { /* none yet */ }
  }
  app.setPath('userData', PORTABLE.settings);
  app.setPath('sessionData', PORTABLE.settings);
}

/** Recordings made before, in the usual folder, when this copy keeps its own elsewhere. */
function oldRecordingsDir() {
  if (!PORTABLE) return null;
  const dir = path.join(app.getPath('videos'), 'KeyCast Studio');
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && !e.name.startsWith('_') && fs.existsSync(path.join(dir, e.name, 'project.json'))) ? dir : null;
  } catch { return null; }
}

/** Where videos are saved: the portable folder, else the system's Videos folder. */
/** Where a video is made before the person picks where it goes. */
function exportTempDir() {
  return path.join(app.getPath('temp'), 'KeyCast Studio exports');
}
/** Videos left there by an export that was never saved (the app closed first): gone after a day. */
async function sweepExportTemp() {
  const dir = exportTempDir();
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return; }
  for (const n of names) {
    const f = path.join(dir, n);
    try { if (Date.now() - (await fsp.stat(f)).mtimeMs > 24 * 3600 * 1000) await fsp.rm(f, { force: true }); } catch { /* in use */ }
  }
}

function exportsDir() {
  return PORTABLE ? PORTABLE.exports : app.getPath('videos');
}

let studio = null;
let toolbar = null;
let overlay = null;

// ---------------------------------------------------------------- serving files
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2',
  '.webm': 'video/webm', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
  '.srt': 'text/plain; charset=utf-8', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
};
const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// Only the app's own scripts run (plus the speech runtime's WebAssembly and its worker). The
// speech model is downloaded over https, so connections stay open to https.
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; "
  + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; "
  + "connect-src 'self' https: data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function serveFile(file, request) {
  let stat;
  try {
    stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', ...ISOLATION };
  if (type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = 0;
    let end = stat.size - 1;
    if (m) {
      if (m[1]) start = Number(m[1]);
      if (m[2]) end = Number(m[2]);
      if (!m[1] && m[2]) { start = Math.max(0, stat.size - Number(m[2])); end = stat.size - 1; }
    }
    end = Math.min(end, stat.size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(Readable.toWeb(fs.createReadStream(file)), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(stat.size) },
  });
}

function registerProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/media/')) {
      const file = path.resolve(MEDIA_ROOT, pathname.slice('/media/'.length));
      if (!inside(MEDIA_ROOT, file)) return new Response('Forbidden', { status: 403 });
      return serveFile(file, request);
    }
    let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(UI_ROOT, rel);
    if (!inside(UI_ROOT, file)) return new Response('Forbidden', { status: 403 });
    return serveFile(file, request);
  });
}

// ---------------------------------------------------------------- windows
function createStudio() {
  studio = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#141415',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    title: 'KeyCast Studio',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  studio.once('ready-to-show', () => studio.show());
  if (process.env.KEYCAST_SMOKE) smokeTest(studio, process.env.KEYCAST_SMOKE);
  studio.loadURL(`${UI_ORIGIN}/index.html${SELFTEST ? (process.env.KEYCAST_DEMO ? '#demo' : process.env.KEYCAST_BENCH ? '#bench' : '#selftest') : ''}`);
  if (SELFTEST) setupSelfTest(studio);
  // macOS: the app lives in the menu bar, so closing the window only puts it away (Quit ends it).
  studio.on('close', (e) => {
    if (MAC && tray && !quitting && !SELFTEST && !process.env.KEYCAST_SMOKE) { e.preventDefault(); studio.hide(); }
  });
  // 녹화 중 화면 프로세스가 죽으면 recording:end가 오지 않는다: 키 기록·캡처·녹화 막대를 여기서 멈춘다
  studio.webContents.on('render-process-gone', () => {
    if (!recordingActive) return;
    recordingActive = false;
    capture.abort();
    stopInput();
    unregisterShortcuts();
    closeRecordingWindows();
    drawTray();
    if (studio && !studio.isDestroyed()) { studio.webContents.reload(); studio.show(); }
  });
  studio.on('closed', () => {
    studio = null;
    dropUnfinishedExports();
    stopKeysOnly();
    closeRecordingWindows();
  });
}

// ---------------------------------------------------------------- small start window
// The home screen can shrink to a small window that holds only "what to record" and the record
// button. The editor always opens full size; going home shrinks it again.
const COMPACT = { width: 380, height: 660 };
let compact = false;
let bigBounds = null;
function setCompact(on) {
  if (!studio || studio.isDestroyed() || on === compact) return compact;
  if (on) {
    if (studio.isMaximized()) studio.unmaximize();
    if (studio.isFullScreen()) studio.setFullScreen(false);
    bigBounds = studio.getBounds();
    studio.setMinimumSize(340, 480);
    const area = screen.getDisplayMatching(bigBounds).workArea;
    // Near the right edge of the screen it is on, like a small tool window.
    studio.setBounds({ x: area.x + area.width - COMPACT.width - 24, y: area.y + Math.max(24, Math.round((area.height - COMPACT.height) / 2)), ...COMPACT });
  } else {
    const b = bigBounds || { width: 1360, height: 860 };
    studio.setMinimumSize(1024, 640);
    if (bigBounds) studio.setBounds(b);
    else { studio.setSize(b.width, b.height); studio.center(); }
  }
  compact = on;
  drawTray();
  return compact;
}

// ---------------------------------------------------------------- tray icon
// Start a recording or show keys without finding the window first. Closing the window still quits.
let tray = null;
function createTray() {
  if (process.env.KEYCAST_SMOKE) return;
  try {
    tray = new Tray(trayIcon(false));
    tray.setToolTip('KeyCast Studio');
    // A click opens the app (or, while recording, brings back a bar that was sent to the tray).
    // macOS shows a menu on any click when one is set, so there the menu opens on a right click.
    tray.on('click', () => {
      if (showToolbar()) return;
      if (recordingActive) return;
      showStudio(true);
    });
    if (MAC) tray.on('right-click', () => tray.popUpContextMenu(trayMenu()));
    drawTray();
  } catch (err) {
    console.error('Tray unavailable:', err);
    tray = null;
  }
}
/** summon: opened from the tray or menu bar, so the page plays its short entrance (and sound). */
function showStudio(summon = false) {
  if (!studio || studio.isDestroyed()) return;
  const away = !studio.isVisible() || studio.isMinimized() || !studio.isFocused();
  if (studio.isMinimized()) studio.restore();
  studio.show();
  studio.focus();
  if (summon === true && away) studio.webContents.send('window:summon');
}
/** Menu bar and tray pictures (electron/tray): a template on macOS, the red light while recording. */
function trayIcon(recording) {
  const name = MAC ? (recording ? 'macRec' : 'macTemplate') : (recording ? 'winRec' : 'win');
  const icon = nativeImage.createFromPath(path.join(__dirname, 'tray', `${name}.png`));
  if (MAC && !recording) icon.setTemplateImage(true);
  return icon;
}
/** The recording bar, when it was sent to the tray: bring it back. True when it did. */
function showToolbar() {
  if (!toolbar || toolbar.isDestroyed() || toolbar.isVisible()) return false;
  toolbar.showInactive();
  toolbar.webContents.send('toolbar:shown');
  showTrayTime(null);
  return true;
}
/** While the bar is in the tray, the tray says that a recording is running and for how long. */
function showTrayTime(text) {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(text ? `KeyCast Studio · ${text}` : 'KeyCast Studio');
  if (MAC) tray.setTitle(text ? ` ${text}` : '');
}
// Quitting while recording: stop the recording first so its files are finished and saved,
// then quit once the recording is written (or after a while if that never happens).
let recordingActive = false;
let quitAfterRecording = false;
let quitting = false; // set once the app is asked to quit: then macOS windows really close
function quitWhenSaved() {
  if (quitAfterRecording && !recordingActive) setTimeout(() => app.quit(), 300);
}
/** Deletes exports that were still being written: a half-written video must not keep the final name. */
function dropUnfinishedExports() {
  for (const [handle, w] of writers) {
    if (!w.export) continue;
    writers.delete(handle);
    w.stream.destroy();
    try { fs.rmSync(w.file, { force: true }); } catch { /* already gone */ }
  }
}
function trayCommand(action) {
  showStudio();
  studio?.webContents.send('tray:command', action);
}
function drawTray() {
  if (!tray || tray.isDestroyed()) return;
  tray.setImage(trayIcon(recordingActive));
  if (!recordingActive) showTrayTime(null);
  if (!MAC) tray.setContextMenu(trayMenu());
}
function trayMenu() {
  const t = trayText();
  if (recordingActive) {
    return Menu.buildFromTemplate([
      { label: `● ${t.recording}`, enabled: false },
      { label: t.showBar, click: () => showToolbar() },
      { label: t.stop, click: () => studio?.webContents.send('recorder:command', 'stop') },
    ]);
  }
  return Menu.buildFromTemplate([
    { label: t.open, click: () => showStudio(true) },
    { label: t.record, enabled: !input.running, click: () => trayCommand('record') },
    { label: keysOnly ? t.keysOff : t.keysOn, enabled: keysOnly || !input.running, click: () => trayCommand('keys') },
    { label: t.small, type: 'checkbox', checked: compact, click: () => trayCommand(compact ? 'big' : 'small') },
    { type: 'separator' },
    { label: t.quit, role: 'quit' },
  ]);
}
// The page sends its words for the menu (in the language picked there).
let trayWords = null;
function trayText() {
  return trayWords || { open: 'Open KeyCast Studio', record: 'Start recording', keysOn: 'Show keys on screen', keysOff: 'Hide keys', small: 'Small window', quit: 'Quit', recording: 'Recording', showBar: 'Show the recording bar', stop: 'Stop' };
}

function displayFor(displayId) {
  const displays = screen.getAllDisplays();
  return displays.find((d) => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
}

function openToolbar(display) {
  const width = 496; // the bar (480px) and its 8px margins: src/toolbar.html
  const height = 64;
  toolbar = new BrowserWindow({
    width, height,
    x: Math.round(display.workArea.x + display.workArea.width / 2 - width / 2),
    y: display.workArea.y + 16,
    frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: false,
    transparent: true, hasShadow: false, title: 'KeyCast — Recording',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true },
  });
  toolbar.setAlwaysOnTop(true, 'screen-saver');
  toolbar.setContentProtection(true); // keep the controls out of the recording
  toolbar.loadURL(`${UI_ORIGIN}/toolbar.html`);
  toolbar.webContents.once('did-finish-load', () => sendKeysVisible());
  // 닫힌 옛 창의 closed가 늦게 와서 새로 연 창의 참조를 지우지 않게
  const bar = toolbar;
  bar.on('closed', () => { if (toolbar === bar) toolbar = null; });
}

// ---------------------------------------------------------------- live key display while recording
// Shown only to the person recording (kept out of the file); it can be switched on and off at any time.
let liveKeys = { display: null, settings: null, visible: false, accel: 'Alt+Shift+K' };

function sendKeysVisible() {
  if (toolbar && !toolbar.isDestroyed()) toolbar.webContents.send('keys:visible', liveKeys.visible, liveKeys.accel);
}

/** Pauses or resumes recording key presses (for typing a password while recording). */
function toggleKeyRecording() {
  if (!input.running) return;
  input.keysPaused = !input.keysPaused;
  if (toolbar && !toolbar.isDestroyed()) toolbar.webContents.send('keys:recording', !input.keysPaused);
}

function toggleLiveKeys() {
  if (!liveKeys.display) return;
  liveKeys.visible = !liveKeys.visible;
  if (liveKeys.visible) {
    if (overlay && !overlay.isDestroyed()) overlay.showInactive();
    else openOverlay(liveKeys.display, liveKeys.settings);
  } else if (overlay && !overlay.isDestroyed()) {
    overlay.hide();
  }
  sendKeysVisible();
}

function openOverlay(display, settings, protect = true) {
  const area = display.bounds;
  overlay = new BrowserWindow({
    x: area.x, y: area.y, width: area.width, height: area.height,
    frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true },
  });
  overlay.setIgnoreMouseEvents(true);
  overlay.setAlwaysOnTop(true, 'screen-saver');
  // While recording here the editor adds keys to the video itself, so the live ones stay out of it.
  // In keys-only mode other recorders and screen sharing are meant to see them.
  overlay.setContentProtection(protect);
  overlay.loadURL(`${UI_ORIGIN}/overlay.html#${encodeURIComponent(JSON.stringify(settings || {}))}`);
  const ov = overlay;
  ov.on('closed', () => { if (overlay === ov) overlay = null; });
}

function closeRecordingWindows() {
  if (toolbar && !toolbar.isDestroyed()) toolbar.close();
  if (overlay && !overlay.isDestroyed()) overlay.close();
  toolbar = null;
  overlay = null;
}

// ---------------------------------------------------------------- capture source
let pendingCapture = { sourceId: null, systemAudio: false };

function setupDisplayMedia() {
  // Camera, microphone and screen access only for the app's own pages.
  session.defaultSession.setPermissionRequestHandler((wc, _perm, cb) => cb(String(wc?.getURL() || '').startsWith(UI_ORIGIN)));
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const source = sources.find((s) => s.id === pendingCapture.sourceId) || sources[0];
      const answer = { video: source };
      if (pendingCapture.systemAudio && process.platform === 'win32') answer.audio = 'loopback';
      callback(answer);
    } catch (err) {
      console.error(err);
      callback({});
    }
  });
}

// ---------------------------------------------------------------- input hook
const input = {
  running: false,
  events: [],
  display: null,
  isScreen: false,
  down: new Set(),
  lastMove: 0,
  // "Pause key recording" from the recording bar: key presses are left out until it is turned back on.
  keysPaused: false,
};

function cursorPoint() {
  const p = screen.getCursorScreenPoint();
  const d = input.display;
  if (!d || !input.isScreen) return { x: null, y: null };
  const b = d.bounds;
  return { x: (p.x - b.x) / b.width, y: (p.y - b.y) / b.height };
}

function overToolbar() {
  if (!toolbar || toolbar.isDestroyed()) return false;
  const p = screen.getCursorScreenPoint();
  const b = toolbar.getBounds();
  return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
}

function pushEvent(ev) {
  if (!input.running) return;
  // Paused key recording keeps no key at all, only the release of Ctrl, Alt, Shift or Win so a
  // modifier held when the pause began is not left pressed in the recording.
  if (input.keysPaused && (ev.type === 'kd' || (ev.type === 'ku' && !MODIFIER_NAMES.has(ev.name)))) return;
  // Clicks on the recording controls are not part of what is being shown.
  if ((ev.type === 'md' || ev.type === 'mu') && overToolbar()) return;
  if (!keysOnly) input.events.push(ev);
  if (overlay && !overlay.isDestroyed()) {
    overlay.webContents.send('live:input', ev);
  }
}

function mods(e) {
  return { ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey, meta: !!e.metaKey };
}

function attachHook() {
  if (!uIOhook || attachHook.done) return;
  attachHook.done = true;
  uIOhook.on('keydown', (e) => {
    const repeat = input.down.has(e.keycode);
    input.down.add(e.keycode);
    const name = labelForKey(e.keycode);
    const ev = { t: Date.now(), type: 'kd', code: e.keycode, name, repeat, mods: mods(e), modifier: MODIFIER_NAMES.has(name) };
    // A letter typed while the Korean IME is in Hangul mode: the editor shows it as Hangul.
    if (!repeat && name.length === 1 && /[A-Z]/.test(name) && !e.ctrlKey && !e.altKey && !e.metaKey && !input.keysPaused && input.running && imeState.hangul() === true) ev.hangul = true;
    pushEvent(ev);
  });
  uIOhook.on('keyup', (e) => {
    input.down.delete(e.keycode);
    pushEvent({ t: Date.now(), type: 'ku', code: e.keycode, name: labelForKey(e.keycode) });
  });
  uIOhook.on('mousedown', (e) => {
    const p = cursorPoint();
    pushEvent({ t: Date.now(), type: 'md', button: e.button, x: p.x, y: p.y, mods: mods(e) });
  });
  uIOhook.on('mouseup', (e) => {
    const p = cursorPoint();
    pushEvent({ t: Date.now(), type: 'mu', button: e.button, x: p.x, y: p.y });
  });
  uIOhook.on('mousemove', () => {
    const now = Date.now();
    if (now - input.lastMove < 16) return;
    input.lastMove = now;
    const p = cursorPoint();
    if (p.x === null) return;
    pushEvent({ t: now, type: 'mm', x: p.x, y: p.y });
  });
  uIOhook.on('wheel', (e) => {
    const p = cursorPoint();
    pushEvent({ t: Date.now(), type: 'wh', x: p.x, y: p.y, rotation: e.rotation, direction: e.direction });
  });
}

function startInput(display, isScreen) {
  input.events = [];
  input.down.clear();
  input.display = display;
  input.isScreen = isScreen;
  input.running = true;
  input.keysPaused = false;
  // The kind of pointer (arrow, hand, text…) so the editor can draw the matching shape.
  cursorType.watch((cursor) => pushEvent({ t: Date.now(), type: 'ct', cursor }));
  if (!uIOhook) return false;
  // Without Accessibility permission the hook cannot start on macOS; ask, and record without keys.
  if (MAC && !macAccess(true).accessibility) return false;
  attachHook();
  try {
    uIOhook.start();
    return true;
  } catch (err) {
    console.error(err);
    return false;
  }
}

function stopInput() {
  input.running = false;
  cursorType.stop();
  if (uIOhook) {
    try { uIOhook.stop(); } catch { /* already stopped */ }
  }
  const events = input.events;
  input.events = [];
  return events;
}

let keysOnly = false;
let keysOnlyAccel = null;
function stopKeysOnly() {
  if (!keysOnly) return;
  keysOnly = false;
  stopInput();
  if (keysOnlyAccel) { try { globalShortcut.unregister(keysOnlyAccel); } catch { /* not held */ } keysOnlyAccel = null; }
  if (overlay && !overlay.isDestroyed()) overlay.close();
  overlay = null;
  if (studio && !studio.isDestroyed()) studio.webContents.send('keys:state', false);
  drawTray();
}

const ACCEL_NAMES = { Control: 'Ctrl', CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Super: 'Win', Meta: 'Win', Command: 'Win' };
function dropShortcutEvents(accel) {
  const names = new Set(String(accel).split('+').map((k) => ACCEL_NAMES[k] || k));
  // The app's own shortcuts are pressed on purpose; leave that one press out of the video.
  // Only the latest press of each key is removed, so a shortcut being shown just before stays.
  const cutoff = Date.now() - 1500;
  const drop = new Set();
  for (const name of names) {
    let lastDown = -1;
    input.events.forEach((ev, i) => { if (ev.t >= cutoff && ev.type === 'kd' && ev.name === name) lastDown = i; });
    if (lastDown < 0) continue;
    // that press, its auto-repeats and its release
    input.events.forEach((ev, i) => { if (i >= lastDown && ev.name === name && (ev.type === 'kd' || ev.type === 'ku')) drop.add(i); });
  }
  input.events = input.events.filter((_ev, i) => !drop.has(i));
}

// "Zoom in here": marks the pointer position now. The editor's auto zoom treats it as the
// strongest reason to zoom. A second press within half a second counts once.
let lastMark = 0;
function markZoom() {
  const now = Date.now();
  if (now - lastMark < 500) return;
  lastMark = now;
  const p = cursorPoint();
  pushEvent({ t: now, type: 'zm', x: p.x, y: p.y });
}

// Held only while recording, so other programs keep these keys the rest of the time.
let heldShortcuts = [];
function unregisterShortcuts() {
  for (const a of heldShortcuts) { try { globalShortcut.unregister(a); } catch { /* not held */ } }
  heldShortcuts = [];
}

/** Returns which of the two shortcuts could be taken (another program may already hold one). */
function registerShortcuts(sc = {}) {
  unregisterShortcuts();
  const result = {};
  for (const [command, fallback, key] of [['stop', 'Alt+Shift+S', 'stop'], ['toggle-pause', 'Alt+Shift+P', 'pause'], ['toggle-keys', 'Alt+Shift+K', 'keys'], ['toggle-keyrec', 'Alt+Shift+L', 'keyRec'], ['mark-zoom', 'Alt+Shift+Z', 'zoom']]) {
    const accel = sc[key] || fallback;
    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => {
        dropShortcutEvents(accel);
        if (command === 'mark-zoom') markZoom();
        else if (command === 'toggle-keys') toggleLiveKeys();
        else if (command === 'toggle-keyrec') toggleKeyRecording();
        else studio?.webContents.send('recorder:command', command);
      });
    } catch { ok = false; }
    if (ok) heldShortcuts.push(accel);
    result[key] = ok;
  }
  return result;
}

async function newProjectDir() {
  const stamp = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  let id = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}-${pad(stamp.getMinutes())}-${pad(stamp.getSeconds())}`;
  let n = 1;
  while (fs.existsSync(path.join(MEDIA_ROOT, id))) id = `${id}_${n++}`;
  await fsp.mkdir(path.join(MEDIA_ROOT, id), { recursive: true });
  return id;
}

const IMPORT_TYPES = {
  video: { name: 'Video', extensions: ['mp4', 'webm', 'mkv', 'mov', 'm4v'] },
  image: { name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
  audio: { name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'webm'] },
};
async function pickFile(kind) {
  // The scripted self-test names its files instead of using the file window.
  const preset = (process.env.KEYCAST_SELFTEST || process.env.KEYCAST_MEDIA_ROOT) && process.env[`KEYCAST_PICK_${String(kind).toUpperCase()}`];
  if (preset) return preset;
  const r = await dialog.showOpenDialog(studio, { properties: ['openFile'], filters: [IMPORT_TYPES[kind] || IMPORT_TYPES.video] });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

// ---------------------------------------------------------------- storage
const writers = new Map();
let writerSeq = 1;

function projectDir(id) {
  const dir = path.resolve(MEDIA_ROOT, id);
  if (!inside(MEDIA_ROOT, dir)) throw new Error('Bad project id');
  return dir;
}

// The page may write outside the recordings folder only where the main process said so: the file
// picked in the save window, the one-click export name, and the subtitle file (.srt) beside it.
const grantedPaths = new Set();
function grant(file) {
  if (!file) return file;
  const f = path.resolve(file);
  grantedPaths.add(f);
  grantedPaths.add(f.replace(/\.[^.\\/]+$/, '.srt'));
  return file;
}
function granted(file) {
  const f = path.resolve(String(file));
  if (!grantedPaths.has(f)) throw new Error('This path was not chosen in a save window');
  return f;
}

function safeName(name) {
  return String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

// ---------------------------------------------------------------- ipc
function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    mediaRoot: MEDIA_ROOT,
    inputHook: !!uIOhook,
    ffmpeg: !!capture.ffmpegPath(),
    captureBackend: capture.backend(),
    // Electron records the computer's sound ("loopback") on Windows only.
    systemAudio: process.platform === 'win32',
    // Linux under Wayland: keys and pointer come only from apps running through XWayland.
    wayland: process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland',
    access: macAccess(),
    portable: PORTABLE ? { root: PORTABLE.root, oldRecordings: oldRecordingsDir() } : null,
    tray: !!tray && !tray.isDestroyed(),
    updateInPlace: canUpdateInPlace(),
    // Windows fetches a new version by itself and installs it when the app quits (a switch turns it off).
    updateAuto: canUpdateInPlace() && process.platform === 'win32',
  }));

  // Screen capture through ffmpeg, which can leave the mouse pointer out of the picture.
  ipcMain.handle('capture:start', (_e, opts) => {
    const displays = screen.getAllDisplays();
    const index = Math.max(0, displays.findIndex((d) => String(d.id) === String(opts.displayId)));
    const d = displays[index];
    // Bounds in real pixels: how wgc-capture finds the monitor when the id does not match.
    const px = (v) => Math.round(v * d.scaleFactor);
    const display = { id: d.id, bounds: { displayX: px(d.bounds.x), displayY: px(d.bounds.y), displayW: px(d.bounds.width), displayH: px(d.bounds.height) } };
    return capture.start({ file: path.join(projectDir(opts.projectId), safeName(opts.name)), index, display, fps: opts.fps || 60 });
  });
  // 녹화 도중 캡처가 끊기면: 녹화 막대를 다시 보이고, 편집 창(녹화 담당)에 알려 일시정지로 돌린다.
  capture.setOnLost(() => {
    if (!recordingActive) return;
    showToolbar();
    studio?.webContents.send('recorder:command', 'capture-lost');
  });
  ipcMain.handle('capture:stop', () => capture.stop());
  ipcMain.handle('capture:abort', () => capture.abort());
  ipcMain.handle('capture:finish', (_e, opts) => capture.finish(projectDir(opts.projectId), opts.segments.map((s) => ({ ...s, video: safeName(s.video), audio: s.audio ? safeName(s.audio) : null, voice: s.voice ? safeName(s.voice) : null, cam: s.cam ? safeName(s.cam) : null }))));

  ipcMain.handle('sources:list', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 400, height: 225 },
      fetchWindowIcons: true,
    });
    const displays = screen.getAllDisplays();
    return sources
      .filter((s) => !/KeyCast/.test(s.name))
      .map((s) => {
        const d = displays.find((x) => String(x.id) === String(s.display_id));
        return {
          id: s.id,
          name: s.name,
          kind: s.id.startsWith('screen') ? 'screen' : 'window',
          displayId: s.display_id || null,
          thumbnail: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
          icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
          size: d ? { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) } : null,
        };
      });
  });

  // 녹화 폴더가 있는 디스크의 남은 공간(바이트). 알 수 없으면 null.
  async function freeBytes() {
    try {
      await fsp.mkdir(MEDIA_ROOT, { recursive: true });
      const s = await fsp.statfs(MEDIA_ROOT);
      return Number(s.bavail) * Number(s.bsize);
    } catch { return null; }
  }
  ipcMain.handle('disk:free', () => freeBytes());

  // 녹화마다 남기는 진단 파일: 문제가 생겼을 때 무엇이 일어났는지 볼 수 있다. 화면·키 내용은 없다.
  ipcMain.handle('diag:save', async (_e, id, info) => {
    const diag = {
      app: app.getVersion(), platform: process.platform, arch: process.arch, os: require('os').release(),
      electron: process.versions.electron, captureBackend: capture.backend(), freeBytes: await freeBytes(),
      ...(info && typeof info === 'object' ? info : {}), capture: capture.journal(),
    };
    await fsp.writeFile(path.join(projectDir(id), 'diagnostics.json'), JSON.stringify(diag, null, 2)).catch((err) => console.error('diag', err));
    return true;
  });

  // "문제 보고": 앱·컴퓨터 정보와 최근 녹화의 진단을 글 파일 하나로 모아 폴더에서 보여 주고,
  // GitHub 이슈 작성 페이지를 연다. 아무것도 자동으로 보내지 않는다(사람이 파일을 붙여 보낸다).
  // 이슈 페이지 주소: 제목과 본문(사람이 쓰는 언어로, 편집 창이 넘겨준다)을 미리 채운다.
  const issueUrl = (title, body) => `${ISSUES_PAGE}?title=${encodeURIComponent(String(title || '').slice(0, 80))}&body=${encodeURIComponent(`${String(body || '').slice(0, 1500)}\n\n${app.getVersion()} / ${process.platform} ${process.arch}`)}`;
  ipcMain.handle('report:make', async (_e, texts) => {
    const lines = [
      'KeyCast Studio problem report',
      `made: ${new Date().toISOString()}`,
      `app: ${app.getVersion()}  ${PORTABLE ? 'portable' : 'installed'}`,
      `system: ${process.platform} ${require('os').release()} ${process.arch}`,
      `electron: ${process.versions.electron}  chrome: ${process.versions.chrome}`,
      `capture: ${capture.backend() || 'none'}  ffmpeg: ${capture.ffmpegPath() ? 'yes' : 'no'}  input hook: ${uIOhook ? 'yes' : 'no'}`,
      `free disk: ${Math.round(((await freeBytes()) || 0) / 1048576)} MB`,
      `gpu: ${JSON.stringify(app.getGPUFeatureStatus())}`,
      '',
    ];
    // 최근 녹화 5개의 진단(이름·화면·키 내용 없이 기술 정보만).
    let dirs = [];
    try { dirs = (await fsp.readdir(MEDIA_ROOT, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name); } catch { /* none */ }
    const found = [];
    for (const name of dirs) {
      const file = path.join(MEDIA_ROOT, name, 'diagnostics.json');
      const st = await fsp.stat(file).catch(() => null);
      if (st) found.push({ file, time: st.mtimeMs });
    }
    found.sort((a, b) => b.time - a.time);
    for (const [i, f] of found.slice(0, 5).entries()) {
      lines.push(`--- recording ${i + 1} ---`, await fsp.readFile(f.file, 'utf8').catch(() => '(unreadable)'), '');
    }
    if (!found.length) lines.push('(no recording diagnostics yet)');
    const dir = exportsDir();
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const out = path.join(process.env.KEYCAST_SAVE_DIR || dir, `KeyCast-report-${stamp}.txt`);
    await fsp.writeFile(out, lines.join('\r\n'), 'utf8');
    if (!SELFTEST) {
      shell.showItemInFolder(out);
      await shell.openExternal(issueUrl(texts?.title, String(texts?.body || '').replace('{file}', path.basename(out))));
    }
    return { file: out, recordings: Math.min(5, found.length) };
  });
  ipcMain.handle('feedback:open', (_e, texts) => shell.openExternal(issueUrl(texts?.title, texts?.body)));
  // 녹화 중 5초마다 남은 공간을 본다. 마무리(조각 합치기)에도 공간이 들어서 넉넉히 남기고 멈춘다.
  let diskWatch = null;
  let diskStop = 800 * 1024 * 1024;
  if (SELFTEST) ipcMain.handle('selftest:diskStop', (_e, bytes) => { diskStop = bytes; });
  function watchDisk(on) {
    clearInterval(diskWatch);
    diskWatch = null;
    if (!on) return;
    let told = false;
    diskWatch = setInterval(async () => {
      const free = await freeBytes();
      if (told || !recordingActive || free === null || free > diskStop) return;
      told = true;
      showToolbar();
      studio?.webContents.send('recorder:command', 'disk-low');
    }, 5000);
  }

  ipcMain.handle('capture:prepare', (_e, opts) => {
    pendingCapture = { sourceId: opts.sourceId, systemAudio: !!opts.systemAudio };
    return true;
  });

  ipcMain.handle('recording:begin', (_e, opts) => {
    recordingActive = true;
    watchDisk(true);
    const display = displayFor(opts.displayId);
    const isScreen = opts.kind === 'screen';
    stopKeysOnly();
    const hooked = startInput(display, isScreen);
    const shortcuts = registerShortcuts(opts.shortcuts);
    if (studio) studio.hide();
    openToolbar(display);
    liveKeys = { display, settings: opts.overlay, visible: !!opts.liveOverlay, accel: opts.shortcuts?.keys || 'Alt+Shift+K' };
    if (opts.liveOverlay) openOverlay(display, opts.overlay);
    drawTray();
    const b = display.bounds;
    const wa = display.workArea || b;
    // The part of the screen apps use (without the taskbar, menu bar or dock): clicks outside it do not zoom.
    const work = { x: (wa.x - b.x) / b.width, y: (wa.y - b.y) / b.height, w: wa.width / b.width, h: wa.height / b.height };
    return { hooked, shortcuts, display: { width: b.width, height: b.height, scaleFactor: display.scaleFactor, work } };
  });

  ipcMain.handle('recording:end', () => {
    recordingActive = false;
    watchDisk(false);
    // The recording failed to save: nothing more will come, so quit soon anyway.
    if (quitAfterRecording) setTimeout(() => app.quit(), 8000);
    const events = stopInput();
    unregisterShortcuts();
    liveKeys = { display: null, settings: null, visible: false, accel: 'Alt+Shift+K' };
    closeRecordingWindows();
    if (studio) {
      studio.show();
      studio.focus();
    }
    drawTray();
    return events;
  });

  ipcMain.on('toolbar:action', (_e, action) => {
    if (action === 'toggle-keys') { toggleLiveKeys(); return; }
    if (action === 'toggle-keyrec') { toggleKeyRecording(); return; }
    studio?.webContents.send('recorder:command', action);
  });

  // "Hide to tray": the bar goes away (it plays its own short exit first) and the tray shows that
  // the recording is running; a click on the tray icon, or its menu, brings the bar back.
  ipcMain.on('toolbar:hide', (e) => {
    if (!toolbar || toolbar.isDestroyed() || e.sender !== toolbar.webContents) return;
    toolbar.hide();
    showTrayTime(trayText().recording);
  });

  ipcMain.on('recorder:status', (_e, status) => {
    if (!toolbar || toolbar.isDestroyed()) return;
    toolbar.webContents.send('recorder:status', { ...status, keysPaused: input.keysPaused });
    if (!toolbar.isVisible()) {
      const sec = Math.floor((status.elapsedMs || 0) / 1000);
      showTrayTime(`${trayText().recording} ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
    }
  });

  ipcMain.handle('project:create', () => newProjectDir());

  // Open a video made elsewhere: it is copied into a new project so the original stays untouched.
  ipcMain.handle('project:import', async () => {
    const src = await pickFile('video');
    if (!src) return null;
    const id = await newProjectDir();
    const file = `screen${path.extname(src).toLowerCase()}`;
    await fsp.copyFile(src, path.join(MEDIA_ROOT, id, file));
    return { id, file, label: path.basename(src), events: await pointerFileEvents(src) };
  });

  /**
   * Pointer movements, clicks and pointer kinds saved next to a recording by another recorder
   * (Recordly writes <video>.cursor.json), turned into KeyCast events. Empty when there is none.
   */
  async function pointerFileEvents(video) {
    let json;
    try { json = JSON.parse(await fsp.readFile(`${video}.cursor.json`, 'utf8')); } catch { return []; }
    const samples = Array.isArray(json?.samples) ? json.samples : [];
    const events = [];
    let kind = null;
    for (const s of samples) {
      const t = Number(s.timeMs) / 1000;
      const x = Number(s.cx);
      const y = Number(s.cy);
      if (!Number.isFinite(t) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      const at = { t: Math.round(t * 1000) / 1000, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
      if (typeof s.cursorType === 'string' && s.cursorType !== kind) {
        kind = s.cursorType;
        events.push({ t: at.t, type: 'ct', cursor: kind });
      }
      if (s.interactionType === 'click') events.push({ ...at, type: 'md', button: 1 });
      else if (s.interactionType === 'mouseup') events.push({ ...at, type: 'mu', button: 1 });
      else events.push({ ...at, type: 'mm' });
    }
    return events;
  }

  // Copy a picture, sound or video chosen by the user into the project.
  ipcMain.handle('asset:import', async (_e, { projectId, kind, prefix }) => {
    const src = await pickFile(kind);
    if (!src) return null;
    const name = `${safeName(prefix || kind)}-${Date.now().toString(36)}${path.extname(src).toLowerCase()}`;
    await fsp.copyFile(src, path.join(projectDir(projectId), name));
    return { name, label: path.basename(src) };
  });

  // Extensions: data-only packs in <recordings>/_extensions/<folder>/extension.json.
  // The files are read here and checked again in the page (src/lib/extensions.js).
  const extDir = () => path.join(MEDIA_ROOT, '_extensions');
  ipcMain.handle('extensions:list', async () => {
    await fsp.mkdir(extDir(), { recursive: true });
    const out = [];
    for (const d of await fsp.readdir(extDir(), { withFileTypes: true })) {
      if (!d.isDirectory() || out.length >= 100) continue;
      const file = path.join(extDir(), d.name, 'extension.json');
      try {
        const stat = await fsp.stat(file);
        if (stat.size > 256 * 1024) { out.push({ folder: d.name, error: 'extension.json is larger than 256 KB' }); continue; }
        out.push({ folder: d.name, json: JSON.parse(await fsp.readFile(file, 'utf8')) });
      } catch (err) {
        out.push({ folder: d.name, error: err.code === 'ENOENT' ? 'no extension.json' : err.message });
      }
    }
    return out;
  });
  ipcMain.handle('extensions:open', async () => {
    await fsp.mkdir(extDir(), { recursive: true });
    return shell.openPath(extDir());
  });
  // Installs a pack (an official one, or one made in the extension maker) as
  // _extensions/<folder>/extension.json. The folder name is checked; only that file is written.
  ipcMain.handle('extensions:install', async (_e, folder, text) => {
    if (typeof folder !== 'string' || !/^[a-z0-9][a-z0-9-]{0,48}$/.test(folder)) throw new Error('bad extension folder name');
    if (typeof text !== 'string' || text.length > 256 * 1024) throw new Error('bad extension');
    JSON.parse(text);
    const dir = path.join(extDir(), folder);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'extension.json'), text);
    return true;
  });

  // Pictures dropped into the wallpapers folder show up as backgrounds.
  ipcMain.handle('wallpapers:list', async () => {
    const dir = path.join(MEDIA_ROOT, '_wallpapers');
    await fsp.mkdir(dir, { recursive: true });
    const names = await fsp.readdir(dir);
    return names.filter((n) => /\.(png|jpe?g|webp|bmp)$/i.test(n)).map((n) => `/_wallpapers/${n}`);
  });
  ipcMain.handle('wallpapers:open', async () => {
    const dir = path.join(MEDIA_ROOT, '_wallpapers');
    await fsp.mkdir(dir, { recursive: true });
    return shell.openPath(dir);
  });

  // Keys on screen without recording (like keyviz): for live demos, calls and other recorders.
  ipcMain.handle('keys:toggle', (_e, opts = {}) => {
    if (keysOnly) { stopKeysOnly(); return false; }
    if (input.running) return false;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    if (!startInput(display, true)) { input.running = false; return false; }
    keysOnly = true;
    openOverlay(display, opts.overlay, false);
    drawTray();
    if (opts.shortcut) {
      try { if (globalShortcut.register(opts.shortcut, stopKeysOnly)) keysOnlyAccel = opts.shortcut; } catch { /* taken */ }
    }
    return true;
  });
  ipcMain.handle('keys:state', () => keysOnly);

  ipcMain.handle('file:open', async (_e, { projectId, name, absolutePath }) => {
    const file = absolutePath ? granted(absolutePath) : path.join(projectDir(projectId), safeName(name));
    const stream = fs.createWriteStream(file);
    await new Promise((resolve, reject) => { stream.once('open', resolve); stream.once('error', reject); });
    const handle = writerSeq++;
    // An export (saved where the user chose) that is still open when the app closes is unfinished.
    const w = { stream, file, error: null, export: !!absolutePath };
    // A failed write (a full disk, a removed drive) must reach the page, not leave it waiting.
    stream.on('error', (err) => { w.error = err; });
    writers.set(handle, w);
    return handle;
  });

  ipcMain.handle('file:write', async (_e, handle, data) => {
    const w = writers.get(handle);
    if (!w) throw new Error('Writer closed');
    if (w.error || w.stream.destroyed) throw w.error || new Error('Writer closed');
    const buf = Buffer.from(data);
    if (!w.stream.write(buf)) {
      await new Promise((resolve, reject) => {
        const done = () => { w.stream.off('drain', done); w.stream.off('close', done); w.error ? reject(w.error) : resolve(); };
        w.stream.on('drain', done);
        w.stream.on('close', done);
      });
    }
    return buf.length;
  });

  ipcMain.handle('file:close', async (_e, handle, opts = {}) => {
    const w = writers.get(handle);
    if (!w) return null;
    writers.delete(handle);
    // 마지막 쓰기 오류는 end 콜백으로만 온다: 놓치면 잘린 파일을 저장됨으로 알린다
    if (!w.error) await new Promise((r) => w.stream.end((err) => { if (err) w.error = err; r(); }));
    if (w.error) throw w.error; // the file is incomplete: do not report it as saved
    if (opts.durationMs && /\.webm$/i.test(w.file)) {
      try { await patchWebmDuration(w.file, opts.durationMs); } catch (err) { console.warn('duration patch failed', err); }
    }
    return w.file;
  });

  ipcMain.handle('file:abort', async (_e, handle) => {
    const w = writers.get(handle);
    if (!w) return;
    writers.delete(handle);
    await new Promise((r) => w.stream.end(r));
    await fsp.rm(w.file, { force: true });
  });

  // Saves of one project run one after another: two at once shared the temporary file, and one
  // of them could fail or leave a broken project.json.
  const saving = new Map();
  const backedUp = new Map(); // 폴더 → 마지막으로 백업을 쓴 시각
  /** 임시 파일에 다 쓰고 디스크에 확실히 내린 뒤 바꿔 끼운다: 도중에 꺼져도 둘 중 하나는 온전하다. */
  async function writeAtomic(file, text) {
    const tmp = `${file}.tmp`;
    const fh = await fsp.open(tmp, 'w');
    try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(tmp, file);
  }
  ipcMain.handle('project:save', (_e, project) => {
    const dir = projectDir(project.id);
    const text = JSON.stringify(project);
    const run = (saving.get(dir) || Promise.resolve()).catch(() => {}).then(async () => {
      await fsp.mkdir(dir, { recursive: true });
      await writeAtomic(path.join(dir, 'project.json'), text);
      // 복구용 백업: 30초에 한 번, 방금 온전히 저장한 내용으로. project.json이 깨지면 이걸로 연다.
      if (Date.now() - (backedUp.get(dir) || 0) > 30000) {
        backedUp.set(dir, Date.now());
        await writeAtomic(path.join(dir, 'project.backup.json'), text).catch((err) => console.error('backup', err));
      }
      quitWhenSaved();
      return true;
    });
    saving.set(dir, run);
    run.finally(() => { if (saving.get(dir) === run) saving.delete(dir); }).catch(() => {});
    return run;
  });

  /** project.json을 읽는다. 없거나 깨졌으면 백업에서 읽고 restored를 표시한다. */
  async function readProject(dir) {
    try {
      return { project: JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8')), restored: false };
    } catch (err) {
      try {
        return { project: JSON.parse(await fsp.readFile(path.join(dir, 'project.backup.json'), 'utf8')), restored: true };
      } catch { throw err; }
    }
  }
  ipcMain.handle('project:load', async (_e, id) => {
    const { project, restored } = await readProject(projectDir(id));
    // The folder is the project: a copied folder keeps the old id inside, and saving or deleting
    // with that id would touch the original.
    return { ...project, id, ...(restored ? { restoredFromBackup: true } : {}) };
  });

  ipcMain.handle('project:list', async () => {
    let entries = [];
    try { entries = await fsp.readdir(MEDIA_ROOT, { withFileTypes: true }); } catch { return []; }
    const list = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      try {
        const dir = path.join(MEDIA_ROOT, ent.name);
        const { project: p } = await readProject(dir);
        // 지울 때 확인 창에 보여 줄 크기(폴더 바로 아래 파일들의 합).
        let bytes = 0;
        for (const f of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (f.isFile()) bytes += (await fsp.stat(path.join(dir, f.name)).catch(() => ({ size: 0 }))).size;
        }
        list.push({ id: ent.name, bytes, name: p.name, createdAt: p.createdAt, durationMs: p.durationMs, source: p.source?.name, keyCount: (p.events || []).filter((e) => e.type === 'kd' && !e.repeat).length, subtitles: (p.subtitles || []).length });
      } catch { /* not a project */ }
    }
    list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return list;
  });

  ipcMain.handle('project:delete', async (_e, id, opts) => {
    const dir = projectDir(id);
    // 사람이 지운 녹화는 휴지통으로: 실수로 지워도 되살릴 수 있다. 방금 연 영상이 Windows에서
    // 잠깐 잠겨 있을 수 있어 몇 번 다시 시도한다.
    if (opts?.toTrash) {
      let last;
      for (let i = 0; i < 8; i++) {
        try { await shell.trashItem(dir); return true; } catch (err) { last = err; await new Promise((r) => setTimeout(r, 200)); }
      }
      throw last;
    }
    // 앱이 스스로 치우는 빈 프로젝트·점검용 프로젝트는 바로 지운다.
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    return true;
  });

  ipcMain.handle('dialog:save', async (_e, { defaultName, filters }) => {
    // scripted runs (KEYCAST_SAVE_DIR) save without the window
    if (process.env.KEYCAST_SAVE_DIR) return grant(path.join(process.env.KEYCAST_SAVE_DIR, path.basename(String(defaultName))));
    const result = await dialog.showSaveDialog(studio, {
      defaultPath: path.join(exportsDir(), defaultName),
      filters,
    });
    return result.canceled ? null : grant(result.filePath);
  });

  // One-click export: no dialog, the next free name in the Videos folder (a test run's own folder
  // when KEYCAST_SAVE_DIR or KEYCAST_MEDIA_ROOT is set).
  ipcMain.handle('export:quickPath', async (_e, defaultName) => {
    const dir = process.env.KEYCAST_SAVE_DIR || (process.env.KEYCAST_MEDIA_ROOT && !PORTABLE ? path.join(MEDIA_ROOT, '_exports') : exportsDir());
    await fsp.mkdir(dir, { recursive: true });
    const safe = path.basename(String(defaultName || 'KeyCast.mp4'));
    const ext = path.extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    let file = path.join(dir, safe);
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stem} (${n})${ext}`);
    return grant(file);
  });

  // Export first, ask where afterwards: the video is made in a temporary file, then moved to the
  // place picked in the save window (copied when that is on another drive).
  ipcMain.handle('export:tempPath', async (_e, defaultName) => {
    const dir = exportTempDir();
    await fsp.mkdir(dir, { recursive: true });
    const ext = path.extname(path.basename(String(defaultName || 'KeyCast.mp4'))).replace(/[^.a-zA-Z0-9]/g, '') || '.mp4';
    return grant(path.join(dir, `export-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}${ext}`));
  });
  ipcMain.handle('export:place', async (_e, from, to) => {
    from = granted(from);
    to = granted(to);
    if (from === to) return to;
    // The save window has already asked whether to replace a file with the same name.
    // rename·copyFile이 같은 이름을 덮어쓴다: 미리 지우면 옮기다 실패할 때 원래 파일까지 잃는다.
    try {
      await fsp.rename(from, to);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      const part = `${to}.part`;
      try {
        await fsp.copyFile(from, part);
        await fsp.rename(part, to);
      } catch (e) {
        await fsp.rm(part, { force: true }).catch(() => {});
        throw e;
      }
      await fsp.rm(from, { force: true });
    }
    return to;
  });
  ipcMain.handle('export:discard', async (_e, file) => {
    const f = granted(file);
    if (inside(exportTempDir(), f)) await fsp.rm(f, { force: true });
    return true;
  });

  ipcMain.handle('file:writeText', async (_e, file, text) => {
    file = granted(file);
    await fsp.writeFile(file, text, 'utf8');
    return file;
  });

  ipcMain.handle('shell:reveal', (_e, file) => {
    shell.showItemInFolder(granted(file));
    return true;
  });

  ipcMain.handle('shell:openFolder', () => shell.openPath(MEDIA_ROOT));
  ipcMain.handle('shell:openOldRecordings', () => { const dir = oldRecordingsDir(); return dir ? shell.openPath(dir) : ''; });
  ipcMain.handle('window:compact', (_e, on) => setCompact(!!on));
  // New version notice: asks GitHub for the latest release (nothing about the user is sent) and
  // only tells; the person downloads it from the release page themself.
  ipcMain.handle('update:check', async () => {
    let latest = process.env.KEYCAST_FAKE_LATEST || '';
    if (!latest && (SELFTEST || process.env.KEYCAST_SMOKE)) return null;
    if (!latest) {
      try {
        const res = await net.fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'KeyCast-Studio' }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) return null;
        latest = String((await res.json()).tag_name || '');
      } catch { return null; }
    }
    latest = latest.replace(/^v/, '');
    return newerThan(latest, app.getVersion()) ? { version: latest } : null;
  });
  ipcMain.handle('update:open', () => shell.openExternal(RELEASES_PAGE));
  // The installed Windows app and the Linux AppImage update themselves: download, then swap.
  ipcMain.handle('update:download', async () => {
    if (!canUpdateInPlace()) throw new Error('This copy cannot update itself');
    const u = updater();
    const found = await u.checkForUpdates();
    await u.downloadUpdate();
    // The version actually downloaded (a newer one may have come out since the notice was shown).
    return found?.updateInfo?.version || true;
  });
  ipcMain.handle('update:install', () => {
    if (!canUpdateInPlace()) return false;
    // Quietly into the same folder, then start the new version.
    setImmediate(() => updater().quitAndInstall(true, true));
    return true;
  });
  ipcMain.on('tray:words', (_e, words) => {
    const keys = ['open', 'record', 'keysOn', 'keysOff', 'small', 'quit', 'recording', 'showBar', 'stop'];
    if (words && keys.every((k) => typeof words[k] === 'string' && words[k].length < 60)) { trayWords = Object.fromEntries(keys.map((k) => [k, words[k]])); drawTray(); }
  });
  // macOS: show the permission prompts, then open the matching page of System Settings.
  ipcMain.handle('access:ask', async () => {
    if (!MAC) return macAccess();
    const now = macAccess(true);
    if (now.screen !== 'granted') {
      try { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }); } catch { /* prompt only */ }
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    } else if (!now.accessibility) {
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    }
    return macAccess();
  });
  // The English user guide is the README on GitHub; the address is fixed here, not passed in.
  ipcMain.handle('shell:openHelp', () => shell.openExternal('https://github.com/dominkang90/keycast-studio#readme'));
}

// ---------------------------------------------------------------- updating in place
/**
 * The installed Windows app replaces itself (the installer leaves its uninstaller next to the exe),
 * and so does the Linux AppImage (latest-linux.yml in the release). The portable exe cannot replace
 * the file it runs from, macOS needs a signed app and a deb needs the administrator: those keep the
 * "get it" link.
 */
function canUpdateInPlace() {
  if (process.env.KEYCAST_FAKE_CURRENT) return true; // tests: an unpacked build acting as an older install
  if (process.platform === 'linux') return app.isPackaged && !!process.env.APPIMAGE;
  if (process.platform !== 'win32' || !app.isPackaged || PORTABLE || process.env.PORTABLE_EXECUTABLE_DIR) return false;
  return fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall KeyCast Studio.exe'));
}
let autoUpdaterRef = null;
function updater() {
  if (autoUpdaterRef) return autoUpdaterRef;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  // Windows: a downloaded installer runs quietly when the app quits, so the next start is the new version.
  autoUpdater.autoInstallOnAppQuit = process.platform === 'win32';
  if (process.env.KEYCAST_FAKE_CURRENT) {
    autoUpdater.currentVersion = new autoUpdater.currentVersion.constructor(process.env.KEYCAST_FAKE_CURRENT);
  }
  let last = -1;
  autoUpdater.on('download-progress', (p) => {
    const pct = Math.floor(p.percent || 0);
    if (pct !== last) { last = pct; studio?.webContents.send('update:progress', pct); }
  });
  autoUpdaterRef = autoUpdater;
  return autoUpdater;
}

// ---------------------------------------------------------------- new version notice
const RELEASES_API = 'https://api.github.com/repos/dominkang90/keycast-studio/releases/latest';
const RELEASES_PAGE = 'https://github.com/dominkang90/keycast-studio/releases/latest';
const ISSUES_PAGE = 'https://github.com/dominkang90/keycast-studio/issues/new';
/** True when version a (like 2.6.1) is later than b. */
function newerThan(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10));
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10));
  if (pa.slice(0, 3).some((x) => !Number.isFinite(x))) return false;
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// ---------------------------------------------------------------- self-test
// KEYCAST_SELFTEST=<folder> runs the scripted check in the renderer and writes its log there.
const SELFTEST = process.env.KEYCAST_SELFTEST || '';
// A self-test never opens a save window: what it saves goes into its own folder.
if (SELFTEST && !process.env.KEYCAST_SAVE_DIR) process.env.KEYCAST_SAVE_DIR = SELFTEST;

function setupSelfTest(win) {
  fs.mkdirSync(SELFTEST, { recursive: true });
  const log = [];
  const finish = (code) => {
    fs.writeFileSync(path.join(SELFTEST, 'selftest.log'), log.join('\n'));
    app.exit(code);
  };
  ipcMain.handle('selftest:shot', async (_e, name) => {
    const target = name === 'toolbar' && toolbar && !toolbar.isDestroyed() ? toolbar : win;
    const img = await target.webContents.capturePage();
    fs.writeFileSync(path.join(SELFTEST, `${safeName(name)}.png`), img.toPNG());
    return true;
  });
  ipcMain.handle('selftest:path', (_e, name) => grant(path.join(SELFTEST, safeName(name))));
  // 캡처 프로그램이 녹화 도중 죽는 경우를 흉내 낸다(점검 전용).
  ipcMain.handle('selftest:killCapture', () => capture.killForTest());
  win.webContents.on('console-message', (e, level, message) => {
    // Electron 35 and newer pass one event object; older ones passed the level and the text.
    if (typeof message !== 'string') { message = String(e.message); level = e.level; }
    log.push(`[${level}] ${message}`);
    if (message.startsWith('SELFTEST_DONE')) setTimeout(() => finish(message.includes('FAIL') ? 1 : 0), 300);
  });
  win.webContents.on('render-process-gone', (_e, d) => { log.push(`renderer gone: ${d.reason}`); finish(2); });
  win.webContents.once('did-finish-load', () => {
    // KEYCAST_DEMO=<file.json>: the demo video's script (input events, subtitles) is handed to the page.
    let arg = '';
    try { if (process.env.KEYCAST_DEMO) arg = fs.readFileSync(process.env.KEYCAST_DEMO, 'utf8'); } catch (err) { log.push(`demo script: ${err.message}`); }
    setTimeout(() => win.webContents.executeJavaScript(`window.__keycastSelfTest && window.__keycastSelfTest(${arg || ''})`).catch((err) => log.push(`exec failed ${err}`)), 2500);
  });
  setTimeout(() => { log.push('timeout'); finish(3); }, (Number(process.env.KEYCAST_SELFTEST_MINUTES) || 6) * 60 * 1000);
}

// ---------------------------------------------------------------- lifecycle
const single = app.requestSingleInstanceLock();
if (!single) {
  app.quit();
} else {
  app.on('second-instance', showStudio);
  // macOS: 창을 닫아(숨겨) 둔 뒤 Dock 아이콘을 누르면 다시 연다
  app.on('activate', () => showStudio(true));

  app.whenReady().then(async () => {
    // KEYCAST_MEDIA_ROOT points a test or demo run at its own folder instead of the user's recordings.
    const usual = path.join(app.getPath('videos'), 'KeyCast Studio');
    MEDIA_ROOT = PORTABLE ? PORTABLE.recordings : (process.env.KEYCAST_MEDIA_ROOT || usual);
    await fsp.mkdir(MEDIA_ROOT, { recursive: true });
    sweepExportTemp().catch(() => {});
    if (PORTABLE?.made) await fsp.cp(path.join(usual, '_extensions'), path.join(MEDIA_ROOT, '_extensions'), { recursive: true }).catch(() => {});
    // macOS needs the standard menus for Cmd+C, Cmd+V and Cmd+Q; elsewhere the window has none.
    Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
    registerProtocol();
    setupDisplayMedia();
    registerIpc();
    createStudio();
    createTray();
  });

  // Pages never leave the app: a file dropped on a window would otherwise replace the app with
  // that file, and a dropped web page would get the app's file and recording functions.
  app.on('web-contents-created', (_e, wc) => {
    wc.on('will-navigate', (e, url) => { if (!url.startsWith(UI_ORIGIN)) e.preventDefault(); });
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      else if (url.startsWith(`${UI_ORIGIN}/manual.html`)) {
        // The manual opens without the app's functions (no preload).
        const help = new BrowserWindow({ width: 980, height: 900, title: 'KeyCast Studio', icon: path.join(__dirname, '..', 'build', 'icon.png'), webPreferences: { sandbox: true } });
        help.setMenu(null);
        help.loadURL(url);
      }
      return { action: 'deny' };
    });
  });

  app.on('before-quit', (e) => {
    quitting = true;
    if (!recordingActive || !studio || studio.isDestroyed()) return;
    e.preventDefault();
    if (quitAfterRecording) return;
    quitAfterRecording = true;
    studio.webContents.send('recorder:command', 'stop');
    // never keep the app from quitting for good (app.exit skips will-quit, so clean up here)
    setTimeout(() => { capture.abort(); stopInput(); app.exit(0); }, 60000);
  });

  app.on('will-quit', () => {
    dropUnfinishedExports();
    globalShortcut.unregisterAll();
    capture.abort();
    stopInput();
  });

  app.on('window-all-closed', () => app.quit());
}

/**
 * KEYCAST_SMOKE=<file>: start, check that the home screen drew and what this system offers, write
 * the result as JSON to <file> and quit (exit 0 when the page works). Used by the macOS and Linux
 * builds on GitHub Actions, where nothing can be recorded.
 */
function smokeTest(win, file) {
  const finish = (report, code) => {
    try { fs.writeFileSync(file, JSON.stringify(report, null, 2)); } catch { /* print only */ }
    console.log(`SMOKE ${JSON.stringify(report)}`);
    app.exit(code);
  };
  const timer = setTimeout(() => finish({ ok: false, error: 'timed out' }, 3), 60000);
  win.webContents.once('render-process-gone', (_e, d) => { clearTimeout(timer); finish({ ok: false, error: `renderer ${d.reason}` }, 2); });
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      try {
        // The home screen waits for the list of screens, which takes a while on a slow machine:
        // look every half second, for up to 30 seconds.
        let page;
        for (let i = 0; i < 60; i += 1) {
          page = await win.webContents.executeJavaScript(`({
            home: !!document.querySelector('.topbar') && !!document.querySelector('.home'),
            lang: document.documentElement.lang,
            title: document.title,
            buttons: document.querySelectorAll('button').length,
          })`);
          if (page.home) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        // Written before each step, so a crash still shows how far it got.
        try { fs.writeFileSync(file, JSON.stringify({ ok: false, stage: 'page drawn', page }, null, 2)); } catch { /* ignore */ }
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).then((s) => s.length, (e) => `error: ${e.message}`);
        clearTimeout(timer);
        finish({
          ok: page.home, version: app.getVersion(), platform: process.platform, arch: process.arch, page,
          inputHook: !!uIOhook, ffmpeg: capture.ffmpegPath(), captureBackend: capture.backend(), screens: sources, access: macAccess(),
        }, page.home ? 0 : 1);
      } catch (err) {
        clearTimeout(timer);
        finish({ ok: false, error: err.message }, 1);
      }
    }, 1000);
  });
}
