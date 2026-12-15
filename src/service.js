import { analyse, applyRepairs, diagnoseReport, needsRepair, openFindings, pairFilters, verify } from './engine.js';
import { ALL_ENTITY_TYPES, filterIo, getJson as cloudGetJson, readCloudWorld, readPlans, searchIssueIds } from './cloud-reader.js';
import { compareResults } from './result-parity.js';
import { parseSnapshot } from './snapshot.js';
import { parseIdMapping } from './idmap.js';
import { readBoardConfig, readBoards, readBoardQueries, readCloudBoardIssues } from './board-readers.js';
import { compareBoardConfig, compareBoardIssues } from './board-parity.js';
import { appliedRepairs } from './audit.js';
import { foundAnything, reconcileInterrupted } from './recovery.js';
import { mapLimit } from './concurrency.js';
import { extractReferences } from './jql.js';
import { compareChecks, parseJql } from './jql-check.js';
import { explain, explainUnanalysed } from './explain.js';
import { DEFAULT_ENTITY_TYPES } from './entity-types.js';
import { unreadableBoardsNote } from './blast-radius.js';
import { randomUUID } from 'node:crypto';

/** Report-first lookups. `types` overrides DEFAULT_ENTITY_TYPES for any entity type whose Entity Type string differs. */
/** Reads from Cloud only the entity types this snapshot's queries and boards can refer to. */
function loadCloud(requestJira, source) {
  const referenced = new Set(source.filters.flatMap((f) => extractReferences(f.jql).map((r) => r.type)));
  if (source.boards?.length) ['status', 'field'].forEach((t) => referenced.add(t));
  return readCloudWorld(requestJira, ALL_ENTITY_TYPES.filter((t) => referenced.has(t)));
}

/**
 * One Cloud read per analysis, kept in a chunked store (see chunked-store.js) so resumed batches do not read it
 * again. A cache that is missing, unreadable or unwritable costs a fresh read, never a wrong answer: the world
 * is only reused when it parses as one.
 */
async function cachedCloudWorld(requestJira, source, cache) {
  if (!cache) return loadCloud(requestJira, source);
  const cached = await cache.load().then(JSON.parse).catch(() => undefined);
  if (cached && typeof cached === 'object' && Array.isArray(cached.filters)) return cached;
  const world = await loadCloud(requestJira, source);
  await cache.save(JSON.stringify(world)).catch(() => undefined);
  return world;
}

/** Atlassian's parser on each report's original and proposed JQL. @returns {Promise<Map<string, ReturnType<typeof compareChecks>>>} */
async function checkReports(requestJira, reports) {
  if (reports.length === 0) return new Map();
  const parsed = await parseJql(requestJira, [...new Set(reports.flatMap((r) => [r.original, r.proposed]))]);
  return new Map(reports.map((r) => [r.filterId, compareChecks(parsed.get(r.original), parsed.get(r.proposed))]));
}

/** Names of applied filters whose live JQL is not what we wrote, or that Atlassian's parser now objects to. */
async function unverifiedRepairs(requestJira, applied, live) {
  if (applied.length === 0) return [];
  const parsed = await parseJql(requestJira, [...new Set([...applied.map((r) => r.original), ...live.values()])]);
  return applied
    .filter((r) => {
      const current = live.get(r.filterId);
      return current !== r.proposed || compareChecks(parsed.get(r.original), parsed.get(current)).introduced.length > 0;
    })
    .map((r) => r.name);
}

function pairing(idMappingCsv, types) {
  if (!idMappingCsv) return {};
  const ids = parseIdMapping(idMappingCsv);
  const names = { ...DEFAULT_ENTITY_TYPES, ...types };
  return {
    pairById: (sourceId) => ids.get(names.filter, sourceId),
    mapId: (type, serverId) => (names[type] ? ids.get(names[type], serverId) : undefined),
  };
}

