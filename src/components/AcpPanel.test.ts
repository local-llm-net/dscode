import { expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import AcpPanel from './AcpPanel.svelte';
import { launchAgent } from '../lib/acp';
import { workspaceStore } from '../stores/workspace';
import { showConfirmPrompt } from '../stores/windowPrompt';
import { closeDiff, diffStore } from '../stores/diffViewer';

vi.mock('../lib/acp', () => ({launchAgent: vi.fn()}));
vi.mock('../stores/windowPrompt', () => ({showConfirmPrompt: vi.fn()}));
vi.mock('../stores/workspace', async () => {
  const { writable } = await import('svelte/store');
  return {workspaceStore: writable({rootPath: '/project'})};
});

it('requires trust, previews agent diffs, and denies pending permissions on workspace change', async () => {
  const panel = new AcpPanel({target: document.body});
  const click = (label: string) => {
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes(label));
    expect(button?.disabled).toBe(false);
    button!.click();
  };
  try {
    vi.mocked(showConfirmPrompt).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(launchAgent).mockResolvedValue({name: 'Example', prompt: vi.fn(), cancel: vi.fn()});
    click('Connect agent');
    await tick();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Connect agent'));
    expect(launchAgent).not.toHaveBeenCalled();
    click('Connect agent');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Example'));
    const [root, args, signal, update, approve] = vi.mocked(launchAgent).mock.calls[0];
    expect([root, args]).toEqual(['/project', []]);
    const toolCall = {toolCallId: '1', title: 'Update', content: [
      {type: 'diff' as const, path: '/project/a.ts', oldText: '1', newText: '2'},
    ]};
    update({sessionUpdate: 'tool_call', ...toolCall});
    await tick();
    click('View diff');
    expect(get(diffStore)).toMatchObject({originalContent: '1', modifiedContent: '2'});
    const pending = approve({sessionId: 'example', toolCall, options: []});
    await tick();
    expect(document.body.textContent).toContain('Allow once');
    (workspaceStore as unknown as {set(value: {rootPath: string}): void}).set({rootPath: '/other'});
    await tick();
    expect(signal.aborted).toBe(true);
    expect(await pending).toBe(false);
  } finally {
    closeDiff();
    panel.$destroy();
  }
});
