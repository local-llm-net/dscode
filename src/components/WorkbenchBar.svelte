<script lang="ts">
  import { PanelLeft, PanelBottom, Search, FolderOpen, Sparkles, Minus, Square, Copy, X } from 'lucide-svelte';
  import { onMount } from 'svelte';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { isTauri } from '@tauri-apps/api/core';
  import { workspaceStore } from '../stores/workspace';
  import { executeCommand } from '../lib/command-dispatcher';
  import { handleOpenFolderDialog } from '../stores/session';
  export let sidebar: boolean;
  export let panel: boolean;
  export let clowd: boolean;
  const desktop = isTauri() ? getCurrentWindow() : null;
  let maximized = false;
  onMount(() => {
    if (!desktop) return;
    const refresh = async () => { maximized = await desktop.isMaximized(); };
    void refresh();
    const listener = desktop.onResized(refresh);
    return () => { void listener.then(unlisten => unlisten()); };
  });
  $: folder = $workspaceStore.rootPath?.split(/[\\/]/).filter(Boolean).pop();
</script>

<header data-tauri-drag-region>
  <div class="project" data-tauri-drag-region>
    <img data-tauri-drag-region draggable="false" src="/dscode.svg" alt="" width="24" height="24" />
    <button title="Open Folder" on:click={handleOpenFolderDialog}>
      <FolderOpen size={15} /><span>{folder || 'Open Folder'}</span>
    </button>
  </div>
  <button class="search" on:click={() => executeCommand(folder ? 'workbench.action.quickOpen' : 'workbench.action.showCommands')}>
    <Search size={14} />{folder ? 'Find a file' : 'Search commands'}
  </button>
  <div class="views" data-tauri-drag-region>
    <button class="clowd" aria-pressed={clowd} title="Clowd · Local AI (Ctrl+Shift+I)" on:click={() => clowd = !clowd}><Sparkles size={15} />Clowd</button>
    <button title="Toggle sidebar" aria-label="Toggle sidebar" aria-pressed={sidebar} on:click={() => executeCommand('view.toggleSidebar')}><PanelLeft size={16} /></button>
    <button title="Toggle panel" aria-label="Toggle panel" aria-pressed={panel} on:click={() => executeCommand('view.togglePanel')}><PanelBottom size={16} /></button>
    {#if desktop}
      <div class="controls">
        <button aria-label="Minimize" title="Minimize" on:click={() => desktop.minimize()}><Minus size={15} /></button>
        <button aria-label={maximized ? 'Restore' : 'Maximize'} title={maximized ? 'Restore' : 'Maximize'} on:click={() => desktop.toggleMaximize()}>
          {#if maximized}<Copy size={13} />{:else}<Square size={12} />{/if}
        </button>
        <button class="close" aria-label="Close window" title="Close window" on:click={() => desktop.close()}><X size={16} /></button>
      </div>
    {/if}
  </div>
</header>

<style>
  header {
    display:grid; grid-template-columns: minmax(145px,1fr) min(36%, 460px) minmax(308px,1fr); align-items:center;
    flex:0 0 39px; background:var(--activity-bar-bg); border-bottom:1px solid var(--color-border);
    padding:0 0 0 14px; gap:12px; user-select:none;
  }
  div, button { display:flex; align-items:center; min-width:0; }
  .project { gap:16px; }
  .views { justify-content:flex-end; gap:3px; }
  .views, .project { height:100%; }
  .controls { height:100%; margin-left:10px; }
  .controls button { width:44px; height:100%; justify-content:center; border-radius:0; }
  .controls .close:hover { background:#c42b1c; color:white; }
  .views .clowd { color:var(--highlight); margin-right:6px; font-weight:600; }
  button { border:0; border-radius:6px; background:transparent; gap:8px; padding:6px 8px; cursor:pointer; color:var(--color-text-secondary); font-size:12px; }
  span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .search { justify-content:center; background:var(--color-bg-secondary); border:1px solid var(--color-border); }
  button:hover, button[aria-pressed="true"] { color:var(--color-text); background:var(--color-bg-tertiary); }
</style>
