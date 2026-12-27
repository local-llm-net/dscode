import { afterEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { tick } from 'svelte';
import { invoke } from '@tauri-apps/api/core';
import { diffStore } from '../stores/diffViewer';
import { showConfirmPrompt } from '../stores/windowPrompt';
import ProjectAgent from './ProjectAgent.svelte';

const state = vi.hoisted(() => ({
  text: 'old', edit: vi.fn(() => true), save: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({invoke: vi.fn(), Channel: class {}}));
vi.mock('../lib/open-document', () => ({openDocument: async () => true}));
vi.mock('../stores/windowPrompt', () => ({showConfirmPrompt: vi.fn()}));
vi.mock('../stores/workspace', () => ({
  workspaceStore: {subscribe(fn: (v: unknown) => void) {fn({rootPath: '/project'}); return () => {}; }},
}));
vi.mock('../stores/editor', () => ({
  editorStore: {
    saveFile: state.save,
    subscribe(fn: (v: unknown) => void) {
      fn({
        openFiles: new Map([['/project/a.ts', {state: 'Open'}]]),
        monacoInstance: {
          getModel: () => ({uri: {fsPath: '/project/a.ts'}, getValue: () => state.text, getFullModelRange: () => ({})}),
          executeEdits: state.edit, pushUndoStop: vi.fn(), getRawOptions: () => ({}),
        },
      });
      return () => {};
    },
  },
}));

let agent: ProjectAgent;
async function press(text: string) {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!;
  expect(button?.disabled, document.body.textContent ?? '').toBe(false);
  button.click();
  await tick();
  await tick();
}
afterEach(() => {
  agent.$destroy();
  diffStore.set(null);
  vi.resetAllMocks();
});

it.each([false, true])('reviews separate diffs, checks saved text and gates tests on approval (stale: %s)', async stale => {
  state.text = 'old';
  state.edit.mockReturnValue(true);
  let calls = 0;
  vi.mocked(invoke).mockImplementation(async cmd => {
    if (cmd === 'search_files') return [{path: '/project/a.ts'}, {path: '/project/b.ts'}];
    if (cmd === 'list_directory') return ['package.json'];
    if (cmd === 'agent_read') return 'old';
    if (cmd === 'get_file_language') return 'typescript';
    if (cmd === 'agent_test') return {output: 'failed assertion', code: 1};
    if (cmd === 'clowd_chat') return calls++ === 0 ? '{"read":[0,1]}' :
      JSON.stringify({summary: 'Update both', edits: [0, 1].map(id => ({id, find: 'old', replace: 'new'}))});
  });
  agent = new ProjectAgent({target: document.body, props: {ready: true, busy: false, goal: 'Update both'}});
  await press('Find relevant files');
  expect(calls).toBe(0);
  await press('Run agent');
  await vi.waitFor(() => expect(document.querySelectorAll('.change')).toHaveLength(2));
  await press('Review');
  await vi.waitFor(() => expect(get(diffStore)?.modifiedContent).toBe('new'));
  expect(state.edit).not.toHaveBeenCalled();
  if (stale) state.text = 'newer';
  get(diffStore)?.apply?.();
  await vi.waitFor(() => expect(document.body.textContent).toContain(stale ? 'No edit applied' : 'Saved a.ts'));
  expect(state.edit).toHaveBeenCalledTimes(stale ? 0 : 1);
  expect(state.save).toHaveBeenCalledTimes(stale ? 0 : 1);
  vi.mocked(showConfirmPrompt).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await press('npm test');
  expect(invoke).not.toHaveBeenCalledWith('agent_test', expect.anything());
  await press('npm test');
  await vi.waitFor(() => expect(document.body.textContent).toContain('Failed · Exit 1'));
  expect(document.body.textContent).toContain('failed assertion');
});
