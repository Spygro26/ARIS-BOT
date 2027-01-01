import { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, nativeImage, screen, shell, dialog, session } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A desktop launch may have no terminal, or a terminal pipe may close after launch.
for (const stream of [process.stdout, process.stderr]) stream?.on('error', () => {});
const root = app.getAppPath();
const home = process.env.BOB_HOME || (app.isPackaged
  ? path.join(path.dirname(process.execPath), 'ARIS-data')
  : path.resolve(root, '../data'));
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(home, 'electron'), { recursive: true });
app.setPath('userData', path.join(home, 'electron'));
const prefsFile = path.join(home, 'settings.json');
const dictionaryFile = path.join(home, 'dictionary.json');
let prefs = { provider: 'gemini', muted: true, speak: false,
  talkShortcut: 'Control+Shift+Space', ...readPrefs() };
prefs.speak = false; // ARIS is text-only by request, even if an older settings file enabled speech.
function readPrefs() { try { return JSON.parse(fs.readFileSync(prefsFile, 'utf8')); } catch { return {}; } }
function save() { fs.writeFileSync(prefsFile, JSON.stringify(prefs, null, 2)); }
function readDictionary() {
  try {
    const words = JSON.parse(fs.readFileSync(dictionaryFile, 'utf8'));
    return Array.isArray(words) ? [...new Set(words.filter((word) => typeof word === 'string').map((word) => word.trim()).filter((word) => word && word.length <= 60))].slice(0, 100) : [];
  } catch { return []; }
}
function saveDictionary(words) {
  const clean = Array.isArray(words) ? [...new Set(words.filter((word) => typeof word === 'string').map((word) => word.trim()).filter((word) => word && word.length <= 60))].slice(0, 100) : [];
  fs.writeFileSync(dictionaryFile, JSON.stringify(clean, null, 2));
}
const port = process.env.BOB_PORT || '4848';
const url = 'http://127.0.0.1:' + port + '/';
const post = (route, data) => fetch(url + route, { method: 'POST', body: JSON.stringify(data) });
let win, tray, server, retry, quitting = false;
const icon = path.join(root, 'assets/icon/aris-orb.png');
function place() {
  if (!win || win.isDestroyed()) return;
  const b = screen.getPrimaryDisplay().bounds;
  win.setBounds({ x: Math.round(b.x + (b.width - 460) / 2), y: b.y, width: 460, height: 760 });
}
function js(code) { return win?.webContents.executeJavaScript(code).catch(() => {}); }
function apply() {
  win?.setIgnoreMouseEvents(true, { forward: true });
  js('(window.bobShell = ' + JSON.stringify({ muted: prefs.muted, speak: false, sessions: false, talkShortcut: prefs.talkShortcut }) + ', window.bob?.shell?.())');
}
async function talk(type = 'talkKey') {
  if (!win) return;
  // Prime the renderer's listening/expanded state while the native overlay is still hidden.
  // Showing first exposed a frame of the collapsed notch before the island animation ran.
  if (type === 'openChat') win.setIgnoreMouseEvents(false);
  await win.webContents.executeJavaScript('window.bob?.' + type + '?.()').catch(() => {});
  if (!win || win.isDestroyed()) return;
  win.showInactive();
  if (type === 'openChat') win.focus();
}
function sync() {
  post('model', { provider: prefs.provider }).catch(() => {});
  post('settings', { awake: prefs.awake }).catch(() => {});
}
function toggle(key) { prefs[key] = !prefs[key]; save(); apply(); }
function menu() {
  return Menu.buildFromTemplate([
    { label: 'Settings…', click: settings },
    { label: 'Windows microphone privacy settings…', click: () => shell.openExternal('ms-settings:privacy-microphone') },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: item => app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath, args: ['--hidden'] }) },
    { label: 'Open data folder', click: () => shell.openPath(home) },
    { label: 'Quit ARIS', role: 'quit' }
  ]);
}
let settingsWin;
function settings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({ width: 760, height: 640, minWidth: 680, minHeight: 560, title: 'ARIS Settings', icon,
    backgroundColor: '#18181c', webPreferences: { preload: path.join(root, 'electron/settings-preload.cjs'), contextIsolation: true } });
  settingsWin.on('closed', () => { settingsWin = null; registerAssistantShortcuts(); });
  settingsWin.loadFile(path.join(root, 'electron/settings.html'));
}
function registerAssistantShortcuts(next = prefs) {
  const oldTalk = prefs.talkShortcut || 'Control+Shift+Space';
  const talkKey = next.talkShortcut || oldTalk;
  globalShortcut.unregister(oldTalk);
  const talkOK = globalShortcut.register(talkKey, () => talk());
  if (talkOK) return true;
  globalShortcut.unregister(talkKey);
  globalShortcut.register(oldTalk, () => talk());
  return false;
}
ipcMain.on('aris-shortcut-capture', (_event, active) => {
  const talkKey = prefs.talkShortcut || 'Control+Shift+Space';
  if (active === true) globalShortcut.unregister(talkKey);
  else registerAssistantShortcuts();
});
function hasSavedKey(name) {
  try {
    const content = fs.readFileSync(path.join(home, '.env'), 'utf8');
    const value = new RegExp('^' + name + '=(.*)$', 'm').exec(content)?.[1]?.trim();
    return Boolean(value && value !== '""' && value !== "''");
  } catch { return false; }
}
ipcMain.handle('aris-settings-read', () => ({ provider: prefs.provider || 'gemini', speak: false,
  fastModel: prefs.fastModel || '', strongModel: prefs.strongModel || '',
  localUrl: prefs.localUrl || 'http://127.0.0.1:11434/v1/', talkShortcut: prefs.talkShortcut,
  dictionary: readDictionary(),
  hasKeys: { gemini: hasSavedKey('GEMINI_API_KEY'), anthropic: hasSavedKey('ANTHROPIC_API_KEY'), openai: hasSavedKey('OPENAI_API_KEY') } }));