/** Forge stops a function at 25 s; the diagnosis and board loops yield well before that so the UI can resume with the next offset. */
const ANALYSIS_BATCH_MS = 10_000;
const BOARD_BATCH_MS = 10_000;

/**
 * Cloud plans that use a filter as an issue source, one step of the blast radius (`withBlastRadius` merges it
 * onto the analysis rows). Separate from analysis because the plans route is its own read: it needs a Jira
 * Premium site and the Administer Jira permission, and failing it must not fail the analysis.
 * @param {{ requestJira: import('./cloud-reader.js').RequestJira }} input
 */
export async function runPlanBlastRadius({ requestJira }) {
  try {
    return { plans: await readPlans(requestJira) };
  } catch (error) {
    return { plans: [], plansNote: `Plans were not checked (${error.message}). Reading plans needs a Jira Premium site and the Administer Jira permission.` };
  }
}

/**
 * Which boards sit on which filter, the other blast-radius step. One configuration read per board, so like the
 * analysis this is batched: call again with the returned `offset` until `done`. `usage` is `[filterId, boards]`
 * entries, safe over the bridge; a board whose configuration cannot be read is reported in `skipped`, never
 * skipped silently. The board list itself is re-read per call (one paged route).
 * @param {{ requestJira: import('./cloud-reader.js').RequestJira, offset?: number, limit?: number, timeBudgetMs?: number }} input
 */
export async function runBoardUsage({ requestJira, offset = 0, limit, timeBudgetMs = BOARD_BATCH_MS }) {
  const getJson = (path) => cloudGetJson(requestJira, path);
  try {
    const boards = await readBoards(getJson);
    const start = Math.max(0, offset);
    const last = limit === undefined ? boards.length : Math.min(boards.length, start + limit);
    const deadline = Date.now() + timeBudgetMs;
    const usage = new Map();
    const skipped = [];
    let next = start;
    while (next < last && (limit === undefined || next === start || Date.now() < deadline)) {
      const board = boards[next];
      try {
        const { filter } = await readBoardConfig(getJson, board.id);
        usage.set(String(filter.id), [...(usage.get(String(filter.id)) ?? []), board]);
      } catch (error) {
        skipped.push({ id: board.id, message: error.message });
      }
      next++;
    }
    const boardsNote = unreadableBoardsNote(skipped);
    return {
      usage: [...usage],
      skipped,
      boardsTotal: boards.length,
      offset: next,
      done: next >= boards.length,
      ...(boardsNote ? { boardsNote } : {}),
    };
  } catch (error) {
    return { usage: [], skipped: [], boardsTotal: 0, offset, done: true, boardsNote: `Boards were not checked (${error.message}).` };
  }
}

/**
 * Filter analysis. The snapshot arrives from the chunked store (see index.js); the Cloud world is read once and
 * cached in a chunked store under `runKey`, so each later batch resumes from it instead of reading Cloud again.
 *
 * Without `limit` every filter is analysed in one call (the report path). With `limit` the diagnosis is batched:
 * the call analyses filters from `offset` until the batch is full or `timeBudgetMs` has run out (Forge stops a
 * function at 25 s), and returns `done` plus the `offset` to resume from. `notMigrated` and `ambiguousPairs`
 * come from pairing, which is cheap and deterministic, so every batch returns them complete.
 *
 * Plans and board usage are separate steps (`runPlanBlastRadius`, `runBoardUsage`) merged onto the rows by
 * `withBlastRadius`, so analysis never waits on their reads.
 *
 * @param {{ snapshotText: string, requestJira: import('./cloud-reader.js').RequestJira, idMappingCsv?: string,
 *   types?: Partial<Record<string, string>>, offset?: number, limit?: number, timeBudgetMs?: number,
 *   cloudCache?: { load: () => Promise<string>, save: (value: string) => Promise<void>, remove: () => Promise<void> },
 *   runKey?: string }} input
 */
