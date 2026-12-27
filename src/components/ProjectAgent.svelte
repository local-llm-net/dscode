<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Channel, invoke } from '@tauri-apps/api/core';
  import { FolderSearch, Play, Square } from 'lucide-svelte';
  import { agentPrompt, candidates, parseAction, type Change, type Source } from '../lib/project-agent';
  import { projectTests } from '../lib/project-tests';
  import { editorStore } from '../stores/editor';
  import { workspaceStore } from '../stores/workspace';
  import { openDocument } from '../lib/open-document';
  import { modelPath } from '../lib/document-sync';
  import { systemCommands } from '../lib/contracts/commands';
  import { showConfirmPrompt } from '../stores/windowPrompt';
  import { showDiff, closeDiff } from '../stores/diffViewer';

  export let ready: boolean;
  export let busy: boolean;
  export let running = false;
  export let status = '';
  export let goal = '';
  let root = '';
  let paths: string[] = [];
  let scope: string[] = [];
  let query = '';
  let tests: string[] = [];
  let changes: Change[] = [];
  let log: string[] = [];
  let summary = '';
  let error = '';
  let phase = '';
  let request = '';
  let stopped = false;
  let report: {test: string; output: string; code: number | null} | undefined;
  $: running = !!phase;
  $: pending = changes.filter(change => change.state === 'Review').length;
  $: status = phase || (pending ? `${pending} to review` : report ? (report.code === 0 ? 'Last run passed' : 'Last run failed') : goal ? 'Agent task' : '');
  $: files = candidates(root, paths, goal);
  $: shown = files.filter(file => scope.includes(file.path) || file.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => Number(scope.includes(b.path)) - Number(scope.includes(a.path))).slice(0, 40);
  $: mismatch = !!root && root !== $workspaceStore.rootPath;

  function checkRoot() {
    if (!root || root !== $workspaceStore.rootPath) throw new Error('The workspace changed. Scan the active folder again.');
    if (stopped) throw new Error('Stopped.');
  }

  async function scan() {
    if (!$workspaceStore.rootPath || phase) return;
    if (pending && !await showConfirmPrompt('Discard the unreviewed changes and scan again?')) return;
    root = $workspaceStore.rootPath;
    phase = 'Finding source files';
    error = summary = query = '';
    changes = []; paths = []; tests = []; scope = []; log = [];
    report = undefined;
    stopped = false;
    try {
      const [matches, names] = await Promise.all([
        invoke<{path: string}[]>('search_files', {query: '', rootPath: root, maxResults: 1000}),
        invoke<string[]>('list_directory', {path: root}),
      ]);
      checkRoot();
      paths = matches.map(match => match.path);
      scope = candidates(root, paths, goal).slice(0, 6).map(file => file.path);
      tests = projectTests(names);
      if (!scope.length) error = 'No supported source files found among the first 1,000 indexed paths.';
    } catch (e) { error = String(e); }
    finally { phase = ''; }
  }

  function stop() {
    stopped = true;
    if (request) void invoke('stop_clowd', {id: request}).catch(() => {});
  }
  onDestroy(stop);

  async function run() {
    if (phase || busy || !ready || !goal.trim() || !scope.length || scope.length > 8 || pending) return;
    stopped = false;
    error = summary = '';
    changes = []; log = []; report = undefined;
    const sources: Source[] = files.filter(file => scope.includes(file.path)).map(file => ({...file, text: ''}));
    const loaded = new Set<number>();
    try {
      for (let round = 0; round < 5; round++) {
        checkRoot();
        phase = round ? 'Analyzing code' : 'Choosing files';
        request = crypto.randomUUID();
        const tokens = new Channel<string>();
        tokens.onmessage = () => {};
        const answer = await invoke<string>('clowd_chat', {id: request, tokens, messages: agentPrompt(goal, sources, loaded)});
        request = '';
        checkRoot();
        const action = parseAction(answer, sources, loaded);
        if (!action.read) {
          changes = action.changes;
          summary = action.summary;
          log = [...log, `${changes.length} files proposed`];
          return;
        }
        for (const id of action.read) {
          const file = sources[id];
          phase = `Reading ${file.name}`;
          const text = await invoke<string>('agent_read', {root, path: file.path});
          checkRoot();
          file.text = text.replace(/\r\n/g, '\n');
          loaded.add(id);
          log = [...log, `Read ${file.name}`];
        }
      }
      error = 'Reached five model requests. Narrow the task or file scope.';
    } catch (e) { error = stopped ? 'Agent stopped.' : String(e); }
    finally { phase = request = ''; stopped = false; }
  }

  async function review(change: Change) {
    if (phase || change.state !== 'Review') return;
    error = '';
    phase = 'Opening diff';
    try {
      const language = await invoke<string>('get_file_language', {path: change.path});
      checkRoot();
      showDiff({
        filePath: change.name, language, originalContent: change.text, modifiedContent: change.proposed,
        applyLabel: 'Apply and save file',
        apply: () => { closeDiff(); void apply(change); },
      });
    } catch (e) { error = String(e); }
    finally { phase = ''; }
  }

  async function apply(change: Change) {
    if (phase || !changes.includes(change) || change.state !== 'Review') return;
    phase = 'Checking file';
    error = '';
    try {
      checkRoot();
      if (!await openDocument(change.path)) throw new Error('Open the file again to apply the change.');
      const disk = await invoke<string>('agent_read', {root, path: change.path});
      checkRoot();
      const instance = $editorStore.monacoInstance;
      const model = instance?.getModel();
      if (!instance || !model || modelPath(model) !== change.path || instance.getRawOptions().readOnly ||
          $editorStore.openFiles.get(change.path)?.state !== 'Open' ||
          disk.replace(/\r\n/g, '\n') !== change.text || model.getValue() !== disk) {
        throw new Error('File changed, unsaved or read-only. No edit applied. Save your work and rescan.');
      }
      instance.pushUndoStop();
      const ok = instance.executeEdits('clowd-agent', [{range: model.getFullModelRange(), text: change.proposed}]);
      instance.pushUndoStop();
      if (!ok) throw new Error('Editor rejected the change.');
      report = undefined;
      change.state = 'Applied';
      changes = [...changes];
      phase = 'Saving';
      await editorStore.saveFile(change.path, systemCommands.writeFile);
      log = [...log, `Saved ${change.name} · Undo in editor`];
    } catch (e) { error = String(e); }
    finally { phase = ''; }
  }

  async function testProject(test: string) {
    if (phase || !tests.includes(test)) return;
    phase = 'Awaiting approval';
    error = '';
    try {
      checkRoot();
      if (!await showConfirmPrompt(`Run ${test} in ${root}? This executes project code with your user permissions and tests saved files only.`, {confirmLabel: 'Run tests'})) return;
      checkRoot();
      report = undefined;
      phase = `Running ${test}`;
      const result = await invoke<{code: number | null; output: string}>('agent_test', {root, test});
      report = {test, ...result};
    } catch (e) { error = String(e); }
    finally { phase = ''; }
  }
