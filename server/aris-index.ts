import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createVite } from 'vite';
import type { BuddyEvent } from './events.ts';
import { activeModelInfo, answer, GeminiError, planDesktop, type Message } from './aris-llm.ts';
import { act, activateDesktopWindow, clickControl, closeDesktopWindow, controlAt, cursorPosition, listControls, listDesktopWindows, observe, pressKey, scrollCenter, setDesktopWindowMode, typeFocused, type DesktopAction, type ScreenElement } from './aris-computer.ts';
import { DATA } from './aris-env.ts';
import { transcribe, warmRecognizer, stopRecognizer, VoiceError } from './aris-voice.ts';

const PORT = Number(process.env.BOB_PORT ?? 4848);
const HOST = '127.0.0.1';
const historyFile = path.join(DATA, 'history.json');
const dictionaryFile = path.join(DATA, 'dictionary.json');
type Turn = { at: number; user: string; reply: string };
let history: Turn[] = [];
try { const data = JSON.parse(fs.readFileSync(historyFile, 'utf8')); if (Array.isArray(data)) history = data.slice(-100); } catch {}
function readDictionary(): string[] {
  try {
    const words = JSON.parse(fs.readFileSync(dictionaryFile, 'utf8'));
    return Array.isArray(words) ? words.filter((word): word is string => typeof word === 'string').map((word) => word.trim()).filter((word) => word && word.length <= 60).slice(0, 100) : [];
  } catch { return []; }
}
function addDictionaryWord(input: unknown) {
  if (typeof input !== 'string') return readDictionary();
  const word = input.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!word) return readDictionary();
  const words = readDictionary();
  if (!words.some((item) => item.toLocaleLowerCase() === word.toLocaleLowerCase())) words.push(word);
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(dictionaryFile, JSON.stringify(words.slice(-100), null, 2));
  return words.slice(-100);
}
let active: AbortController | undefined;
const clients = new Set<http.ServerResponse>();
const approvals = new Map<string, (approved: boolean) => void>();

