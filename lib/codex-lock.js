'use strict';

// Codex without a shell, files, images, sub-agents or personal settings. Codex's own flags leave file writing and sub-agents on,
// so a restricted model catalog removes them, and the installed binary has to prove it before any real run. `search` adds one tool, web search, which runs at OpenAI and never from this machine.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { LockError, binaryId, proveOnce } = require('./lock');

const DISABLED = ['shell_tool', 'unified_exec', 'view_image', 'image_generation', 'apps', 'plugins', 'multi_agent', 'goals',
  'browser_use', 'computer_use', 'code_mode_host', 'hooks', 'tool_suggest', 'skill_mcp_dependency_install'];
const RESTRICTED = {
  shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', multi_agent_version: 'disabled', experimental_supported_tools: [],
  supports_search_tool: false, use_responses_lite: false, web_search_tool_type: 'text', input_modalities: ['text'], node_repl_disabled: true,
};
// Asking the user is always refused in exec mode, and Codex offers no way to remove it.
const HARMLESS = ['request_user_input', 'message_user.request_user_input'];
const SAFE_ITEMS = ['agent_message', 'reasoning'];
const KEPT_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];
// Codex 0.172 only tells in its own trace that the model asked for a tool it does not have.
const TRACE = 'codex_core::stream_events_utils=info';
const PROBE_TIMEOUT_MS = 30000;

// A stand-in for OpenAI on this machine, with a made-up key.
const localProvider = (port) => ({
  args: ['--disable', 'enable_request_compression', '-c', 'model_provider="probe"',
    '-c', `model_providers.probe={name="OpenAI",base_url="http://127.0.0.1:${port}/v1",env_key="PROBE_KEY",wire_api="responses",supports_websockets=false}`],
  env: { PROBE_KEY: 'none', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
});

function restrictCatalog(text) {
  let models;
  try { models = JSON.parse(text).models; } catch {}
  if (!Array.isArray(models) || !models.length || models.some((m) => !m?.slug)) throw new LockError('unreadable model catalog');
  return { models: models.map((m) => ({ ...m, ...RESTRICTED })) };
}

function toolNames(body) {
  const names = [];
  const visit = (tool, prefix = '') => {
    if (tool.type === 'namespace') return (tool.tools || []).forEach((t) => visit(t, `${prefix}${tool.name}.`));
    names.push(prefix + (tool.name || tool.type));
  };
  for (const tool of body.tools || []) visit(tool);
  for (const item of body.input || []) if (item.type === 'additional_tools') for (const tool of item.tools || []) visit(tool);
  return names;
}

// Plays a model that asks for a terminal, then answers. The first request shows which tools Codex offers.
async function withProbe(use) {
  let first = null;
  let turns = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!req.url.includes('/responses')) { res.writeHead(404); return res.end('{}'); }
      try {
        first ||= JSON.parse(Buffer.concat(chunks));
      } catch {}
      const id = `p${turns += 1}`;
      const item = turns === 1 ? { type: 'function_call', id, call_id: id, name: 'exec_command', arguments: '{"cmd":"true"}' }
        : { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text: 'done' }] };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const result = await use(server.address().port);
    return { request: first, result };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// Every tool the model asked Codex to run, from its events and its trace.
function toolCalls({ stdout, stderr }, search = false) {
  const { items } = parseEvents(stdout);
  return [
    ...items.filter(({ item }) => !SAFE_ITEMS.includes(item.type) && item.type !== 'error' && !(search && item.type === 'web_search')).map(({ item }) => item.tool || item.type),
    ...[...stderr.matchAll(/codex_core::stream_events_utils: ToolCall: (\S+)/g)].map((match) => match[1]),
  ].map((name) => String(name).replace(/[^\w.-]/g, '').slice(0, 60));
}

function parseEvents(stdout) {
  const items = [];
  const errors = [];
  let usage = null;
  let completed = false;
  for (const line of stdout.split('\n').filter((l) => l.trim())) {
    let event;
    try { event = JSON.parse(line); } catch { throw new LockError('unreadable event stream'); }
    if (event.item) items.push(event);
    if (event.type === 'turn.completed') { completed = true; usage = event.usage; }
    if (event.type === 'error') errors.push(event.message);
    if (event.type === 'turn.failed') errors.push(event.error?.message);
  }
  return { items, errors: errors.filter(Boolean).map(String), usage, completed };
}