export async function runAnalysis({ snapshotText, requestJira, idMappingCsv, types, offset = 0, limit, timeBudgetMs = ANALYSIS_BATCH_MS, cloudCache, runKey = randomUUID() }) {
  const source = parseSnapshot(snapshotText);
  const cloud = await cachedCloudWorld(requestJira, source, cloudCache);
  const options = pairing(idMappingCsv, types);
  const { pairs, notMigrated, ambiguousPairs } = pairFilters(source, cloud, options);
  const start = Math.max(0, offset);
  const last = limit === undefined ? pairs.length : Math.min(pairs.length, start + limit);
  const deadline = Date.now() + timeBudgetMs;
  const batch = [];
  let next = start;
  while (next < last && (limit === undefined || batch.length === 0 || Date.now() < deadline)) {
    batch.push(diagnoseReport(pairs[next], source, cloud, options.mapId));
    next++;
  }
  let checks;
  let checkNote;
  try {
    checks = await checkReports(requestJira, batch.filter(needsRepair));
  } catch (error) {
    checkNote = `Atlassian's JQL check did not run (${error.message}), so proposed repairs are not independently checked yet.`;
  }
  const done = next >= pairs.length;
  // The cache exists to carry one analysis across batches; once the last batch is analysed it is of no further use.
  if (done && cloudCache) await cloudCache.remove().catch(() => undefined);
  return {
    runKey,
    total: pairs.length,
    offset: next,
    done,
    notMigrated,
    ambiguousPairs,
    checkNote,
    filters: batch.map((r) => ({
      filterId: r.filterId,
      name: r.name,
      original: r.original,
      proposed: r.proposed,
      canRepair: needsRepair(r),
      check: checks?.get(r.filterId),
      why: [...r.findings.map(explain).filter(Boolean), ...r.notAnalysed.map(explainUnanalysed)],
      notAnalysed: r.notAnalysed,
      open: openFindings(r).map(({ type, was, status, meant, resolvesNowTo }) => ({ type, was, status, meant, resolvesNowTo })),
    })),
  };
}

const requireAudit = (audit) => {
  if (!audit) throw new Error('An audit log is required: Afterflight does not change filters without recording who changed what.');
};

/** Wraps filter writes so each one is recorded before it happens (fail closed) and after it succeeds. */
/** In the message of an error thrown when a write landed but its record did not. Anything that sees it must not log a contradicting "failed". */
const LANDED_BUT_UNRECORDED = 'was updated, but recording it in the audit log failed';

function auditedIo(io, audit, ctx, reports) {
  const byId = new Map(reports.map((r) => [r.filterId, r]));
  return {
    readJql: io.readJql,
    writeJql: async (id, jql) => {
      const r = byId.get(id);
      const base = { ...ctx, filterId: id, name: r.name, before: r.original, after: jql };
      await audit.record({ ...base, outcome: 'attempting' });
      await io.writeJql(id, jql);
      try {
        await audit.record({ ...base, outcome: 'applied' });
      } catch (error) {
        throw new Error(`Filter ${id} ${LANDED_BUT_UNRECORDED} (${error.message}). Check the filter and the audit log before running again.`);
      }
    },
  };
}

async function recordLeftovers(audit, ctx, reports, { skipped, failed }) {
  const byId = new Map(reports.map((r) => [r.filterId, r]));
  const errors = [];
  // A write that landed but could not be recorded is left as an open "attempting" entry on purpose: logging "failed"
  // for it would contradict the live filter, and rollback would never see the repair. Reconciling settles it from the live query.
  const entries = [
    ...skipped.map((id) => ({ id, outcome: 'skipped' })),
    ...failed.filter((f) => !f.message.includes(LANDED_BUT_UNRECORDED)).map((f) => ({ id: f.filterId, outcome: 'failed', message: f.message })),
  ];
  for (const { id, outcome, message } of entries) {
    const r = byId.get(id);
    try {
      await audit.record({ ...ctx, filterId: id, name: r.name, before: r.original, after: r.proposed, outcome, ...(message ? { message } : {}) });
    } catch (error) {
      errors.push(`could not record ${outcome} for filter ${id}: ${error.message}`);
    }
  }
  return errors;
}