const broadcast = (event: BuddyEvent) => {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of clients) client.write(data);
};
function remember(user: string, text: string) {
  history.push({ at: Date.now(), user, reply: text }); history = history.slice(-100);
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(historyFile, JSON.stringify(history, null, 2)); }
  catch (error) { console.error('[aris] history write failed:', error); }
}
function needsDesktop(text: string) {
  const action = '(?:move|position|click|tap|scroll|drag|type|enter|press|choose|select|fill|read|inspect|look at|check|switch tab|search|navigate|minimize|maximize|restore|close|quit|exit|send|email|message|submit|publish|delete|purchase|pay|transfer)';
  return new RegExp(`^(?:hey\\s+aris[,.:;!-]?\\s*)?(?:please\\s+)?${action}\\b`, 'i').test(text.trim())
    || /\b(?:can|could|would) you (?:please )?(?:move|position|click|tap|scroll|drag|type|enter|press|choose|select|fill|read|inspect|look at|check|switch tab|search|navigate|minimize|maximize|restore|close|quit|exit|send|email|message|submit|publish|delete|purchase|pay|transfer)\b/i.test(text)
    || /\bI want you to (?:please )?(?:move|position|click|tap|scroll|drag|type|enter|press|choose|select|fill|read|inspect|look at|check|switch tab|search|navigate|minimize|maximize|restore|close|quit|exit|send|email|message|submit|publish|delete|purchase|pay|transfer)\b/i.test(text)
    || /\b(?:open|launch|start)\b.{1,120}\b(?:search|click|type|send|message|fill|scroll|select|submit)\b/i.test(text)
    || /\bwhat(?:'s| is) (?:on|in) (?:my )?screen\b|\buse the screen\b|\binteract with\b|\bfull[ -]?screen\b|\bfullscreen\b/i.test(text);
}
async function confirmAction(reason: string, signal: AbortSignal) {
  const id = crypto.randomUUID();
  broadcast({ session: 'hands', state: 'needs_attention', confirm: id, bubble: `Allow this screen action? ${reason}`, project: 'ARIS screen action' });
  return new Promise<boolean>((resolve) => {
    const settle = (approved: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', cancel); approvals.delete(id); resolve(approved); };
    const cancel = () => settle(false);
    const timer = setTimeout(() => settle(false), 120_000);
    approvals.set(id, settle); signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}
const normalized = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const APP_ALIASES: Record<string, string> = {
  'anti gravity': 'antigravity', 'anti-gravity': 'antigravity', integrity: 'antigravity',
  cloud: 'claude', 'cloud code': 'claude', clod: 'claude', glod: 'claude', claud: 'claude', cloude: 'claude', 'claude code': 'claude',
};
function canonicalAppName(value: string) { return APP_ALIASES[value.toLowerCase().trim()] ?? value.trim().toLowerCase(); }
function matchControl(elements: ScreenElement[], label: string, editable = false) {
  const query = normalized(label).replace(/^(?:the|a|an) /, '').replace(/\b(?:button|link|text box|textbox|field|input)\b/g, '').trim();
  if (!query) return undefined;
  const candidates = elements.filter((item) => item.name && (!editable || /edit|combo|document/i.test(item.role)));
  const scored = candidates.map((item) => {
    const name = normalized(item.name);
    return { item, score: name === query ? 3 : name.includes(query) || query.includes(name) && name.length >= 3 ? 2 : 0 };
  }).filter((row) => row.score > 0).sort((a, b) => b.score - a.score);
  return scored.length && (scored.length === 1 || scored[0].score > scored[1].score) ? scored[0].item : undefined;
}
async function fastScreenCommand(text: string, signal: AbortSignal): Promise<string | undefined> {
  const clean = text.trim().replace(/^(?:hey\s+aris[,.:;!-]?\s*)?(?:please\s+)?/i, '').replace(/[.!?]+$/, '').trim();
  const search = /^(?:search(?: the web)? for|google)\s+(.+)$/i.exec(clean);
  if (search) { const query = new URLSearchParams({ q: search[1] }).toString(); await launch('explorer.exe', [`https://www.google.com/search?${query}`]); return `Searching for ${search[1]}.`; }
  const key = /^(?:press|hit)\s+(.+)$/i.exec(clean);
  if (key && /^(?:(?:ctrl|control|alt|shift)(?:\s*(?:\+|plus)\s*[a-z0-9]+)+|enter|return|escape|esc|tab|space|backspace|delete|up|down|left|right|home|end|page\s+(?:up|down)|f(?:[1-9]|1[0-2]))$/i.test(key[1].trim())) {
    await pressKey(key[1].trim().replace(/\s+plus\s+/gi, '+')); return `Pressed ${key[1].trim()}.`;
  }
  if (/^(?:minimize everything|minimize all (?:windows|apps)|minimize all open windows)$/i.test(clean)) {
    await pressKey('win+m'); return 'Minimized the open windows.';
  }
  if (/^(?:show desktop|go to desktop)$/i.test(clean)) {
    await pressKey('win+d'); return 'Showing the desktop.';
  }
  if (/^(?:restore all windows|restore minimized windows)$/i.test(clean)) {
    await pressKey('win+shift+m'); return 'Restored the minimized windows.';
  }
  const scroll = /^scroll\s+(up|down|left|right)(?:\s+(\d+))?$/i.exec(clean);
  if (scroll) { await scrollCenter(scroll[1].toLowerCase() as 'up' | 'down' | 'left' | 'right', Number(scroll[2] ?? 3)); return `Scrolled ${scroll[1].toLowerCase()}.`; }
  const click = /^(?:click|tap)(?:\s+on)?\s+(?:the\s+)?(.+)$/i.exec(clean);
  const move = /^(?:move|position)(?:\s+the)?\s+(?:mouse|cursor)\s+(?:to\s+)?(\d{1,4})\s*[, ]\s*(\d{1,4})$/i.exec(clean);
  const type = /^(?:type|enter|write)\s+(.+?)\s+into\s+(?:the\s+)?(.+)$/i.exec(clean);
  if (move) {
    const screen = await listControls();
    const scale = Math.min(1, 1024 / Math.max(screen.width, screen.height));
    const x = Number(move[1]), y = Number(move[2]);
    await act({ type: 'move', x, y }, screen);
    const at = await cursorPosition();
    return Math.abs(at.x - (screen.left + Math.round(x / scale))) <= 3 && Math.abs(at.y - (screen.top + Math.round(y / scale))) <= 3
      ? `Moved the cursor to ${x}, ${y}.` : 'I could not verify that the cursor moved.';
  }
  if (!click && !type) return undefined;
  if (signal.aborted) throw new Error('Task stopped.');
  const controls = await observe(signal);
  const target = click ? click[1].replace(/\bbutton\b$/i, '').trim() : type![2];
  const pointsAtCurrentControl = !!click && /^(?:this|that|here|there)(?:\s+(?:button|link|control))?$/i.test(target);
  const element = pointsAtCurrentControl
    ? controlAt(controls.elements, controls.cursor)
    : matchControl(controls.elements, target, !!type);
  if (pointsAtCurrentControl && !element) {
    return 'I could not identify a button at the cursor. Move the cursor onto the button and say “click this button” again.';
  }
  if (!element) return undefined;
  if (click && /\b(send|submit|publish|delete|remove|purchase|buy|pay|transfer|place order|approve|confirm payment)\b/i.test(element.name)) {
    if (!await confirmAction(`Click “${element.name.slice(0, 100)}” in the current app.`, signal)) return signal.aborted ? 'Task stopped.' : 'I stopped before that action; it was not approved.';
  }
  await clickControl(element);
  const pointer = await cursorPosition();
  const pointerArrived = Math.abs(pointer.x - Math.round(element.x + element.w / 2)) <= 3
    && Math.abs(pointer.y - Math.round(element.y + element.h / 2)) <= 3;
  if (type) {
    const value = type[1].trim().replace(/^['“](.*)['”]$/, '$1');
    await typeFocused(value);
    await delay(250);
    const after = await observe(signal);
    const visibleChange = !controls.image.equals(after.image)
      || JSON.stringify(controls.elements) !== JSON.stringify(after.elements);
    return visibleChange && pointerArrived ? `Typed into ${element.name}.`
      : `I sent the text to ${element.name}, but could not verify that it appeared in the field.`;
  }
  await delay(250);
  const after = await observe(signal);
  const visibleChange = !controls.image.equals(after.image)
    || JSON.stringify(controls.elements) !== JSON.stringify(after.elements);
  return visibleChange && pointerArrived ? `Clicked ${element.name}.`
    : pointerArrived ? `I clicked ${element.name}, but the screen did not confirm a change.`
      : `Windows did not move the pointer to ${element.name}, so I cannot confirm the click.`;
}
async function searchFromWindows(target: string, hints: string[], signal?: AbortSignal): Promise<string | undefined> {
  // Prefer the same visible Windows Search path a person uses. Direct launch
  // remains the fallback for Windows builds that do not expose Search via UIA.
  await pressKey('win+s');
  await delay(350);
  if (signal?.aborted) throw new Error('Task stopped.');
  const controls = await listControls().catch(() => undefined);
  const searchBox = controls?.elements
    .filter((element) => /edit|combo/i.test(element.role) && /search|type here/i.test(element.name))
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  if (searchBox) {
    await clickControl(searchBox); // physically moves the Windows pointer to Search
    await typeFocused(target);
  } else {
    // Win+S normally focuses the Search field. If UIA did not expose a named
    // field, use keyboard input only when Windows Search became foreground.
    const windows = await listDesktopWindows().catch(() => []);
    if (!windows.some((window) => window.foreground && /search|startmenuexperiencehost|shellexperiencehost/i.test(`${window.app} ${window.title}`))) return undefined;
    await typeFocused(target);
  }
  await delay(300);
  if (signal?.aborted) throw new Error('Task stopped.');
  await pressKey('enter');
  for (let attempt = 0; attempt < 6; attempt++) {
    await delay(180);
    if (signal?.aborted) throw new Error('Task stopped.');
    const after = await listDesktopWindows().catch(() => []);
    if (openedInWindows(hints, after, true)) {
      return `Opened ${target}.`;
    }
  }
  return undefined;
}
async function desktopTask(goal: string, signal: AbortSignal) {
  const trail: string[] = [];
  let lastUiChanged = false;
  for (let step = 0; step < 3; step++) {
    if (signal.aborted) throw new Error('Task stopped.');
    broadcast({ session: 'hands', state: 'working', work: { task: goal, step: step + 1, doing: step ? trail.at(-1) ?? 'Checking the screen' : 'Inspecting the visible screen' } });
    const started = Date.now();
    const desktop = await observe(signal);
    const pointedControl = controlAt(desktop.elements, desktop.cursor);
    const plan = await planDesktop(goal, trail, desktop.image, { left: desktop.left, top: desktop.top, width: desktop.width, height: desktop.height }, desktop.elements, desktop.cursor, pointedControl, signal);
    console.info(`[aris] visual plan took ${Date.now() - started}ms`);
    if (plan.type === 'done') {
      if (/screen access (?:is )?off|cannot (?:see|access) (?:the )?(?:screen|desktop)/i.test(plan.reply)) {
        return 'ARIS captured the desktop for this request, so screen access is available. I could not identify a safe next action from the current screen.';
      }
      const claimsAction = /\b(?:done|opened|launched|clicked|typed|entered|sent|submitted|published|deleted|purchased|paid|transferred|selected|switched|scrolled|pressed|saved|closed|restored|refreshed|searched|maximi[sz](?:e|ed)|minimi[sz](?:e|ed)|full[ -]?screen|fullscreen)\b/i.test(plan.reply);
      return claimsAction && !lastUiChanged
        ? 'I did not confirm any desktop change, so I cannot say that task was completed.'
        : plan.reply;
    }
    if (plan.type === 'confirm') {
      const approved = await confirmAction(plan.reason.slice(0, 280), signal);
      if (!approved) return signal.aborted ? 'Task stopped.' : 'I stopped before that action; it was not approved.';
      await act(plan.action, desktop);
      const after = await observe(signal);
      lastUiChanged = !desktop.image.equals(after.image)
        || JSON.stringify(desktop.elements) !== JSON.stringify(after.elements);
      trail.push(`${plan.action.type}: ${lastUiChanged ? 'screen visibly changed after approval' : 'no visible change; unverified'}`);
      if (!lastUiChanged) return 'I sent the approved action but could not verify a visible result, so I cannot mark it done.';
      continue;
    }
    if (!plan.actions.length) {
      const claimsAction = /\b(?:done|opened|launched|clicked|typed|entered|selected|switched|scrolled|pressed|saved|closed|restored|refreshed|searched|maximi[sz](?:e|ed)|minimi[sz](?:e|ed)|full[ -]?screen|fullscreen)\b/i.test(plan.reply);
      return claimsAction && !lastUiChanged
        ? 'I did not confirm any desktop change, so I cannot say that task was completed.'
        : plan.reply;
    }
    let stepChanged = false;
    let pointerChanged = false;
    const chosenAction = plan.actions[0]!;
    for (const action of [chosenAction]) {
      if (signal.aborted) throw new Error('Task stopped.');
      if (action.type === 'click') {
        const scale = Math.min(1, 1024 / Math.max(desktop.width, desktop.height));
        const x = desktop.left + action.x / scale, y = desktop.top + action.y / scale;
        const hit = desktop.elements.find((element) => x >= element.x && x <= element.x + element.w && y >= element.y && y <= element.y + element.h);
        const label = hit?.name?.trim() ?? '';
        if (/\b(send|submit|publish|delete|remove|purchase|buy|pay|transfer|place order|approve|confirm payment)\b/i.test(label)) {
          const approved = await confirmAction(`Click “${label.slice(0, 100)}” in the current app.`, signal);
          if (!approved) return signal.aborted ? 'Task stopped.' : 'I stopped before that action; it was not approved.';
        }
      }
      await act(action, desktop);
      if (action.type === 'move' || action.type === 'click' || action.type === 'drag') {
        const scale = Math.min(1, 1024 / Math.max(desktop.width, desktop.height));
        const expectedX = action.type === 'drag' ? action.toX : action.x;
        const expectedY = action.type === 'drag' ? action.toY : action.y;
        const at = await cursorPosition();
        pointerChanged ||= Math.abs(at.x - (desktop.left + Math.round(expectedX / scale))) <= 3
          && Math.abs(at.y - (desktop.top + Math.round(expectedY / scale))) <= 3;
      }
    }
    const after = await observe(signal);
    stepChanged = pointerChanged || !desktop.image.equals(after.image)
      || JSON.stringify(desktop.elements) !== JSON.stringify(after.elements);
    const uiChanged = !desktop.image.equals(after.image)
      || JSON.stringify(desktop.elements) !== JSON.stringify(after.elements);
    lastUiChanged = uiChanged;
    trail.push(`${chosenAction.type}: ${uiChanged ? 'visible screen or controls changed' : pointerChanged ? 'cursor moved; task result unverified' : 'no visible change; unverified'}`);
    if (!stepChanged && !plan.actions.slice(0, 1).some((action) => action.type !== 'wait')) {
      return 'I did not confirm any desktop change, so I cannot say that task was completed.';
    }
    if (!stepChanged && plan.actions[0]?.type === 'wait') {
      return 'I checked the screen, but it did not change after that action. I could not confirm the task.';
    }
  }
  return 'I stopped after three screen checks because I could not confirm the requested result. Tell me what is visible now and I can continue.';
}
function finish(text: string, failed = false) {
  if (failed) broadcast({ session: 'hands', state: 'failed', ended: true, bubble: text });
  broadcast({ session: 'bob', reply: { text } });
  broadcast({ session: 'bob', reply: { done: true } });
}
function body(req: http.IncomingMessage, max = 32_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size <= max) chunks.push(chunk); });
    req.on('end', () => size > max ? reject(new Error('Request too large')) : resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const json = (res: http.ServerResponse, value: unknown, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const launch = (file: string, args: string[]) => new Promise<void>((resolve, reject) => {
  const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', reject);
  child.once('spawn', () => { child.unref(); resolve(); });
});
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function openedInWindows(hints: string[], windows: Awaited<ReturnType<typeof listDesktopWindows>>, foregroundOnly = false) {
  const needles = hints.map(normalized).filter(Boolean);
  return windows.some((window) => {
    if (foregroundOnly && !window.foreground) return false;
    const haystack = normalized(`${window.app} ${window.title}`);
    return needles.some((needle) => haystack.includes(needle));
  });
}
function changedBrowserWindow(before: Awaited<ReturnType<typeof listDesktopWindows>>, after: Awaited<ReturnType<typeof listDesktopWindows>>) {
  const browsers = /(?:msedge|chrome|firefox|brave|opera)/i;
  return after.some((window) => browsers.test(window.app)
    && !before.some((old) => old.app === window.app && old.title === window.title));
}
async function launchAndVerify(file: string, args: string[], label: string, hints: string[], skipBeforeSnapshot = false) {
  let before: Awaited<ReturnType<typeof listDesktopWindows>> = [];
  if (!skipBeforeSnapshot) try { before = await listDesktopWindows(); } catch {}
  await launch(file, args);
  for (let attempt = 0; attempt < 10; attempt++) {
    await delay(180);
    try {
      const after = await listDesktopWindows();
      if (openedInWindows(hints, after, true) || (changedBrowserWindow(before, after) && after.some((window) => window.foreground && /(?:msedge|chrome|firefox|brave|opera)/i.test(window.app)))) return `Opened ${label}.`;
    }
    catch { break; }
  }
  return `Windows accepted the request, but ARIS couldn't confirm that ${label} came to the front. I won't mark it done.`;
}

const sites: Record<string, string> = {
  youtube: 'https://youtube.com', 'google search': 'https://google.com', gmail: 'https://mail.google.com',
  chatgpt: 'https://chatgpt.com', whatsapp: 'https://web.whatsapp.com', github: 'https://github.com',
};
function startMenuApps() {
  const roots = [
    process.env.APPDATA && path.join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs'),
    process.env.ProgramData && path.join(process.env.ProgramData, 'Microsoft/Windows/Start Menu/Programs'),
  ].filter((dir): dir is string => !!dir);
  const rows: { name: string; path: string }[] = [];
  const scan = (dir: string, depth: number) => {
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of entries) {
      const full = path.join(dir, item.name);
      if (item.isDirectory() && depth > 0) scan(full, depth - 1);
      else if (item.isFile() && item.name.toLowerCase().endsWith('.lnk')) rows.push({ name: path.basename(item.name, '.lnk').toLowerCase(), path: full });
    }
  };
  roots.forEach((dir) => scan(dir, 4)); return rows;
}
type AppFolderItem = { name: string; id: string };
let appFolderCache: AppFolderItem[] | undefined;
let appFolderPending: Promise<AppFolderItem[]> | undefined;
function appFolderApps(): Promise<AppFolderItem[]> {
  if (appFolderCache) return Promise.resolve(appFolderCache);
  if (appFolderPending) return appFolderPending;
  // Start-menu .lnk files omit some packaged Windows apps. AppsFolder exposes
  // their registered AUMIDs. Load this in the background, not in the first command.
  appFolderPending = new Promise((resolve) => {
    const script = "$ErrorActionPreference='Stop'; (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder').Items() | ForEach-Object { [pscustomobject]@{ name=$_.Name; id=$_.Path } } | ConvertTo-Json -Compress";
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    let output = '', settled = false;
    const finish = (items: AppFolderItem[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      appFolderCache = items;
      resolve(items);
    };
    const timer = setTimeout(() => { child.kill(); finish([]); }, 5_000);
    timer.unref();
    child.stdout?.on('data', (chunk: Buffer) => { output = (output + chunk.toString()).slice(-2 * 1024 * 1024); });
    child.once('error', () => finish([]));
    child.once('close', (code) => {
      try {
        const parsed = code === 0 && output.trim() ? JSON.parse(output.trim()) as AppFolderItem | AppFolderItem[] : [];
        finish((Array.isArray(parsed) ? parsed : [parsed])
          .filter((item) => typeof item?.name === 'string' && typeof item?.id === 'string'));
      } catch { finish([]); }
    });
  });
  return appFolderPending;
}
async function openTarget(input: string, signal?: AbortSignal) {
  const target = input.trim().replace(/[.!?]+$/, '').replace(/\s+app$/i, '').trim();
  const lower = target.toLowerCase();
  const url = sites[lower] ?? (/^https?:\/\//i.test(target) ? target : undefined);
  if (url) return launchAndVerify('explorer.exe', [url], target, [new URL(url).hostname, target]);
  const canonical = canonicalAppName(lower);
  // Launch unambiguous installed targets directly. Windows Search is slower
  // and can stall on UI Automation; keep it for names that need disambiguation.
  const builtin: Record<string, string> = { notepad: 'notepad.exe', calculator: 'calc.exe', paint: 'mspaint.exe' };
  if (builtin[lower]) return launchAndVerify(builtin[lower], [], target, [lower, lower === 'calculator' ? 'calc' : lower]);
  if (canonical === 'claude') {
    return launchAndVerify('explorer.exe', ['shell:AppsFolder\\AnthropicPBC.Claude_fnn82j28hfe8t!Claude'], 'Claude', ['claude'], true);
  }
  const apps = startMenuApps();
  const exact = apps.find((item) => item.name === lower);
  if (exact) return launchAndVerify('explorer.exe', [exact.path], target, [target]);
  const searched = await searchFromWindows(target, [canonical, target], signal);
  if (searched) return searched;
  try {
    const hints = [canonical, target].map(normalized).filter((hint) => hint.length >= 3);
    const running = (await listDesktopWindows()).find((window) => {
      const haystack = normalized(`${window.app} ${window.title}`);
      return hints.some((hint) => haystack.includes(hint));
    });
    if (running) {
      if (!running.foreground) await activateDesktopWindow(running);
      for (let attempt = 0; attempt < 8; attempt++) {
        const now = await listDesktopWindows();
        if (openedInWindows(hints, now, true)) return `Opened ${running.title || target}.`;
        await delay(150);
      }
      return `I found ${running.title || target}, but Windows did not bring it to the front.`;
    }
  } catch (error) { console.warn(`[aris] could not inspect existing app windows: ${error instanceof Error ? error.message : String(error)}`); }
  if (canonical === 'antigravity') {
    const exe = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs/antigravity/Antigravity.exe') : '';
    if (exe && fs.existsSync(exe)) return launchAndVerify(exe, [], 'Antigravity', ['antigravity']);
  }
  const app = apps.find((item) => item.name === canonical) ?? apps.find((item) =>
    item.name.startsWith(canonical)
    || (item.name.length >= 3 && canonical.startsWith(item.name))
    || (canonical.length >= 4 && item.name.includes(canonical)));
  if (app) {
    const label = path.basename(app.path, '.lnk');
    return launchAndVerify('explorer.exe', [app.path], label, [canonical, label]);
  }
  const packagedApps = await appFolderApps();
  const packaged = packagedApps.find((item) => item.name.toLowerCase() === canonical)
    ?? packagedApps.find((item) => item.name.toLowerCase().startsWith(canonical)
      || (canonical.length >= 4 && item.name.toLowerCase().includes(canonical)));
  if (!packaged) return undefined;
  const processHint = packaged.id.split('!')[0].split('.').at(-1) ?? packaged.id;
  return launchAndVerify('explorer.exe', [`shell:AppsFolder\\${packaged.id}`], packaged.name, [canonical, packaged.name, processHint]);
}
let lastOpenTarget = '';
function cleanOpenText(text: string) {
  return text.trim()
    .replace(/^(?:hey\s+)?aris\s*[,.:;!-]?\s*/i, '')
    .replace(/^(?:(?:can|could|would) you|i want you to|please)\s+(?:please\s+)?(?:just\s+)?/i, '')
    .replace(/[.!?]+$/, '').replace(/\s+for me$/i, '').trim();
}
function priorOpenTarget() {
  for (const turn of history.slice(-12).reverse()) {
    const prior = cleanOpenText(turn.user);
    const match = /^(?:open|launch|start)\s+(?:the\s+)?(.+)$/i.exec(prior);
    const target = match?.[1]?.trim();
    if (target && !/^(?:it|that|this|the app|that app|the program|the one)$/i.test(target)) return target;
  }
  return '';
}
type WindowMode = { mode: 'maximize' | 'fullscreen'; target?: string };
function parseWindowModeClause(clause: string): WindowMode | undefined {
  const clean = clause.trim().replace(/[.!?]+$/, '').trim();
  const mode = /full[ -]?screen|fullscreen/i.test(clean) ? 'fullscreen' : /maximi[sz](?:e|ed)/i.test(clean) ? 'maximize' : undefined;
  if (!mode) return undefined;
  if (/^(?:full[ -]?screen|fullscreen|maximi[sz](?:e|ed))$/i.test(clean)
    || /^(?:make|put|set)\s+(?:it|this|that|the\s+(?:app|window))\s+(?:full[ -]?screen|fullscreen|maximi[sz](?:e|ed))$/i.test(clean)) return { mode };
  if (/^maximi[sz](?:e|ed)\s+(?:it|this|that|the\s+(?:app|window)|the\s+current\s+(?:app|window))$/i.test(clean)) return { mode };
  const maximizeTarget = /^maximi[sz](?:e|ed)\s+(.+)$/i.exec(clean);
  if (maximizeTarget) return { mode: 'maximize', target: maximizeTarget[1].trim() };
  const named = /^(?:maximi[sz](?:e|ed)\s+|(?:make|put|set)\s+(?:the\s+)?)(.+?)\s+(?:full[ -]?screen|fullscreen|maximi[sz](?:e|ed))$/i.exec(clean);
  if (named && !/^(?:it|this|that|the app|the window|the current app|the current window)$/i.test(named[1].trim())) return { mode, target: named[1].trim() };
  if (/^(?:full[ -]?screen|fullscreen)\s+(?:the\s+)?(.+)$/i.test(clean)) return { mode, target: clean.replace(/^(?:full[ -]?screen|fullscreen)\s+(?:the\s+)?/i, '').trim() };
  return { mode };
}
function windowModeCommand(text: string): WindowMode | undefined {
  const clean = cleanOpenText(text);
  const combined = /^(?:open|launch|start)\s+(?:the\s+)?(.+?)\s+(?:and|then)\s+(.+)$/i.exec(clean);
  if (combined) {
    const followup = parseWindowModeClause(combined[2]);
    if (followup) return { ...followup, target: combined[1].trim() };
  }
  return parseWindowModeClause(clean);
}
async function applyWindowMode(mode: WindowMode['mode'], requested?: string) {
  const windows = await listDesktopWindows();
  let candidates = windows;
  if (requested && !/^(?:it|this|that|the app|the window|the current app|the current window)$/i.test(requested)) {
    const query = normalized(canonicalAppName(requested));
    candidates = windows.filter((window) => normalized(window.app).includes(query) || normalized(window.title).includes(query));
  }
  if (!candidates.length) return requested ? `I could not find an open window named “${requested}” to ${mode === 'fullscreen' ? 'make full screen' : 'maximize'}.` : 'I could not identify the active app window.';
  const foreground = candidates.filter((window) => window.foreground);
  const window = foreground.length === 1 ? foreground[0] : candidates.length === 1 ? candidates[0] : undefined;
  if (!window) return `I found more than one window for “${requested}”. Which one should I change?`;
  const result = await setDesktopWindowMode(window, mode);
  if (result.success) return mode === 'fullscreen' ? `Made ${window.title || window.app} full screen.` : `Maximized ${window.title || window.app}.`;
  if (mode === 'fullscreen' && result.maximized) return `I maximized ${window.title || window.app}, but it did not enter full-screen mode.`;
  return `I could not verify that ${window.title || window.app} entered ${mode === 'fullscreen' ? 'full-screen mode' : 'maximized mode'}.`;
}
const openCommand = (text: string) => {
  const clean = cleanOpenText(text);
  const match = /^(?:open|launch|start)\s+(?:the\s+)?(.+)$/i.exec(clean);
  if (match) {
    const requested = windowModeCommand(text)?.target ?? match[1].trim();
    if (/^(?:it|that|this|the app|that app|the program|the one)$/i.test(requested)) {
      const remembered = lastOpenTarget || priorOpenTarget();
      return remembered || '__clarify_open_target__';
    }
    lastOpenTarget = requested;
    return requested;
  }
  const lower = clean.toLowerCase();
  const quickApps = new Set(['claude', 'cloud', 'clod', 'glod', 'claud', 'cloude', 'claude code', 'cloud code', 'antigravity', 'anti gravity', 'anti-gravity', 'notepad', 'calculator', 'paint']);
  if (quickApps.has(lower) || startMenuApps().some((item) => item.name === lower)) {
    lastOpenTarget = clean;
    return clean;
  }
  return undefined;
};

function closeCommand(text: string): string | undefined {
  const clean = text.trim()
    .replace(/^(?:hey\s+)?aris\s*[,.:;!-]?\s*/i, '')
    .replace(/^(?:(?:can|could|would) you|i want you to|i want to|please)\s+(?:please\s+)?(?:just\s+)?/i, '')
    .replace(/[.!?]+$/, '').replace(/\s+for me$/i, '').replace(/\s+now$/i, '').trim();
  const match = /^(?:close|quit|exit)\s+(.+)$/i.exec(clean);
  if (!match) return undefined;
  let target = match[1].trim().replace(/^(?:the|my)\s+/i, '').trim();
  if (/^(?:tab|this tab|that tab|current tab)$/i.test(target)) return undefined;
  if (/^(?:all apps|all applications|everything)$/i.test(target)) return '__clarify_close_target__';
  if (/^(?:it|this|that|this app|that app|the app|app|application|the application|program|the program|this program|that program|window|this window|that window|the window|browser|any app|an app|current app|active app|current window|active window)$/i.test(target)) return '__foreground_close_target__';
  target = target.replace(/\s+(?:application|app|program|window|browser)$/i, '').trim();
  if (!target) return '__foreground_close_target__';
  return target;
}

function sameWindowCount(windows: Awaited<ReturnType<typeof listDesktopWindows>>, window: Awaited<ReturnType<typeof listDesktopWindows>>[number]) {
  return windows.filter((candidate) => candidate.app.toLowerCase() === window.app.toLowerCase() && candidate.title === window.title).length;
}
async function closeWindowAndVerify(window: Awaited<ReturnType<typeof listDesktopWindows>>[number]) {
  const before = await listDesktopWindows();
  const beforeCount = sameWindowCount(before, window);
  await closeDesktopWindow(window);
  for (let attempt = 0; attempt < 14; attempt++) {
    await delay(180);
    const after = await listDesktopWindows();
    if (sameWindowCount(after, window) < beforeCount) return true;
  }
  return false;
}
async function closeTarget(target: string) {
  const windows = await listDesktopWindows();
  if (target === '__foreground_close_target__') {
    const foreground = windows.filter((window) => window.foreground);
    if (foreground.length !== 1) return 'I could not identify one foreground app to close. Bring the app forward and try again, or say its name.';
    const window = foreground[0];
    if (await closeWindowAndVerify(window)) return `Closed ${window.title || window.app}.`;
    return `Windows kept ${window.title || window.app} open. A save or confirmation dialog may be waiting.`;
  }

  const query = normalized(target);
  const matches = windows.filter((window) => {
    const app = normalized(window.app), title = normalized(window.title);
    return app === query || title === query || app.includes(query) || title.includes(query);
  });
  if (!matches.length) return `I could not find an open app named “${target}”.`;
  const appNames = [...new Set(matches.map((window) => window.app.toLowerCase()))];
  let appName = appNames[0];
  if (appNames.length > 1) {
    const foreground = matches.filter((window) => window.foreground);
    if (foreground.length !== 1) return `I found more than one app matching “${target}”. Which one should I close?`;
    appName = foreground[0].app.toLowerCase();
  }
  let closed = 0;
  for (let attempt = 0; attempt < 24; attempt++) {
    const current = await listDesktopWindows();
    const remaining = current.filter((window) => window.app.toLowerCase() === appName);
    if (!remaining.length) return `Closed ${target}.`;
    if (!await closeWindowAndVerify(remaining[0])) {
      return `Windows kept ${remaining[0].title || target} open. A save or confirmation dialog may be waiting.`;
    }
    closed++;
  }
  const left = (await listDesktopWindows()).filter((window) => window.app.toLowerCase() === appName).length;
  return left ? `Closed ${closed} ${target} window(s); ${left} remain open.` : `Closed ${target}.`;
}

async function chat(req: http.IncomingMessage, res: http.ServerResponse) {
  let text = '';
  try { text = String(JSON.parse((await body(req, 16_384)).toString('utf8')).text ?? '').trim().slice(0, 4000); }
  catch { return res.writeHead(400).end(); }
  if (!text) return res.writeHead(400).end();
  if (active) return res.writeHead(409).end();
  res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
  broadcast({ session: 'bob', state: 'working', reply: { text: '' } });
  const controller = active = new AbortController();
  const started = Date.now();
  try {
    const closing = closeCommand(text);
    const target = closing ? undefined : openCommand(text);
    const windowMode = closing ? undefined : windowModeCommand(text);
    let result: string;
    if (closing === '__clarify_close_target__') result = 'Which app should I close?';
    else if (closing) result = await closeTarget(closing);
    else if (target === '__clarify_open_target__') result = 'Which app should I open?';
    else if (target) {
      const opened = await openTarget(target, controller.signal);
      result = !opened ? `I couldn't find “${target}” in the Windows Start menu or installed apps. Try the app's full name.`
        : windowMode ? await applyWindowMode(windowMode.mode, windowMode.target ?? target) : opened;
    }
    else if (windowMode) result = await applyWindowMode(windowMode.mode, windowMode.target);
    else if (needsDesktop(text)) result = await fastScreenCommand(text, controller.signal) ?? await desktopTask(text, controller.signal);
    else {
      const messages: Message[] = history.slice(-6).flatMap((turn) => [
        { role: 'user' as const, content: turn.user }, { role: 'assistant' as const, content: turn.reply },
      ]);
      result = await answer([...messages, { role: 'user', content: text }], controller.signal);
    }
    if (controller.signal.aborted) return;
    remember(text, result);
    console.info(`[aris] request finished in ${Date.now() - started}ms${target ? ' (direct app/site open)' : ''}`);
    finish(result);
  } catch (error) {
    if (!controller.signal.aborted) finish(error instanceof GeminiError ? error.message : error instanceof Error ? error.message : 'ARIS could not complete that request.', true);
  } finally { if (active === controller) active = undefined; }
}

function trusted(req: http.IncomingMessage) {
  const host = req.headers.host; const origin = req.headers.origin;
  const allowed = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
  return !!host && allowed.has(host) && (!origin || allowed.has(origin.replace(/^https?:\/\//, '')));
}
const server = http.createServer();
const vite = await createVite({ server: { middlewareMode: true, hmr: { server } }, appType: 'spa', logLevel: 'warn' });
const keepalive = setInterval(() => { for (const client of clients) client.write(': ping\n\n'); }, 15_000).unref();
server.on('request', async (req, res) => {
  if (!trusted(req)) return res.writeHead(403).end();
  const route = (req.url ?? '/').split('?')[0];
  try {
    if (req.method === 'GET' && route === '/health') return json(res, { app: 'ARIS', pid: process.pid });
    if (req.method === 'GET' && route === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 1000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (req.method === 'POST' && route === '/chat') return void chat(req, res);
    if (req.method === 'GET' && route === '/dictionary') return json(res, { words: readDictionary() });
    if (req.method === 'POST' && route === '/dictionary') {
      const data = JSON.parse((await body(req, 4096)).toString('utf8')) as { word?: unknown };
      return json(res, { words: addDictionaryWord(data.word) });
    }
    if (req.method === 'POST' && route === '/listen') {
      const audio = await body(req, 8 * 1024 * 1024);
      try { return json(res, { text: await transcribe(audio) }); }
      catch (error) { return json(res, { error: error instanceof VoiceError ? error.message : 'Local speech recognition failed.' }); }
    }
    if (req.method === 'POST' && route === '/stop') { active?.abort(); for (const resolve of approvals.values()) resolve(false); return res.writeHead(204).end(); }
    if (req.method === 'POST' && route === '/confirm') {
      const data = JSON.parse((await body(req, 4096)).toString('utf8')) as { id?: string; approved?: boolean };
      const resolve = data.id ? approvals.get(data.id) : undefined;
      if (!resolve) return res.writeHead(404).end();
      resolve(data.approved === true); return res.writeHead(204).end();
    }
    if (req.method === 'POST' && route === '/model') return json(res, activeModelInfo());
    if (req.method === 'POST' && route === '/settings') return json(res, {});
    if (req.method === 'POST' && ['/setup', '/confirm', '/dictate', '/focus', '/music', '/event', '/update', '/news', '/pomodoro'].includes(route)) return res.writeHead(410).end();
    return vite.middlewares(req, res, () => res.writeHead(404).end());
  } catch (error) {
    if (!res.headersSent) json(res, { error: error instanceof Error ? error.message : 'Request failed.' }, 400);
    else res.end();
  }
});
server.listen(PORT, HOST, () => console.info(`[aris] local microphone and Gemini service at http://${HOST}:${PORT}`));
void appFolderApps();
void warmRecognizer().catch((error) => console.warn(`[aris] warm speech worker unavailable: ${error instanceof Error ? error.message : String(error)}`));
process.on('SIGTERM', () => { stopRecognizer(); clearInterval(keepalive); for (const client of clients) client.end(); server.close(); void vite.close(); });
