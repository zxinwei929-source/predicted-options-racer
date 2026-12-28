// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs on your own infrastructure using starter/node/bot.mjs or starter/python/main.py;
// this sandbox runs with no network and env_secrets: false.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const src = join(BOT_DIR, 'PREDICTED.json');
const dst = join(OUTPUT_DIR, 'PREDICTED.json');
const name = 'ZXW Options Racer';

console.log(`${name}: Validating ${src}`);
try {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const data = JSON.parse(decoder.decode(readFileSync(src)));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected a JSON object');
  }
  const missing = ['handle', 'order', 'receipt'].filter(key => !Object.hasOwn(data, key));
  if (missing.length) {
    throw new Error(`Missing fields: ${missing.join(', ')}`);
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(src, dst);
  console.log(`${name}: Copied validated PREDICTED.json to ${dst}`);
} catch (err) {
  const message = err instanceof SyntaxError ? 'Invalid JSON' : String(err);
  console.error(`${name}: PREDICTED.json failed: ${message}`);
  process.exitCode = 1;
}
