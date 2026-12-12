// SYNTHETIC: a stand-in for the parts of @forge/kvs the adapter uses, built from Forge's documented call shapes
// (get, set with a key policy, delete, and query().where().limit().cursor().getMany() returning { results, nextCursor }).
// It has never been compared with the real service, so passing against it proves the adapter's own logic only.
export function fakeForgeKvs() {
  const data = new Map();
  const calls = [];
  const kvs = {
    async get(key) {
      calls.push(['get', key]);
      return data.get(key);
    },
    async set(key, value, options) {
      calls.push(['set', key, options]);
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && data.has(key)) throw new Error(`KEY_ALREADY_EXISTS ${key}`);
      data.set(key, structuredClone(value));
    },
    async delete(key) {
      calls.push(['delete', key]);
      data.delete(key);
    },
    query() {
      const q = { prefix: '', size: 10, after: 0 };
      const chain = {
        where: (_field, condition) => ((q.prefix = condition.prefix), chain),
        limit: (n) => ((q.size = n), chain),
        cursor: (c) => ((q.after = Number(c)), chain),
        async getMany() {
          calls.push(['query', q.prefix, q.after]);
          const keys = [...data.keys()].filter((k) => k.startsWith(q.prefix)).sort();
          const page = keys.slice(q.after, q.after + q.size);
          const next = q.after + q.size;
          return { results: page.map((key) => ({ key, value: structuredClone(data.get(key)) })), nextCursor: next < keys.length ? String(next) : undefined };
        },
      };
      return chain;
    },
  };
  const WhereConditions = { beginsWith: (prefix) => ({ prefix }) };
  return { kvs, WhereConditions, data, calls };
}
