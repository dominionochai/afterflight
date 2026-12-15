import { createHash } from 'node:crypto';

/** Characters per chunk: one invoke payload and one KVS value each stay far below their limits (500 KB, 240 KiB). */
export const CHUNK_SIZE = 50_000;

const checksumOf = (chunk) => createHash('sha256').update(chunk, 'utf8').digest('hex');

/**
 * Storage for a value too big for one invoke payload or one KVS value: it is split into chunks that are stored
 * one invoke at a time, then committed with a checksummed meta record written last, so an interrupted upload
 * never looks complete. `store` is `{ get, set, delete }` over string keys (see `makeKvsStores`); everything
 * under one `key` belongs to one stored value, and two stores with different keys never collide.
 * @param {{ store: { get: (key: string) => Promise<any>, set: (key: string, value: any) => Promise<void>,
 *   delete: (key: string) => Promise<void> }, key: string, chunkSize?: number }} input
 */
export function makeChunkedStore({ store, key, chunkSize = CHUNK_SIZE }) {
  const metaKey = `${key}:meta`;
  const chunkKey = (index) => `${key}:chunk:${index}`;

  const wholeNumber = (value, what) => {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`${what} must be a whole number of 0 or more, got ${JSON.stringify(value)}.`);
    }
  };

  const put = async (index, chunk) => {
    wholeNumber(index, 'The chunk index');
    if (typeof chunk !== 'string') {
      throw new Error(`Chunk ${index} must be a string, got ${chunk === null ? 'null' : typeof chunk}.`);
    }
    await store.set(chunkKey(index), chunk);
  };

  const finalize = async (chunkCount, size) => {
    wholeNumber(chunkCount, 'The chunk count');
    wholeNumber(size, 'The size');
    const chunks = [];
    for (let i = 0; i < chunkCount; i++) {
      const chunk = await store.get(chunkKey(i));
      if (typeof chunk !== 'string') throw new Error(`Chunk ${i} of ${chunkCount} is missing. Store the value again.`);
      chunks.push(chunk);
    }
    const joined = chunks.join('');
    if (joined.length !== size) {
      throw new Error(`The chunks add up to ${joined.length} characters, expected ${size}. Store the value again.`);
    }
    const previous = await store.get(metaKey);
    await store.set(metaKey, { chunkCount, chunkSize, size: joined.length, checksums: chunks.map(checksumOf) });
    for (let i = chunkCount; i < (previous?.checksums?.length ?? 0); i++) await store.delete(chunkKey(i));
  };

  const load = async () => {
    const meta = await store.get(metaKey);
    if (!meta || !Array.isArray(meta.checksums)) {
      throw new Error('Nothing is stored under this key yet. Store the value first.');
    }
    const chunks = [];
    for (let i = 0; i < meta.checksums.length; i++) {
      const chunk = await store.get(chunkKey(i));
      if (typeof chunk !== 'string' || checksumOf(chunk) !== meta.checksums[i]) {
        throw new Error(`Chunk ${i} of ${meta.checksums.length} is missing or does not match its checksum. Store the value again.`);
      }
      chunks.push(chunk);
    }
    return chunks.join('');
  };

  const remove = async () => {
    const meta = await store.get(metaKey);
    if (meta?.checksums) {
      for (let i = 0; i < meta.checksums.length; i++) await store.delete(chunkKey(i));
    }
    await store.delete(metaKey);
  };

  return {
    /** Stores one chunk. Overwrites, so storing a snapshot again replaces the old bytes chunk by chunk. */
    put,

    /**
     * The commit point: verifies every chunk is present and the chunks add up to the uploaded size, then writes
     * the checksummed meta record and removes the chunks a smaller previous value left behind.
     * @param {number} chunkCount @param {number} size the total character count the uploader split
     */
    finalize,

    /**
     * Reassembles the value, verifying every chunk against its checksum in the meta record. A chunk that is
     * missing or altered (an interrupted or corrupted write) is named, never served.
     */
    load,

    /** Removes the meta record and every chunk it names. Missing keys are not an error. */
    remove,

    /** Stores a whole value in one call: chunks it, commits it, prunes leftovers. For values already in hand. */
    async save(value) {
      if (typeof value !== 'string') throw new Error(`The stored value must be a string, got ${value === null ? 'null' : typeof value}.`);
      const count = Math.ceil(value.length / chunkSize);
      for (let i = 0; i < count; i++) await put(i, value.slice(i * chunkSize, i * chunkSize + chunkSize));
      await finalize(count, value.length);
    },
  };
}
