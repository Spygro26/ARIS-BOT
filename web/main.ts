import * as THREE from 'three';
import { createStage, loadCharacter } from './scene';
import { BoneMap } from './boneMap';
import { Poser } from './pose';
import { ANIMS as PERSON, FACES, FACE_FN, blink } from './animations';
import { MASCOT_ANIMS } from './mascot';
import { AnimationController, MIN_SHOW, blendFace, blendPose } from './controller';
import { Face, PRESETS } from './face';
import type { BuddyEvent, State } from '../server/events';
import { Presence } from './presence';
import { fillBubble, scrollIfLong } from './bubble';
import { chime } from './sound';
import { Speaker, record } from './voice';

const params = new URLSearchParams(location.search);
if (params.has('lab')) document.body.classList.add('lab'); // before the stage sizes the canvas
const config: { model: string; anims?: 'person' | 'mascot'; frame?: { up?: number; distance?: number }; speak?: boolean; voice?: string; voiceClone?: string } = await (await fetch('/config.json')).json();
config.model = params.get('model') ?? config.model; // ?model=path/to.glb for A/B checks
// "anims" in config.json: "mascot" for a round plush body (web/mascot.ts), else a person's moves.
const ANIMS = config.anims === 'mascot' ? MASCOT_ANIMS : PERSON;
const { renderer, scene, camera, controls } = createStage(document.querySelector('canvas')!);
const { root } = await loadCharacter('/' + config.model);
scene.add(root);

const bones = new BoneMap(root);
console.log(`[bob] rig: ${bones.rig}, ${bones.bones.length} bones, fingers: ${bones.fingers}`);
console.log('[bob] bones:', bones.bones.map((b) => b.name).join(', '));
if (bones.missing.length) console.warn('[bob] missing logical bones:', bones.missing.join(', '));
const poser = new Poser(root, bones);
// Orbiting is for inspection only; in the buddy a stray drag would leave him turned away.
controls.enabled = params.has('rig') || params.has('face') || params.has('orbit') || params.has('lab');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

// Milestone 0 rig check: skeleton overlay + bone list.
if (params.has('rig')) {
  const helper = new THREE.SkeletonHelper(root);
  helper.renderOrder = 999; // draw over the ghosted mesh
  Object.assign(helper.material, { vertexColors: false, color: new THREE.Color(0xff2d75) });
  scene.add(helper);
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.Material | undefined;
    if (m) Object.assign(m, { transparent: true, opacity: 0.35, depthWrite: false });
  });
  const panel = document.getElementById('rig')!;
  panel.hidden = false;
  panel.textContent =
    `model: ${config.model}\nrig: ${bones.rig} (${bones.bones.length} bones, fingers: ${bones.fingers})\n\n` +
    bones.bones.map((b) => b.name).join('\n') +
    `\n\nmissing logical (${bones.missing.length}):\n${bones.missing.join(', ')}`;
}

const face = new Face(root);
console.log('[bob] face keys:', face.names.join(', ') || 'none');

// Face lab (?face): frozen pose, camera on the face, a slider per shape key plus presets.
const faceLab = params.has('face');
if (faceLab) {
  poser.apply({}); // rest pose (arms aimed only), so what you see matches model coordinates
  const head = bones.get('head')!.getWorldPosition(new THREE.Vector3());
  controls.target.set(0, head.y + 0.11, 0);
  camera.position.set(0, head.y + 0.11, 0.8);
  controls.update();
  const panel = document.getElementById('rig')!;
  panel.hidden = false;
  panel.style.whiteSpace = 'normal';
  const values: Record<string, number> = {};
  const sliders = new Map<string, HTMLInputElement>();
  const apply = () => face.set(values);
  panel.innerHTML = '';
  const presetRow = document.createElement('div');
  for (const [name, preset] of Object.entries(PRESETS)) {
    const b = Object.assign(document.createElement('button'), { textContent: name });
    b.onclick = () => {
      for (const k of face.names) { values[k] = preset[k] ?? 0; sliders.get(k)!.value = String(values[k]); }
      apply();
    };
    presetRow.append(b, ' ');
  }
  panel.append(presetRow);
  for (const k of face.names) {
    const row = document.createElement('label');
    row.style.display = 'block';
    const input = Object.assign(document.createElement('input'), { type: 'range', min: '0', max: '1', step: '0.05', value: '0' });
    input.oninput = () => { values[k] = +input.value; apply(); };
    sliders.set(k, input);
    row.append(input, ' ', k);
    panel.append(row);
  }
}

