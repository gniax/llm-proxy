'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isQuotaMessage, parseResetAt, QuotaError } = require('./quota');

const env = process.env;
const TIMEOUT_MS = Number(env.BACKEND_TIMEOUT_MS || 180000);
// A request that searches the web reads several pages before it answers.
const WEB_TIMEOUT_MS = Number(env.WEB_TIMEOUT_MS || 300000);
const WEB_TOOLS = 'WebSearch,WebFetch';
// Without these the CLI adds the owner's CLAUDE.md, MCP servers and skills to every request.
const CLAUDE_ISOLATION = ['--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands'];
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

function run(bin, args, { input, timeoutMs = TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      cwd: WORKDIR,
      env: { ...env, NO_COLOR: '1' },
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

// The model declined: the CLI itself works, so this never parks the backend.
class RefusalError extends Error {
  constructor(name) {
    super(`${name} refused the request`);
    this.name = 'RefusalError';
  }
}

// Reasons that leave an incomplete answer, in chat-completions terms.
const FINISH_REASONS = { max_tokens: 'length', model_context_window_exceeded: 'length' };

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

const codex = {
  id: 'codex',
  model: () => env.CODEX_MODEL || 'default',
  async complete(prompt, { signal } = {}) {
    const outFile = path.join(os.tmpdir(), `llm-proxy-codex-${crypto.randomUUID()}.txt`);
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-o', outFile,
      '-c', `model_instructions_file=${JSON.stringify(CODEX_INSTRUCTIONS)}`];
    if (env.CODEX_MODEL) args.push('-m', env.CODEX_MODEL);
    if (env.CODEX_EFFORT) args.push('-c', `model_reasoning_effort="${env.CODEX_EFFORT}"`);
    args.push('-');
    try {
      const { code, stdout, stderr } = await run(env.CODEX_BIN || 'codex', args, { input: prompt, signal });
      const text = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8').trim() : '';
      if (!text) throw failure('codex', code, stdout, stderr);
      quotaCheck(text);
      return { text };
    } finally {
      fs.rm(outFile, { force: true }, () => {});
    }
  },
};

const claude = {
  id: 'claude',
  model: ({ mini } = {}) => (mini ? env.CLAUDE_MINI_MODEL || 'haiku' : env.CLAUDE_MODEL || 'sonnet'),
  async complete(prompt, { signal, mini, web } = {}) {
    const tools = web ? ['--tools', WEB_TOOLS, '--allowedTools', WEB_TOOLS] : ['--tools', ''];
    const args = ['-p', '--output-format', 'json', ...tools, '--model', this.model({ mini }), '--no-session-persistence', ...CLAUDE_ISOLATION,
      '--append-system-prompt', NEUTRAL_STYLE];
    if (env.CLAUDE_BACKEND_EFFORT) args.push('--effort', env.CLAUDE_BACKEND_EFFORT);
    const { code, stdout, stderr } = await run(env.CLAUDE_BIN || 'claude', args, { input: prompt, signal, ...(web ? { timeoutMs: WEB_TIMEOUT_MS } : {}) });
    const data = tryJson(stdout.trim());
    if (!data) throw failure('claude', code, stdout, stderr);
    const text = String(data.result || '').trim();
    if (data.stop_reason === 'refusal') throw new RefusalError('claude');
    if (data.is_error) {
      quotaCheck(`${text} ${data.api_error_status || ''}`, false);
      throw new Error(`claude error: ${text.slice(0, 300) || data.subtype}`);
    }
    quotaCheck(text);
    return {
      text,
      finishReason: FINISH_REASONS[data.stop_reason],
      // input_tokens alone leaves out what was read from or written to the cache.
      usage: data.usage && { prompt_tokens: (data.usage.input_tokens || 0) + (data.usage.cache_creation_input_tokens || 0) + (data.usage.cache_read_input_tokens || 0), completion_tokens: data.usage.output_tokens || 0 },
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
    return { text: String(data.choices?.[0]?.message?.content || '').trim(), finishReason: data.choices?.[0]?.finish_reason, usage: data.usage };
  },
};

const ALL = { antigravity, codex, claude, local };

function configuredBackends() {
  return (env.LLM_BACKENDS || 'antigravity,codex,claude,local')
    .split(',').map((s) => s.trim()).filter((id) => ALL[id]).map((id) => ALL[id]);
}

module.exports = { configuredBackends, run, RefusalError };
