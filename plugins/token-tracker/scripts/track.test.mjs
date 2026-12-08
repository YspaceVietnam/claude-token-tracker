import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTranscript, parseFile, aggregate, priceFor } from './track.mjs';

const line = (id, ts, model, usage, sessionId = 's1') =>
  JSON.stringify({ type: 'assistant', timestamp: ts, sessionId, message: { id, model, usage } });
const u = { input_tokens: 10, output_tokens: 100, cache_creation_input_tokens: 1000, cache_read_input_tokens: 10000,
  cache_creation: { ephemeral_1h_input_tokens: 1000, ephemeral_5m_input_tokens: 0 } };
const pricing = { 'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2 }, 'claude-opus-5': { input: 5, output: 25, cache_read: 0.5 } };
const TZ = 'Asia/Ho_Chi_Minh'; // UTC+7

test('repeated message.id counts once', () => {
  const text = [line('m1', '2026-12-01T03:00:00Z', 'claude-opus-5-5', u), line('m1', '2026-12-01T03:00:01Z', 'claude-opus-5-5', u)].join('\n');
  const [row] = aggregate({ a: { account: 'x@y', msgs: parseTranscript(text, TZ) } }, 'quy', pricing);
  assert.equal(row.output_tokens, 100);
  assert.equal(row.total_tokens, 10 + 100 + 1000 + 10000);
});

test('date follows local timezone, not UTC', () => {
  // 16:59Z = 23:59 local on Dec 1; 17:01Z = 00:01 local on Dec 2
  const text = [line('a', '2026-12-01T16:59:00Z', 'claude-opus-5-5', u), line('b', '2026-12-01T17:01:00Z', 'claude-opus-5-5', u)].join('\n');
  const dates = aggregate({ f: { account: 'x', msgs: parseTranscript(text, TZ) } }, 'q', pricing).map(r => r.date).sort();
  assert.deepEqual(dates, ['2026-12-01', '2026-12-02']);
});

test('cost uses 1h cache write at 2x input; longest prefix wins', () => {
  assert.equal(priceFor('claude-opus-5-5', pricing).input, 4);
  assert.equal(priceFor('claude-opus-5', pricing).input, 5);
  const [row] = aggregate({ f: { account: 'x', msgs: parseTranscript(line('a', '2026-12-01T03:00:00Z', 'claude-opus-5-5', u), TZ) } }, 'q', pricing);
  // 10*4 + 100*20 + 1000*8 + 10000*0.2 = 12040 per 1M
  assert.equal(row.cost_usd, 0.01204);
});

test('hourly cells split by local hour, sum to day totals, empty hours are ""', () => {
  // 01:59:59Z = 08:59:59 local, 02:00:00Z = 09:00:00 local
  const text = [line('a', '2026-12-01T01:59:59Z', 'claude-opus-5-5', u), line('b', '2026-12-01T02:00:00Z', 'claude-opus-5-5', u),
    line('c', '2026-12-01T02:30:00Z', 'claude-opus-5-5', u)].join('\n');
  const [row] = aggregate({ f: { account: 'x@y', msgs: parseTranscript(text, TZ) } }, 'q', pricing);
  const h08 = JSON.parse(row.h08), h09 = JSON.parse(row.h09);
  assert.equal(h08.output_tokens, 100);
  assert.equal(h09.output_tokens, 200);
  assert.equal(h09.model, 'claude-opus-5-5');
  assert.equal(h09.account, 'x@y');
  assert.equal(h08.total_tokens + h09.total_tokens, row.total_tokens);
  assert.equal(row.h10, '');
  assert.equal(Object.keys(row).filter(k => /^h\d\d$/.test(k)).length, 24);
});

test('unknown model gives null cost; synthetic and dedupe across files', () => {
  const files = {
    f1: { account: 'x', msgs: parseTranscript([line('a', '2026-12-01T03:00:00Z', 'mystery-1', u), line('z', '2026-12-01T03:00:00Z', '<synthetic>', u)].join('\n'), TZ) },
    f2: { account: 'x', msgs: parseTranscript(line('a', '2026-12-01T03:00:00Z', 'mystery-1', u, 's2'), TZ) },
  };
  const rows = aggregate(files, 'q', pricing);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_usd, null);
  assert.equal(rows[0].output_tokens, 100);
});

