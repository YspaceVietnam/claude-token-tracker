#!/usr/bin/env node
// Claude Code Stop hook: aggregates token usage from local transcripts into
// ~/.claude/token-tracker/usage/<date>.json and POSTs per-day totals to a webhook.
// Must never block Claude: every failure is logged and the process exits 0.
//
//   node track.mjs            run as hook (default)
//   node track.mjs --status   print today's rows
//   node track.mjs --resend [days]   forget what was sent, push the last <days> days again (default 2, max 7)
//   node track.mjs --claim <email>   move today's/yesterday's usage credited to <email> to this session's env account
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const DATA = path.join(HOME, '.claude', 'token-tracker'); // shared by every profile, so no profile double counts
const SKILL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DAYS = 2; // the hook keeps today + yesterday fresh
const MAX_RESEND_DAYS = 7; // the server's validate.js accepts dates up to 7 days back
const POST_TIMEOUT_MS = 5000;

export const localDate = (iso, tz) => new Date(iso).toLocaleDateString('en-CA', { timeZone: tz });
export const localHour = (iso, tz) => new Date(iso).toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const STATE_VERSION = 2; // bump when the cached msgs tuple changes, forces a re-parse and a resend

// One transcript -> { [messageId]: [date, model, sessionId, input, output, cw5m, cw1h, cacheRead, hour] }
// The same message.id is repeated on several lines with identical usage, so the map dedupes it.
export function parseTranscript(text, tz, msgs = {}) {
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.message;
    const u = m?.usage;
    if (o.type !== 'assistant' || !m.id || !u || !o.timestamp) continue;
    if (!m.model || m.model === '<synthetic>') continue;
    const cw = u.cache_creation_input_tokens || 0;
    const cw1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
    msgs[m.id] = [localDate(o.timestamp, tz), m.model, o.sessionId || '',
      u.input_tokens || 0, u.output_tokens || 0, cw - cw1h, cw1h, u.cache_read_input_tokens || 0, localHour(o.timestamp, tz)];
  }
  return msgs;
}

// Reads a transcript from byte `start` in chunks (a file can exceed Node's ~512 MB string limit).
// Only complete lines are parsed; `offset` is where the next run resumes. '\n' never occurs inside a UTF-8 sequence.
export function parseFile(p, tz, start = 0, msgs = {}, chunk = 8 << 20) {
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(chunk);
    let pos = start, rest = Buffer.alloc(0), n;
    while ((n = fs.readSync(fd, buf, 0, chunk, pos)) > 0) {
      pos += n;
      const data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      const end = data.lastIndexOf(10);
      if (end < 0) { rest = Buffer.from(data); continue; }
      parseTranscript(data.toString('utf8', 0, end), tz, msgs);
      rest = Buffer.from(data.subarray(end + 1));
    }
    return { msgs, offset: pos - rest.length };
  } finally { fs.closeSync(fd); }
}

export function priceFor(model, pricing) {
  const key = Object.keys(pricing).filter(k => !k.startsWith('_') && model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return key ? pricing[key] : null;
}

// shortcut: Haiku 5.5 prompts >100K tokens cost 5x more; priced at the base rate. Upgrade if Haiku is used on long prompts.
export function cost(r, p) {
  if (!p) return null;
  const usd = (r.input_tokens * p.input + r.output_tokens * p.output + r.cache_write_5m * p.input * 1.25
    + r.cache_write_1h * p.input * 2 + r.cache_read_tokens * p.cache_read) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

const zero = () => ({ input_tokens: 0, output_tokens: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read_tokens: 0 });
const add = (t, inp, out, cw5, cw1, cr) => {
  t.input_tokens += inp; t.output_tokens += out; t.cache_write_5m += cw5; t.cache_write_1h += cw1; t.cache_read_tokens += cr;
};
const totals = (t, price) => ({
  input_tokens: t.input_tokens,
  output_tokens: t.output_tokens,
  cache_read_tokens: t.cache_read_tokens,
  cache_write_tokens: t.cache_write_5m + t.cache_write_1h,
  total_tokens: t.input_tokens + t.output_tokens + t.cache_write_5m + t.cache_write_1h + t.cache_read_tokens,
  cost_usd: cost(t, price),
});

// files: { [path]: { account, msgs } } -> rows keyed user|account|date|model, message ids deduped across files.
// Each row also carries h00..h23: a JSON string with that hour's totals, or "" when the hour has no usage.
export function aggregate(files, userId, pricing) {
  const seen = new Set();
  const rows = {};
  for (const f of Object.values(files)) {
    for (const [id, [date, model, sid, inp, out, cw5, cw1, cr, hour]] of Object.entries(f.msgs)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const key = [userId, f.account, date, model].join('|');
      const r = rows[key] ??= { key, account: f.account, date, model, t: zero(), hours: {}, sessions: new Set() };
      add(r.t, inp, out, cw5, cw1, cr);
      add(r.hours[hour] ??= zero(), inp, out, cw5, cw1, cr);
      if (sid) r.sessions.add(sid);
    }
  }
  return Object.values(rows).map(r => {
    const price = priceFor(r.model, pricing);
    const row = { key: r.key, user_id: userId, account: r.account, date: r.date, model: r.model,
      ...totals(r.t, price), sessions: r.sessions.size };
    for (const h of HOURS) {
      row[`h${h}`] = r.hours[h] ? JSON.stringify({ model: r.model, account: r.account, ...totals(r.hours[h], price) }) : '';
    }
    return row;
  });
}

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const writeJson = (p, v) => { // atomic: two sessions may stop at the same moment
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 1));
  fs.renameSync(tmp, p);
};
const log = msg => {
  try { fs.mkdirSync(DATA, { recursive: true }); fs.appendFileSync(path.join(DATA, 'track.log'), `${new Date().toISOString()} ${msg}\n`); } catch {}
};

