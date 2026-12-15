import Resolver from '@forge/resolver';
import api, { assumeTrustedRoute } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { randomUUID } from 'node:crypto';
import { makeAuditLog } from './audit.js';
import { makeKvsStores } from './kvs-adapter.js';
import { makeChunkedStore } from './chunked-store.js';
import { withBlastRadius } from './blast-radius.js';
import { reconcileInterrupted } from './recovery.js';
import { filterIo } from './cloud-reader.js';
import { withRetry } from './retry.js';
import { buildIntegrityReport, renderMarkdown } from './report.js';
import { runAnalysis, runApply, runBoardParity, runBoardQueryCheck, runBoardUsage, runPlanBlastRadius, runResultParity, runRollback } from './service.js';

const RUNTIME_BUDGET_MS = 20_000;
const rawJira = (path, init) => api.asUser().requestJira(assumeTrustedRoute(path), init);
const jira = () => withRetry(rawJira, { deadline: Date.now() + RUNTIME_BUDGET_MS });

const { auditStore, valueStore } = makeKvsStores({ kvs, WhereConditions });
const audit = makeAuditLog(auditStore);
const snapshots = makeChunkedStore({ store: valueStore, key: 'snapshot' });
const actorOf = (context) => context.accountId ?? 'unknown';

// A run key names the Cloud-world cache in KVS, so it is validated against this shape instead of trusted from the client.
const safeRunKey = (runKey) => (/^[\w-]{1,64}$/.test(runKey ?? '') ? runKey : randomUUID());
const cloudCacheOf = (runKey) => makeChunkedStore({ store: valueStore, key: `cloud:${runKey}` });
const withSnapshot = async (payload) => ({ ...payload, snapshotText: await snapshots.load() });

const resolver = new Resolver();
resolver.define('snapshotChunk', ({ payload }) => snapshots.put(payload.index, payload.chunk));
resolver.define('snapshotFinalize', ({ payload }) => snapshots.finalize(payload.chunkCount, payload.size));
resolver.define('analyse', async ({ payload }) => {
  const runKey = safeRunKey(payload.runKey);
  return runAnalysis({
    ...(await withSnapshot(payload)),
    requestJira: jira(),
    offset: payload.offset,
    limit: payload.limit,
    cloudCache: cloudCacheOf(runKey),
    runKey,
  });
});
resolver.define('planBlastRadius', () => runPlanBlastRadius({ requestJira: jira() }));
resolver.define('boardUsage', ({ payload }) => runBoardUsage({ requestJira: jira(), offset: payload.offset, limit: payload.limit }));
resolver.define('boardParity', async ({ payload }) => runBoardParity({ ...(await withSnapshot(payload)), requestJira: jira() }));
resolver.define('resultParity', async ({ payload }) => runResultParity({ ...(await withSnapshot(payload)), requestJira: jira() }));
resolver.define('boardQueries', () => runBoardQueryCheck({ requestJira: jira() }));
resolver.define('apply', async ({ payload, context }) => runApply({ ...(await withSnapshot(payload)), requestJira: jira(), audit, actor: actorOf(context) }));
resolver.define('reconcile', () => reconcileInterrupted({ audit, io: filterIo(jira()) }));
resolver.define('rollback', async ({ payload, context }) => runRollback({ runId: payload.runId, requestJira: jira(), audit, actor: actorOf(context) }));
resolver.define('report', async ({ payload }) => {
  const analysis = await runAnalysis({ ...(await withSnapshot(payload)), requestJira: jira() });
  const { plans, plansNote } = await runPlanBlastRadius({ requestJira: jira() });
  const boardStep = await runBoardUsage({ requestJira: jira() });
  const complete = withBlastRadius(analysis, { plans, plansNote, usage: boardStep.usage, boardsNote: boardStep.boardsNote });
  const queryCheck = await runBoardQueryCheck({ requestJira: jira() }).catch((error) => ({ checked: 0, findings: [], note: `Board quick filters were not checked (${error.message}).` }));
  const boards = payload.idMappingCsv ? await runBoardParity({ ...(await withSnapshot(payload)), requestJira: jira() }) : [];
  const parity = await runResultParity({ ...(await withSnapshot(payload)), requestJira: jira() }).catch(() => []);
  const report = buildIntegrityReport({ generatedAt: new Date().toISOString(), analysis: complete, boards, queryCheck, parity, auditEntries: await audit.list() });
  return { report, markdown: renderMarkdown(report) };
});

export const handler = resolver.getDefinitions();
