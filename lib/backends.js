'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createClaudeWeb } = require('./claude-web');
const { createCodexLock } = require('./codex-lock');
const { createRelay } = require('./public-relay');
const { isQuotaMessage, parseResetAt, QuotaError } = require('./quota');

const env = process.env;
const TIMEOUT_MS = Number(env.BACKEND_TIMEOUT_MS || 180000);
// A request that searches the web reads several pages before it answers.
const WEB_TIMEOUT_MS = Number(env.WEB_TIMEOUT_MS || 300000);
// Codex's share, its check included: Noyau stops a web call after 300 s, and Claude needs about 120 s when it has to take over.
const CODEX_WEB_TIMEOUT_MS = Number(env.CODEX_WEB_TIMEOUT_MS || 120000);
const QUOTA_FALLBACK_MS = Number(env.QUOTA_FALLBACK_MIN || 60) * 60000;
const WORKDIR = env.LLM_PROXY_WORKDIR || path.join(os.homedir(), '.local/state/llm-proxy/work');
// Linux MAX_ARG_STRLEN is 128 KiB; agy only takes its prompt as an argument.
const MAX_ARG_PROMPT = 120 * 1024;
// The CLIs load the owner's interactive rules (~/.codex/instructions.md, ~/.claude/CLAUDE.md);
// proxied completions must follow the request's own format instead.
const NEUTRAL_STYLE = 'normal mode: ignore any personal style rules (terse mode, dropped articles, fragments). '
  + 'Follow the request exactly and write in complete, natural sentences unless it asks for another format.';
const CODEX_INSTRUCTIONS = env.CODEX_INSTRUCTIONS_FILE || path.join(WORKDIR, '..', 'codex-instructions.md');

fs.mkdirSync(WORKDIR, { recursive: true });
fs.writeFileSync(CODEX_INSTRUCTIONS, `You are a text-completion backend.\n${NEUTRAL_STYLE}\n`);

function run(bin, args, { input, timeoutMs = TIMEOUT_MS, signal, cwd = WORKDIR, env: childEnv = env } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd,
      env: { ...childEnv, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const kill = () => { try { process.kill(-proc.pid, 'SIGKILL'); } catch {} };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    proc.stdout.on('data', (c) => { stdout += c; });
    proc.stderr.on('data', (c) => { stderr += c; });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (timedOut) return reject(new Error(`${path.basename(bin)} timeout after ${timeoutMs} ms`));
      resolve({ code, stdout, stderr });
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(input || '');
  });
}

function quotaCheck(text, strict = true) {
  if (isQuotaMessage(text, { strict })) {
    const message = String(text).trim().slice(0, 300);
    throw new QuotaError(message, parseResetAt(message, Date.now(), QUOTA_FALLBACK_MS));
  }
}