// Every Claude Code profile on this machine: ~/.claude, $CLAUDE_CONFIG_DIR and other ~/.claude-* folders.
export function profiles(home = HOME, envDir = process.env.CLAUDE_CONFIG_DIR) {
  const dirs = new Set([path.join(home, '.claude'), ...(envDir ? [path.resolve(envDir)] : [])]);
  for (const n of fs.readdirSync(home)) if (n.startsWith('.claude-')) dirs.add(path.join(home, n));
  return [...dirs].filter(d => fs.existsSync(path.join(d, 'projects')));
}

// A CLAUDE_CONFIG_DIR profile keeps its login in <profile>/.claude.json; the default ~/.claude profile uses
// ~/.claude.json, and may also have a ~/.claude/.claude.json without any login (seen on macOS).
// No oauthAccount: "api-key" when the file holds an API key login, else "unknown" (see --status for why).
export function accountInfo(dir, home = HOME) {
  const own = path.join(dir, '.claude.json');
  const files = path.resolve(dir) === path.join(home, '.claude') ? [path.join(home, '.claude.json'), own] : [own];
  const read = files.map(file => ({ file, j: readJson(file, null) }));
  const { file, j } = read.find(r => r.j?.oauthAccount?.emailAddress) || read.find(r => r.j?.primaryApiKey)
    || read.find(r => r.j) || read[0];
  const email = j?.oauthAccount?.emailAddress;
  const account = email || (j?.primaryApiKey ? 'api-key' : 'unknown');
  const why = email ? 'oauthAccount.emailAddress' : !j ? 'file missing or unreadable'
    : j.primaryApiKey ? 'no oauthAccount, primaryApiKey present (API key login)' : 'no oauthAccount and no primaryApiKey';
  return { profile: dir, file, account, why };
}
export const accountOf = (dir, home = HOME) => accountInfo(dir, home).account;
const UNKNOWN = new Set(['api-key', 'unknown']); // re-detected on every run, so a fixed login re-credits the file

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
// rel = <project>/<session>.jsonl or <project>/<session>/subagents/<agent>.jsonl
export const sessionOf = rel => rel.split(/[\\/]/).slice(1).join('/').match(UUID)?.[0];

// The desktop app passes its login only to the running session (CLAUDE_CODE_USER_EMAIL); ~/.claude.json can hold a
// stale CLI login. So a session's own env email, pinned in state.sessions, beats the profile file for its transcripts.
export const pickAccount = ({ old, pinned, profileAccount }) =>
  pinned || (old && !UNKNOWN.has(old.account) ? old.account : profileAccount());

const hookInput = () => { // the Stop hook gets {session_id, ...} on stdin; never block on a terminal
  if (process.stdin.isTTY) return {};
  try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return {}; }
};

