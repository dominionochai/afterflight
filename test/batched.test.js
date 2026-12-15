import test from 'node:test';
import assert from 'node:assert/strict';
import { source, cloud } from '../fixtures/synthetic.js';
import { fakeJira } from '../fixtures/fake-jira.js';
import { fakeForgeKvs } from '../fixtures/fake-kvs.js';
import { makeKvsStores } from '../src/kvs-adapter.js';
import { makeChunkedStore } from '../src/chunked-store.js';
import { analyse, diagnoseReport, pairFilters } from '../src/engine.js';
import { runAnalysis } from '../src/service.js';

const snapshotText = JSON.stringify(source);
const valueStore = () => makeKvsStores(fakeForgeKvs()).valueStore;
const cacheOf = (store, runKey) => makeChunkedStore({ store, key: `cloud:${runKey}` });
const countedJira = (world, options) => {
  const jira = fakeJira(world, options);
  const paths = [];
  return { request: (path, init) => { paths.push(path); return jira.request(path, init); }, paths };
};

test('pairFilters plus diagnoseReport is exactly what analyse does', () => {
  const full = analyse(source, cloud);
  const { pairs, notMigrated, ambiguousPairs } = pairFilters(source, cloud);
  assert.deepEqual(pairs.map((p) => diagnoseReport(p, source, cloud)), full.reports);
  assert.deepEqual(notMigrated, full.notMigrated);
  assert.deepEqual(ambiguousPairs, full.ambiguousPairs);
});

test('analysis runs in batches: the resume reads no Cloud twice, and the batches add up to one full run', async () => {
  const { request, paths } = countedJira(cloud);
  const store = valueStore();
  const first = await runAnalysis({ snapshotText, requestJira: request, limit: 2, cloudCache: cacheOf(store, 'run-1'), runKey: 'run-1' });
  assert.equal(first.done, false);
  assert.equal(first.offset, 2);
  assert.equal(first.total, 5);
  assert.equal(first.runKey, 'run-1');
  const afterFirstRead = paths.length;
  assert.deepEqual(first.notMigrated.map((f) => f.name), ['Legacy bugs']);

  const second = await runAnalysis({ snapshotText, requestJira: request, limit: 2, cloudCache: cacheOf(store, 'run-1'), runKey: 'run-1', offset: first.offset });
  assert.equal(paths.length, afterFirstRead);
  assert.equal(second.done, false);
  assert.equal(second.offset, 4);

  const third = await runAnalysis({ snapshotText, requestJira: request, limit: 2, cloudCache: cacheOf(store, 'run-1'), runKey: 'run-1', offset: second.offset });
  assert.equal(third.done, true);
  assert.equal(third.offset, 5);

  const full = await runAnalysis({ snapshotText, requestJira: fakeJira(cloud).request });
  assert.deepEqual(
    [first, second, third].flatMap((batch) => batch.filters).map((f) => [f.filterId, f.proposed, f.canRepair]),
    full.filters.map((f) => [f.filterId, f.proposed, f.canRepair]),
  );
});

test('a batch stops at its time budget but always analyses at least one filter', async () => {
  const first = await runAnalysis({ snapshotText, requestJira: fakeJira(cloud).request, limit: 10, timeBudgetMs: 0 });
  assert.deepEqual(first.filters.length, 1);
  assert.equal(first.done, false);
  const last = await runAnalysis({ snapshotText, requestJira: fakeJira(cloud).request, offset: 4, limit: 10, timeBudgetMs: 0 });
  assert.deepEqual(last.filters.length, 1);
  assert.equal(last.done, true);
});

test('a corrupted cache costs a fresh read, never a wrong answer, and is cleaned up when the analysis completes', async () => {
  const store = valueStore();
  await store.set('cloud:run-2:chunk:0', 'not json');
  await store.set('cloud:run-2:meta', { chunkCount: 1, chunkSize: 10, size: 8, checksums: ['deadbeef'] });
  const { request, paths } = countedJira(cloud);
  const result = await runAnalysis({ snapshotText, requestJira: request, limit: 2, cloudCache: cacheOf(store, 'run-2'), runKey: 'run-2' });
  assert.equal(result.filters.length, 2);
  assert.ok(paths.length > 0);
  const last = await runAnalysis({ snapshotText, requestJira: request, cloudCache: cacheOf(store, 'run-2'), runKey: 'run-2' });
  assert.equal(last.done, true);
  assert.equal(await store.get('cloud:run-2:meta'), undefined);
});

test('analysis no longer reads plans and boards, so its rows carry no blast radius until the steps are merged', async () => {
  const result = await runAnalysis({ snapshotText, requestJira: fakeJira(cloud).request });
  assert.equal(result.plansNote, undefined);
  assert.equal(result.boardsNote, undefined);
  assert.ok(result.filters.every((f) => f.plans === undefined && f.boards === undefined));
});
