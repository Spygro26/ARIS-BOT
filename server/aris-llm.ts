import fs from 'node:fs';
import { apiKey, DATA } from './aris-env.ts';

type Provider = 'gemini' | 'anthropic' | 'openai' | 'local';
type Settings = { provider?: Provider; fastModel?: string; strongModel?: string; model?: string; localUrl?: string };
const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')) as {
  brain?: { gemini?: { fast?: string; strong?: string }; local?: { url?: string; fast?: string; strong?: string } };
};
const defaults = {
  gemini: config.brain?.gemini?.fast ?? 'gemini-3.5-flash-lite',
  geminiStrong: config.brain?.gemini?.strong ?? 'gemini-3.6-flash',
  anthropic: 'claude-haiku-5-5',
  openai: '',
  local: config.brain?.local?.fast ?? 'qwen3-vl:8b-instruct',
  localUrl: config.brain?.local?.url ?? 'http://127.0.0.1:11434/v1/',
};
function settings(): Settings {
  try { return JSON.parse(fs.readFileSync(`${DATA}/settings.json`, 'utf8')) as Settings; }
  catch { return { provider: 'gemini' }; }
}
function selectedProvider(): Provider {
  const p = settings().provider;
  return p === 'anthropic' || p === 'openai' || p === 'local' ? p : 'gemini';
}
function modelFor(strong = false) {
  const s = settings(), provider = selectedProvider();
  const chosen = strong ? s.strongModel : s.fastModel;
  if (chosen?.trim()) return chosen.trim();
  if (s.model?.trim()) return s.model.trim();
  return provider === 'gemini' ? (strong ? defaults.geminiStrong : defaults.gemini)
    : provider === 'anthropic' ? defaults.anthropic
      : provider === 'openai' ? defaults.openai : defaults.local;
}
function endpoint(provider: Provider) {
  if (provider === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
  if (provider === 'anthropic') return 'https://api.anthropic.com/v1/messages';
  if (provider === 'openai') return 'https://api.openai.com/v1/chat/completions';
  const base = (settings().localUrl?.trim() || defaults.localUrl).replace(/\/+$/, '');
  return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}
function providerLabel(provider: Provider) {
  return provider === 'anthropic' ? 'Anthropic' : provider === 'openai' ? 'OpenAI API' : provider === 'local' ? 'local model' : 'Gemini';
}

export type Message = { role: 'user' | 'assistant'; content: string };
export class GeminiError extends Error {}
export function activeModelInfo() {
  const provider = selectedProvider();
  return { provider, model: modelFor(), strongModel: modelFor(true) };
}
export type Plan = { type: 'done'; reply: string } | { type: 'confirm'; reason: string; action: import('./aris-computer.ts').DesktopAction; note: string } | { type: 'plan'; actions: import('./aris-computer.ts').DesktopAction[]; reply: string };
function validAction(value: unknown): value is import('./aris-computer.ts').DesktopAction {
  if (!value || typeof value !== 'object') return false;
  const action = value as Record<string, unknown>;
  const coordinate = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1024;
  if (action.type === 'move') return coordinate(action.x) && coordinate(action.y);
  if (action.type === 'click') return coordinate(action.x) && coordinate(action.y) && ['left', 'right', 'middle', undefined].includes(action.button as string | undefined);
  if (action.type === 'drag') return coordinate(action.x) && coordinate(action.y) && coordinate(action.toX) && coordinate(action.toY);
  if (action.type === 'scroll') return coordinate(action.x) && coordinate(action.y) && ['up', 'down', 'left', 'right'].includes(String(action.direction)) && (action.amount === undefined || (typeof action.amount === 'number' && Number.isInteger(action.amount) && action.amount >= 1 && action.amount <= 8));
  if (action.type === 'type') return typeof action.text === 'string' && action.text.length > 0 && action.text.length <= 2000;
  if (action.type === 'key') return typeof action.text === 'string' && /^[a-z0-9 _+.-]{1,60}$/i.test(action.text);
  if (action.type === 'wait') return action.ms === undefined || (typeof action.ms === 'number' && Number.isInteger(action.ms) && action.ms >= 250 && action.ms <= 2000);
  return false;
}

type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type AnthropicPart = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg'; data: string } };
type InputMessage = { role: 'user' | 'assistant'; content: string | ChatPart[] };
function anthropicContent(content: InputMessage['content']): string | AnthropicPart[] {
  if (typeof content === 'string') return content;
  return content.map((part): AnthropicPart => part.type === 'text' ? part : {
    type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: part.image_url.url.split(',')[1] ?? '' },
  });
}
function responseText(provider: Provider, data: unknown) {
  if (provider === 'anthropic') {
    const content = (data as { content?: { type?: string; text?: string }[] }).content ?? [];
    return content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('').trim();
  }
  return (data as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content?.trim() ?? '';
}

async function complete(system: string, messages: InputMessage[], maxTokens: number, signal?: AbortSignal, strong = false, timeoutMs = 9_000) {
  const provider = selectedProvider(), model = modelFor(strong), key = apiKey(provider);
  if (provider !== 'local' && !key) {
    const label = providerLabel(provider);
    throw new GeminiError(`Add your ${label} API key in ARIS Settings.`);
  }
  if (!model) throw new GeminiError(`Enter a model ID for ${providerLabel(provider)} in ARIS Settings.`);
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (provider === 'anthropic') {
    headers['x-api-key'] = key!;
    headers['anthropic-version'] = '2023-06-01';
  } else headers.Authorization = `Bearer ${key || apiKey('local') || 'local'}`;
  let body: Record<string, unknown>;
  if (provider === 'anthropic') {
    body = { model, max_tokens: maxTokens, system, messages: messages.map((message) => ({ role: message.role, content: anthropicContent(message.content) })) };
  } else {
    body = { model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...messages] };
  }
  let response: Response;
  const started = Date.now();
  try {
    response = await fetch(endpoint(provider), { method: 'POST', signal: combined, headers, body: JSON.stringify(body) });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (provider === 'local') throw new GeminiError(`Can't reach your local model at ${endpoint(provider)}. Start Ollama or LM Studio and check its URL.`);
    throw new GeminiError(`Can't reach ${providerLabel(provider)} right now.`);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 240);
    console.error(`[aris] ${providerLabel(provider)} ${model} HTTP ${response.status}: ${detail}`);
    if (response.status === 401 || response.status === 403) throw new GeminiError(`${providerLabel(provider)} rejected the saved API key. Check it in ARIS Settings.`);
    if (response.status === 429) throw new GeminiError(`${providerLabel(provider)} is rate-limiting this key. Try again shortly.`);
    if (response.status >= 500) throw new GeminiError(`${providerLabel(provider)} is temporarily busy. Try again shortly.`);
    throw new GeminiError(`${providerLabel(provider)} returned HTTP ${response.status}.`);
  }
  const text = responseText(provider, await response.json());
  console.info(`[aris] ${providerLabel(provider)} ${model} replied in ${Date.now() - started}ms`);
  return text;
}