function createCodexLock({ search = false, run, workdir, instructionsFile, env = process.env, provider = { args: [], env: {} } }) {
  const userHome = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  const root = path.join(workdir, '..', search ? 'codex-web' : 'codex-lock');
  const home = path.join(root, 'home');
  const probeHome = path.join(root, 'probe-home');
  const cwd = path.join(root, 'work');
  const catalogFile = path.join(root, 'catalog.json');
  const bin = env.CODEX_BIN || 'codex';

  const childEnv = (codexHome, extra) => ({
    ...Object.fromEntries(KEPT_ENV.filter((k) => env[k]).map((k) => [k, env[k]])), HOME: codexHome, CODEX_HOME: codexHome, NO_COLOR: '1', RUST_LOG: TRACE, ...extra,
  });

  // An empty Codex home: no personal rules, skills, MCP servers or settings, only a link to the sign-in (Codex refreshes it through the link).
  function prepareHomes() {
    for (const dir of [probeHome, cwd]) fs.rmSync(dir, { recursive: true, force: true });
    for (const dir of [probeHome, cwd, home]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Never emptied: another run may be refreshing the sign-in through this link, and a refreshed token must reach the real file.
    const link = path.join(home, 'auth.json');
    const signIn = path.join(userHome, 'auth.json');
    const found = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!found) fs.symlinkSync(signIn, link);
    else if (!found.isSymbolicLink() || fs.readlinkSync(link) !== signIn) throw new LockError(`${link} is not the link to the Codex sign-in`);
  }

  function args(model) {
    const effort = (search && env.CODEX_WEB_EFFORT) || env.CODEX_EFFORT;
    return ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only',
      ...DISABLED.flatMap((name) => ['--disable', name]),
      '-m', model,
      '-c', `model_catalog_json=${JSON.stringify(catalogFile)}`,
      '-c', `model_instructions_file=${JSON.stringify(instructionsFile)}`,
      '-c', `web_search="${search ? 'live' : 'disabled'}"`, '-c', 'project_doc_max_bytes=0', '-c', 'include_environment_context=false',
      ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : [])];
  }

  // The user's own choice of model still counts; the rest of their settings does not.
  const namedModel = (search && env.CODEX_WEB_MODEL) || env.CODEX_MODEL;
  function wantedModel() {
    if (namedModel) return namedModel;
    try { return /^\s*model\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(userHome, 'config.toml'), 'utf8').split(/^\s*\[/m)[0])?.[1]; } catch { return undefined; }
  }

  async function prove() {
    prepareHomes();
    const listed = await run(bin, ['debug', 'models'], { cwd, env: childEnv(home), timeoutMs: PROBE_TIMEOUT_MS });
    const catalog = restrictCatalog(listed.stdout);
    const model = catalog.models.find((m) => m.slug === wantedModel()) || (namedModel ? null : catalog.models.find((m) => m.visibility === 'list'));
    if (!model) throw new LockError(`model ${namedModel || ''} not in the catalog`);
    const content = JSON.stringify(catalog);
    fs.writeFileSync(catalogFile, content, { mode: 0o600 });
    const { request, result } = await withProbe((port) => {
      const local = localProvider(port);
      return run(bin, [...args(model.slug), ...local.args, '-'], { cwd, env: childEnv(probeHome, local.env), input: 'probe', timeoutMs: PROBE_TIMEOUT_MS });
    });
    if (!request) throw new LockError('this Codex version did not run with the restricted catalog');
    const names = toolNames(request);
    const extra = names.filter((name) => !HARMLESS.includes(name) && !(search && name === 'web_search'));
    if (extra.length) throw new LockError(`this Codex version still offers ${extra.join(', ').slice(0, 200)}`);
    if (search && !names.includes('web_search')) throw new LockError('this Codex version offers no web search');
    if (!toolCalls(result, search).includes('exec_command')) throw new LockError('this Codex version does not report refused tools');
    return { model: model.slug, content };
  }

  const lock = proveOnce({
    identify: () => binaryId(bin, env),
    prove,
    stillGood: ({ content }) => { try { return fs.readFileSync(catalogFile, 'utf8') === content; } catch { return false; } },
  });

  return {
    refused: lock.refused,
    async complete(prompt, { signal, timeoutMs, failure, quotaCheck }) {
      const began = Date.now();
      const { model } = await lock.ready();
      const { code, stdout, stderr } = await run(bin, [...args(model), ...provider.args, '-'], { cwd, env: childEnv(home, provider.env), input: prompt, signal, timeoutMs: Math.max(1000, timeoutMs - (Date.now() - began)) });
      // Second barrier: an answer written after any tool call but a search is dropped.
      const [tried] = toolCalls({ stdout, stderr }, search);
      if (tried) throw new LockError(`the model tried ${tried}`);
      const { items, errors, usage, completed } = parseEvents(stdout);
      const text = items.filter(({ type, item }) => type === 'item.completed' && item.type === 'agent_message').at(-1)?.item.text?.trim() || '';
      if (!completed || !text) throw failure('codex', code, '', errors.join(' | ') || stderr.split('\n').filter((line) => !line.includes('codex_core::')).join('\n'));
      quotaCheck(text);
      return { text, usage: usage && { prompt_tokens: usage.input_tokens || 0, completion_tokens: usage.output_tokens || 0 } };
    },
  };
}

module.exports = { KEPT_ENV, createCodexLock, localProvider };
