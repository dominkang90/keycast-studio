// One interface over the desktop app (Electron) and a plain browser tab.
// In a browser the recorder still works, but keys are only seen while this tab has focus
// and recordings live in memory until exported.

import { T } from './i18n.js';

const api = typeof window !== 'undefined' ? window.keycast : undefined;

export const isDesktop = !!api;

class MemoryWriter {
  constructor(name, type) {
    this.name = name;
    this.type = type;
    this.parts = [];
  }
  async write(buf) { this.parts.push(buf); }
  async close() {
    const blob = new Blob(this.parts, { type: this.type });
    this.parts = [];
    return URL.createObjectURL(blob);
  }
  async abort() { this.parts = []; }
  /** Start the file again from nothing (used when one way of exporting gives up part way). */
  async reopen() { this.parts = []; }
}

class FileWriter {
  constructor(handle) { this.handle = handle; this.queue = Promise.resolve(); this.bytes = 0; }
  write(buf) {
    this.bytes += buf.byteLength;
    this.queue = this.queue.then(() => api.writeFile(this.handle, buf));
    return this.queue;
  }
  async close(opts) {
    await this.queue;
    return api.closeFile(this.handle, opts);
  }
  async abort() {
    await this.queue.catch(() => {});
    return api.abortFile(this.handle);
  }
  /** Start the file again from nothing (used when one way of exporting gives up part way). */
  async reopen() {
    this.handle = await api.openFile({ absolutePath: this.path });
    this.queue = Promise.resolve();
    this.bytes = 0;
  }
}

const memoryProjects = new Map();
const memoryFiles = new Map();
let browserKeyListener = null;
let browserEvents = [];

function browserKeyName(e) {
  const map = { Control: 'Ctrl', Meta: 'Win', Escape: 'Esc', ' ': 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Delete: 'Del', PageUp: 'PgUp', PageDown: 'PgDn', Insert: 'Ins', CapsLock: 'Caps Lock', HangulMode: '한/영', HanjaMode: '한자' };
  if (map[e.key]) return map[e.key];
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5);
  return e.key.length === 1 ? e.key.toUpperCase() : e.key;
}

function pickBrowserFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files[0] || null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** The key name the recorder uses for a key pressed inside this window. */
export function keyNameOf(e) { return browserKeyName(e); }

