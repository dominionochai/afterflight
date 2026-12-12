/**
 * @typedef {{ runId: string, at: string, actor: string, action: 'repair' | 'rollback', filterId: string, name: string,
 *   before: string, after: string, outcome: 'attempting' | 'applied' | 'skipped' | 'failed', message?: string, rollbackOf?: string, recovered?: boolean }} AuditEntry
 * @typedef {{ put: (key: string, value: AuditEntry) => Promise<void>,
 *   list: (prefix: string) => Promise<{ key: string, value: AuditEntry }[]> }} AuditStore
 * `put` must refuse to overwrite an existing key, so entries are append-only.
 */
const PREFIX = 'audit:';

/** @param {AuditStore} store @param {{ now?: () => Date }} [options] */
export function makeAuditLog(store, { now = () => new Date() } = {}) {
  return {
    /** @param {Omit<AuditEntry, 'at'>} entry */
    async record(entry) {
      const full = { ...entry, at: now().toISOString() };
      await store.put(`${PREFIX}${full.at}:${entry.runId}:${entry.filterId}:${entry.outcome}`, full);
      return full;
    },
    /** @returns {Promise<AuditEntry[]>} oldest first */
    async list() {
      return (await store.list(PREFIX)).map((r) => r.value).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    },
  };
}

/** Turns one run's applied repairs into reports that applyRepairs can undo: current must equal `after`. */
export function appliedRepairs(entries, runId) {
  return entries
    .filter((e) => e.runId === runId && e.action === 'repair' && e.outcome === 'applied')
    .map((e) => ({ filterId: e.filterId, name: e.name, original: e.after, proposed: e.before }));
}

/** Forge stops a function after 25 seconds, so an "attempting" entry older than this cannot belong to an invocation that is still running. */
export const RUNTIME_GRACE_MS = 2 * 60 * 1000;

const operationKey = (e) => `${e.runId}\u0000${e.action}\u0000${e.filterId}`;

/**
 * Operations that started but never wrote an outcome: the invocation died (timeout, crash, lost connection) somewhere
 * between "attempting" and the entry that would have followed it. Whether the write landed is unknown from the log alone.
 * Young entries are left out, because they may simply be running.
 * @param {AuditEntry[]} entries @param {{ now?: () => number, graceMs?: number }} [options]
 */
export function interruptedRepairs(entries, { now = Date.now, graceMs = RUNTIME_GRACE_MS } = {}) {
  const settled = new Set(entries.filter((e) => e.outcome !== 'attempting').map(operationKey));
  return entries.filter((e) => e.outcome === 'attempting' && !settled.has(operationKey(e)) && now() - Date.parse(e.at) > graceMs);
}