/**
 * Re-analyses server-side and applies only what this run proposes; JQL from the client is never trusted.
 * Afterwards only the filters this run settled are read back and judged on live state: written ones to confirm
 * the write landed, skipped ones (already holding the proposal, read during apply) to see whether the repair
 * still leaves stale references. Failed and blocked filters are never read back; their state is reported in
 * `failed` and `blocked` messages. The judgement uses the world this run analysed against, and the write guard
 * (a filter changed since analysis is never written) covers anything that changed on Cloud since.
 * @param {{ snapshotText: string, filterIds: string[], requestJira: import('./cloud-reader.js').RequestJira,
 *   audit: ReturnType<typeof import('./audit.js').makeAuditLog>, actor?: string, runId?: string,
 *   idMappingCsv?: string, types?: Partial<Record<string, string>>, now?: () => number }} input `now` is only for tests: it decides how old an unfinished write must be to count as interrupted
 */
export async function runApply({ snapshotText, filterIds, requestJira, audit, actor = 'unknown', runId = randomUUID(), idMappingCsv, types, now }) {
  requireAudit(audit);
  // An earlier run may have died between logging a write and finishing it. Settle those first, and never write over a filter whose state is still unknown.
  const recovery = await reconcileInterrupted({ audit, io: filterIo(requestJira), now });
  const held = new Set(recovery.unresolved.map((u) => u.filterId));
  const source = parseSnapshot(snapshotText);
  const options = pairing(idMappingCsv, types);
  const cloud = await loadCloud(requestJira, source);
  const { reports } = analyse(source, cloud, options);
  const chosen = reports.filter((r) => needsRepair(r) && filterIds.includes(r.filterId) && !held.has(r.filterId));
  const ctx = { runId, actor, action: 'repair' };

  let checks;
  let checkError;
  try {
    checks = await checkReports(requestJira, chosen);
  } catch (error) {
    checkError = error.message;
  }
  const allowed = [];
  const blocked = [];
  for (const r of chosen) {
    const check = checks?.get(r.filterId);
    const message = !check ? `Atlassian's JQL check could not run (${checkError}), so nothing was written.`
      : check.introduced.length ? `Atlassian's JQL check found new problems in the proposed query, so nothing was written: ${check.introduced.join(' | ')}`
        : undefined;
    if (message) blocked.push({ filterId: r.filterId, name: r.name, message });
    else allowed.push(r);
  }

  const io = filterIo(requestJira);
  const result = await applyRepairs(allowed, auditedIo(io, audit, ctx, allowed));
  const failed = [...result.failed, ...blocked];
  const auditErrors = await recordLeftovers(audit, ctx, chosen, { skipped: result.skipped, failed });

  const written = allowed.filter((r) => result.done.includes(r.filterId));
  const settled = [...written, ...allowed.filter((r) => result.skipped.includes(r.filterId))];
  let unverified = [];
  let verifyNote;
  let stillStale = [];
  try {
    // Read back only the written filters; skipped ones were read during apply and already hold the proposal.
    const live = new Map(await mapLimit(written, 5, async (r) => [r.filterId, await io.readJql(r.filterId)]));
    unverified = await unverifiedRepairs(requestJira, written, live);
    stillStale = settled
      .filter((r) => verify({ ...r, proposed: live.get(r.filterId) ?? r.proposed }, source, cloud, options.mapId).hasStaleReferences)
      .map((r) => r.name);
  } catch (error) {
    verifyNote = `Live verification did not run (${error.message}).`;
  }
  const chosenIds = new Set(chosen.map((r) => r.filterId));
  return {
    runId,
    done: result.done,
    skipped: result.skipped,
    failed,
    auditErrors,
    unverified,
    ...(foundAnything(recovery) ? { recovery } : {}),
    verifyNote,
    ignored: filterIds.filter((id) => !chosenIds.has(id)),
    stillStale,
  };
}

