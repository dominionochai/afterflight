import test from 'node:test';
import assert from 'node:assert/strict';
import { makeKvsStores } from '../src/kvs-adapter.js';
import { makeAuditLog } from '../src/audit.js';
import { fakeForgeKvs } from '../fixtures/fake-kvs.js';

test('the audit store refuses to overwrite, so an entry can never be rewritten', async () => {
  const forge = fakeForgeKvs();
  const { auditStore } = makeKvsStores(forge);
  await auditStore.put('audit:1', { a: 1 });
  await assert.rejects(auditStore.put('audit:1', { a: 2 }), /KEY_ALREADY_EXISTS/);
  assert.deepEqual(forge.data.get('audit:1'), { a: 1 });
  assert.deepEqual(forge.calls.find(([name]) => name === 'set')[2], { keyPolicy: 'FAIL_IF_EXISTS' });
});

test('listing follows cursors past the page size and returns only keys under the prefix', async () => {
  const forge = fakeForgeKvs();
  const { auditStore } = makeKvsStores(forge);
  for (let i = 0; i < 250; i++) await auditStore.put(`audit:${String(i).padStart(3, '0')}`, { i });
  await auditStore.put('other:1', {});
  const listed = await auditStore.list('audit:');
  assert.equal(listed.length, 250);
  assert.equal(new Set(listed.map((e) => e.key)).size, 250, 'no key is returned twice across pages');
  assert.ok(listed.every((e) => e.key.startsWith('audit:')));
  assert.equal(forge.calls.filter(([name]) => name === 'query').length, 3, '100 + 100 + 50');
});

test('the audit log works end to end over the adapter', async () => {
  const { auditStore } = makeKvsStores(fakeForgeKvs());
  const audit = makeAuditLog(auditStore);
  await audit.record({ runId: 'r', actor: 'a', action: 'repair', filterId: '1', name: 'F', before: 'x', after: 'y', outcome: 'applied' });
  assert.equal((await audit.list()).length, 1);
});
