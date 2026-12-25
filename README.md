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
- Web search with Codex: only when the request names it, for example `X-LLM-Backend: codex` with `X-LLM-Only: codex,claude` (Claude answers when Codex cannot). Search runs at OpenAI, never from this machine. `CODEX_WEB_MODEL` (default `CODEX_MODEL`, then the first model listed) and `CODEX_WEB_EFFORT` choose the model.
  - Codex gets an empty home with a link to its sign-in, and a model catalog without shell, files, images or sub-agents (`~/.local/state/llm-proxy/codex-web`).
  - Before the first run of each installed version, Codex is started against a local stand-in without a key. If it offers any other tool, does not report a refused one, or if the catalog is missing, changed or ignored, the call is refused; ordinary Codex is never used instead.
  - An answer written after any other tool call is dropped.
  - `/health` says `web: true` for the backends that can search.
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