/**
 * Restores the JQL a repair run replaced, filter by filter. A filter edited since the repair is left alone and reported.
 * @param {{ requestJira: import('./cloud-reader.js').RequestJira, audit: ReturnType<typeof import('./audit.js').makeAuditLog>,
 *   runId: string, actor?: string, rollbackRunId?: string }} input
 */
export async function runRollback({ requestJira, audit, runId, actor = 'unknown', rollbackRunId = randomUUID(), now }) {
  requireAudit(audit);
  // A repair whose completion was never recorded cannot be rolled back until it is settled, so settle first.
  const recovery = await reconcileInterrupted({ audit, io: filterIo(requestJira), now });
  const held = new Set(recovery.unresolved.filter((u) => u.runId === runId).map((u) => u.filterId));
  const reports = appliedRepairs(await audit.list(), runId).filter((r) => !held.has(r.filterId));
  if (reports.length === 0) {
    throw new Error(held.size
      ? `Nothing in run ${runId} could be rolled back: ${held.size} repair(s) were interrupted and the filter now holds neither query. Check them by hand.`
      : `No applied repairs were found for run ${runId}. Check the run ID in the audit log.`);
  }
  const ctx = { runId: rollbackRunId, actor, action: 'rollback', rollbackOf: runId };
  const result = await applyRepairs(reports, auditedIo(filterIo(requestJira), audit, ctx, reports));
  const auditErrors = await recordLeftovers(audit, ctx, reports, result);
  return { runId: rollbackRunId, rollbackOf: runId, ...result, auditErrors, ...(foundAnything(recovery) ? { recovery } : {}) };
}

const customFieldId = (value) => (value !== undefined && /^\d+$/.test(value) ? `customfield_${value}` : value);

function nameMapper(source, cloud, type) {
  return (sourceId) => {
    const named = (source.entities[type] ?? []).find((e) => e.id === sourceId);
    if (!named) return undefined;
    const matches = (cloud.entities[type] ?? []).filter((e) => e.name.toLowerCase() === named.name.toLowerCase());
    return matches.length === 1 ? matches[0].id : undefined;
  };
}

/**
 * Compares each exported DC board with its Cloud counterpart. Boards, filters, fields, statuses and issues are
 * mapped through the JCMA ID Mapping Report; a status without a report row falls back to a unique name match.
 * `types` optionally overrides DEFAULT_ENTITY_TYPES when a report names an entity type differently.
 * @param {{ snapshotText: string, idMappingCsv: string, types?: Partial<Record<string, string>>,
 *   requestJira: import('./cloud-reader.js').RequestJira }} input
 */
export async function runBoardParity({ snapshotText, idMappingCsv, types, requestJira }) {
  if (!idMappingCsv) {
    throw new Error('Board comparison needs the JCMA ID Mapping Report (CSV). Download it from the Logs and Reports tab of your migration in JCMA.');
  }
  const names = { ...DEFAULT_ENTITY_TYPES, ...types };
  const source = parseSnapshot(snapshotText);
  const ids = parseIdMapping(idMappingCsv);
  const cloud = await loadCloud(requestJira, source);
  const getJson = (path) => cloudGetJson(requestJira, path);
  const statusByName = nameMapper(source, cloud, 'status');
  const fieldByName = nameMapper(source, cloud, 'field');
  const statusMap = (id) => ids.get(names.status, id) ?? statusByName(id);
  const map = {
    filter: (id) => ids.get(names.filter, id),
    status: statusMap,
    field: (id) => customFieldId(ids.get(names.field, id) ?? ids.get(names.field, id.replace(/^customfield_/, ''))) ?? fieldByName(id),
  };
  const results = [];
  for (const board of source.boards) {
    const cloudBoardId = ids.get(names.board, board.id);
    if (cloudBoardId === undefined) {
      results.push({ boardId: board.id, name: board.name, status: 'board-not-mapped' });
      continue;
    }
    const [config, { issues }] = await Promise.all([readBoardConfig(getJson, cloudBoardId), readCloudBoardIssues(getJson, cloudBoardId)]);
    results.push({
      boardId: board.id,
      name: board.name,
      cloudBoardId,
      status: 'compared',
      sourceTruncated: board.issueTotal !== undefined && board.issues.length < board.issueTotal,
      configFindings: compareBoardConfig(board.config, config, map),
      issues: compareBoardIssues(board.issues, issues, {
        mapIssue: (id) => ids.get(names.issue, id),
        mapStatus: statusMap,
        cloudBoardStatusIds: new Set(config.columnConfig.columns.flatMap((c) => c.statuses.map((s) => s.id))),
      }),
    });
  }
  return results;
}

