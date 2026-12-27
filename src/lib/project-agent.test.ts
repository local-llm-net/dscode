import { expect, it } from 'vitest';
import { agentPrompt, candidates, parseAction } from './project-agent';

const files = [
  {name: 'a.ts', path: '/repo/a.ts', text: 'one two'},
  {name: 'b.ts', path: '/repo/b.ts', text: 'three four'},
];

it('ranks matching source files, omits hidden paths and sends only requested contents', () => {
  const paths = ['a.ts', 'src/routes.ts', '.config/foo.ts', '../escape.rs', 'secret.ts', '.env', 'node_modules/a.ts'];
  expect(candidates('C:\\repo', paths.map(p => `C:\\repo\\${p}`), 'update routes').map(f => f.name))
    .toEqual(['src/routes.ts', 'a.ts']);
  const [{content}] = agentPrompt('fix', files, new Set([0]));
  expect(content).toContain('one two');
  expect(content).not.toContain('three four');
  expect(content).not.toContain('/repo/');
});

it('groups precise non-overlapping edits against the original file', () => {
  const result = parseAction(JSON.stringify({summary: 'Update', edits: [
    {id: 0, find: 'one', replace: 'longer'},
    {id: 1, find: 'four', replace: 'five'},
    {id: 0, find: 'two', replace: 'second'},
  ]}), files, new Set([0, 1]));
  expect(result.changes?.map(item => item.proposed)).toEqual(['longer second', 'three five']);
});

it('rejects unapproved reads, unread targets, overlapping edits and ambiguous matches', () => {
  const loaded = new Set([0]);
  expect(() => parseAction('{"read":[3]}', files, loaded)).toThrow();
  expect(() => parseAction('{"read":[0]}', files, loaded)).toThrow();
  for (const edits of [
    [{id: 1, find: 'three', replace: 'a'}],
    [{id: 0, find: 'o', replace: 'a'}],
    [{id: 0, find: 'one', replace: 'x'}, {id: 0, find: 'ne', replace: 'z'}],
  ]) expect(() => parseAction(JSON.stringify({summary: 'Update', edits}), files, loaded)).toThrow();
});
