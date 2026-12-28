<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { Diff, RequestPermissionRequest, SessionUpdate } from '@agentclientprotocol/sdk';
  import { launchAgent } from '../lib/acp';
  import { workspaceStore } from '../stores/workspace';
  import { showConfirmPrompt } from '../stores/windowPrompt';
  import { showDiff } from '../stores/diffViewer';

  let args = '[]';
  let root = '';
  let prompt = '';
  let output = '';
  let status = '';
  let busy = false;
  let log: HTMLDivElement;
  let diffs: Diff[] = [];
  let controller: AbortController | undefined;
  let agent: Awaited<ReturnType<typeof launchAgent>> | undefined;
  let permission: {request: RequestPermissionRequest; resolve: (answer: boolean) => void} | undefined;
  $: if (controller && root !== $workspaceStore.rootPath) disconnect('Workspace changed.');
  onDestroy(() => disconnect());

  function decide(answer: boolean) {
    permission?.resolve(answer);
    permission = undefined;
  }

  function disconnect(message = '') {
    controller?.abort();
    controller = undefined;
    agent = undefined;
    decide(false);
    busy = false;
    status = message;
  }

  function review(diff: Diff) {
    showDiff({filePath: diff.path, originalContent: diff.oldText ?? '', modifiedContent: diff.newText, language: 'plaintext'});
  }

  function update(event: SessionUpdate) {
    if (event.sessionUpdate === 'agent_message_chunk' && event.content.type === 'text') {
      output += event.content.text;
    } else if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') {
      output += `\n${event.title || 'Tool'} · ${event.status ?? 'pending'}\n`;
      for (const block of event.content ?? []) {
        if (block.type === 'diff') diffs = [...diffs.slice(-7), block];
      }
    }
    output = output.slice(-65536);
    void tick().then(() => { if (log) log.scrollTop = log.scrollHeight; });
  }

  async function connect() {
    root = $workspaceStore.rootPath || '';
    if (!root || controller) return;
    const run = controller = new AbortController();
    try {
      const values = JSON.parse(args);
      if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) throw new Error('Enter a JSON array of strings.');
      const ok = await showConfirmPrompt(`Run the executable you select in ${root} with arguments ${JSON.stringify(values)}? Only choose a trusted agent. It can read or change files, run commands and send data online with your user permissions.`, {confirmLabel: 'Choose and run'});
      if (run.signal.aborted) return;
      if (!ok) return disconnect();
      output = '';
      diffs = [];
      status = 'Connecting…';
      const connected = await launchAgent(root, values, run.signal, update, request => {
        if (permission || run.signal.aborted) return Promise.resolve(false);
        return new Promise(resolve => permission = {request, resolve});
      }, () => disconnect('Agent disconnected. Check its arguments and authentication.'));
      if (run.signal.aborted) return;
      agent = connected;
      status = '';
    } catch (e) { if (!run.signal.aborted) disconnect(String(e)); }
  }

  async function send() {
    if (!agent || busy || !prompt.trim()) return;
    const current = agent;
    const text = prompt;
    prompt = '';
    output += `\nYou: ${text}\n\n${agent.name}: `;
    busy = true;
    status = 'Working…';
    try {
      const result = await current.prompt(text);
      if (agent === current) status = result.stopReason === 'end_turn' ? '' : result.stopReason;
    } catch (e) { if (agent === current) status = String(e); }
    finally { if (agent === current) { busy = false; decide(false); } }
  }

  function cancel() {
    decide(false);
    status = 'Stopping…';
    void agent?.cancel().catch(() => disconnect('Agent disconnected.'));
  }
</script>

<section>
  <strong>{agent?.name || 'External ACP agent'}</strong>
  <small>{$workspaceStore.rootPath || 'Open a workspace folder first.'}</small>
  {#if !controller}
    <label>Launch arguments (JSON)<input bind:value={args} placeholder='["--acp"]' /></label>
    <small>Choose a trusted stdio executable. External agents run with your account permissions and may use cloud services.</small>
    <button disabled={!$workspaceStore.rootPath} on:click={connect}>Connect agent…</button>
  {:else}
    <button on:click={() => disconnect()}>Disconnect</button>
    <small>Back ends this session.</small>
  {/if}
  <div class="log" bind:this={log}>{output}</div>
  {#each diffs as diff}
    <button on:click={() => review(diff)}>View diff · {diff.path}</button>
  {/each}
  {#if permission}
    <strong>Allow this agent action?</strong>
    <pre>{JSON.stringify(permission.request.toolCall, null, 2)}</pre>
    {#each permission.request.toolCall.content ?? [] as part}
      {#if part.type === 'diff'}<button on:click={() => review(part)}>Review {part.path}</button>{/if}
    {/each}
    <button on:click={() => decide(true)}>Allow once</button>
    <button on:click={() => decide(false)}>Deny</button>
  {/if}
  <small role="status">{status}</small>
  {#if agent}
    <textarea bind:value={prompt} aria-label="ACP message" rows="3" maxlength="16384" placeholder="Ask the connected agent…"></textarea>
    {#if busy}<button on:click={cancel}>Stop</button>
    {:else}<button disabled={!prompt.trim()} on:click={send}>Send</button>{/if}
  {/if}
</section>

<style>
  section { display:flex; flex:1; flex-direction:column; padding:14px; gap:9px; overflow:auto; overflow-wrap:anywhere; }
  small { color:var(--color-text-secondary); }
  .log, pre { white-space:pre-wrap; overflow:auto; min-height:50px; }
  .log { flex:1; }
  pre { max-height:200px; }
  input, textarea, button { color:inherit; background:var(--color-bg-tertiary); border:1px solid var(--color-border); border-radius:6px; width:100%; box-sizing:border-box; padding:8px; }
  button { cursor:pointer; overflow-wrap:anywhere; }
  button:hover { border-color:var(--highlight); }
  button:disabled { opacity:.5; }
</style>