/**
 * Read-only: runs every Cloud quick filter and Kanban sub-query through Atlassian's JQL parser and lists the ones with
 * problems. With no Data Center source for these, it can only see references that no longer resolve, not ones that
 * now mean something else. Cloud has no documented write route for quick filters, so every fix is manual.
 * @param {{ requestJira: import('./cloud-reader.js').RequestJira }} input
 */
export async function runBoardQueryCheck({ requestJira }) {
  const { boards, skipped } = await readBoardQueries((path) => cloudGetJson(requestJira, path));
  const items = boards.flatMap((b) => [
    ...(b.subQuery ? [{ kind: 'sub-query', boardId: b.id, boardName: b.name, name: 'Kanban sub-query', jql: b.subQuery }] : []),
    ...b.quickFilters.filter((q) => q.jql).map((q) => ({ kind: 'quick-filter', boardId: b.id, boardName: b.name, name: q.name, jql: q.jql })),
  ]);
  const parsed = items.length ? await parseJql(requestJira, [...new Set(items.map((i) => i.jql))]) : new Map();
  const findings = items
    .map((i) => ({ ...i, problems: [...parsed.get(i.jql).errors, ...parsed.get(i.jql).warnings] }))
    .filter((i) => i.problems.length > 0);
  return {
    checked: items.length,
    findings,
    note: skipped.length ? `Could not read ${skipped.length} board(s) (${skipped.map((s) => s.id).join(', ')}), so their quick filters were not checked.` : undefined,
  };
}

/**
 * For every paired filter that has an exported Data Center result: what Cloud returns for the filter as migrated, and what it
 * would return after the proposed repair. The repaired query is searched as text, so nothing is written to preview it.
 * Both sides only see what their signed-in user may browse, so run the export and the app as administrators.
 * @param {{ snapshotText: string, requestJira: import('./cloud-reader.js').RequestJira, idMappingCsv?: string, types?: Partial<Record<string, string>> }} input
 */
export async function runResultParity({ snapshotText, requestJira, idMappingCsv, types }) {
  const source = parseSnapshot(snapshotText);
  const options = pairing(idMappingCsv, types);
  const names = { ...DEFAULT_ENTITY_TYPES, ...types };
  const ids = idMappingCsv ? parseIdMapping(idMappingCsv) : undefined;
  const mapIssue = ids ? (id) => ids.get(names.issue, id) : undefined;
  const { reports } = analyse(source, await loadCloud(requestJira, source), options);
  const resultsOf = new Map(source.filters.map((f) => [f.jql, f.results]));
  const out = [];
  for (const r of reports) {
    const sourceResult = resultsOf.get(r.sourceJql);
    if (!sourceResult) continue;
    const check = async (jql) => {
      try {
        return compareResults(sourceResult, await searchIssueIds(requestJira, jql), mapIssue);
      } catch (error) {
        return { status: 'unknown', basis: 'counts', sourceTotal: sourceResult.total, reason: error.message };
      }
    };
    out.push({
      filterId: r.filterId,
      name: r.name,
      sourceTotal: sourceResult.total,
      asMigrated: await check(r.original),
      ...(needsRepair(r) ? { afterRepair: await check(r.proposed) } : {}),
    });
  }
  return out;
}
