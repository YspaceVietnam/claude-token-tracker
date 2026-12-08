# claude-token-tracker

Claude Code plugin that tracks how many tokens each person uses: per user, Claude account, day, hour and model, with the API-equivalent USD cost. After every Claude reply it updates a local file for the day and pushes the day's totals to your team's webhook.

## Install

Requires [Node.js](https://nodejs.org) 20 or newer (`node --version`). Works on Windows, macOS and Linux.

macOS: Claude Code's native installer does not include Node, so install it (`brew install node`, or the nodejs.org installer). If Node comes from nvm and nothing gets tracked when Claude is opened outside Terminal, that app may not see nvm's `node`: install Node with Homebrew or the nodejs.org installer as well.

In Claude Code:

```
/plugin marketplace add YspaceVietnam/claude-token-tracker
/plugin install token-tracker@yspace-tools
```

Then run `/token-tracker:token-tracker setup` and enter the three values your admin sent you: **user id**, **token** (32 characters) and **webhook URL**.

Or, from a terminal:

```bash
claude plugin marketplace add YspaceVietnam/claude-token-tracker
claude plugin install token-tracker@yspace-tools --scope user
node ~/.claude/plugins/.../token-tracker/scripts/setup.mjs --user-id <id> --token <token> --webhook "<url>"
```

The setup path is easier to get through the skill: Claude fills in the real install location.

Setup ends with a first sync. `webhook: sent N/N changed rows` means it works. Restart open Claude Code sessions so they load the hook.

**Several Claude Code profiles** (`CLAUDE_CONFIG_DIR`, for example `~/.claude-work`): plugins are installed per profile, so run the two `/plugin` commands in each profile. Setup only needs to run once per machine. The hook reads the transcripts of every profile (`~/.claude` and `~/.claude-*`) and credits each to that profile's account, so nothing is counted twice.

## Update

```
/plugin marketplace update yspace-tools
```

Then go to `/plugin` → Installed → token-tracker → Update, and run `/reload-plugins`. To get updates without asking, enable auto-update for the marketplace under `/plugin` → Marketplaces.

If the menu shows no Update, or you only have the desktop app (no `claude` command), run `/token-tracker:token-tracker update`. Claude then updates the plugin with the Claude Code binary bundled in the app. Versions up to `9e6dfbf` do not have this command yet. For those, ask Claude to run `plugin marketplace update yspace-tools` and `plugin update token-tracker@yspace-tools` with the binary in `CLAUDE_CODE_EXECPATH`.

## Day to day

| In Claude Code | Does |
|---|---|
| `/token-tracker:token-tracker status` | Today's usage per model and the last webhook result |
| `/token-tracker:token-tracker resend` | Push today and yesterday again. `resend 5` pushes the last 5 days (max 7), to fill days the hook missed |

Local files are in `~/.claude/token-tracker/`:
- `config.json` holds your token. Keep it private.
- `usage/<date>.json` holds the day's totals.
- `track.log` lists webhook errors: `401` means a wrong or disabled user id / token (ask your admin), `400` means the payload was rejected (the reason is in the log line).

## What gets sent

One row per `user_id | account | date | model` with the **running total for that day**. The row is sent again whenever it grows, so the server updates it in place.

```json
{
  "key": "alice|alice@company.com|2026-12-01|claude-opus-5-5",
  "user_id": "alice", "account": "alice@company.com", "date": "2026-12-01", "model": "claude-opus-5-5",
  "input_tokens": 30, "output_tokens": 20967, "cache_read_tokens": 1330978, "cache_write_tokens": 116253,
  "total_tokens": 1468228, "cost_usd": 1.61568, "sessions": 1, "updated_at": "2026-12-01T10:29:41.968Z",
  "h00": "", "h09": "{\"model\":\"claude-opus-5-5\",\"account\":\"alice@company.com\",\"input_tokens\":30, ...}", "h23": ""
}
```

- `h00` … `h23` are always present. Each holds that local hour's usage as a JSON string, or `""` when the hour was unused.
- Only token counts, model names, the account email and timestamps are sent. Prompts, code and conversation content never leave the machine.
- `cost_usd` uses Anthropic API list prices from `plugins/token-tracker/pricing.json`. On a Pro/Max/Team subscription this is the API-equivalent value, not what you are billed.

## Limits

- Only Claude Code is counted, because the hook reads local transcripts. claude.ai web and desktop chat are not.
- The hook refreshes only today and yesterday. Older missed days can be pushed with `resend <days>`, up to 7 days back.
- If you switch account with `/login` in the middle of a session, that session's tokens stay with the account it started on.
- Haiku 5.5 prompts over 100K tokens are priced at the base rate, so their cost is understated.

## Development

```bash
node --test plugins/token-tracker/scripts/
claude plugin validate .
claude plugin validate ./plugins/token-tracker
claude --plugin-dir ./plugins/token-tracker      # try it in one session without installing
```
