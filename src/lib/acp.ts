import { Channel, invoke } from '@tauri-apps/api/core';
import type { RequestPermissionRequest, SessionUpdate, Stream } from '@agentclientprotocol/sdk';

export async function launchAgent(root: string, args: string[], signal: AbortSignal,
  update: (event: SessionUpdate) => void, approve: (request: RequestPermissionRequest) => Promise<boolean>,
  disconnected: () => void) {
  const { client, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk');
  signal.throwIfAborted();
  const events = new Channel<string | null>();
  let sessionId = '';
  let active = false;
  let input!: ReadableStreamDefaultController;
  const readable: Stream['readable'] = new ReadableStream({ start(controller) { input = controller; } });
  events.onmessage = line => {
    if (signal.aborted) return;
    try {
      if (line === null) input.close();
      else input.enqueue(JSON.parse(line));
    } catch {
      input.error(new Error('Invalid ACP output.'));
    }
  };
  const id = await invoke<string>('acp_launch', { root, args, events });
  const stop = () => void invoke('acp_stop', { id }).catch(() => {});
  if (signal.aborted) {
    stop();
    throw new Error('Launch cancelled.');
  }
  const writable: Stream['writable'] = new WritableStream({
    write: message => invoke<void>('acp_send', { id, line: JSON.stringify(message) }),
  });
  const connection = client()
    .onNotification('session/update', ({ params }) => {
      if (!signal.aborted && params.sessionId === sessionId) update(params.update);
    })
    .onRequest('session/request_permission', async ({ params }) => {
      const once = params.options.find(option => option.kind === 'allow_once');
      if (once && active && params.sessionId === sessionId && await approve(params) && active && !signal.aborted) {
        return { outcome: { outcome: 'selected', optionId: once.optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    }).connect({ readable, writable });
  signal.addEventListener('abort', () => { stop(); connection.close(); }, { once: true });
  connection.signal.addEventListener('abort', () => {
    if (!signal.aborted) disconnected();
  }, { once: true });
  const agent = connection.agent;
  const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Unsupported ACP version.');
  sessionId = (await agent.request('session/new', { cwd: root, mcpServers: [] })).sessionId;
  return {
    name: init.agentInfo?.name || 'ACP agent',
    async prompt(text: string) {
      active = true;
      try {
        return await agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      } finally { active = false; }
    },
    cancel() {
      active = false;
      return agent.notify('session/cancel', { sessionId });
    },
  };
}
