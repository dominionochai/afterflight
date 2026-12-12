import test from 'node:test';
import assert from 'node:assert/strict';
import { cloud, source } from '../fixtures/synthetic.js';
import { fakeJira } from '../fixtures/fake-jira.js';
import { memoryStore, tickingClock } from '../fixtures/memory-audit-store.js';
import { interruptedRepairs, makeAuditLog, RUNTIME_GRACE_MS } from '../src/audit.js';
import { foundAnything, reconcileInterrupted } from '../src/recovery.js';
import { runApply, runRollback } from '../src/service.js';

const T0 = Date.UTC(2026, 10, 13, 12, 0, 0);
const later = (ms) => () => T0 + ms;
const LONG_AFTER = later(30 * 60 * 1000);

const entry = (over = {}) => ({ runId: 'r1', actor: 'u', action: 'repair', filterId: '20001', name: 'Billing open', before: 'old', after: 'new', ...over });
const readFrom = (jira) => ({ readJql: async (id) => jira.filters.get(id).jql });

/** A store that rejects the first write whose key matches, once, to rehearse an audit store failing at the worst moment. */
function flakyStore(rejects) {
  const store = memoryStore();
  const put = store.put.bind(store);
  let armed = true;
  store.put = async (key, value) => {
    if (armed && rejects(key)) {
      armed = false;
      throw new Error('audit store hiccup');
    }
    return put(key, value);
  };
  return store;
}

test('an operation that logged "attempting" and never an outcome is interrupted, but only once it is too old to still be running', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  await audit.record({ ...entry(), outcome: 'attempting' });
  const entries = await audit.list();
  assert.equal(interruptedRepairs(entries, { now: later(RUNTIME_GRACE_MS - 5000) }).length, 0, 'it may simply still be running');
  assert.equal(interruptedRepairs(entries, { now: later(RUNTIME_GRACE_MS + 5000) }).length, 1);
});

test('an operation with any outcome is settled, and the same filter in another run or action is a different operation', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  await audit.record({ ...entry(), outcome: 'attempting' });
  await audit.record({ ...entry(), outcome: 'applied' });
  await audit.record({ ...entry({ runId: 'r2' }), outcome: 'attempting' });
  await audit.record({ ...entry({ action: 'rollback', runId: 'r1' }), outcome: 'attempting' });
  const open = interruptedRepairs(await audit.list(), { now: LONG_AFTER });
  assert.deepEqual(open.map((e) => [e.runId, e.action]).sort(), [['r1', 'rollback'], ['r2', 'repair']]);
});

test('a write that landed but whose record was lost is recovered from the live query, and then rollback can undo it', async () => {
  const store = flakyStore((key) => key.endsWith(':20001:applied'));
  const audit = makeAuditLog(store, { now: tickingClock(T0) });
  const jira = fakeJira(cloud);
  const ran = await runApply({ snapshotText: JSON.stringify(source), requestJira: jira.request, audit, runId: 'run-1', filterIds: ['20001'], now: later(0) });
  assert.equal(ran.failed.length, 1);
  assert.match(ran.failed[0].message, /was updated, but recording it in the audit log failed/);
  const original = cloud.filters.find((f) => f.id === '20001').jql;
  assert.notEqual(jira.filters.get('20001').jql, original, 'the write really landed');
  assert.deepEqual((await audit.list()).map((e) => e.outcome), ['attempting'], 'no "failed" entry contradicts the repair that landed');

  const settled = await reconcileInterrupted({ audit, io: readFrom(jira), now: LONG_AFTER });
  assert.deepEqual(settled.recovered.map((r) => r.filterId), ['20001']);
  const recorded = (await audit.list()).at(-1);
  assert.deepEqual([recorded.outcome, recorded.recovered], ['applied', true]);

  const undone = await runRollback({ requestJira: jira.request, audit, runId: 'run-1', now: LONG_AFTER });
  assert.deepEqual(undone.done, ['20001']);
  assert.equal(jira.filters.get('20001').jql, original, 'restored to what Cloud held before the repair');
});

test('rollback settles an interrupted repair by itself, so the person does not have to know to ask', async () => {
  const store = flakyStore((key) => key.endsWith(':20001:applied'));
  const audit = makeAuditLog(store, { now: tickingClock(T0) });
  const jira = fakeJira(cloud);
  await runApply({ snapshotText: JSON.stringify(source), requestJira: jira.request, audit, runId: 'run-1', filterIds: ['20001'], now: later(0) });
  const undone = await runRollback({ requestJira: jira.request, audit, runId: 'run-1', now: LONG_AFTER });
  assert.deepEqual(undone.recovery.recovered.map((r) => r.filterId), ['20001']);
  assert.deepEqual(undone.done, ['20001']);
});

test('a write that never landed is closed as failed, so it is not left pending for ever', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  const jira = fakeJira(cloud);
  await audit.record({ ...entry({ before: jira.filters.get('20001').jql, after: 'project = SOMETHING' }), outcome: 'attempting' });
  const settled = await reconcileInterrupted({ audit, io: readFrom(jira), now: LONG_AFTER });
  assert.deepEqual(settled.released.map((r) => r.filterId), ['20001']);
  const last = (await audit.list()).at(-1);
  assert.deepEqual([last.outcome, last.recovered], ['failed', true]);
  assert.match(last.message, /still holds its original query/);
  assert.equal(foundAnything(await reconcileInterrupted({ audit, io: readFrom(jira), now: LONG_AFTER })), false, 'settling twice finds nothing the second time');
});

test('when the filter holds neither query nothing is guessed: it is reported, nothing is written, and apply holds that filter back', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  const jira = fakeJira(cloud);
  await audit.record({ ...entry({ before: 'project = A', after: 'project = B' }), outcome: 'attempting' });
  const result = await runApply({ snapshotText: JSON.stringify(source), requestJira: jira.request, audit, runId: 'run-2', filterIds: ['20001', '20002'], now: LONG_AFTER });
  assert.deepEqual(result.recovery.unresolved.map((u) => u.filterId), ['20001']);
  assert.match(result.recovery.unresolved[0].reason, /neither the query before nor the one intended/);
  assert.deepEqual(result.done, ['20002'], 'the other filter is still repaired');
  assert.ok(result.ignored.includes('20001'), 'the filter with unknown state is not written');
  assert.equal((await audit.list()).filter((e) => e.runId === 'r1').length, 1, 'the unresolved operation was not given an outcome it did not earn');
});

test('a filter that cannot be read is unresolved, not assumed either way', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  await audit.record({ ...entry(), outcome: 'attempting' });
  const settled = await reconcileInterrupted({ audit, io: { readJql: async () => { throw new Error('HTTP 500'); } }, now: LONG_AFTER });
  assert.match(settled.unresolved[0].reason, /could not be read \(HTTP 500\)/);
  assert.equal((await audit.list()).length, 1);
});

test('an operation still inside the grace period is left alone, so a run that is merely slow is never overruled', async () => {
  const audit = makeAuditLog(memoryStore(), { now: tickingClock(T0) });
  const jira = fakeJira(cloud);
  await audit.record({ ...entry({ before: jira.filters.get('20001').jql }), outcome: 'attempting' });
  const settled = await reconcileInterrupted({ audit, io: readFrom(jira), now: later(10_000) });
  assert.equal(foundAnything(settled), false);
  assert.equal((await audit.list()).length, 1);
});
