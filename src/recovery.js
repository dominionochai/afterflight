import { interruptedRepairs } from './audit.js';

const summary = ({ runId, action, filterId, name }) => ({ runId, action, filterId, name });

/**
 * Settles operations the audit log shows as started but never finished, by asking Jira what the filter holds now.
 * The log recorded the intent (`before` and `after`) before the write, so the live query tells which way it went:
 *
 *  - it equals `after`: the write landed, only its record was lost. The completion is recorded now, marked `recovered`,
 *    which is what makes the repair visible to rollback again;
 *  - it equals `before`: the write never landed. The operation is closed as failed, so it is not pending forever;
 *  - anything else: someone or something changed it, or Jira normalised the query on save. That is a human's call,
 *    so nothing is recorded and the filter is reported as unresolved.
 *
 * @param {{ audit: ReturnType<typeof import('./audit.js').makeAuditLog>, io: { readJql: (id: string) => Promise<string> }, now?: () => number }} input
 */
export async function reconcileInterrupted({ audit, io, now = Date.now }) {
  const result = { recovered: [], released: [], unresolved: [] };
  for (const orphan of interruptedRepairs(await audit.list(), { now })) {
    let live;
    try {
      live = await io.readJql(orphan.filterId);
    } catch (error) {
      result.unresolved.push({ ...summary(orphan), reason: `the filter could not be read (${error.message})` });
      continue;
    }
    const entry = {
      runId: orphan.runId,
      actor: orphan.actor,
      action: orphan.action,
      filterId: orphan.filterId,
      name: orphan.name,
      before: orphan.before,
      after: orphan.after,
      ...(orphan.rollbackOf ? { rollbackOf: orphan.rollbackOf } : {}),
      recovered: true,
    };
    if (live === orphan.after) {
      await audit.record({ ...entry, outcome: 'applied', message: 'Recovered: the operation started and its completion was never recorded, but the filter holds the intended query.' });
      result.recovered.push(summary(orphan));
    } else if (live === orphan.before) {
      await audit.record({ ...entry, outcome: 'failed', message: 'Interrupted before the write landed: the filter still holds its original query.' });
      result.released.push(summary(orphan));
    } else {
      result.unresolved.push({ ...summary(orphan), live, reason: 'the filter holds neither the query before nor the one intended. It was changed since, or Jira rewrote it on save.' });
    }
  }
  return result;
}

/** True when reconciling found anything to report. */
export const foundAnything = ({ recovered, released, unresolved }) => recovered.length + released.length + unresolved.length > 0;