ipcMain.handle('aris-history-read', () => {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'history.json'), 'utf8')); } catch { return []; }
});
ipcMain.handle('aris-settings-save', (_e, data) => {
  const next = { ...prefs };
  next.provider = ['gemini', 'anthropic', 'openai', 'local'].includes(data.provider) ? data.provider : 'gemini';
  next.speak = false;
  if (typeof data.fastModel === 'string') next.fastModel = data.fastModel.trim().slice(0, 100);
  if (typeof data.strongModel === 'string') next.strongModel = data.strongModel.trim().slice(0, 100);
  if (typeof data.localUrl === 'string') next.localUrl = data.localUrl.trim().slice(0, 300);
  if (typeof data.talkShortcut === 'string' && data.talkShortcut.trim()) next.talkShortcut = data.talkShortcut.trim();
  if (Array.isArray(data.dictionary)) saveDictionary(data.dictionary);
  if (!registerAssistantShortcuts(next)) return { ok: false, error: 'Those shortcuts are invalid or already in use.' };
  prefs = next;
  for (const [field, name] of [['geminiKey', 'GEMINI_API_KEY'], ['anthropicKey', 'ANTHROPIC_API_KEY'], ['openaiKey', 'OPENAI_API_KEY']]) {
    if (typeof data[field] !== 'string' || !data[field].trim()) continue;
    const file = path.join(home, '.env');
    let content = ''; try { content = fs.readFileSync(file, 'utf8'); } catch {}
    const line = name + '=' + JSON.stringify(data[field].trim());
    const re = new RegExp('^' + name + '=.*$', 'm');
    content = re.test(content) ? content.replace(re, () => line) : content + '\n' + line + '\n';
    fs.writeFileSync(file, content);
  }
  save(); sync(); apply(); return { ok: true };
});
ipcMain.on('hover', (_e, over) => win?.setIgnoreMouseEvents(!over, { forward: true }));
ipcMain.on('focus', () => { win?.setIgnoreMouseEvents(false); win?.focus(); });
ipcMain.on('hide-island', () => win?.hide());
ipcMain.on('stop-island', () => { post('stop', {}).catch(() => {}); win?.hide(); });
ipcMain.on('keys', (_e, on) => {
  for (const k of ['Return', 'Escape']) {
    if (on && !globalShortcut.isRegistered(k)) globalShortcut.register(k, () => win?.webContents.send('key', k));
    if (!on) globalShortcut.unregister(k);
  }
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, commandLine) => {
    // Opening the desktop shortcut while ARIS is already running should bring
    // the settings window forward instead of silently doing nothing.
    settings();
  });
  app.whenReady().then(async () => {
    // Microphone access is limited to ARIS's local surface and requested after the wake shortcut.
    const appOrigin = new URL(url).origin;
    const allowedAudio = (webContents, permission, details = {}) => {
      if (permission !== 'media' || webContents?.getURL?.().startsWith(appOrigin) !== true) return false;
      return Array.isArray(details.mediaTypes) && details.mediaTypes.includes('audio');
    };
    session.defaultSession.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) =>
      allowedAudio(webContents, permission, details));
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) =>
      callback(allowedAudio(webContents, permission, details)));
    // Reuse an orphaned ARIS service after the overlay process exits. Starting a
    // second listener on the same port used to crash the whole desktop app.
    let serviceReady = false;
    try {
      const response = await fetch(url + 'health', { signal: AbortSignal.timeout(700) });
      const health = response.ok ? await response.json() : null;
      serviceReady = health?.app === 'ARIS';
    } catch {}
    // Upgrade launches can find a still-running service from the previous build,
    // before /health existed. Its dictionary endpoint proves that port 4848 is ARIS.
    if (!serviceReady) {
      try {
        const response = await fetch(url + 'dictionary', { signal: AbortSignal.timeout(700) });
        const existing = response.ok ? await response.json() : null;
        serviceReady = Array.isArray(existing?.words);
      } catch {}
    }
    if (!serviceReady) {
      const log = fs.openSync(path.join(home, 'app.log'), 'a');
      server = spawn(process.execPath, [path.join(root, 'server/aris-index.ts')], {
        cwd: root, windowsHide: true, stdio: ['ignore', log, log],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BOB_HOME: home, BOB_PORT: port }
      });
      fs.closeSync(log);
      server.on('exit', code => {
        if (!quitting) { dialog.showErrorBox('ARIS', 'The background service stopped (code ' + code + '). See ' + path.join(home, 'app.log')); app.quit(); }
      });
    }
    win = new BrowserWindow({ width: 460, height: 760, frame: false, transparent: true,
      backgroundColor: '#00000000', hasShadow: false, resizable: false, movable: false,
      skipTaskbar: true, alwaysOnTop: true, show: false, icon,
      webPreferences: { preload: path.join(root, 'electron/preload.cjs') } });
    win.setAlwaysOnTop(true, 'screen-saver');
    place(); screen.on('display-metrics-changed', place); screen.on('display-added', place); screen.on('display-removed', place);
    win.webContents.on('context-menu', () => menu().popup({ window: win }));
    win.webContents.on('did-finish-load', () => { apply(); sync(); });
    async function load() {
      for (let i = 0; i < 90 && !quitting; i++) {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
          if (response.ok) { if (!win.isDestroyed()) await win.loadURL(url); return; }
        } catch {}
        await new Promise(resolve => { retry = setTimeout(resolve, 1000); });
      }
      if (!quitting) { dialog.showErrorBox('ARIS', 'The background service did not start. See ' + path.join(home, 'app.log')); app.quit(); }
    }
    // Keep the island hidden after launch. Only the configured global shortcut raises it.
    win.once('ready-to-show', () => win.hide());
    tray = new Tray(nativeImage.createFromPath(icon));
    tray.setToolTip('ARIS'); tray.on('click', () => tray.popUpContextMenu(menu()));
    tray.on('right-click', () => tray.popUpContextMenu(menu()));
    if (!registerAssistantShortcuts()) tray.setToolTip('ARIS — wake shortcut unavailable');
    globalShortcut.register('Escape', () => {
      if (win?.isVisible()) {
        post('stop', {}).catch(() => {});
        js('window.bob?.setHandsFree?.(false)');
        win.hide();
      }
    });
    // The explicit startup argument keeps login-started ARIS hidden. A manual
    // launch opens Settings, the visible control center, instead of hiding silently.
    if (!process.argv.includes('--hidden') || process.argv.includes('--settings')) settings();
    load();
  }).catch(error => {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    try { fs.appendFileSync(path.join(home, 'app.log'), `\n[aris] startup failed: ${message}\n`); } catch {}
    dialog.showErrorBox('ARIS startup failed', message);
    app.quit();
  });
}
app.on('will-quit', () => { quitting = true; clearTimeout(retry); globalShortcut.unregisterAll(); server?.kill(); });
app.on('window-all-closed', () => {});