</script>

<section aria-label="Project agent">
  <strong>Project agent</strong>
  <p>Choose a goal and check the file scope. Clowd can inspect saved code and propose changes. You approve each file.</p>
  {#if !ready}<p>Connect Clowd from Chat to generate changes. Project tests are available offline.</p>{/if}
  <textarea aria-label="Agent goal" bind:value={goal} disabled={running} rows="3" maxlength="3000" placeholder="Describe a change across files…"></textarea>
  {#if !$workspaceStore.rootPath}
    <p>Open a project folder to get started.</p>
  {:else}
    <button disabled={running} on:click={scan}><FolderSearch size={15} />{root ? 'Rescan folder' : 'Find relevant files'}</button>
  {/if}
  {#if mismatch}
    <p>Folder changed. Rescan to continue.</p>
  {:else if root}
    <small>{root}</small>
    {#if files.length}
      <details open={!log.length && !running}>
        <summary>{scope.length} of 8 files selected</summary>
        <input type="search" aria-label="Filter source files" placeholder="Filter indexed paths…" bind:value={query} />
        <div class="files">
          {#each shown as file (file.path)}
            <label><input type="checkbox" bind:group={scope} value={file.path} disabled={running || (!scope.includes(file.path) && scope.length >= 8)} />{file.name}</label>
          {/each}
        </div>
        <small>Up to 40 matches shown. Only checked paths and requested contents go to local Clowd. Exclude sensitive files.</small>
      </details>
      {#if request || phase.startsWith('Reading ')}
        <button on:click={stop}><Square size={13} />Stop agent</button>
      {:else}
        <button class="primary" disabled={running || busy || !ready || !scope.length || !goal.trim() || !!pending} on:click={run}><Play size={14} />Run agent</button>
      {/if}
    {/if}
    {#each log as line}<small>{line}</small>{/each}
    {#if summary}<p>{summary}</p>{/if}
    {#each changes as change}
      <div class="change">
        <span>{change.name}</span>
        {#if change.state === 'Review'}
          <button disabled={running} on:click={() => review(change)}>Review</button>
          <button disabled={running} on:click={() => change.state = 'Skipped'}>Skip</button>
        {:else}<small>{change.state}</small>{/if}
      </div>
    {/each}
    {#if tests.length}
      <strong>Verify saved files</strong>
      {#each tests as test}
        <button disabled={running} on:click={() => testProject(test)}><Play size={13} />{test}</button>
      {/each}
    {/if}
    {#if report}
      <p class:pass={report.code === 0} class:fail={report.code !== 0}>Last run: {report.test} · {report.code === 0 ? 'Passed' : 'Failed'} · Exit {report.code ?? 'unknown'}</p>
      <pre>{report.output.trim() || 'No output'}</pre>
    {/if}
  {/if}
  <p role="status" class:fail={!!error}>{error || phase}</p>
</section>

<style>
  section { padding:14px; overflow:auto; overflow-wrap:anywhere; font-size:13px; }
  strong { display:block; margin:12px 0 5px; }
  p, small { color:var(--color-text-secondary); margin:6px 0 10px; white-space:pre-wrap; }
  small { display:block; font-size:11px; }
  textarea, input[type=search], pre { box-sizing:border-box; width:100%; background:var(--editor-bg); border:1px solid var(--color-border); border-radius:8px; padding:9px; font:inherit; color:inherit; }
  pre { font:12px/1.5 monospace; overflow:auto; max-height:35vh; white-space:pre-wrap; }
  button, label, .change { display:flex; gap:6px; align-items:center; }
  button { color:inherit; background:var(--color-bg-tertiary); cursor:pointer; padding:6px 9px; font-size:12px; border:0; border-radius:6px; margin:6px 0; }
  button:hover { filter:brightness(1.2); }
  button:disabled { opacity:.5; cursor:default; }
  .primary { background:var(--color-accent); color:var(--color-text-on-accent); }
  summary { cursor:pointer; color:var(--highlight); padding:7px 0; }
  .files { max-height:23vh; overflow:auto; }
  label { padding:4px; cursor:pointer; font-size:12px; }
  input { accent-color:var(--color-accent); }
  .change { border-bottom:1px solid var(--color-border); }
  .change span { flex:1; }
  .pass { color:var(--color-success); }
  .fail { color:var(--color-error,#f28585); }
</style>