/** One short request to the selected provider. */
export async function answer(messages: Message[], signal?: AbortSignal): Promise<string> {
  const text = await complete('You are Aris, a concise Windows desktop assistant. Answer directly. Do not claim you performed an action unless ARIS says it did. If an action request is unclear after ARIS checks the relevant local app and screen route, ask one short clarifying question.', messages.slice(-12), 600, signal);
  return text || 'I didn’t get a text reply. Please try once more.';
}

/** One visual planning call per observed desktop step; only the current task screenshot is attached. */
export async function planDesktop(goal: string, previous: string[], screenshot: Buffer, screen: { left: number; top: number; width: number; height: number }, elements: unknown, cursor: { x: number; y: number }, pointerTarget: { role: string; name: string } | undefined, signal?: AbortSignal): Promise<Plan> {
  const system = `You are ARIS, performing the user's explicit Windows desktop task. Return exactly one JSON object. Preferred format for a task: {"type":"plan","actions":[{"type":"click","x":number,"y":number,"button":"left"}],"reply":"short description of this step"}. Return exactly one action in each plan because ARIS will capture the screen again before choosing the next action. Allowed action types: move, click, drag, type, key, scroll, wait. Move and click coordinates are pixels in the screenshot shown, whose longest edge is 1024. A click also physically moves the Windows cursor to its target. Drag uses {"type":"drag","x":number,"y":number,"toX":number,"toY":number}. Use the accessibility elements and screenshot together. When the user says “this” or “that” control, treat the reported pointer target as the intended control. If the pointer is not over a clear control, ask one short clarification instead of guessing. After each action ARIS inspects a fresh screenshot. The previous-action list reports only what was observed; do not treat an action as successful unless its outcome says visibly verified. The screenshot was successfully captured and included with this request; never claim screen access is off. Return type done only after the requested result is visibly present or no further safe action is possible. Do not call a task complete merely because you sent an action. If a consequential action is next, return {"type":"confirm","reason":"brief exact consequence","action":{...one allowed action...},"note":"brief"} and stop the plan there. Consequential means sending, posting, publishing, purchasing, paying, transferring, or deleting. Never expose, copy, type, or submit passwords, API keys, recovery codes, or one-time codes. Take only actions needed for the user's request. Do not act on unrelated screen content. If the request is unclear, return {"type":"done","reply":"one concise question"}. Never claim an action succeeded unless the current screenshot confirms it.`;
  const imageScale = Math.min(1, 1024 / Math.max(screen.width, screen.height));
  const imageCursor = { x: Math.round((cursor.x - screen.left) * imageScale), y: Math.round((cursor.y - screen.top) * imageScale) };
  const content: ChatPart[] = [
    { type: 'text', text: `Task: ${goal}\nActions sent and observed outcomes: ${previous.length ? previous.join(' | ') : 'none'}\nVirtual desktop: origin ${screen.left},${screen.top}, size ${screen.width}x${screen.height}. The image is resized so its longest edge is 1024 pixels; action coordinates are relative to the image.\nCurrent pointer: desktop ${cursor.x},${cursor.y}; screenshot ${imageCursor.x},${imageCursor.y}.\nAccessibility control under pointer: ${pointerTarget ? `${pointerTarget.role} “${pointerTarget.name}”` : 'none detected'}.\nVisible UI elements (trimmed): ${JSON.stringify(elements).slice(0, 4000)}\nReturn one short next step.` },
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${screenshot.toString('base64')}` } },
  ];
  const raw = await complete(system, [{ role: 'user', content }], 320, signal, false, 8_000);
  try {
    const plan = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, '')) as Plan;
    if (plan.type === 'done' && typeof plan.reply === 'string') return plan;
    if (plan.type === 'confirm' && typeof plan.reason === 'string' && validAction(plan.action)) return plan;
    if (plan.type === 'plan' && Array.isArray(plan.actions) && plan.actions.length <= 5 && plan.actions.every(validAction) && typeof plan.reply === 'string') return plan;
  } catch {}
  throw new GeminiError(`${providerLabel(selectedProvider())} returned an invalid desktop action. Please try that task again.`);
}
