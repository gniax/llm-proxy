'use strict';

// Codex as the lock sees it: lists models, reports refused tools. FAKE_CODEX: no-catalog, ignores-catalog or mute.
const fs = require('fs');

const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX || '';
const say = (event) => console.log(JSON.stringify(event));
const answer = (text) => {
  say({ type: 'item.completed', item: { type: 'agent_message', text } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
};

async function main() {
  if (args[0] === 'debug') return console.log(mode === 'no-catalog' ? '' : JSON.stringify({ models: [{ slug: 'fake', visibility: 'list', shell_type: 'unified_exec' }] }));
  const url = /base_url="([^"]+)"/.exec(args.join(' '))?.[1];
  const log = (line) => fs.appendFileSync(process.env.CALLS, `codex ${line}\n`);
  if (!url) { log('start'); log('end'); return answer('from codex'); }
  const search = args.includes('web_search="live"') ? [{ type: 'web_search' }] : [];
  const tools = mode === 'ignores-catalog' ? [{ name: 'exec_command' }] : search;
  await fetch(`${url}/responses`, { method: 'POST', body: JSON.stringify({ tools, input: [] }) });
  if (mode !== 'mute') say({ type: 'item.completed', item: { type: 'tool_call', tool: 'exec_command' } });
  return answer('done');
}
main();
