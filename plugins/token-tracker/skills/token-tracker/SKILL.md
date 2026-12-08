---
name: token-tracker
description: Set up and check Claude Code token tracking for this machine. Use for "/token-tracker:token-tracker setup|status|update|resend|claim", "update token tracker", "set up token tracking", "how many tokens did I use today", "resend my token usage", "usage is under the wrong account".
---

# token-tracker

After each Claude reply, the plugin's `Stop` hook runs. It reads the local transcripts of every Claude Code profile on this machine (`~/.claude` and `~/.claude-*`), dedupes by `message.id`, and writes `~/.claude/token-tracker/usage/<YYYY-MM-DD>.json`. It then POSTs each changed row to the team webhook with `Authorization: Bearer <token>`.

Each row is one user, account, day and model. It holds the day's cumulative totals plus `h00`…`h23` hourly cells, so a resend overwrites the row instead of double counting. The hook always exits 0 and never blocks Claude. Until setup has run, it only logs "no config.json".

Requires `node` 20+ on PATH.

## setup
1. Ask the user for the three values the admin sent them. Never invent or generate any of them yourself:
   - **USER_ID**, exactly as the admin wrote it (case-sensitive).
   - **TOKEN**: 32 characters.
   - **Webhook URL** (https).

   Timezone is optional and defaults to the machine's. The team's server checks dates and hours in UTC+7, so pass `--timezone Asia/Ho_Chi_Minh` if the machine uses another zone.
2. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup.mjs" --user-id <USER_ID> --token <TOKEN> --webhook <URL> [--timezone Asia/Ho_Chi_Minh]`.
   This writes `~/.claude/token-tracker/config.json`, which every profile on the machine shares, then runs a first sync.
3. Show the user the result:
   - `webhook: sent N/N changed rows` means it works.
   - Otherwise show the last lines of `~/.claude/token-tracker/track.log`.
   - `401` means the USER_ID / TOKEN pair is wrong or disabled: ask the admin.
   - `400` means the payload was rejected; the line includes the reason.

If the user has several Claude Code profiles (`CLAUDE_CONFIG_DIR`), the plugin must be installed in each one so each one triggers syncs. Setup only needs to run once per machine.

## status
Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/track.mjs" --status`. It prints today's rows and the webhook result. Summarise tokens and cost per model and per account for the user.

`session.account` is the account this session reports through `CLAUDE_CODE_USER_EMAIL` (set by the Claude desktop app). When present, this session's usage goes to that email, whatever the profile file says. `(none…)` is normal in the CLI and VS Code.

`profiles` lists every Claude Code profile found, the login file read, the `account` detected and `why`. Explain it to the user:
- `api-key`: that profile logs in with an API key, so there is no email. This is expected for Console, Bedrock or Vertex logins.
- `unknown`: no login was found. Show the user the `file` and `why`, ask how they log in to that profile, and do not guess.

The last line is `problems: none` or a `PROBLEMS:` list (a transcript that could not be read, a failed POST). Show every problem to the user; they are also in `~/.claude/token-tracker/track.log`.

The hook re-checks `api-key` and `unknown` on every run. Once the login is fixed, that profile's usage moves to the real email automatically. Rows already sent under `api-key` or `unknown` stay in the Base until the admin deletes them.

## claim (wrong account)
Use this when `session.account` differs from the email in `profiles` and today's rows show usage under that profile email that really belongs to the user's desktop app account. This happens when `~/.claude.json` still holds an old CLI login.
1. Show the user both emails and what claiming does. It moves **all** of today's and yesterday's usage on this machine that is credited to the old email over to `session.account`, including CLI sessions. It is only right when nobody on this machine really uses the old email.
2. Only after the user confirms, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/track.mjs" --claim <old email>`, then `--status`.
3. Tell the user that the rows already sent under the old email stay in the Base. The admin must delete them.

## update
Update this plugin to the latest version. The `claude` command may not be on PATH, for example with only the desktop app installed. So run the Claude Code binary of this session, `$CLAUDE_CODE_EXECPATH`, written in the active shell's syntax (PowerShell: `& $env:CLAUDE_CODE_EXECPATH …`):
1. `"$CLAUDE_CODE_EXECPATH" plugin marketplace update yspace-tools`
2. `"$CLAUDE_CODE_EXECPATH" plugin update token-tracker@yspace-tools`
3. `"$CLAUDE_CODE_EXECPATH" plugin list`, then tell the user the token-tracker version.

If `CLAUDE_CODE_EXECPATH` is empty, use `claude` instead. If neither exists, tell the user to update from `/plugin` and do not install the CLI. Afterwards the user runs `/reload-plugins` or opens a new session. `config.json` is kept.

## resend
Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/track.mjs" --resend` to push every row for today and yesterday again.

If the hook missed older days (it was failing, or Claude was used before setup), add a day count: `--resend 5` pushes the last 5 days. The maximum is 7, because the server rejects older dates. Rows already in the Base are overwritten, never double counted.

## Notes
- The account is chosen in this order:
  1. The session's own `CLAUDE_CODE_USER_EMAIL`. The desktop app sets it, and it is remembered per session.
  2. `oauthAccount.emailAddress` from `~/.claude.json` for the default profile, or from `<profile>/.claude.json` for a `CLAUDE_CONFIG_DIR` profile.
  3. Otherwise `api-key` or `unknown`.
- Never patch the plugin's cached scripts to fix detection: an update overwrites them. Report the `status` output to the admin instead.
- Prices are in `${CLAUDE_PLUGIN_ROOT}/pricing.json` (USD per 1M tokens, API list price). A model missing from it gets `cost_usd: null`.
- `config.json` holds the personal token. Never print, commit or paste it. `--status` hides it.
- To stop tracking, uninstall the plugin with `/plugin`. Local data stays in `~/.claude/token-tracker/`.
