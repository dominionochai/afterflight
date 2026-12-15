const LIST_PAGE = 100;

/**
 * The only place that talks to Forge KVS. The Forge APIs are passed in rather than imported, so everything here can
 * be exercised with a stand-in, and the rest of the app only ever sees the small store shape below.
 *
 * The audit store never overwrites: the log is append-only, so a repeated key is an error, not an update.
 *
 * @param {{ kvs: any, WhereConditions: any }} forge the `@forge/kvs` exports
 */
export function makeKvsStores({ kvs, WhereConditions }) {
  /** Every entry whose key starts with `prefix`, following cursors until the last page. */
  async function listByPrefix(prefix) {
    const entries = [];
    for (let cursor; ; ) {
      const query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(LIST_PAGE);
      const page = await (cursor ? query.cursor(cursor) : query).getMany();
      entries.push(...page.results);
      cursor = page.nextCursor;
      if (!cursor) return entries;
    }
  }

  return {
    auditStore: {
      put: (key, value) => kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' }),
      list: listByPrefix,
    },
    /** Plain get/set/delete over Forge KVS for chunked values (see chunked-store.js); overwrites are allowed. */
    valueStore: {
      get: (key) => kvs.get(key),
      set: (key, value) => kvs.set(key, value),
      delete: (key) => kvs.delete(key),
    },
  };
}
