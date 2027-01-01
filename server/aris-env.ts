import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

export const DATA = process.env.BOB_HOME || path.join(os.homedir(), '.bob');
export function apiKey(provider: 'gemini' | 'anthropic' | 'openai' | 'local' = 'gemini') {
  const names = provider === 'gemini' ? ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
    : provider === 'anthropic' ? ['ANTHROPIC_API_KEY']
      : provider === 'openai' ? ['OPENAI_API_KEY'] : ['LOCAL_API_KEY'];
  for (const name of names) if (process.env[name]?.trim()) return process.env[name]!.trim();
  try {
    const vars = parseEnv(fs.readFileSync(path.join(DATA, '.env'), 'utf8')) as Record<string, string>;
    return names.map((name) => vars[name]?.trim()).find(Boolean);
  } catch { return undefined; }
}
