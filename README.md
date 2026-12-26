<img src="frontend/public/favicon.svg" width="64" height="64" alt="cc-lb logo">

# cc-lb

Local load balancer and dashboard for Claude Code OAuth accounts.

cc-lb gives Claude Code one local Anthropic-compatible endpoint while routing
requests across a pool of Claude Code accounts. It handles account login,
token refresh, permanent chat affinity, API keys, request logs, and
basic usage analytics.

This project is intended for private/local deployments. The `data/` directory
contains plaintext Claude Code credentials and should be treated as a secret
store.

## Features

- `/v1/*` proxy endpoint restricted to the bundled Claude Code version.
- Web dashboard for accounts, routing settings, API keys, sticky sessions, and
  request logs.
- Account onboarding through the normal `claude` CLI login flow.
- Token refresh and usage probes driven by `claude` in `tmux`.
- Optional per-account HTTP egress proxy covering every outbound request that
  account makes.
- Permanent per-chat account binding across errors, rate limits, restarts, and
  idle periods.
- Routing strategies: `priority`, `round_robin`, `noisy_round_robin`,
  `least_used`, `weighted_random`, `session_reset_drain`, and
  `weekly_reset_drain`. Strategies place new chats only; existing chats stay
  on their account. `round_robin` balances on live chats per account (active
  within 5 minutes or streaming). `weekly_reset_drain` fills the account whose
  weekly limit resets soonest up to a soft active-chat target, then spills to
  the next-soonest reset.
- Optional proxy API-key enforcement with account scoping and per-key controls
  for models, reasoning levels, and Ultracode.
- Dashboard password for the SPA, tRPC API, and account terminals.
- SQLite persistence with Bun, React, Tailwind, and Docker support.

## Quick Start

Run with Docker:

```sh
docker compose up
```

Open the dashboard:

```text
http://localhost:8484
```

Sign in with `changeme`. Set `DASHBOARD_PASSWORD` in your environment or `.env`
file to replace the default password before sharing access.

Add accounts from the dashboard, then point Claude Code at cc-lb:

```sh
export ANTHROPIC_BASE_URL=http://localhost:8485
export ANTHROPIC_AUTH_TOKEN=anything
```

The dashboard and its API listen on port `8484`. Claude Code proxy traffic
listens separately on port `8485`.

When API-key auth is enabled in Settings, use a dashboard-generated key as
`ANTHROPIC_AUTH_TOKEN` instead.

On the **APIs** page, set restrictions when creating a key or choose **Manage**
on an existing key. Enable API-key auth to prevent clients from omitting the
key. New restrictions are off by default.

| Control | What it blocks | HTTP 403 error |
| --- | --- | --- |
| Disabled models | Selected model IDs or a prefix ending in `*`, such as `claude-fable-*` | `model_blocked` |
| Disabled reasoning levels | Selected values of `output_config.effort` (`low`, `medium`, `high`, `xhigh`, `max`) | `reasoning_level_blocked` |
| Block Ultracode | Claude Code's session or single-turn Ultracode activation at any effort level | `ultracode_blocked` |