test('parseFile: tiny chunks match whole-text parse, partial last line waits, resume from offset', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-'));
  const p = path.join(dir, 't.jsonl');
  const filler = JSON.stringify({ type: 'user', message: { content: 'tiếng Việt 中文 ✓'.repeat(20) } });
  const full = [line('a', '2026-12-01T03:00:00Z', 'claude-opus-5-5', u), filler, line('b', '2026-12-01T04:00:00Z', 'claude-opus-5-5', u)].join('\n') + '\n';
  const partial = line('c', '2026-12-01T05:00:00Z', 'claude-opus-5-5', u);
  fs.writeFileSync(p, full + partial.slice(0, 40)); // c is still being written
  const first = parseFile(p, TZ, 0, {}, 7); // 7-byte chunks split lines and multibyte chars
  assert.deepEqual(first.msgs, parseTranscript(full, TZ));
  assert.equal(first.offset, Buffer.byteLength(full));
  fs.appendFileSync(p, partial.slice(40) + '\n');
  const next = parseFile(p, TZ, first.offset, { ...first.msgs }, 7);
  assert.deepEqual(Object.keys(next.msgs).sort(), ['a', 'b', 'c']);
  assert.equal(next.offset, fs.statSync(p).size);
  fs.rmSync(dir, { recursive: true });
});

test('sessionOf and pickAccount: a session pinned by its env email beats a stale profile file', async () => {
  const { sessionOf, pickAccount } = await import('./track.mjs');
  const sid = '0f1e460d-c7a3-4712-8007-b5de5f92e6f2';
  assert.equal(sessionOf(`C--proj/${sid}.jsonl`), sid);
  assert.equal(sessionOf(`C--proj\\${sid}\\subagents\\agent-a1b2.jsonl`), sid);
  assert.equal(sessionOf('C--proj/notes.jsonl'), undefined);
  const stale = () => 'old-cli@x.com';
  assert.equal(pickAccount({ pinned: 'desktop@x.com', old: { account: 'old-cli@x.com' }, profileAccount: stale }), 'desktop@x.com');
  assert.equal(pickAccount({ old: { account: 'kept@x.com' }, profileAccount: stale }), 'kept@x.com');
  assert.equal(pickAccount({ old: { account: 'unknown' }, profileAccount: stale }), 'old-cli@x.com');
});

test('profiles: default, CLAUDE_CONFIG_DIR and ~/.claude-* with projects; account per profile', async () => {
  const { profiles, accountOf } = await import('./track.mjs');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-'));
  const mk = (d, email) => { fs.mkdirSync(path.join(home, d, 'projects'), { recursive: true }); if (email) fs.writeFileSync(path.join(home, d, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } })); };
  mk('.claude'); mk('.claude-Y', 'y@x.com'); mk('.claude-empty'); fs.rmSync(path.join(home, '.claude-empty', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, 'elsewhere', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'default@x.com' } }));
  const found = profiles(home, path.join(home, 'elsewhere')).map(d => path.basename(d)).sort();
  assert.deepEqual(found, ['.claude', '.claude-Y', 'elsewhere']);
  assert.equal(accountOf(path.join(home, '.claude-Y'), home), 'y@x.com');
  assert.equal(accountOf(path.join(home, '.claude'), home), 'default@x.com');
  fs.writeFileSync(path.join(home, '.claude-Y', '.claude.json'), JSON.stringify({ primaryApiKey: 'sk-x' }));
  assert.equal(accountOf(path.join(home, '.claude-Y'), home), 'api-key');
  fs.writeFileSync(path.join(home, '.claude-Y', '.claude.json'), JSON.stringify({ theme: 'dark' }));
  assert.equal(accountOf(path.join(home, '.claude-Y'), home), 'unknown');
  // macOS: ~/.claude/.claude.json exists without a login; the default profile still reads ~/.claude.json
  fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({ theme: 'dark' }));
  assert.equal(accountOf(path.join(home, '.claude'), home), 'default@x.com');
  // Windows (NguyenNT2): ~/.claude/.claude.json holds settings and even an API key, the email is in ~/.claude.json
  fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({ userID: 'u', machineID: 'm', pluginUsage: {}, primaryApiKey: 'sk-x' }));
  assert.equal(accountOf(path.join(home, '.claude'), home), 'default@x.com');
  // a CLAUDE_CONFIG_DIR profile never borrows the default login
  assert.equal(accountOf(path.join(home, 'elsewhere'), home), 'unknown');
  fs.rmSync(home, { recursive: true });
});
