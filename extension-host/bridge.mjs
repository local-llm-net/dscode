import { randomUUID } from 'node:crypto';
import { lstat, realpath, open } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { candidates, agentPrompt, parseAction } from '../src/lib/project-agent.ts';
import { version } from '../package.json';

const info = { name: 'dscode', version };
const [mode, directory, ...names] = process.argv.slice(2);
const sources = new Map();

async function configure() {
  if (!['acp', 'mcp'].includes(mode) || !directory || !isAbsolute(directory) ||
      names.length > 8 || (!names.length && mode === 'mcp')) {
    throw Error('Usage: bridge.cjs acp|mcp ABSOLUTE_FOLDER [relative/source.ts ...] (MCP needs 1–8 files)');
  }
  const root = await realpath(directory);
  if (parse(root).root === root || !(await lstat(root)).isDirectory()) throw Error('Choose a project folder.');
  for (const name of names) {
    if (name.split('/').some(part => !part || part.startsWith('.')) || /[\\:]/.test(name) ||
        !candidates(root, [join(root, name)], '').length) throw Error(`Invalid source: ${name}`);
    let path = root;
    for (const part of name.split('/')) {
      path = join(path, part);
      if ((await lstat(path)).isSymbolicLink()) throw Error('Linked paths are disabled.');
    }
    if (relative(path, await realpath(path))) throw Error('Unexpected source location.');
    sources.set(name, path);
  }
  return root;
}

async function read(name) {
  const path = sources.get(name);
  if (!path || relative(path, await realpath(path))) throw Error('Source unavailable.');
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1) throw Error('Choose a regular, unlinked source.');
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > 32768 ||
        relative(path, await realpath(path))) throw Error('Source changed or exceeds 32 KiB.');
    const data = Buffer.alloc(32769);
    const { bytesRead } = await handle.read(data);
    const text = new TextDecoder('utf8', { fatal: true }).decode(data.subarray(0, bytesRead));
    if (bytesRead !== stat.size || text.includes('\0')) throw Error('Invalid or changing source.');
    return { path, name, text };
  } finally {
    await handle.close();
  }
}

async function serveMcp() {
  const server = new McpServer(info);
  const result = text => ({ content: [{ type: 'text', text }] });
  const path = z.enum([...sources.keys()]);
  server.registerTool('list_sources', { description: 'List approved project sources.', annotations: { readOnlyHint: true } },
    () => result(JSON.stringify([...sources.keys()])));
  server.registerTool('read_source', { description: 'Read saved UTF-8 source.', inputSchema: { path }, annotations: { readOnlyHint: true } },
    async ({ path }) => result((await read(path)).text));
  server.registerTool('preview_edit', {
    description: 'Preview a unique exact replacement. Never writes to disk.',
    inputSchema: { path, find: z.string().min(1).max(32768), replace: z.string().max(32768) },
    annotations: { readOnlyHint: true },
  }, async ({ path, find, replace }) => {
    const source = await read(path);
    const { changes } = parseAction(JSON.stringify({ summary: '', edits: [{ id: 0, find, replace }] }), [source], new Set([0]));
    return result(JSON.stringify({ path, original: source.text, proposed: changes[0]?.proposed ?? source.text }));
  });
  await server.connect(new StdioServerTransport());
}

