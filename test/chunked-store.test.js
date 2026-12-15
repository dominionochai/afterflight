import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fakeForgeKvs } from '../fixtures/fake-kvs.js';
import { makeKvsStores } from '../src/kvs-adapter.js';
import { makeChunkedStore, CHUNK_SIZE } from '../src/chunked-store.js';

const valueStoreOf = () => makeKvsStores(fakeForgeKvs()).valueStore;
const storeOf = (store, key = 'snapshot') => makeChunkedStore({ store, key, chunkSize: 10 });

test('a value split into chunks reassembles exactly, and every chunk is verified against its checksum', async () => {
  const store = valueStoreOf();
  const chunked = storeOf(store);
  const text = 'abcdefghij'.repeat(3);
  for (let i = 0; i < 3; i++) await chunked.put(i, text.slice(i * 10, i * 10 + 10));
  await chunked.finalize(3, text.length);
  assert.equal(await chunked.load(), text);
  await store.set('snapshot:chunk:1', 'tampered!!');
  await assert.rejects(chunked.load(), /Chunk 1 of 3 is missing or does not match its checksum/);
});

test('finalizing without every chunk, or with the wrong size, commits nothing', async () => {
  const store = valueStoreOf();
  const chunked = storeOf(store);
  await chunked.put(0, 'abcdefghij');
  await assert.rejects(chunked.finalize(2, 20), /Chunk 1 of 2 is missing/);
  await assert.rejects(chunked.finalize(1, 99), /add up to 10 characters, expected 99/);
  await assert.rejects(chunked.load(), /Nothing is stored under this key yet/);
});

test('storing a shorter value removes the leftover chunks of the longer one', async () => {
  const store = valueStoreOf();
  const chunked = storeOf(store);
  for (const [i, chunk] of ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd'].entries()) await chunked.put(i, chunk);
  await chunked.finalize(4, 40);
  for (const [i, chunk] of ['eeeeeeeeee', 'ffffffffff'].entries()) await chunked.put(i, chunk);
  await chunked.finalize(2, 20);
  assert.equal(await chunked.load(), 'eeeeeeeeeeffffffffff');
  assert.equal(await store.get('snapshot:chunk:2'), undefined);
  assert.equal(await store.get('snapshot:chunk:3'), undefined);
});

test('two stores with different keys never collide, and remove clears everything', async () => {
  const store = valueStoreOf();
  const a = storeOf(store, 'snapshot');
  const b = storeOf(store, 'cloud:run-1');
  await a.put(0, 'snapshot text');
  await a.finalize(1, 13);
  await b.put(0, 'cached world');
  await b.finalize(1, 12);
  assert.equal(await a.load(), 'snapshot text');
  assert.equal(await b.load(), 'cached world');
  await b.remove();
  await assert.rejects(b.load(), /Nothing is stored under this key yet/);
  assert.equal(await a.load(), 'snapshot text');
});

test('chunks are validated: a non-string chunk and a bad index are refused', async () => {
  const chunked = storeOf(valueStoreOf());
  await assert.rejects(chunked.put(0, 42), /Chunk 0 must be a string/);
  await assert.rejects(chunked.put(-1, 'x'), /chunk index/);
  await assert.rejects(chunked.finalize(1.5, 1), /chunk count/);
});

test('the frontend splits at the same chunk size the store commits', async () => {
  const jsx = await readFile(new URL('../src/frontend/index.jsx', import.meta.url), 'utf8');
  assert.match(jsx, new RegExp(`const CHUNK_SIZE = ${String(CHUNK_SIZE).replace(/(\d)(?=(\d{3})+$)/g, '$1_')};`));
});
