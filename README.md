# llm-proxy

OpenAI-compatible HTTP proxy (ex `codex-proxy`). Routes each request to the first backend with quota left in its 5 h window:

```
client → llm-proxy :3001 → Antigravity (agy) → Codex CLI → Claude Code CLI → local LLM (llama.cpp / Ollama)
```

- Quota messages returned as normal completions (`You've hit your session limit · resets 3pm`, `usage limit reached|<epoch>`, `RESOURCE_EXHAUSTED`…) → treated as errors, backend parked until reset, retried on next backend.
- 3 consecutive non-quota failures → backend parked 2 min.
- State persisted in `~/.local/state/llm-proxy/state.json`.

## API

| Route | Notes |
|---|---|
| `POST /v1/chat/completions` | `response_format` `json_object` / `json_schema` → output validated as JSON, else next backend. `stream: true` → single-chunk SSE. |
| `GET /v1/models` | `auto` + backend ids |
| `GET /health` | quota state per backend, no auth |

- Backend that answered: header `X-LLM-Backend` + `model` field (`codex:default`, `local:qwen2.5-3b-instruct`…).
- Force a backend first: header `X-LLM-Backend: claude` or `model: "claude"`. Other model names ignored.
- Restrict one request to some backends: header `X-LLM-Only: claude,antigravity` (the others are never called; global order unchanged).
- Web search: header `X-LLM-Tools: web` runs the Claude backend, with `WebSearch` and `WebFetch` and no other tool, `WEB_TIMEOUT_MS` (default 300000).
  - Claude reads pages from this machine, so it runs behind an internal relay: every name is resolved there, local, private and reserved addresses are refused (IPv4 and IPv6, this network's own IPv6 included), only ports 80 and 443 are opened, and each redirect is checked again. No relay, no page: there is no direct way out.
  - Settings files, hooks and MCP servers of the account are not loaded for these calls.
- Web search with Codex: only when the request names it, for example `X-LLM-Backend: codex` with `X-LLM-Only: codex,claude` (Claude answers when Codex cannot). Search runs at OpenAI, never from this machine. Codex has `CODEX_WEB_TIMEOUT_MS` (default 120000), its check included, so that Claude still has time. `CODEX_WEB_MODEL` and `CODEX_WEB_EFFORT` choose another model or effort than ordinary calls. `/health` says `web: true` for the backends that can search.
- Codex runs without a shell, files, images, sub-agents or personal settings: an empty home with a link to its sign-in, and a restricted model catalog (`~/.local/state/llm-proxy/codex-lock`). Model: `CODEX_MODEL`, then `model` of `~/.codex/config.toml`, then the first listed.
- Antigravity runs as an agent without any tool (no files, commands, web search, sub-agents, swarm, workflows or MCP), in a new home for each call, deleted afterwards. Its sign-in comes from the session's keyring or, without one (macOS), from a link to the sign-in file of the real home; nothing is copied. On macOS each of these homes has its own empty, unlocked keychain, deleted with it: without one, the CLI makes macOS open a keychain window. The owner's keychains are never touched. Its check also makes one real call per installed version and per start of the service, up to three when Google's content filter refuses it; a refused call never counts as proof.
- Before the first real run of each installed version, Antigravity, Claude (web) and Codex are started without an account against a local stand-in that tries what they must not do. Any doubt refuses the backend: the next one answers, and `/health` says `limitsRefused: true`. The refusal is kept for `LIMITS_RETRY_MS` (default 300000) for that version, then the next call checks again; an updated CLI is checked at once.
- Small background work: header `X-LLM-Tier: mini` (small Claude model `CLAUDE_MINI_MODEL`, then local; never Codex or Antigravity).
- Name the caller: header `X-LLM-Client: app/feature`, counted per hour in `/health` (`callersLastHour`) and written in the log.
- `BACKEND_HOURLY_LIMITS=claude:150,antigravity:250,codex:30`: automatic calls per rolling hour; past it the next backend answers. A request that names its backend is not held back.
- `BLOCKED_TEXTS=text one|text two`: refuse requests holding one of these texts (403), to stop a runaway caller.
- A caller that hangs up frees its place: queued requests are dropped, a running CLI is killed.
- Auth: `LLM_PROXY_TOKEN` set → `Authorization: Bearer <token>` required from non-loopback clients (Docker via `host.docker.internal`). Loopback exempt unless `LLM_PROXY_TOKEN_LOOPBACK=1`.

## Install (systemd user)

```bash
mkdir -p ~/.config/llm-proxy && cp .env.example ~/.config/llm-proxy/env && chmod 600 ~/.config/llm-proxy/env
cp systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now llm-local llm-proxy
loginctl enable-linger "$USER"
```

Local model: [llama.cpp release](https://github.com/ggml-org/llama.cpp/releases) `llama-server` + any instruct GGUF (default Qwen2.5-3B Q4_K_M).

## Test

```bash
npm test
curl -s localhost:3001/health | jq
```
