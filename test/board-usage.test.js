import test from 'node:test';
import assert from 'node:assert/strict';
import { source, cloud } from '../fixtures/synthetic.js';
import { fakeJira } from '../fixtures/fake-jira.js';
import { readBoardFilterUsage } from '../src/board-readers.js';
import { runAnalysis, runBoardUsage } from '../src/service.js';
import { withBlastRadius, unreadableBoardsNote } from '../src/blast-radius.js';
import { buildIntegrityReport } from '../src/report.js';

// SYNTHETIC boards: shapes follow the documented board configuration response, ids are made up.
const config = (filterId) => ({ filter: { id: filterId }, columnConfig: { columns: [] } });
const BOARDS = {
  70: { name: 'Billing board', config: config('20001'), issues: [] },
  71: { name: 'Team board', config: config('20002'), issues: [] },
  72: { name: 'Billing kanban', config: config('20001'), issues: [] },
  73: { name: 'Locked board', config: config('20003'), issues: [] },
};
const snapshotText = JSON.stringify(source);
const getJsonOver = (request) => async (path) => (await request(path)).json();

test('readBoardFilterUsage groups boards by filter across pages and reports unreadable boards', async () => {
  const jira = fakeJira(cloud, { pageSize: 2, boards: BOARDS, brokenBoards: ['73'] });
  const { usage, skipped } = await readBoardFilterUsage(getJsonOver(jira.request));
  assert.deepEqual(usage.get('20001').map((b) => b.name), ['Billing board', 'Billing kanban']);
  assert.deepEqual(usage.get('20002').map((b) => b.name), ['Team board']);
  assert.equal(usage.has('20003'), false);
  assert.deepEqual(skipped.map((s) => s.id), ['73']);
});

test('board usage is its own batched step: two calls cover what analysis used to do inline', async () => {
  const jira = fakeJira(cloud, { pageSize: 2, boards: BOARDS });
  const analysis = await runAnalysis({ snapshotText, requestJira: jira.request });
  assert.ok(analysis.filters.every((f) => f.boards === undefined));
  const first = await runBoardUsage({ requestJira: jira.request, limit: 2 });
  assert.equal(first.done, false);
  assert.equal(first.offset, 2);
  assert.equal(first.boardsTotal, 4);
  const second = await runBoardUsage({ requestJira: jira.request, limit: 2, offset: first.offset });
  assert.equal(second.done, true);
  const merged = withBlastRadius(analysis, { usage: [...first.usage, ...second.usage] });
  const boardsOf = (name) => merged.filters.find((f) => f.name === name).boards.map((b) => b.name);
  assert.deepEqual(boardsOf('Billing open'), ['Billing board', 'Billing kanban']);
  assert.deepEqual(boardsOf('Team work'), ['Team board']);
  assert.deepEqual(boardsOf('Points'), []);
});

test('an unreadable board is named in a note instead of being dropped silently', async () => {
  const jira = fakeJira(cloud, { boards: BOARDS, brokenBoards: ['73'] });
  const step = await runBoardUsage({ requestJira: jira.request });
  assert.match(step.boardsNote, /Could not read the configuration of 1 board\(s\) \(73\)/);
  const merged = withBlastRadius(await runAnalysis({ snapshotText, requestJira: jira.request }), step);
  assert.ok(buildIntegrityReport({ generatedAt: 'x', analysis: merged }).caveats.some((c) => c.startsWith('Could not read the configuration')));
  assert.equal(unreadableBoardsNote([]), undefined);
});

test('a site with no boards gives empty lists and no note', async () => {
  const step = await runBoardUsage({ requestJira: fakeJira(cloud).request });
  assert.equal(step.done, true);
  assert.deepEqual(step.usage, []);
  assert.equal(step.boardsNote, undefined);
});