// The island (index.html): idle = his face in the left ear; live = a short status line in the right ear;
// tall = an expanded card for replies, chat, "needs your OK" and the session list. Never under the notch.
const island = document.getElementById('island')!;
const live = island.querySelector<HTMLElement>('.live')!;
const msgBox = document.getElementById('msg')!;
// His hands at work (server/hands.ts `work` events): what he's doing now, and Stop.
const workBox = document.getElementById('work')!;
let work: BuddyEvent['work'];
workBox.querySelector<HTMLButtonElement>('.stop')!.onclick = () => { fetch('/stop', { method: 'POST' }).catch(() => {}); };
function showWork(w: BuddyEvent['work']) {
  work = w;
  if (!w) return;
  workBox.querySelector('.title')!.textContent = `${w.step ? `Step ${w.step} · ` : ''}${w.task}`;
  workBox.querySelector('.text')!.textContent = w.doing;
}
// Return allows and Esc cancels while he asks; the shell holds those two keys only for that long.
let keysOn = false;
const holdKeys = (on: boolean) => { if (on !== keysOn) desktop?.keys((keysOn = on)); };
let islandHover = false;   // idle + pointer on the island: the hint under it (#hint)
island.addEventListener('pointerenter', () => { islandHover = true; });
island.addEventListener('pointerleave', () => { islandHover = false; });
const head = bones.get('head');
const inspect = params.has('rig') || params.has('face') || params.has('orbit') || params.has('lab');
if (inspect) document.body.classList.add('inspect');
// Menu bar height = how tall the notch is. ponytail: no API reports the notch, so a ≥32 px menu bar
// (notched MacBooks use 37–38) means a ~200 px notch; other screens get a floating pill instead.
const menuBar = navigator.userAgent.includes('Windows') ? 0 : (screen as Screen & { availTop?: number }).availTop ?? 0;
const BAR = Math.max(32, menuBar), NOTCH = menuBar >= 32 ? 200 : 0;
island.style.setProperty('--bar', `${BAR}px`);
island.style.setProperty('--notch', `${NOTCH}px`);
island.classList.toggle('floating', !NOTCH);
let liveUntil = 0, zzz = false, liveKey = '';   // liveKey: the lasting line on show ('' = a message)
// The right ear's widest: what the window (electron/main.mjs, 460 px) leaves beside the notch, or the left ear without one.
const EAR_MAX = Math.min(260, NOTCH ? (innerWidth - NOTCH) / 2 : innerWidth - BAR - 12);
// Room for the text: the ear less padding, badge and gap (42) and the mic dot with its margin (21) when it shows.
const micRoom = () => (island.querySelector<HTMLElement>('.micdot')!.hidden ? 0 : 21);
const textRoom = () => EAR_MAX - 42 - micRoom();
let roomWas = 0;
const sessionColor = (id = '') => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${(h * 137.5) % 360} 70% 55%)`;   // golden-angle steps: neighbouring ids get far-apart hues
};
function say(text: string, session?: string, sticky = false, state?: State, meta?: string, icon?: BuddyEvent['icon']) {
  zzz = state === 'sleep';
  fillBubble(live, text, sessionColor(session), state, meta, icon);
  scrollIfLong(live, (roomWas = textRoom()));
  liveKey = '';
  if (state) island.dataset.state = state;
  liveUntil = sticky ? Infinity : performance.now() + 4000;
}
// Waiting on you: the card stays open with the question and, when his hands can take the answer, Allow / Cancel.
let attn: { text: string; session?: string; confirm?: string; read?: boolean } | undefined;   // read: see layout()
/** Set while his hands ask Allow / Cancel: a spoken yes or no answers it (listenLoop). */
let voiceAnswer: ((approved: boolean) => void) | undefined;
const YES = /^\W*(yes|yeah|yep|yup|sure|ok(ay)?|allow( it)?|go ahead|do it|confirm|approved?)\b/i;
const NO = /^\W*(no|nope|nah|cancel|stop|don'?t|deny|never ?mind)\b/i;
function showAttn(ev: BuddyEvent) {
  attn = { text: ev.bubble ?? 'needs you', session: ev.session, confirm: ev.confirm };
  msgBox.querySelector('.title')!.textContent = ev.project ?? (ev.session === 'hands' ? 'On your Mac' : 'Claude Code');
  const text = msgBox.querySelector('.text')!;
  text.textContent = attn.text;
  msgBox.hidden = false;   // a hidden box ignores scrollTop, and would come back scrolled to where the last question ended
  text.scrollTop = 0;
  const actions = msgBox.querySelector('.actions')!;
  const button = (label: string, primary: boolean, click: () => void) =>
    Object.assign(document.createElement('button'), { textContent: label, className: primary ? 'primary' : '', onclick: click });
  // Permissions his hands need: a checklist that ticks itself as you allow each one (server/hands.ts setup()).
  const checks = msgBox.querySelector('.checks')!;
  checks.replaceChildren(...(ev.setup ? ([['accessibility', 'Accessibility: mouse and keyboard'], ['screen', 'Screen Recording: seeing the screen']] as const)
    .map(([key, label]) => Object.assign(document.createElement('div'), { className: ev.setup![key] ? 'ok' : '', textContent: label })) : []));
  if (ev.setup) {
    text.textContent = 'Screen access is disabled in ARIS. Use a direct command such as “open Chrome”.';
    actions.replaceChildren();
    checks.replaceChildren();
    msgBox.classList.remove('asking');
    return;
  }
  if (attn.confirm) {
    const id = attn.confirm, question = attn;
    const answer = (approved: boolean) => {
      if (approved && !question.read) return text.scrollBy({ top: text.clientHeight - 40 });
      voiceAnswer = undefined;
      actions.replaceChildren();
      msgBox.classList.remove('asking');
      holdKeys(false);
      onKey = undefined;
      fetch('/confirm', { method: 'POST', body: JSON.stringify({ id, approved }) }).catch(() => {});
    };
    actions.replaceChildren(button('Cancel', false, () => answer(false)), button('Allow', true, () => answer(true)));
    actions.querySelectorAll('button').forEach((b, i) => b.append(Object.assign(document.createElement('kbd'), { textContent: i ? '↩' : 'esc' })));
    const timer = msgBox.querySelector('.timer')!;
    timer.replaceChildren(document.createElement('i'));   // restart the 2-minute run-out
    msgBox.classList.add('asking');
    onKey = (k) => answer(k === 'Return');
    voiceAnswer = answer;   // hands-free: "yes" / "no" out loud works too
    holdKeys(true);
    return;
  } else if (ev.session === 'hands') actions.replaceChildren();   // answered on screen, by the hands' own prompt
  else actions.replaceChildren(button('Open', true, () => presence.open(ev.session)));
  msgBox.classList.remove('asking');
}
/** Width and height from what's showing; CSS springs between them. Runs every frame. */
function layout() {
  if (attn && !presence.isWaiting) attn = undefined;
  if (!attn?.confirm && keysOn) { holdKeys(false); onKey = undefined; voiceAnswer = undefined; }
  msgBox.hidden = !attn;
  workBox.hidden = !work || !!attn;
  if (attn?.confirm) {
    // Until the end of a long question has been on screen, Allow says "Read on" and scrolls instead of allowing.
    const t = msgBox.querySelector('.text')!, allow = msgBox.querySelector('.actions .primary')?.firstChild;
    attn.read ||= t.clientHeight > 0 && t.scrollTop + t.clientHeight >= t.scrollHeight - 4;
    const more = msgBox.classList.contains('asking') && !attn.read;
    msgBox.classList.toggle('more', more);
    if (allow && allow.textContent !== (more ? 'Read on' : 'Allow')) allow.textContent = more ? 'Read on' : 'Allow';
  } else msgBox.classList.remove('more');
  const tall = !!attn || !workBox.hidden || !chatBox.hidden;
  const message = performance.now() < liveUntil && !zzz;
  const lasting = message ? undefined : presence.status();
  if (lasting) {
    const key = `${lasting.icon}|${lasting.text}|${lasting.meta}`;
    if (key !== liveKey) {
      fillBubble(live, lasting.text, '', undefined, lasting.meta, lasting.icon);
      live.querySelector<HTMLElement>('.badge')!.style.setProperty('--tint', lasting.tint);
      scrollIfLong(live, (roomWas = textRoom()));
      liveKey = key;
    }
  } else if (liveKey && !message) { liveKey = ''; if (zzz) say('zzz', undefined, true, 'sleep'); }   // the song stopped while he dozes
  if (textRoom() !== roomWas) scrollIfLong(live, (roomWas = textRoom()));   // the mic dot came or went
  const showLive = !tall && (message || zzz || !!lasting);
  island.classList.toggle('tall', tall);
  island.classList.toggle('live', showLive);
  island.classList.toggle('idle', !tall && !showLive);
  island.classList.toggle('attn', !!attn);
  island.classList.toggle('working', !workBox.hidden);
  document.body.classList.toggle('hint-on', islandHover && !tall && !message);
  const panel = island.querySelector<HTMLElement>('.panel')!;
  // Right ear: the status line (badge 16 + gap 6 + text + padding 20); empty at rest.
  const tx = live.querySelector<HTMLElement>('.tx');
  const meta = live.querySelector<HTMLElement>('.meta');
  const right = showLive ? Math.min(EAR_MAX, 42 + micRoom() + (tx?.scrollWidth ?? 0) + (meta ? meta.scrollWidth + 8 : 0)) : 0;
  // With a notch the ears match, so it stays centred over the camera; without one the pill just hugs its content.
  const width = tall ? 420 : NOTCH ? NOTCH + 2 * Math.max(BAR, right) : BAR + Math.max(BAR / 2, right);
  island.style.setProperty('--w', `${width}px`);
  island.style.setProperty('--left', `${NOTCH ? (width - NOTCH) / 2 : BAR}px`);
  const h = tall ? BAR + panel.scrollHeight : BAR;
  island.style.setProperty('--h', `${h}px`);
  document.documentElement.style.setProperty('--below', `${h}px`);   // the session tiles sit under the island, whatever its height
}
const card = document.getElementById('tiles')!;
card.classList.toggle('floating', !NOTCH);

// His face in the island: the camera follows his head (eased, so nods and shakes still read).
const look = new THREE.Vector3(), _h = new THREE.Vector3();
function frameHead() {
  if (inspect || !head) return;
  head.getWorldPosition(_h).y += config.frame?.up ?? 0.09;   // "frame" in config.json: models whose head isn't person-sized
  look.lerp(_h, look.lengthSq() ? 0.15 : 1);
  camera.position.set(look.x, look.y + 0.01, look.z + (config.frame?.distance ?? 0.78));
  camera.lookAt(look);
}

// The lab: the big canvas fills the page, so the notch gets its own small view of his head. Same renderer (a second
// WebGL context couldn't share the lighting): drawn into a corner, copied out, then the full view paints over it.
const notchFace = params.has('lab') ? (() => {
  const view = island.querySelector('.face')!.appendChild(document.createElement('canvas'));
  view.className = 'notch-view';
  const g = view.getContext('2d')!;
  const cam = new THREE.PerspectiveCamera(30, 1, 0.05, 50), at = new THREE.Vector3(), full = new THREE.Vector2();
  // Drawn at the circle's largest (58 px, the open card) and scaled down by CSS: no new canvas while it springs.
  const css = 58, px = Math.round(css * renderer.getPixelRatio());
  view.width = view.height = px;
  let frame = 0;
  return () => {
    if (!head || frame++ % 2) return;   // every other frame: a second full render each frame doubled the lab's GPU work
    head.getWorldPosition(_h).y += config.frame?.up ?? 0.09;   // framed like the app's notch (frameHead)
    at.lerp(_h, at.lengthSq() ? 0.28 : 1);   // frameHead eases 0.15 a frame; this runs every other one
    cam.position.set(at.x, at.y + 0.01, at.z + (config.frame?.distance ?? 0.78));
    cam.lookAt(at);
    renderer.setViewport(0, 0, css, css); renderer.setScissor(0, 0, css, css); renderer.setScissorTest(true);
    renderer.render(scene, cam);
    const src = renderer.domElement;
    g.clearRect(0, 0, px, px);
    g.drawImage(src, 0, src.height - px, px, px, 0, 0, px, px);   // GL's corner (0, 0) is the canvas's bottom left
    renderer.setScissorTest(false);
    renderer.getSize(full); renderer.setViewport(0, 0, full.x, full.y);
  };
})() : undefined;

// Pulsing ring at his feet while he needs you.
const ring = new THREE.Mesh(
  new THREE.RingGeometry(0.42, 0.47, 64),
  new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0, depthWrite: false }),
);
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.004;
scene.add(ring);

// Animation time: runs at `speed` and can be paused (the lab uses both; the buddy never does).
const time = { now: 0, speed: 1, paused: false };
const clock = new THREE.Clock();
const anim = new AnimationController();
const play = (state: State) => anim.push(state, time.now);
let forced = params.get('state') as State | null; // ?state=typing loops one state for inspection
const hold = (state: State | null) => { forced = state; if (state) play(state); };
let listen = true;                                 // false: ignore live Claude Code events (lab)
let reducedOverride: boolean | null = null;        // lab toggle; null follows the system setting

// Clicking the question in the "needs you" card opens that terminal; clicking the bar opens the chat (below).
const presence = new Presence(msgBox.querySelector<HTMLElement>('.text')!, island, card, sessionColor,
  () => { if (!prefs.muted) chime('needs_attention'); }, () => !controls.enabled || params.has('lab'));   // the lab tests the tiles too

// Desktop: the window is click-through except over the island (electron/preload.cjs).
const desktop = (window as unknown as {
  bobDesktop?: { hover(over: boolean): void; focus(): void; hideIsland(): void; keys(on: boolean): void; onKey(cb: (k: string) => void): void };
}).bobDesktop;
let onKey: ((k: string) => void) | undefined;
desktop?.onKey((k) => onKey?.(k));
if (desktop) {
  let over = false;
  const check = (x: number, y: number) => {
    const inside = (r: DOMRect) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    // The tiles row is 440px wide even with one tile: only the tiles themselves catch the pointer.
    const now = inside(island.getBoundingClientRect())
      || (!card.hidden && !card.classList.contains('leaving') && [...card.children].some((t) => inside(t.getBoundingClientRect())));
    if (now !== over) desktop.hover((over = now));
  };
  addEventListener('pointermove', (e) => check(e.clientX, e.clientY));
  document.addEventListener('pointerleave', () => check(-1, -1));
}

// Debug overlay (D): last 10 events, current state, FPS.
const debug = document.getElementById('debug')!;
const recent: string[] = [];
let fps = 0;
addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.key === 'd' || e.key === 'D') debug.hidden = !debug.hidden;
});

// Chat (server/brain.ts): typed or hands-free voice. Transcripts and replies stay visible in the island.
// ⇧⌘Space switches hands-free listening on and off (below). The chat's mic button is one question at a time.
const chatBox = document.getElementById('chat')!;
const chatHeard = chatBox.querySelector<HTMLElement>('.heard')!;
const chatSteps = chatBox.querySelector<HTMLElement>('.steps')!;
const chatReply = chatBox.querySelector<HTMLElement>('.reply')!;
const chatInput = chatBox.querySelector('input')!;
const CHAT_LINGER = 30_000;
const speaker = new Speaker(config.voice, true);   // retained for compatibility; ARIS replies remain text-only
let chatTimer = 0, spokenTurn = false, conversing = false;
type Recording = ReturnType<typeof record> & { cancelled?: boolean };
let recording: Recording | undefined;
/** Voice first: the text box only shows when you chose to type (tray › Type to me). */
function openChat(typing = false) {
  clearTimeout(chatTimer);
  chatBox.hidden = false;
  if (typing) { chatBox.classList.add('typing'); chatInput.focus(); }
}
/** Closes the reply after `ms`; if you're typing, he's talking or listening then, it checks again shortly
 * instead of giving up (giving up left the island open for good). */
function lingerThenClose(ms: number) {
  clearTimeout(chatTimer);
  chatTimer = window.setTimeout(() => {
    if (chatInput.value || speaker.busy || recording) lingerThenClose(5_000);
    else closeChat();
  }, ms);
}
function closeChat() {
  chatBox.hidden = true;
  chatBox.classList.remove('typing');
  chatInput.blur();
  chatHeard.textContent = '';
  desktop?.hideIsland();
}
function cancelListening() {
  conversing = false;
  if (recording) { recording.cancelled = true; recording.stop(); }
}
/** Back to rest once the current state has had its minimum show; queued sooner, the controller drops it as stale. */
const rest = (from: State) => window.setTimeout(() => { if (!forced && anim.current === from) play('idle'); }, MIN_SHOW * 1000);
async function send(text: string, spoken = false) {
  spokenTurn = false;                  // ARIS is text-only by request
  chatHeard.textContent = `You: ${text}`;
  chatReply.textContent = '';
  openChat();
  const res = await fetch('/chat', { method: 'POST', body: JSON.stringify({ text }) }).catch(() => undefined);
  if (res?.status === 409) chatReply.textContent = 'Still thinking about the last one…';
  else if (!res?.ok) chatReply.textContent = "I can't reach my server.";
  return res?.status === 202;
}
async function talkByVoice() {
  presence.show();
  if (recording) return recording.stop();              // pressed again: that's all, send it now
  conversing = true;
  speaker.stop();                                      // talking over him interrupts him
  openChat();
  chatBox.classList.add('rec');
  chatInput.placeholder = 'Listening… (or type)';
  chatHeard.textContent = 'Listening…';
  if (!forced) play('listening');
  const rec: Recording = record((level) => chatBox.style.setProperty('--level', level.toFixed(2)));
  recording = rec;
  try {
    const wav = await rec.done;
    if (rec.cancelled) return rest('listening');
    if (!wav) { conversing = false; return rest('listening'); }   // you stayed quiet: conversation over
    chatInput.placeholder = 'Got it…';
    const heard: { text?: string; error?: string } = await (await fetch('/listen', { method: 'POST', body: wav })).json();
    if (heard.text) {
      const correctedWord = correctionWord(heard.text);
      if (correctedWord) {
        try {
          const saved = await fetch('/dictionary', { method: 'POST', body: JSON.stringify({ word: correctedWord }) });
          if (!saved.ok) throw new Error('Save failed');
          chatHeard.textContent = `You: ${heard.text}`;
          chatReply.textContent = `Saved “${correctedWord}” to your speech dictionary.`;
        } catch { chatReply.textContent = 'I heard the correction, but could not save the word. Add it in ARIS Settings.'; }
        conversing = false;
        return rest('listening');
      }
      return send(heard.text, true);
    }
    chatReply.textContent = heard.error ?? "I didn't catch that.";
    conversing = false;
    rest('listening');
  } catch (error) {
    chatReply.textContent = microphoneError(error);
    conversing = false;
    rest('listening');
  } finally {
    if (recording === rec) recording = undefined;
    chatBox.classList.remove('rec');
    chatBox.style.setProperty('--level', '0');
    chatInput.placeholder = 'Talk to me…';
  }
}

function microphoneError(error: unknown) {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access is blocked. Turn on Windows Settings → Privacy & security → Microphone, then restart ARIS.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No usable microphone was found. Connect or enable a microphone, then try again.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The microphone is busy in another app. Close that app and try again.';
  return `Microphone capture failed${error instanceof Error ? `: ${error.message}` : '.'}`;
}

// Hands-free: once on, he keeps listening. Each time you finish a sentence it goes to him, he answers,
// and he listens again; silence just starts a fresh listen. ⇧⌘Space, the orange dot or the tray turns it off.
const micDot = island.querySelector<HTMLButtonElement>('.micdot')!;
let handsFree = false, handsRec: Recording | undefined;
type Turn = { text: string; state: 'queued' | 'working' | 'done' | 'failed' };
const turns: Turn[] = [];
const queue: Turn[] = [];
let queueWorker = false;
let replyWaiter: (() => void) | undefined;

function renderTurns() {
  chatSteps.replaceChildren(...turns.slice(-8).map((turn) => {
    const row = document.createElement('div');
    row.className = `step ${turn.state}`;
    const marker = document.createElement('span');
    marker.className = 'step-mark';
    marker.textContent = turn.state === 'done' ? '✓' : turn.state === 'failed' ? '!' : turn.state === 'working' ? '•' : '○';
    const label = document.createElement('span');
    const status = turn.state === 'working' ? 'Working' : turn.state === 'queued' ? 'Queued' : turn.state === 'failed' ? 'Not completed' : 'Done';
    label.textContent = `${status} · ${turn.text}`;
    row.append(marker, label);
    return row;
  }));
  chatSteps.hidden = turns.length === 0;
  chatSteps.scrollTop = chatSteps.scrollHeight;
}

// Whisper's usual guesses at silence or room noise: not worth a turn.
const NOISE = /^\W*$|^\W*(\[.*\]|\(.*\)|thank you\.?|thanks for watching!?|you|hey|we|uh|um|hmm|bye\.?)\W*$/i;
function correctionWord(text: string) {
  const match = /^(?:no[, ]+)?(?:i meant|i mean|i said|the word is|the correct word is)\s+(.+?)[.!?]*$/i.exec(text.trim());
  if (!match) return undefined;
  let word = match[1].split(/\s*,?\s+(?:not|rather than|instead of)\s+/i)[0]
    .replace(/\s*,?\s*spelled(?: as)?\s+/i, ' ')
    .replace(/["“”']/g, '').replace(/[,.!?]+$/, '').replace(/\s+/g, ' ').trim();
  // ARIS can hear a spoken spelling as a second all-caps token, e.g. "Claude CLA-UDE"
  // or "Claude C L A U D E". Save the actual word, not the spelling used to clarify it.
  word = word.replace(/\s+(?:[A-Z]{2,}(?:-[A-Z]{1,})+|(?:[A-Z]\s+){2,}[A-Z])$/, '').trim();
  return word && word.length <= 60 && /[\p{L}\p{N}]/u.test(word) ? word : undefined;
}
let loopRun = 0;
type AudioWork = { queue: Blob[]; running: boolean; abort?: AbortController };
const audioWork = new Map<number, AudioWork>();

function queueAudio(wav: Blob, run: number) {
  let work = audioWork.get(run);
  if (!work) { work = { queue: [], running: false }; audioWork.set(run, work); }
  work.queue.push(wav);
  void processAudioQueue(run, work);
}

async function processAudioQueue(run: number, work: AudioWork) {
  if (work.running) return;
  work.running = true;
  try {
    while (handsFree && run === loopRun && work.queue.length) {
      const wav = work.queue.shift()!;
      const controller = new AbortController();
      work.abort = controller;
      chatHeard.textContent = 'Transcribing…';
      try {
        const response = await fetch('/listen', { method: 'POST', body: wav, signal: controller.signal });
        const heard = await response.json() as { text?: string; error?: string };
        if (!response.ok) throw new Error(heard.error ?? `Transcription failed (${response.status}).`);
        if (!handsFree || run !== loopRun) break;
        const text = heard.text?.trim();
        if (!text || NOISE.test(text)) continue;
        chatHeard.textContent = `You: ${text}`;
        if (CANCEL_SPEECH.test(text)) { await cancelTaskFromVoice(); continue; }
        const correctedWord = correctionWord(text);
        if (correctedWord) {
          try {
            const saved = await fetch('/dictionary', { method: 'POST', body: JSON.stringify({ word: correctedWord }) });
            if (!saved.ok) throw new Error('Save failed');
            chatReply.textContent = `Saved “${correctedWord}” to your speech dictionary.`;
          } catch { chatReply.textContent = 'I heard the correction, but could not save the word. Add it in ARIS Settings.'; }
          continue;
        }
        if (voiceAnswer && text.split(/\s+/).length <= 5 && (YES.test(text) || NO.test(text))) { voiceAnswer(YES.test(text)); continue; }
        openChat();
        const turn: Turn = { text, state: 'queued' };
        turns.push(turn);
        queue.push(turn);
        renderTurns();
        chatReply.textContent = queueWorker ? 'Captured. I’ll run this right after the current command.' : 'Captured. Starting now.';
        void processQueue();
      } catch (error) {
        if (!controller.signal.aborted && handsFree && run === loopRun)
          chatReply.textContent = error instanceof Error ? `${error.message} Still listening.` : 'Transcription failed. Still listening.';
      } finally { if (work.abort === controller) work.abort = undefined; }
    }
  } finally {
    work.running = false;
    if (run !== loopRun || !handsFree || !work.queue.length) audioWork.delete(run);
    else void processAudioQueue(run, work);
  }
}

async function listenLoop() {
  const run = ++loopRun;                                  // turning it off and on again must not leave two loops
  while (handsFree && run === loopRun) {
    openChat();
    chatHeard.textContent = 'Listening…';
    const rec: Recording = handsRec ?? record((l) => micDot.style.setProperty('--level', l.toFixed(2)));
    handsRec = rec;
    let wav: Blob | null;
    try { wav = await rec.done; }
    catch (error) { if (handsFree && run === loopRun) { chatReply.textContent = microphoneError(error); openChat(); setHandsFree(false); } return; }
    finally { micDot.style.setProperty('--level', '0'); if (handsRec === rec) handsRec = undefined; }
    if (!handsFree || rec.cancelled) break;
    if (wav) queueAudio(wav, run);
    // Start the next microphone segment before Whisper/Gemini finish the previous one.
    // This closes the multi-second deaf gap that dropped follow-up speech and interruptions.
    if (handsFree && run === loopRun) handsRec = record((l) => micDot.style.setProperty('--level', l.toFixed(2)));
  }
}

const CANCEL_SPEECH = /^(?:stop|cancel|interrupt|abort|never\s*mind)(?:\s+(?:that|it|this|the task|the current task|what you(?:'re| are) doing))?[.! ]*$/i;
async function cancelTaskFromVoice() {
  queue.length = 0;
  turns.forEach((turn) => { if (turn.state === 'queued') turn.state = 'failed'; });
  chatReply.textContent = 'Stopped. Still listening.';
  renderTurns();
  replyWaiter?.();
  await fetch('/stop', { method: 'POST' }).catch(() => undefined);
}

async function processQueue() {
  if (queueWorker) return;
  queueWorker = true;
  try {
    while (handsFree && queue.length) {
      const turn = queue.shift()!;
      turn.state = 'working';
      renderTurns();
      chatHeard.textContent = `Listening · working on: ${turn.text}`;
      chatReply.textContent = 'Working…';
      let resolveReply!: () => void;
      let timer = 0;
      const done = new Promise<void>((resolve) => { resolveReply = resolve; });
      replyWaiter = resolveReply;
      const accepted = await send(turn.text, true);
      if (!accepted) {
        turn.state = 'queued';
        queue.unshift(turn);
        renderTurns();
        replyWaiter = undefined;
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      timer = window.setTimeout(resolveReply, 120_000);
      await done;
      clearTimeout(timer);
      if (!handsFree) break;
      turn.state = /screen access is off|could(?:n't| not)|cannot|can't|unable to|not completed|not able to|i stopped before|i did not|i didn't|please (?:specify|clarify|tell me which)/i.test(chatReply.textContent)
        ? 'failed' : 'done';
      renderTurns();
      chatHeard.textContent = queue.length
        ? `Listening · ${queue.length} command${queue.length === 1 ? '' : 's'} queued`
        : 'Listening…';
      if (turn.state === 'done') window.setTimeout(() => {
        const index = turns.indexOf(turn);
        if (index >= 0) turns.splice(index, 1);
        renderTurns();
      }, 1_200);
    }
  } finally {
    queueWorker = false;
    replyWaiter = undefined;
    if (handsFree && queue.length) void processQueue();
  }
}
function setHandsFree(on: boolean) {
  handsFree = on;
  if (!on) {
    const endedRun = loopRun++;
    const work = audioWork.get(endedRun);
    if (work) { work.queue.length = 0; work.abort?.abort(); audioWork.delete(endedRun); }
    queue.length = 0;
    replyWaiter?.();
  }
  micDot.hidden = !on;
  document.body.classList.toggle('hands-free', on);   // the hint says how to stop
  if (on) { cancelListening(); listenLoop(); }
  else if (handsRec) { handsRec.cancelled = true; handsRec.stop(); }
  if (!on) desktop?.hideIsland();
  if (on) openChat();
}
// The voice overlay is deliberately not focused while it listens, so Escape must be handled globally.
// Stop the current recording/model task and collapse the island in one press.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || (!handsFree && !recording && !replying)) return;
  e.preventDefault();
  setHandsFree(false);
  cancelListening();
  speaker.stop();
  fetch('/stop', { method: 'POST' }).catch(() => {});
  clearTimeout(chatTimer);
  closeChat();
});
micDot.addEventListener('click', (e) => { e.stopPropagation(); setHandsFree(false); closeChat(); });
const talkKey = () => { presence.show(); setHandsFree(!handsFree); };
chatBox.querySelector('.mic')!.addEventListener('click', talkByVoice);
// Back to the notch: folds the reply away now (hands-free keeps listening; its orange dot stays).
chatBox.querySelector('.tuck')!.addEventListener('click', (e) => { e.stopPropagation(); cancelListening(); speaker.stop(); clearTimeout(chatTimer); closeChat(); });
chatBox.querySelector<HTMLButtonElement>('.stop-chat')!.addEventListener('click', (e) => {
  e.stopPropagation();
  setHandsFree(false);
  cancelListening();
  speaker.stop();
  fetch('/stop', { method: 'POST' }).catch(() => {});
  chatReply.textContent = 'Stopped.';
  chatHeard.textContent = '';
});
// Click the island to type to him. The desktop window has no Dock icon, so it asks the shell for focus first.
island.querySelector('.bar')!.addEventListener('click', () => {
  if (!controls.enabled) talkByVoice();                // click the island and talk
});
chatInput.addEventListener('input', () => {
  clearTimeout(chatTimer);
  if (recording) cancelListening();                    // started typing instead
  if (!forced && chatInput.value) play('listening');
});
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    speaker.stop();
    cancelListening();
    return closeChat();
  }
  if (e.key !== 'Enter' || !chatInput.value.trim()) return;
  conversing = false;
  send(chatInput.value);
  chatInput.value = '';
});
let replying = false;
function onReply(ev: BuddyEvent) {
  const { reply } = ev;
  if (ev.state && !forced) play(ev.state);
  if (!reply) return;
  if (reply.text === '' && !reply.done) { if (!chatReply.textContent) chatReply.textContent = 'Thinking…'; openChat(); replying = true; }
  if (reply.text) {
    chatReply.textContent += reply.text;
    chatReply.scrollTop = chatReply.scrollHeight;
    if (spokenTurn) speaker.feed(reply.text);
  }
  if (reply.done) {
    replying = false;
    replyWaiter?.();
    rest('working');
    if (spokenTurn) {
      speaker.flush();
      // Your turn again: listen as soon as he's finished saying it.
      speaker.drained().then(() => { if (conversing && !chatBox.hidden && !recording) talkByVoice(); });
    }
    lingerThenClose(CHAT_LINGER);
  }
}

function handle(ev: BuddyEvent) {
  const now = time.now;
  recent.unshift(`${new Date().toLocaleTimeString()}  ${ev.state ?? '-'}  ${ev.bubble ?? ''}`);
  recent.length = Math.min(recent.length, 10);
  if (ev.session === 'bob') {
    if (ev.work !== undefined) showWork(ev.work);
    return onReply(ev);   // his own chat, not a Claude Code session
  }
  if (ev.work !== undefined) showWork(ev.work);
  if (ev.work !== undefined && !ev.state && !ev.bubble) return;   // a progress line only
  const ambient = ev.session === 'ambient';      // server/ambient.ts: not a Claude Code session
  if (ev.card || ev.uncard) presence.setCard(ev);   // a meeting or the focus timer: a tile of its own
  // Tray › Show Claude Code sessions off: they never reach the island (no tiles, questions, chimes).
  if (!prefs.sessions && !ambient && ev.session !== 'hands') return;
  if (!ambient) presence.note(ev);
  // While a session waits on you, its "needs your OK" stays up; other sessions' chatter doesn't replace it.
  const waits = ev.state === 'needs_attention';
  if (waits) showAttn(ev);
  // Claude Code sessions stay quiet in the island unless they need you; hover shows them (presence.ts).
  const quiet = !ambient && ev.session !== 'hands' && !waits;
  if (ev.bubble && !quiet && (waits || !presence.isWaiting)) say(ev.bubble, ev.session, false, ev.state, ev.meta, ev.icon);
  if (ev.state && !forced && (waits || !presence.isWaiting)) play(ev.state);   // keep waving until answered
  if (ev.state && !prefs.muted) chime(ev.state);
}
new EventSource('/stream').onmessage = (m) => { if (listen) handle(JSON.parse(m.data)); };
// Desktop shell (electron/main.mjs) sets window.bobShell from the tray and calls shell().
type ShellPrefs = { muted: boolean; speak: boolean; sessions: boolean; talkShortcut?: string };
const prefs: ShellPrefs = { muted: true, speak: false, sessions: false, talkShortcut: 'Control+Shift+Space' };
const keyName = (key: string) => ({ Control: 'Ctrl', Meta: 'Win', Super: 'Win', Command: 'Win', Return: 'Enter', Escape: 'Esc' } as Record<string, string>)[key] ?? key;
function setHintKeys(selector: string, shortcut?: string) {
  const group = document.querySelector<HTMLElement>(selector);
  if (!group || !shortcut) return;
  const keys = shortcut.split('+').map(keyName);
  const old = [...group.querySelectorAll<HTMLElement>('kbd')];
  keys.forEach((key, i) => {
    const el = old[i] ?? Object.assign(document.createElement('kbd'), {});
    el.textContent = key; el.hidden = false;
    if (!old[i]) group.insertBefore(el, group.querySelector('kbd:last-of-type')?.nextSibling ?? group.firstChild);
    old[i] = el;
  });
  old.slice(keys.length).forEach((el) => { el.hidden = true; });
}
function shell() {
  const next = (window as unknown as { bobShell?: ShellPrefs }).bobShell;
  if (!next) return;
  Object.assign(prefs, next);
  setHintKeys('#hint .talk', prefs.talkShortcut);
  setHintKeys('#hint .stop', prefs.talkShortcut);
  island.querySelector<HTMLButtonElement>('.micdot')!.title = `Listening hands-free · click or ${prefs.talkShortcut} to stop`;
  chatBox.querySelector<HTMLButtonElement>('.mic')!.title = `Talk (${prefs.talkShortcut})`;
  presence.sessionsOn = prefs.sessions;
  // Spoken replies on: get his voice loading now (~8 s), so the first answer isn't in the fallback voice.
  prefs.speak = false;
}

const api = {
  root, bones, poser, say, play, hold, handle, presence, anim, time, prefs, shell, scene, camera, controls, face, openChat: () => { desktop?.focus(); openChat(true); }, talkByVoice, talkKey, setHandsFree,
  get handsFree() { return handsFree; },
  render: () => renderer.render(scene, camera),
  get forced() { return forced; },
  setListen: (on: boolean) => { listen = on; },
  setReduced: (on: boolean | null) => { reducedOverride = on; },
};
export type ARIS = typeof api;
Object.assign(window, { bob: api }); // console debugging
shell();

let lastFrame = 0, frames = 0, fpsSince = 0;
renderer.setAnimationLoop(() => {
  const real = clock.getElapsedTime();
  // 60 fps cap (ProMotion screens would give 120); calm idle needs only 30. Hidden windows get no frames.
  const calm = (anim.current === 'idle' || anim.current === 'sleep') && anim.fade(time.now) === 1;
  if (real - lastFrame < 1 / (calm ? 30 : 60) - 0.002) return;
  if (!time.paused) time.now += Math.min(real - lastFrame, 0.5) * time.speed; // cap: no jump after being hidden
  lastFrame = real;
  const now = time.now, ctx = { reduced: reducedOverride ?? reduced.matches };
  if (forced) play(forced);
  anim.update(now);
  frames++;
  if (real - fpsSince >= 1) {
    fps = Math.round(frames / (real - fpsSince)); frames = 0; fpsSince = real;
    if (!debug.hidden) debug.textContent = `state: ${anim.current}   fps: ${fps}\n\n${recent.join('\n')}`;
  }
  presence.update();
  if (presence.isWaiting && !forced) play('needs_attention');   // no idle timeout while you're needed
  // Dozing: "zzz" stays up once his eyes close; gone as soon as he wakes (unless a new message replaced it).
  if (anim.current === 'sleep' && now - anim.since > 3.5 && !zzz) say('zzz', undefined, true, 'sleep');
  if (anim.current !== 'sleep' && zzz) { zzz = false; liveUntil = 0; }
  if (!zzz && performance.now() > liveUntil) island.dataset.state = anim.current;
  if (!faceLab) {
    const w = anim.fade(now), { current, prev } = anim;
    const t = now - anim.since, tp = now - anim.prevSince;
    poser.apply(w < 1 ? blendPose(ANIMS[prev](tp, ctx), ANIMS[current](t, ctx), w) : ANIMS[current](t, ctx));
    const faceOf = (s: State, ts: number) => FACE_FN[s]?.(ts) ?? FACES[s];
    const mix = w < 1 ? blendFace(faceOf(prev, tp), faceOf(current, t), w) : faceOf(current, t);
    // Talking: the jaw follows two out-of-step waves, close enough to speech rhythm at this size.
    const talk = speaker.speaking ? 0.1 + (ctx.reduced ? 0.15 : 0.35 * Math.abs(Math.sin(now * 11) * Math.sin(now * 3.7))) : 0;
    face.set({ ...mix, jawDrop: Math.max(mix.jawDrop ?? 0, talk), blink: Math.max(mix.blink ?? 0, blink(now)) });
    const pulse = ctx.reduced ? 0.5 : 0.5 + 0.5 * Math.sin(now * 6);
    (ring.material as THREE.MeshBasicMaterial).opacity = (current === 'needs_attention' ? w : prev === 'needs_attention' ? 1 - w : 0) * (0.35 + 0.5 * pulse);
    ring.scale.setScalar(1 + (ctx.reduced ? 0 : 0.08 * pulse));
  }
  frameHead();
  layout();
  notchFace?.();
  renderer.render(scene, camera);
});