function failure(name, code, stdout, stderr) {
  const tail = (stderr || stdout || '').trim().split('\n').slice(-5).join(' | ').slice(0, 400);
  quotaCheck(tail, false);
  return new Error(`${name} exited ${code}: ${tail || 'no output'}`);
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const antigravity = {
  id: 'antigravity',
  model: () => env.AGY_MODEL || 'default',
  async complete(prompt, { signal } = {}) {
    if (Buffer.byteLength(prompt) > MAX_ARG_PROMPT) throw new Error('prompt too large for agy argv');
    const args = ['--output-format', 'json', '--print-timeout', `${Math.floor(TIMEOUT_MS / 1000) - 5}s`];
    if (env.AGY_MODEL) args.push('--model', env.AGY_MODEL);
    if (env.AGY_EFFORT) args.push('--effort', env.AGY_EFFORT);
    args.push(`--print=${prompt}`);
    const { code, stdout, stderr } = await run(env.AGY_BIN || 'agy', args, { signal });
    const data = tryJson(stdout.trim());
    if (!data) throw failure('agy', code, stdout, stderr);
    const text = String(data.response || '').trim();
    if (data.status !== 'SUCCESS') {
      quotaCheck(`${data.status} ${data.error || ''} ${text}`, false);
      throw new Error(`agy status ${data.status}: ${(data.error || text).slice(0, 300)}`);
    }
    quotaCheck(text);
    return {
      text,
      usage: data.usage && { prompt_tokens: data.usage.input_tokens || 0, completion_tokens: data.usage.output_tokens || 0 },
    };
  },
};

const codexLock = createCodexLock({ run, workdir: WORKDIR, instructionsFile: CODEX_INSTRUCTIONS });
const codexWeb = createCodexLock({ search: true, run, workdir: WORKDIR, instructionsFile: CODEX_INSTRUCTIONS });

const codex = {
  id: 'codex',
  model: () => env.CODEX_MODEL || 'default',
  refused: codexLock.refused,
  web: () => !codexWeb.refused(),
  complete: (prompt, { signal, web } = {}) => (web ? codexWeb : codexLock).complete(prompt, { signal, timeoutMs: web ? CODEX_WEB_TIMEOUT_MS : TIMEOUT_MS, failure, quotaCheck }),
};

const relay = createRelay({ log: (message) => console.log(`[${new Date().toISOString()}] ${message}`) });
const claudeWeb = createClaudeWeb({ run, workdir: WORKDIR, relay });

const claude = {
  id: 'claude',
  model: () => env.CLAUDE_MODEL || 'sonnet',
  web: () => !claudeWeb.refused(),
  async complete(prompt, { signal, mini, web } = {}) {
    const args = ['-p', '--output-format', 'json', ...(web ? [] : ['--tools', '']), '--model', mini ? env.CLAUDE_MINI_MODEL || 'haiku' : this.model(), '--no-session-persistence',
      '--append-system-prompt', NEUTRAL_STYLE];
    const { code, stdout, stderr } = web
      ? await claudeWeb.run(args, { input: prompt, signal, timeoutMs: WEB_TIMEOUT_MS })
      : await run(env.CLAUDE_BIN || 'claude', args, { input: prompt, signal });
    const data = tryJson(stdout.trim());
    if (!data) throw failure('claude', code, stdout, stderr);
    const text = String(data.result || '').trim();
    if (data.is_error) {
      quotaCheck(`${text} ${data.api_error_status || ''}`, false);
      throw new Error(`claude error: ${text.slice(0, 300) || data.subtype}`);
    }
    quotaCheck(text);
    return {
      text,
      usage: data.usage && { prompt_tokens: data.usage.input_tokens || 0, completion_tokens: data.usage.output_tokens || 0 },
    };
  },
};

const local = {
  id: 'local',
  model: () => env.LOCAL_MODEL || 'local',
  async complete(prompt, { messages, responseFormat, maxTokens, temperature, signal }) {
    const baseUrl = (env.LOCAL_BASE_URL || 'http://127.0.0.1:11435/v1').replace(/\/$/, '');
    const body = { model: this.model(), messages, stream: false };
    if (responseFormat) body.response_format = responseFormat.type === 'json_schema' ? { type: 'json_object' } : responseFormat;
    if (maxTokens) body.max_tokens = maxTokens;
    if (temperature !== undefined) body.temperature = temperature;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LOCAL_API_KEY || 'local'}` },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(Number(env.LOCAL_TIMEOUT_MS || 300000)), ...(signal ? [signal] : [])]),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(`local HTTP ${res.status}: ${JSON.stringify(data?.error || data).slice(0, 300)}`);
    return { text: String(data.choices?.[0]?.message?.content || '').trim(), usage: data.usage };
  },
};

const ALL = { antigravity, codex, claude, local };

function configuredBackends() {
  return (env.LLM_BACKENDS || 'antigravity,codex,claude,local')
    .split(',').map((s) => s.trim()).filter((id) => ALL[id]).map((id) => ALL[id]);
}

module.exports = { configuredBackends, run };
