import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const bridge = resolve('dist/bridge.cjs');
async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dscode-bridge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'hello.ts'), 'const n = 1;');
  return root;
}

test('MCP exposes only approved files and previews exact replacements without writes', async t => {
  const root = await project(t);
  const peer = new Client({ name: 'fixture', version: '1' });
  await peer.connect(new StdioClientTransport({ command: process.execPath, args: [bridge, 'mcp', root, 'hello.ts'] }));
  t.after(() => peer.close());
  assert.deepEqual((await peer.listTools()).tools.map(tool => tool.name), ['list_sources', 'read_source', 'preview_edit']);
  const call = (name, args = {}) => peer.callTool({ name, arguments: args });
  assert.deepEqual(JSON.parse((await call('list_sources')).content[0].text), ['hello.ts']);
  assert.equal((await call('read_source', { path: 'hello.ts' })).content[0].text, 'const n = 1;');
  assert.ok((await call('read_source', { path: '../hello.ts' })).isError);
  const preview = await call('preview_edit', { path: 'hello.ts', find: '1', replace: '2' });
  assert.equal(JSON.parse(preview.content[0].text).proposed, 'const n = 2;');
  assert.equal(await readFile(join(root, 'hello.ts'), 'utf8'), 'const n = 1;');
  await writeFile(join(root, 'hello.ts'), 'a'.repeat(32769));
  assert.ok((await call('read_source', { path: 'hello.ts' })).isError);
  assert.notEqual(spawnSync(process.execPath, [bridge, 'mcp', root, '../hello.ts']).status, 0);
});

test('ACP enforces cwd, inspects source, returns a diff and cancels a pending prompt', { timeout: 15000 }, async t => {
  const root = await project(t);
  const mock = `
    globalThis.fetch = async (url, init) => {
      if (url.endsWith('/health')) return Response.json({kind:'clowd', status:'ok', model_loaded:true});
      const content = JSON.parse(init.body).messages[0].content;
      if (content.includes('stall')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      const answer = content.includes('const n = 1;') ? {summary:'Update n', edits:[{id:0,find:'1',replace:'2'}]} : {read:[0]};
      return new Response('data: ' + JSON.stringify({choices:[{delta:{content:JSON.stringify(answer)}}]}) + '\\n\\ndata: [DONE]\\n\\n');
    };
  `;
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, bridge, 'acp', root, 'hello.ts']);
  t.after(() => child.kill());
  const updates = [];
  const { agent } = client().onNotification('session/update', ({ params }) => { updates.push(params.update); })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  assert.equal(init.agentInfo.name, 'dscode');
  await assert.rejects(agent.request('session/new', { cwd: tmpdir(), mcpServers: [] }));
  const { sessionId } = await agent.request('session/new', { cwd: root, mcpServers: [] });
  const prompt = text => agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  assert.equal((await prompt('increment n')).stopReason, 'end_turn');
  assert.equal(updates[1]?.content[0].newText, 'const n = 2;', JSON.stringify(updates));
  const pending = prompt('stall');
  await agent.notify('session/cancel', { sessionId });
  assert.equal((await pending).stopReason, 'cancelled');
  await agent.request('session/close', { sessionId });
  await assert.rejects(prompt('closed'));
});
