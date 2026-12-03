#!/usr/bin/env node
// Save this machine's token-tracker config, then run a first sync.
//   node setup.mjs --user-id <id> --token <32 chars> --webhook <url> [--timezone Asia/Ho_Chi_Minh]
// The Stop hook itself is registered by the plugin (hooks/hooks.json); this script never edits settings.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const DATA = path.join(os.homedir(), '.claude', 'token-tracker'); // shared by every Claude Code profile
const TRACK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'track.mjs');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) =>
  a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]?.startsWith('--') ? true : (all[i + 1] ?? true)]] : acc, []));
const fail = msg => { console.error(`ERROR: ${msg}`); process.exit(1); };

const userId = String(args['user-id'] || '');
const webhook = String(args.webhook || '');
const token = String(args.token || '');
if (!/^[\w.@-]{1,64}$/.test(userId)) fail('--user-id required: 1-64 chars of letters, digits, . _ @ -');
if (!/^[\w-]{32}$/.test(token)) fail('--token required: the 32-character token the admin gave you (DIM_02_USERS)');
let url;
try { url = new URL(webhook); } catch { fail('--webhook must be a full URL'); }
const local = ['localhost', '127.0.0.1'].includes(url.hostname);
if (url.protocol !== 'https:' && !local) fail('--webhook must use https (http only allowed for localhost tests)');
const timezone = args.timezone === true || !args.timezone ? Intl.DateTimeFormat().resolvedOptions().timeZone : String(args.timezone);
try { new Date().toLocaleDateString('en-CA', { timeZone: timezone }); } catch { fail(`unknown timezone ${timezone}`); }

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ user_id: userId, token, webhook_url: webhook, timezone }, null, 2));

console.log(`Saved ${path.join(DATA, 'config.json')}: user_id=${userId} timezone=${timezone}`);
console.log('First sync:');
execFileSync(process.execPath, [TRACK, '--status'], { stdio: 'inherit' });
