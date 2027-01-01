import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA } from './aris-env.ts';

const helper = path.resolve(import.meta.dirname, '../native/ArisHands.exe');
export type ScreenElement = { id: number; role: string; name: string; x: number; y: number; w: number; h: number };
export type Desktop = { left: number; top: number; width: number; height: number; elements: ScreenElement[]; image: Buffer; cursor: { x: number; y: number } };
export type Controls = { left: number; top: number; width: number; height: number; elements: ScreenElement[] };
export type DesktopWindow = { app: string; title: string; foreground?: boolean };

function call<T>(command: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(helper, [], { timeout: 5_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim() || error.message));
      try {
        const result = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '{}') as T & { error?: string };
        if (result.error) return reject(new Error(result.error));
        resolve(result);
      } catch { reject(new Error('Windows desktop helper returned an unreadable response.')); }
    }).stdin?.end(JSON.stringify(command) + '\n');
  });
}

export async function observe(signal?: AbortSignal): Promise<Desktop> {
  if (signal?.aborted) throw new Error('Task stopped.');
  const [controls, cursor] = await Promise.all([listControls(), cursorPosition()]);
  const dir = path.join(DATA, 'tmp'); await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `screen-${crypto.randomUUID()}.jpg`);
  try {
    await call({ op: 'capture', file });
    const image = await fs.readFile(file);
    return { ...controls, image, cursor };
  } finally { await fs.rm(file, { force: true }).catch(() => {}); }
}

export async function listControls(): Promise<Controls> {
  const [screen, listed] = await Promise.all([
    call<{ left: number; top: number; width: number; height: number }>({ op: 'info' }),
    call<{ elements?: ScreenElement[] }>({ op: 'elements', limit: 100 }),
  ]);
  return { left: screen.left ?? 0, top: screen.top ?? 0, width: screen.width, height: screen.height, elements: listed.elements ?? [] };
}
export async function listDesktopWindows(): Promise<DesktopWindow[]> {
  const result = await call<{ windows?: DesktopWindow[] }>({ op: 'windows' });
  return result.windows ?? [];
}
/** Ask Windows to close a window gracefully; never kill its process. */
export async function closeDesktopWindow(window: DesktopWindow) {
  const target = window.title?.trim() || window.app;
  if (!target) throw new Error('The app window could not be identified.');
  return call({ op: 'close_window', app: target });
}
export async function activateDesktopWindow(window: DesktopWindow) {
  return call<{ app: string; title: string; foreground: boolean }>({ op: 'activate', app: window.app, title: window.title });
}
export async function setDesktopWindowMode(window: DesktopWindow, mode: 'maximize' | 'fullscreen') {
  return call<{ app: string; title: string; mode: string; success: boolean; fullscreen?: boolean; maximized?: boolean }>({ op: 'window_mode', app: window.app, title: window.title, mode });
}
export async function cursorPosition() {
  return call<{ x: number; y: number }>({ op: 'cursor' });
}

export async function clickControl(element: ScreenElement) {
  return call({ op: 'click', at: [Math.round(element.x + element.w / 2), Math.round(element.y + element.h / 2)] });
}
/** Return the smallest actionable accessibility control under the current pointer. */
export function controlAt(elements: ScreenElement[], point: { x: number; y: number }) {
  return elements
    .filter((element) => /button|hyperlink|menuitem|checkbox|radiobutton|tabitem|listitem|combobox|edit/i.test(element.role)
      && point.x >= element.x && point.x <= element.x + element.w
      && point.y >= element.y && point.y <= element.y + element.h)
    .sort((a, b) => a.w * a.h - b.w * b.h)[0];
}
export async function typeFocused(text: string) { return call({ op: 'type', text: text.slice(0, 2000) }); }
export async function pressKey(text: string) { return call({ op: 'key', text }); }
export async function scrollCenter(direction: 'up' | 'down' | 'left' | 'right', amount = 3) {
  const { left = 0, top = 0, width, height } = await call<{ left?: number; top?: number; width: number; height: number }>({ op: 'info' });
  return call({ op: 'scroll', at: [left + Math.round(width / 2), top + Math.round(height / 2)], direction, amount: Math.max(1, Math.min(8, amount)) });
}

export type DesktopAction =
  | { type: 'move'; x: number; y: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; double?: boolean }
  | { type: 'drag'; x: number; y: number; toX: number; toY: number }
  | { type: 'type'; text: string }
  | { type: 'key'; text: string }
  | { type: 'scroll'; x: number; y: number; direction: 'up' | 'down' | 'left' | 'right'; amount?: number }
  | { type: 'wait'; ms?: number };

export async function act(action: DesktopAction, screen: Pick<Desktop, 'left' | 'top' | 'width' | 'height'>) {
  const scale = Math.min(1, 1024 / Math.max(screen.width, screen.height));
  const px = (x: number) => screen.left + Math.round(x / scale);
  const py = (y: number) => screen.top + Math.round(y / scale);
  switch (action.type) {
    case 'move':
      return call({ op: 'move', at: [px(action.x), py(action.y)] });
    case 'click':
      return call({ op: 'click', at: [px(action.x), py(action.y)], button: action.button ?? 'left', count: action.double ? 2 : 1 });
    case 'drag':
      return call({ op: 'drag', from: [px(action.x), py(action.y)], at: [px(action.toX), py(action.toY)] });
    case 'type': return call({ op: 'type', text: action.text.slice(0, 2000) });
    case 'key': return call({ op: 'key', text: action.text });
    case 'scroll':
      return call({ op: 'scroll', at: [px(action.x), py(action.y)], direction: action.direction, amount: Math.max(1, Math.min(8, action.amount ?? 3)) });
    case 'wait': await new Promise((resolve) => setTimeout(resolve, Math.max(250, Math.min(2000, action.ms ?? 600)))); return;
  }
}
