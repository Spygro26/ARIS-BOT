import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DATA } from './aris-env.ts';

export class VoiceError extends Error {}

function modelPath() {
  const models = path.join(DATA, 'models');
  // The tiny model is quick, but it commonly mangles app names and short proper nouns.
  // Prefer base.en at the same Q5_1 quantization when it has been installed locally.
  const localBaseQuantized = path.join(models, 'ggml-base.en-q5_1.bin');
  if (fs.existsSync(localBaseQuantized)) return localBaseQuantized;
  const localBase = path.join(models, 'ggml-base.en.bin');
  if (fs.existsSync(localBase)) return localBase;
  const localQuantized = path.join(models, 'ggml-tiny.en-q5_1.bin');
  if (fs.existsSync(localQuantized)) return localQuantized;
  const localTiny = path.join(models, 'ggml-tiny.en.bin');
  if (fs.existsSync(localTiny)) return localTiny;
  const bundled = path.join(import.meta.dirname, '../native/whisper/ggml-tiny.en.bin');
  if (fs.existsSync(bundled)) return bundled;
  try {
    const file = fs.readdirSync(models).filter((name) => /^ggml-.*\.bin$/i.test(name)).sort()[0];
    if (file) return path.join(models, file);
  } catch {}
  return undefined;
}

const SERVER = path.join(import.meta.dirname, '../native/whisper-server/bin/whisper-server.exe');
const CLI = path.join(import.meta.dirname, '../native/whisper/bin/whisper-cli.exe');
const PORT = Number(process.env.ARIS_STT_PORT ?? 48_491);
const URL = `http://127.0.0.1:${PORT}`;
let worker: ChildProcess | undefined;
let ready: Promise<void> | undefined;
let model: string | undefined;
let stopping = false;

function modelName() { return path.basename(model ?? 'ggml-tiny.en.bin'); }

/** Start once per ARIS process so every subsequent utterance reuses the loaded Whisper model. */
export function warmRecognizer(): Promise<void> {
  if (ready) return ready;
  model = modelPath();
  if (!model || !fs.existsSync(SERVER)) return Promise.reject(new VoiceError('The warm local speech server is unavailable.'));
  const started = Date.now();
  ready = new Promise<void>((resolve, reject) => {
    const child = spawn(SERVER, ['--host', '127.0.0.1', '--port', String(PORT), '-m', model!, '-l', 'en', '-ng', '-t', String(Math.max(2, Math.min(6, os.cpus().length))), '-bo', '1', '-bs', '1', '-nt'], {
      cwd: path.dirname(SERVER), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    worker = child;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-3000); });
    child.once('error', (error) => {
      if (worker === child) worker = undefined;
      ready = undefined;
      reject(new VoiceError(`Could not start local speech recognition: ${error.message}`));
    });
    child.once('exit', (code) => {
      if (worker === child) worker = undefined;
      if (stopping) return;
      ready = undefined;
      const detail = stderr.trim().split(/\r?\n/).at(-1);
      console.error(`[aris] warm speech worker exited (${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`);
    });

    const deadline = Date.now() + 30_000;
    const poll = async () => {
      while (Date.now() < deadline) {
        if (worker !== child || child.exitCode !== null) throw new VoiceError('The local speech worker stopped during startup.');
        try {
          await fetch(`${URL}/`, { signal: AbortSignal.timeout(700) });
          console.info(`[aris] warm speech worker ready in ${Date.now() - started}ms (${modelName()})`);
          resolve();
          return;
        } catch { await new Promise((r) => setTimeout(r, 180)); }
      }
      throw new VoiceError('Local speech recognition took too long to load.');
    };
    void poll().catch((error) => {
      if (worker === child) child.kill();
      worker = undefined;
      ready = undefined;
      reject(error instanceof VoiceError ? error : new VoiceError(String(error)));
    });
  });
  return ready;
}

function clean(output: string) {
  return output.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}
function customWords() {
  try {
    const words = JSON.parse(fs.readFileSync(path.join(DATA, 'dictionary.json'), 'utf8'));
    if (!Array.isArray(words)) return [] as string[];
    return [...new Set(words.filter((word): word is string => typeof word === 'string').map((word) => word.trim()).filter((word) => word && word.length <= 60))].slice(0, 100);
  } catch { return [] as string[]; }
}

async function transcribeWarm(wav: Buffer) {
  await warmRecognizer();
  const form = new FormData();
  form.set('file', new Blob([Uint8Array.from(wav).buffer], { type: 'audio/wav' }), 'aris-audio.wav');
  form.set('temperature', '0');
  // Bias Whisper toward proper names commonly used in spoken desktop commands.
  const vocabulary = customWords();
  // Keep the user's recent vocabulary first: a long dictionary must not truncate the names
  // they most recently taught ARIS. A smaller prompt also avoids slowing first-token decoding.
  const prompt = [...vocabulary.slice(-50), 'ARIS, Claude, Claude Code, Antigravity, Gemini, ChatGPT, YouTube, Google Chrome, Chrome, Microsoft Edge, Edge, Windows, Notepad, Calculator, Paint, File Explorer, PowerShell, Visual Studio Code, VS Code, Cursor, Ollama, Spotify, Discord, Slack, Zoom.'].join('. ');
  form.set('prompt', prompt.slice(0, 2000));
  form.set('response_format', 'json');
  const response = await fetch(`${URL}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new VoiceError(`Local speech worker returned HTTP ${response.status}.`);
  const data = await response.json() as { text?: string };
  return clean(data.text ?? '');
}

async function transcribeCold(wav: Buffer): Promise<string> {
  const selected = model ?? modelPath();
  if (!selected || !fs.existsSync(CLI)) throw new VoiceError('Local speech recognition is unavailable. Check ARIS model files on E:.');
  const dir = path.join(DATA, 'tmp'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `aris-${crypto.randomUUID()}.wav`);
  fs.writeFileSync(file, wav);
  try {
    const { execFile } = await import('node:child_process');
    const output = await new Promise<string>((resolve, reject) => execFile(CLI,
      ['-m', selected, '-f', file, '-nt', '-np', '-l', 'en', '-t', String(Math.max(2, Math.min(6, os.cpus().length))), '-bo', '1', '-bs', '1'],
      { timeout: 30_000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    return clean(output);
  } catch (error) { throw new VoiceError(error instanceof Error ? error.message : String(error)); }
  finally { fs.rm(file, { force: true }, () => {}); }
}

export async function transcribe(wav: Buffer): Promise<string> {
  const started = Date.now();
  try {
    const text = await transcribeWarm(wav);
    console.info(`[aris] warm local speech transcription ${Date.now() - started}ms (${modelName()})`);
    return text;
  } catch (error) {
    console.warn(`[aris] warm speech path unavailable; using one-shot fallback: ${error instanceof Error ? error.message : String(error)}`);
    const text = await transcribeCold(wav);
    console.info(`[aris] cold local speech transcription ${Date.now() - started}ms (${modelName()})`);
    return text;
  }
}

export function stopRecognizer() {
  stopping = true;
  worker?.kill();
  worker = undefined;
  ready = undefined;
}