The proxy checks these settings before selecting an account or claiming a
session. [Ultracode](https://code.claude.com/docs/en/workflows#let-claude-decide-with-ultracode)
can run at several effort levels. The proxy uses Claude Code's system notices
to detect it. Ordinary `xhigh` requests remain allowed when only Ultracode is
blocked.

The **Reasoning** column on **Dashboard** and **Requests** shows the requested
effort and an Ultracode badge when detected, even with raw HTTP logging off.
A dash means no level was recorded. Older entries and requests without an
explicit level have no recorded effort. A level block only applies when the
request specifies that level.

## Docker Compose Example

```yaml
services:
  cc-lb:
    image: ghcr.io/daniel100097/cc-lb:latest
    ports:
      - "8484:8484"
      - "8485:8485"
    volumes:
      - ./data:/app/data
    environment:
      DASHBOARD_PORT: "8484"
      PROXY_PORT: "8485"
      DB_PATH: /app/data/cc-lb.db
      CLAUDE_CONFIG_DIR: /app/data/claude
      CLAUDE_ACCOUNTS_DIR: /app/data/claude-accounts
      DASHBOARD_PASSWORD: ${DASHBOARD_PASSWORD:-changeme}
    restart: unless-stopped
```

## Local Development

Prerequisites:

- Bun 1.3.5 or newer (the account terminal uses Bun's native PTY support)
- `tmux`
- Claude Code CLI available through this repo's dependencies

Install and run:

```sh
bun install
bun run build
bun run dev
```

Useful commands:

```sh
bun run dev:server   # run only the Bun server
bun run typecheck
bun run lint
bun run test
bun run test:e2e
```

With the default development configuration, the dashboard is available at
`http://localhost:8484` and the Claude Code proxy at
`http://localhost:8485`.

The React dashboard lives in `frontend/` and builds directly into `public/` with
Bun and Tailwind CLI. There is no Vite project.

## Offline Claude Code Tests

Run `bun run test:claude` to exercise the bundled Claude Code CLI against a
fake API in a container with external networking disabled. The suite captures
traffic and tests scripted answers, tool calls, OAuth refresh, and errors,
directly and through cc-lb. See [the sandbox guide](docs/claude-sandbox.md) for
commands, artifacts, and limitations. Requires Docker; no real account is needed.

## Accounts

Accounts are added through Claude Code CLI login. The dashboard starts `claude`
inside `tmux`, shows the Claude login URL, accepts the pasted code, and adopts
the generated Claude config into:

```text
data/claude-accounts/<accountId>/
```

For each account, `.credentials.json` is the source of truth for OAuth tokens.
cc-lb reads that file but does not write token values itself. When an account
needs refresh, cc-lb runs `claude` against that account's config directory and
uses `/usage` to let the CLI refresh its own credentials.

Click an account name or its terminal button to open Claude Code in the dashboard.
The interactive terminal uses that account's saved config, workspace, and egress
proxy. Run `/login` to sign in again, open the login link, then paste the code
back into the terminal. Closing the modal stops the terminal process; credentials
saved by Claude remain available to cc-lb.
If the dashboard sits behind a reverse proxy, allow WebSocket upgrades for
`/api/accounts/*/terminal`.

The terminal shows live API requests and replies beside Claude. **Download
session** saves a credential-redacted JSONL sample for the
[replay and comparison suite](docs/claude-sandbox.md). OAuth login traffic on
separate hosts is outside this capture.

The Docker image includes `tmux` and the Claude Code CLI.

To inspect a live Claude CLI pane:

```sh
tmux -S /tmp/cc-lb-claude-code.tmux attach -t cc-lb-probe-<hex>
```

## Per-Account Egress Proxy

Each account can send its traffic through its own HTTP proxy, so pooled accounts
egress from different addresses. Set it in the Add Account dialog or from the
network button on an account row:

```text
http://127.0.0.1:8888
http://user:pass@proxy.example.com:3128
```

Only `http://` and `https://` proxy URLs are accepted; SOCKS is not supported.
An account with no proxy connects directly.

A configured proxy covers everything the account does over HTTP:

- the forwarded `/v1/*` request to Anthropic,
- the `claude` CLI panes for its OAuth login, token refresh, and `/usage`
  probes, via `HTTP_PROXY`/`HTTPS_PROXY`,
- the public-IP lookup behind the `client-ip` header, so the value forwarded
  upstream is the proxy's exit IP rather than the server's.

Set the proxy before generating the login link: the OAuth handshake is the
account's first outbound request and uses the same path as everything after it.

The proxy is never bypassed. If it is unreachable, the request fails and falls
over to another account instead of leaving by the direct path. Proxy passwords
are stored in `data/` (already a secret store) and are masked everywhere they
are displayed, including request logs.

## Routing

Incoming proxy requests go to `/v1/*` on the dedicated proxy port (default
`8485`). cc-lb selects an available account, rewrites the outbound auth header
to that account's OAuth token, and forwards the request to Anthropic. The proxy
port serves only proxy traffic, local telemetry acknowledgements, and its
health endpoint. The dashboard, tRPC API, static assets, and a separate health
endpoint use the dashboard port (default `8484`).

Every `/v1/*` request must include a non-empty
`x-claude-code-session-id` header and a `claude-cli/<version>` User-Agent whose
version exactly matches the bundled `@anthropic-ai/claude-code` dependency on
the server. Missing identities, non-Claude clients, and version mismatches are
rejected before authentication, body processing, or account selection. The
local Claude telemetry routes remain exempt. These checks are compatibility
gates, not authentication; enable proxy API-key enforcement when access control
is required.

The proxy synchronizes every identity slot observed in direct Claude Code
message traffic. The outbound OAuth token and `account_uuid` come from the
pinned account, `device_id`/`x-device-id` come from that account's `machineID`
in its Claude Code folder, and embedded `session_id` fields are rewritten to the
validated session header. There is no manual device override or client-device
fallback. Identity fields are rewritten only where the client sent them, so
count-token requests that omit body identity remain the same shape as direct
traffic. The validated User-Agent is forwarded unchanged.
Body rewrites are limited to the exact `device_id`, `account_uuid`, and
`session_id` members of the `metadata.user_id` JSON envelope; arbitrary
lookalike fields are never treated as identity slots.

The pinned account must have a real `accountUuid` in `.claude.json`; if it is
missing, cc-lb returns `503 account_identity_missing`. A request carrying a
device ID also requires an account-specific `machineID` in `.claude.json`,
otherwise it returns `503 account_device_identity_missing`. Both checks happen
before token or upstream work, and there is no internal-ID fallback.

Client device identity is accepted only in the `x-device-id` header or the
exact `device_id` member of the JSON envelope in `metadata.user_id`. The first
client value is persisted with the sticky session. A later conflicting client
device value fails closed. The original value may not occur in any other header
or body location—including conversation, system, tool, or duplicate JSON-key
content—or the request is rejected with `403 unexpected_device_identity`
instead of allowing an unrewritten device fingerprint to reach Anthropic.
Malformed JSON and duplicate object keys are also rejected before a session is
claimed or request traffic is sent upstream.

`client-ip` is never synthesized when the client omits it. If the client sends
that header, cc-lb discards its value, resolves the current public egress IP of
the candidate account's own network path — its proxy's exit IP, or the server's
when the account connects directly — and forwards only the resolved value. A
candidate whose egress IP cannot be resolved is dropped before it can serve the
request, and `503 server_public_ip_unavailable` is returned when none remain,
before the session is claimed or account credentials are read. This field
remains synchronized even when the separate forwarded-header stripping setting
is enabled.

A previously unseen session is pinned to an account as `pending` when a quota
or count-token preflight establishes its binding. The first substantive
`/v1/messages` request must contain no top-level `role: "assistant"` message;
that request promotes the same permanent binding to `active`. Assistant history
while the session is unknown or still pending is rejected with
`403 unknown_session_history` and never reaches Anthropic. Active sessions may
contain normal assistant history.

The first eligible account selected for a session is claimed before its first
upstream request and remains that chat's permanent home, whether the binding is
pending or active. cc-lb never moves the session to another account after a
token error, 401, rate limit, overload, or network failure; the request fails
while its account is unavailable. An operator can permanently block either a
pending or active session from the Sticky dashboard. Blocking keeps a
tombstone, so that session ID is rejected and can never be reassigned. Deleting
an account atomically turns all of its linked chats into the same permanent
blocked tombstones.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DASHBOARD_PORT` | `8484` | Dashboard, tRPC API, static assets, and dashboard health-check port. |
| `PROXY_PORT` | `8485` | Claude Code `/v1/*`, local telemetry, and proxy health-check port. Must differ from `DASHBOARD_PORT`. |
| `PORT` | unset | Deprecated dashboard-port fallback used only when `DASHBOARD_PORT` is unset. |
| `DB_PATH` | `./data/cc-lb.db` | SQLite database path. |
| `CLAUDE_CONFIG_DIR` | `./data/claude` | Default Claude config dir for CLI sessions. |
| `CLAUDE_ACCOUNTS_DIR` | `./data/claude-accounts` | Per-account Claude config directories. |
| `CLAUDE_CODE_LOGIN_COMMAND` | repo-local `claude` binary | Command run inside `tmux` for login and refresh. |
| `CLAUDE_CODE_TMUX_SOCKET` | `/tmp/cc-lb-claude-code.tmux` | Dedicated tmux socket path. |
| `DASHBOARD_PASSWORD` | `changeme` | Password for the dashboard, `/api/trpc`, and account terminals. Empty values also use the default. |
| `ANTHROPIC_API_BASE` | `https://api.anthropic.com` | Upstream Anthropic API base URL. |

Health checks at `/api/health` remain public. Dashboard password auth does not
protect the proxy port or `/v1/*`. Use the
dashboard's API-key setting when the proxy endpoint itself should reject
unknown clients.

## Security

Do not expose cc-lb directly to the public internet. At minimum, set
`DASHBOARD_PASSWORD`, enable proxy API-key auth, and keep it behind a private
network or trusted reverse proxy.

Protect `data/`. It contains:

- `cc-lb.db`
- per-account Claude Code config directories
- `.credentials.json` files with plaintext OAuth tokens
- optional debug/compare logs

Raw HTTP logging is useful for debugging but may capture prompts, responses,
headers, and other sensitive request content.

## Project Layout

```text
src/                 Bun server, tRPC API, proxy, persistence
frontend/            React dashboard source
public/              Built dashboard assets
tests/e2e/           Playwright smoke tests
docs/research/       Reference notes and implementation research
scripts/             Utility scripts
docker-compose.yml   Local Docker deployment
```

## Credits

The account/proxy behavior is informed by
[better-ccflare](https://github.com/tombii/better-ccflare), and the dashboard
direction and routing ideas are informed by
[codex-lb](https://github.com/Soju06/codex-lb).