async function complete(messages, signal) {
  if (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy')) {
    throw Error('Disable Node environment proxying for the local Clowd connection');
  }
  const base = 'http://127.0.0.1:11435';
  const options = { signal, redirect: 'error' };
  const health = await (await fetch(`${base}/health`, options)).json();
  if (health.kind !== 'clowd' || health.status !== 'ok' || !health.model_loaded) throw Error('Load a model in Clowd.');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.CLOWD_API_KEY) headers.Authorization = `Bearer ${process.env.CLOWD_API_KEY}`;
  const response = await fetch(`${base}/v1/chat/completions`, {
    ...options, method: 'POST', headers,
    body: JSON.stringify({ model: 'clowd', messages, stream: true, max_tokens: 1536, temperature: 0.25 }),
  });
  if (!response.ok) throw Error(`Clowd HTTP ${response.status}`);
  let pending = '', answer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    if (pending.length + answer.length > 262144) throw Error('Clowd response too large.');
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return answer;
      const event = JSON.parse(data);
      if (event.error) throw Error('Clowd generation failed.');
      answer += event.choices?.[0]?.delta?.content ?? '';
    }
  }
  throw Error('Clowd stream interrupted.');
}

function serveAcp(root) {
  const sessions = new Map();
  const app = agent()
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentInfo: info, agentCapabilities: { sessionCapabilities: { close: {} } } }))
    .onRequest('session/new', ({ params }) => {
      if (!isAbsolute(params.cwd) || relative(root, resolve(params.cwd)) || params.mcpServers?.length ||
          params.additionalDirectories?.length) throw Error('Use the configured project without additional folders or servers.');
      if (sessions.size >= 6) throw Error('Close an existing session first.');
      const sessionId = randomUUID();
      sessions.set(sessionId, { history: [] });
      return { sessionId };
    })
    .onNotification('session/cancel', ({ params }) => sessions.get(params.sessionId)?.run?.abort())
    .onRequest('session/close', ({ params }) => {
      sessions.get(params.sessionId)?.run?.abort();
      sessions.delete(params.sessionId);
      return {};
    })
    .onRequest('session/prompt', async ({ params: { sessionId, prompt }, client, signal }) => {
      const session = sessions.get(sessionId);
      if (!session || session.run) throw Error('Unknown or busy session.');
      const goal = prompt.filter(p => p.type === 'text').map(p => p.text).join('\n');
      if (!goal.trim() || Buffer.byteLength(goal) > 16384) throw Error('Send a text prompt up to 16 KiB.');
      const run = session.run = new AbortController();
      const stop = AbortSignal.any([signal, run.signal, AbortSignal.timeout(300000)]);
      const send = update => client.notify('session/update', { sessionId, update });
      const say = text => send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      try {
        const files = names.map(name => ({ name, path: sources.get(name), text: '' }));
        const loaded = new Set();
        const task = [...session.history, `User: ${goal}`].join('\n');
        for (let turn = 0; turn < 5; turn++) {
          stop.throwIfAborted();
          const messages = files.length ? agentPrompt(task, files, loaded) : [{ role: 'user', content: task }];
          const answer = await complete(messages, stop);
          stop.throwIfAborted();
          const action = files.length ? parseAction(answer, files, loaded) : { summary: answer, changes: [] };
          if (action.read) {
            for (const id of action.read) {
              files[id] = await read(files[id].name);
              loaded.add(id);
            }
            continue;
          }
          await say(`${action.summary}\n\nPreview only · No files changed.`);
          for (const change of action.changes) {
            stop.throwIfAborted();
            await send({ sessionUpdate: 'tool_call', toolCallId: randomUUID(), kind: 'edit', status: 'completed',
              title: `Preview ${change.name}`, content: [{ type: 'diff', path: change.path, oldText: change.text, newText: change.proposed }] });
          }
          session.history = [...session.history, `User: ${goal}\nAssistant: ${action.summary}`.slice(-3500)].slice(-3);
          return { stopReason: 'end_turn' };
        }
        return { stopReason: 'max_turn_requests' };
      } catch (error) {
        if (run.signal.aborted || signal.aborted) return { stopReason: 'cancelled' };
        await say(`DSCode: ${error.message}. Check Clowd on 127.0.0.1:11435 and the approved files.`);
        return { stopReason: 'end_turn' };
      } finally {
        session.run = undefined;
      }
    });
  app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
}

configure().then(root => mode === 'acp' ? serveAcp(root) : serveMcp()).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
