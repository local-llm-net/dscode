import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { agent, type Stream } from '@agentclientprotocol/sdk';
import { launchAgent } from './acp';

vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn(), Channel: class {}}));

it('negotiates an ACP session, displays updates and only grants one-time permissions', async () => {
  const controller = new AbortController();
  const approve = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const update = vi.fn();
  const disconnected = vi.fn();
  let input!: ReadableStreamDefaultController;
  const readable: Stream['readable'] = new ReadableStream({ start(stream) { input = stream; } });
  const outcomes: unknown[] = [];
  const peer = agent()
    .onRequest('initialize', ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: {} }))
    .onRequest('session/new', ({ params }) => ({ sessionId: params.cwd }))
    .onRequest('session/prompt', async ({ client, params: {sessionId} }) => {
      await client.notify('session/update', {sessionId, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Working'}}});
      for (const kind of ['allow_always', 'allow_once', 'allow_once'] as const) {
        const response = await client.request('session/request_permission', {
          sessionId, toolCall: {toolCallId: 'edit', title: 'Edit'},
          options: [{kind, optionId: kind, name: kind}],
        });
        outcomes.push(response.outcome);
      }
      return {stopReason: 'end_turn'};
    });
  vi.mocked(invoke).mockImplementation(async (command, payload) => {
    const args = payload as { events: {onmessage: (line: string) => void}; line: string };
    if (command === 'acp_launch') {
      peer.connect({readable, writable: new WritableStream({write: message => args.events.onmessage(JSON.stringify(message))})});
      return 'fixture';
    }
    if (command === 'acp_send') input.enqueue(JSON.parse(args.line));
    if (command === 'acp_stop') input.close();
  });
  const session = await launchAgent('/project', [], controller.signal, update, approve, disconnected);
  await session.prompt('hello');
  expect(update).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledTimes(2);
  expect(outcomes).toEqual([{outcome: 'cancelled'}, {outcome: 'cancelled'}, {outcome: 'selected', optionId: 'allow_once'}]);
  controller.abort();
  expect(invoke).toHaveBeenCalledWith('acp_stop', {id: 'fixture'});
  expect(disconnected).not.toHaveBeenCalled();
});