export const platform = {
  isDesktop,

  async info() {
    return isDesktop ? api.info() : { platform: 'browser', inputHook: false };
  },

  async listSources() {
    if (isDesktop) return api.listSources();
    return [{ id: 'browser', name: T('녹화할 화면은 시작할 때 고릅니다'), kind: 'screen', thumbnail: null }];
  },

  async getDisplayStream(source, { systemAudio }) {
    if (isDesktop) await api.prepareCapture({ sourceId: source.id, systemAudio });
    return navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 } },
      audio: !!systemAudio,
    });
  },

  async beginRecording(opts) {
    if (isDesktop) return api.beginRecording(opts);
    browserEvents = [];
    const mods = (e) => ({ ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey });
    const down = new Set();
    browserKeyListener = (e) => {
      const name = browserKeyName(e);
      if (e.type === 'keydown') {
        browserEvents.push({ t: Date.now(), type: 'kd', name, repeat: e.repeat || down.has(e.code), mods: mods(e), modifier: ['Ctrl', 'Alt', 'Shift', 'Win'].includes(name) });
        down.add(e.code);
      } else {
        down.delete(e.code);
        browserEvents.push({ t: Date.now(), type: 'ku', name });
      }
    };
    window.addEventListener('keydown', browserKeyListener, true);
    window.addEventListener('keyup', browserKeyListener, true);
    return { hooked: false };
  },

  async endRecording() {
    if (isDesktop) return api.endRecording();
    window.removeEventListener('keydown', browserKeyListener, true);
    window.removeEventListener('keyup', browserKeyListener, true);
    const out = browserEvents;
    browserEvents = [];
    return out;
  },

  sendStatus(status) { if (isDesktop) api.sendStatus(status); },
  onCommand(fn) { return isDesktop ? api.onCommand(fn) : () => {}; },

  async createProject() {
    if (isDesktop) return api.createProject();
    return `browser-${Date.now()}`;
  },

  async openWriter(projectId, name, type) {
    if (isDesktop) return new FileWriter(await api.openFile({ projectId, name }));
    const w = new MemoryWriter(name, type);
    const close = w.close.bind(w);
    w.close = async () => {
      const url = await close();
      memoryFiles.set(`${projectId}/${name}`, url);
      return url;
    };
    return w;
  },

  mediaUrl(projectId, name) {
    if (!name) return null;
    // A name that starts with "/" lives in the recordings folder itself (shared wallpapers).
    if (name.startsWith('/')) return isDesktop ? `app://local/media${name.split('/').map(encodeURIComponent).join('/')}` : null;
    if (isDesktop) return `app://local/media/${encodeURIComponent(projectId)}/${encodeURIComponent(name)}`;
    return memoryFiles.get(`${projectId}/${name}`) || null;
  },

  /** Let the user pick a picture, sound or video and keep a copy with the project. */
  async importAsset(projectId, kind, prefix) {
    if (isDesktop) return api.importAsset({ projectId, kind, prefix });
    const file = await pickBrowserFile(`${kind}/*`);
    if (!file) return null;
    const name = `${prefix || kind}-${Date.now().toString(36)}-${file.name}`;
    memoryFiles.set(`${projectId}/${name}`, URL.createObjectURL(file));
    return { name, label: file.name };
  },

  /** Open a video made elsewhere as a new project. Returns {id, file, label} or null. */
  async importProject() {
    if (isDesktop) return api.importProject();
    const file = await pickBrowserFile('video/*');
    if (!file) return null;
    const id = `browser-${Date.now()}`;
    const name = `screen-${file.name}`;
    memoryFiles.set(`${id}/${name}`, URL.createObjectURL(file));
    return { id, file: name, label: file.name };
  },

  captureStart(opts) { return api.captureStart(opts); },
  saveDiagnostics(id, info) { return isDesktop && api.saveDiagnostics ? api.saveDiagnostics(id, info) : null; },
  makeReport(texts) { return isDesktop ? api.makeReport(texts) : null; },
  openFeedback(texts) {
    if (isDesktop) return api.openFeedback(texts);
    window.open(`https://github.com/dominkang90/keycast-studio/issues/new?title=${encodeURIComponent(texts?.title || '')}&body=${encodeURIComponent(texts?.body || '')}`, '_blank', 'noopener');
    return null;
  },
  /** 녹화 폴더 디스크의 남은 바이트. 브라우저나 알 수 없을 때 null. */
  async diskFree() { return isDesktop && api.diskFree ? api.diskFree() : null; },
  captureStop() { return api.captureStop(); },
  captureAbort() { return isDesktop ? api.captureAbort() : null; },
  captureFinish(opts) { return api.captureFinish(opts); },

  async listWallpapers() { return isDesktop ? api.listWallpapers() : []; },
  async listExtensions() { return isDesktop ? api.listExtensions() : []; },
  askAccess() { return isDesktop && api.askAccess ? api.askAccess() : Promise.resolve(null); },
  openExtensions() { if (isDesktop) api.openExtensions(); },
  installExtension(folder, text) { return isDesktop ? api.installExtension(folder, text) : Promise.resolve(false); },
  openWallpapers() { if (isDesktop) api.openWallpapers(); },
  async toggleKeys(opts) { return isDesktop ? api.toggleKeys(opts) : false; },
  async keysState() { return isDesktop ? api.keysState() : false; },
  onKeysState(fn) { return isDesktop ? api.onKeysState(fn) : () => {}; },

  async saveProject(project) {
    if (isDesktop) return api.saveProject(project);
    memoryProjects.set(project.id, structuredClone(project));
    return true;
  },

  async loadProject(id) {
    if (isDesktop) return api.loadProject(id);
    return structuredClone(memoryProjects.get(id));
  },

  async listProjects() {
    if (isDesktop) return api.listProjects();
    return [...memoryProjects.values()].map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, durationMs: p.durationMs, source: p.source?.name, keyCount: p.events.filter((e) => e.type === 'kd' && !e.repeat).length, subtitles: p.subtitles.length })).reverse();
  },

  /** opts.toTrash: 휴지통으로 옮긴다(사람이 지울 때). 없으면 바로 지운다(앱이 치울 때). */
  async deleteProject(id, opts) {
    if (isDesktop) return api.deleteProject(id, opts);
    memoryProjects.delete(id);
    return true;
  },

  /**
   * A writer for an export. where: 'quick' saves to the Videos folder under the next free name,
   * 'later' writes a temporary file that `placeExport` moves once the person has picked a place,
   * 'ask' asks first. Returns null when cancelled. The browser version always downloads.
   */
  async exportWriter(defaultName, ext, type, where = 'ask') {
    if (isDesktop) {
      const filters = [{ name: ext.toUpperCase(), extensions: [ext] }];
      const file = where === 'quick' ? await api.quickExportPath(defaultName)
        : where === 'later' ? await api.exportTempPath(defaultName)
          : await api.saveDialog({ defaultName, filters });
      if (!file) return null;
      const writer = new FileWriter(await api.openFile({ absolutePath: file }));
      writer.path = file;
      return writer;
    }
    const w = new MemoryWriter(defaultName, type);
    const close = w.close.bind(w);
    w.close = async () => {
      const url = await close();
      const a = document.createElement('a');
      a.href = url;
      a.download = defaultName;
      a.click();
      return defaultName;
    };
    w.path = defaultName;
    return w;
  },

  /** Asks where the finished temporary export goes and moves it there; null when cancelled. */
  async placeExport(tempPath, defaultName, ext) {
    const file = await api.saveDialog({ defaultName, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (!file) return null;
    return api.placeExport(tempPath, file);
  },
  discardExport(tempPath) { return isDesktop && tempPath ? api.discardExport(tempPath).catch(() => false) : Promise.resolve(false); },

  async writerForPath(absolutePath) {
    const writer = new FileWriter(await api.openFile({ absolutePath }));
    writer.path = absolutePath;
    return writer;
  },

  async saveText(defaultName, text, ext) {
    if (isDesktop) {
      const file = await api.saveDialog({ defaultName, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
      if (!file) return null;
      return api.writeText(file, text);
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    a.download = defaultName;
    a.click();
    return defaultName;
  },

  reveal(file) { if (isDesktop && file) api.reveal(file); },
  openRecordingsFolder() { if (isDesktop) api.openRecordingsFolder(); },
  openOldRecordings() { if (isDesktop) api.openOldRecordings(); },
  /** Desktop: shrink the window to the small start window (true) or back to full size. */
  async setCompact(on) { return isDesktop && api.setCompact ? api.setCompact(on) : false; },
  async checkUpdate() { return isDesktop && api.checkUpdate ? api.checkUpdate() : null; },
  openUpdate() { if (isDesktop) api.openUpdate?.(); },
  downloadUpdate() { return api.downloadUpdate(); },
  installUpdate() { return api.installUpdate(); },
  onUpdateProgress(fn) { return isDesktop && api.onUpdateProgress ? api.onUpdateProgress(fn) : () => {}; },
  trayWords(words) { if (isDesktop) api.trayWords?.(words); },
  onTray(fn) { if (isDesktop) api.onTray?.(fn); },
  onSummon(fn) { if (isDesktop) api.onSummon?.(fn); },
};