async function post(url, token, row) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(row), signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function run(mode, arg) {
  const cfg = readJson(path.join(DATA, 'config.json'), null);
  if (!cfg?.user_id) { log('no config.json, run setup.mjs'); return; }
  const session = { id: (mode ? {} : hookInput()).session_id || process.env.CLAUDE_CODE_SESSION_ID,
    email: process.env.CLAUDE_CODE_USER_EMAIL };
  const claim = mode === '--claim' ? arg : undefined;
  if (mode === '--claim' && (!claim || !session.email)) {
    console.log('ERROR: --claim <email> must run inside a Claude session that provides CLAUDE_CODE_USER_EMAIL (desktop app)');
    return;
  }
  const tz = cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pricing = readJson(path.join(SKILL_DIR, 'pricing.json'), {});
  const statePath = path.join(DATA, 'state.json');
  let state = readJson(statePath, { files: {}, sent: {} });
  if (state.v !== STATE_VERSION) state = { v: STATE_VERSION, files: {}, sent: {} }; // old cache lacks hours
  if (mode === '--resend') state.sent = {};
  // --resend N backfills days the hook missed (e.g. while it was crashing)
  const days = mode === '--resend' ? Math.min(Math.max(parseInt(arg, 10) || DAYS, DAYS), MAX_RESEND_DAYS) : DAYS;
  const sessions = state.sessions ||= {};
  if (session.id && session.email) sessions[session.id] = session.email;

  const cutoff = Date.now() - days * 86400e3;
  const files = {};
  const live = new Set([session.id]);
  let claimed = 0;
  const problems = []; // shown by --status, so a silent hook failure is visible
  const warn = msg => { problems.push(msg); log(msg); };
  for (const profile of profiles()) {
    const projects = path.join(profile, 'projects');
    for (const rel of fs.readdirSync(projects, { recursive: true })) {
      if (!rel.endsWith('.jsonl')) continue;
      const p = path.join(projects, rel);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.mtimeMs < cutoff) continue;
      const old = state.files[p];
      const sid = sessionOf(rel);
      live.add(sid);
      // shortcut: without an env email, a known account is fixed when a file is first seen; a /login switch
      // mid-session credits the old account.
      const before = pickAccount({ old, pinned: sessions[sid], profileAccount: () => accountOf(profile) });
      const account = claim && before === claim ? session.email : before;
      if (account !== before) { claimed++; if (sid) sessions[sid] = account; }
      if (old && old.mtime === st.mtimeMs && old.size === st.size) { files[p] = { ...old, account }; continue; }
      // shortcut: transcripts are append-only, so a grown file is read from the last offset; a rewritten file that
      // grew past the old offset would be mis-parsed. Re-parse whole if Claude Code ever rewrites transcripts in place.
      const resume = old?.offset != null && st.size >= old.offset;
      try {
        const { msgs, offset } = parseFile(p, tz, resume ? old.offset : 0, resume ? { ...old.msgs } : {});
        files[p] = { mtime: st.mtimeMs, size: st.size, offset, account, msgs };
      } catch (e) {
        warn(`skipped ${p} (${st.size} bytes): ${e.message}`);
        if (old) files[p] = { ...old, account }; // keep what was already counted
      }
    }
  }
  state.files = files; // drops transcripts that left the window
  for (const s of Object.keys(sessions)) if (!live.has(s)) delete sessions[s];
  if (claim) console.log(`claimed ${claimed} transcript(s) from ${claim} to ${session.email}`);

  const keepDates = new Set(Array.from({ length: days }, (_, i) => localDate(Date.now() - i * 86400e3, tz)));
  const rows = aggregate(files, cfg.user_id, pricing).filter(r => keepDates.has(r.date));
  const now = new Date().toISOString();

  for (const date of keepDates) {
    const dayRows = rows.filter(r => r.date === date);
    if (dayRows.length) writeJson(path.join(DATA, 'usage', `${date}.json`), { user_id: cfg.user_id, date, updated_at: now, rows: dayRows });
  }

  if (mode === '--status') {
    const today = rows.filter(r => r.date === localDate(Date.now(), tz));
    console.log(JSON.stringify({ config: { ...cfg, webhook_url: cfg.webhook_url ? '(set)' : '(missing)', token: cfg.token ? '(set)' : '(missing)' },
      session: { id: session.id || null, account: session.email || '(none: account comes from the profile file)' },
      profiles: profiles().map(d => accountInfo(d)), today }, null, 2));
  }

  if (cfg.webhook_url) {
    const sig = r => `${r.total_tokens}/${r.sessions}`;
    const pending = rows.filter(r => state.sent[r.key] !== sig(r));
    const results = await Promise.allSettled(pending.map(r => post(cfg.webhook_url, cfg.token || '', { ...r, updated_at: now })));
    results.forEach((res, i) => {
      if (res.status === 'fulfilled') state.sent[pending[i].key] = sig(pending[i]);
      else warn(`POST ${pending[i].key} failed: ${res.reason?.message || res.reason}`);
    });
    for (const k of Object.keys(state.sent)) if (!keepDates.has(k.split('|')[2])) delete state.sent[k];
    if (mode === '--status') console.log(`webhook: sent ${results.filter(r => r.status === 'fulfilled').length}/${pending.length} changed rows`);
  }
  writeJson(statePath, state);
  if (mode === '--status') console.log(problems.length ? `PROBLEMS:\n${problems.join('\n')}` : 'problems: none');
}

// realpath: import.meta.url is symlink-resolved, argv[1] is not (e.g. ~/.claude symlinked to a dotfiles repo)
const isMain = () => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (process.argv[1] && isMain()) {
  run(process.argv[2], process.argv[3]).catch(e => log(`fatal: ${e.stack || e}`)).finally(() => process.exit(0));
}
