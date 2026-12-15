/**
 * Plans and board usage are read in their own steps, apart from filter analysis (each is its own paced read
 * that can fail without failing the analysis), and merged back onto the analysis rows with the pure helpers
 * below. This file imports nothing, so the frontend can share it.
 */

/** Cloud plans that use a filter as an issue source. Board and project sources never match a filter ID. */
export const plansUsing = (plans, filterId) =>
  (plans ?? [])
    .filter((p) => p.issueSources.some((s) => s.type === 'Filter' && s.value === filterId))
    .map(({ id, name, status }) => ({ id, name, status }));

/** The note for boards whose configuration could not be read, so their filter use is unknown. */
export const unreadableBoardsNote = (skipped) => (skipped.length
  ? `Could not read the configuration of ${skipped.length} board(s) (${skipped.map((s) => s.id).join(', ')}), so boards using a filter may be missing from this list.`
  : undefined);

/**
 * Adds the plan and board steps' results to a runAnalysis result: each filter row gains the boards that sit on
 * it and the plans that use it, and the notes name what could not be read. `usage` is a Map of filter ID to
 * boards, or `[filterId, boards]` entries as they travel over the bridge.
 * @param analysis a runAnalysis result
 * @param {{ plans?: { id: string, name: string, status: string, issueSources: { type: string, value: string }[] }[],
 *   plansNote?: string, usage?: Map<string, { id: string, name: string }[]> | [string, { id: string, name: string }[][]],
 *   boardsNote?: string }} [steps]
 */
export function withBlastRadius(analysis, { plans, plansNote, usage, boardsNote } = {}) {
  // Entries from several batched calls are merged, so a filter that appeared in more than one batch keeps every board.
  const boardsOf = new Map();
  for (const [filterId, boards] of usage instanceof Map ? usage : (usage ?? [])) {
    boardsOf.set(filterId, [...(boardsOf.get(filterId) ?? []), ...boards]);
  }
  return {
    ...analysis,
    plansNote,
    boardsNote,
    filters: analysis.filters.map((f) => ({
      ...f,
      boards: (boardsOf.get(f.filterId) ?? []).map(({ id, name }) => ({ id, name })),
      plans: plansUsing(plans, f.filterId),
    })),
  };
}
