import type { ProviderRequest, ProviderResult, SkippedBlockReason, TextBlock, TranslationEntry } from "../shared/contracts.js";
import { isPlaceholderTranslation, isPunctuationOnlyTranslation } from "./response.js";

/** A duplicate is ambiguous even when both records claim success. */
function pairedIds(entries: TranslationEntry[]) {
  const seen = new Set<number>(), valid = new Set<number>();
  for (const item of entries) {
    if (seen.has(item.blockId)) { valid.delete(item.blockId); continue; }
    seen.add(item.blockId);
    if (item.status === "translated" && !item.overflow && item.sourceText.trim() &&
        item.translatedText.trim() && !isPunctuationOnlyTranslation(item.translatedText) &&
        !isPlaceholderTranslation(item.translatedText)) valid.add(item.blockId);
  }
  return valid;
}

/** Count raw detector IDs and new vision regions once. Only final rendered text
 * earns credit, even if provider, retry and render each report the same block. */
export function summarizeCoverage(
  detected: TextBlock[], regions: TextBlock[], rendered: TranslationEntry[],
  skipped: SkippedBlockReason[], fallback = "no-entry"
) {
  const candidates = new Map(detected.map(block => [block.id, block]));
  const active = new Set(regions.map(block => block.id));
  for (const block of regions) candidates.set(block.id, block);
  const reasons = new Map<number, string>();
  for (const { blockId, reason } of skipped) {
    if (!reasons.has(blockId) || reasons.get(blockId) === "no-entry") reasons.set(blockId, reason);
  }
  const translated = new Set<number>();
  // Identical render notifications may be replayed. Collapse them only for
  // reporting: two records for the same ID still fail the output gate.
  const unique = new Map(rendered.map(entry => [JSON.stringify([
    entry.id, entry.blockId, entry.status, entry.sourceText, entry.translatedText,
    entry.overflow, entry.textRect
  ]), entry]));
  const paired = pairedIds([...unique.values()]);
  for (const entry of rendered) {
    if (!active.has(entry.blockId)) continue;
    if (entry.status !== "translated") {
      if (!reasons.has(entry.blockId)) reasons.set(entry.blockId, "render-" + entry.status);
    } else if (!entry.translatedText.trim() || isPunctuationOnlyTranslation(entry.translatedText)) {
      reasons.set(entry.blockId, "empty-translation");
    } else if (paired.has(entry.blockId)) translated.add(entry.blockId);
    else reasons.set(entry.blockId, entry.overflow ? "text-overflow" : "invalid-pair");
  }
  const skippedReasons: SkippedBlockReason[] = [];
  for (const [blockId, block] of candidates) {
    if (translated.has(blockId)) continue;
    const { w, h } = block.rect;
    // Mirror the size gate in filterDetectedBlocks. Other unreported candidate
    // IDs were absorbed during horizontal/vertical merging.
    const excluded = w < 10 || h < 8 || w * h < 100 ? "below-minimum-size" : "merged";
    skippedReasons.push({ blockId, reason: reasons.get(blockId) ?? (active.has(blockId) ? fallback : excluded) });
  }
  const blocks = candidates.size;
  return { blocks, translated: translated.size, skipped: skippedReasons.length,
    ratio: blocks ? translated.size / blocks : 0, skippedReasons };
}

export interface RetryBlock extends TextBlock { sourceId: number; }

export interface CoveragePlan {
  coveredBlocks: number[];
  skippedBlocks: number[];
  uncoveredBlocks: number[];
  retryBlocks: RetryBlock[];
}

export interface BatchCoverage {
  plan: CoveragePlan;
  result: ProviderResult;
  timedOut: boolean;
}

export interface BackfillSelection {
  blocks: TextBlock[];
  excluded: Record<string, number>;
}

export const EMPTY_RETRY_MAX_BLOCKS = 3;
export const EMPTY_RETRY_BUDGET_MS = 60_000;
export const EMPTY_RETRY_MIN_REMAINING_BUDGET_MS = 30_000;

/** Bounds single-block retries by count and an absolute per-page wall-clock budget. */
export class EmptyRetryPolicy {
  private cursor = 0;
  readonly candidates: TextBlock[];
  constructor(blocks: TextBlock[], private readonly startedAt: number, private readonly maxBlocks = EMPTY_RETRY_MAX_BLOCKS, private readonly budgetMs = EMPTY_RETRY_BUDGET_MS) {
    this.candidates = [...blocks];
  }
  next(now: number): TextBlock | undefined {
    if (now - this.startedAt >= this.budgetMs || this.remaining(now) < EMPTY_RETRY_MIN_REMAINING_BUDGET_MS || this.cursor >= Math.max(0, Math.floor(this.maxBlocks))) return undefined;
    return this.candidates[this.cursor++];
  }
  remaining(now: number): number { return Math.max(0, this.budgetMs - (now - this.startedAt)); }
}

/** Bound a backfill run by area, consecutive unproductive responses, and wall time. */
export class BackfillPolicy {
  readonly candidates: TextBlock[];
  readonly skipped: TextBlock[];
  private consecutiveUncovered = 0;
  constructor(blocks: TextBlock[], private readonly startedAt: number) {
    const ordered = [...blocks].sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h || a.id - b.id);
    this.candidates = ordered.slice(0, 4);
    this.skipped = ordered.slice(4);
  }
  recordResult(covered: boolean): void { this.consecutiveUncovered = covered ? 0 : this.consecutiveUncovered + 1; }
  canAttempt(now: number): boolean { return this.consecutiveUncovered < 2 && now - this.startedAt < 15_000; }
  requestTimeout(now: number): number { return Math.max(0, Math.min(20_000, 15_000 - (now - this.startedAt))); }
}

export interface CoveragePoolResult<T> {
  completed: Array<{ index: number; plan: CoveragePlan; value: T }>;
  skipped: CoveragePlan[];
  peakConcurrency: number;
}

export function selectBackfillBlocks(blocks: TextBlock[], entries: TranslationEntry[], batches: BatchCoverage[], excludedBlockIds: number[] = []): TextBlock[] {
  return selectBackfillDetails(blocks, entries, batches, excludedBlockIds).blocks;
}

/** Select uncovered retry blocks and retain a reason count for blocks filtered out before backfill. */
export function selectBackfillDetails(
  blocks: TextBlock[],
  entries: TranslationEntry[],
  batches: BatchCoverage[],
  excludedBlockIds: number[] = [],
  excludedReasons: ReadonlyMap<number, string> = new Map()
): BackfillSelection {
  const covered = new Set(entries.map((entry) => entry.blockId));
  const excluded = new Set(excludedBlockIds);
  const selected = new Set<number>();
  const seen = new Set<number>();
  const excludedCounts: Record<string, number> = {};
  const recordExcluded = (reason: string): void => { excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1; };
  const knownBlocks = new Set(blocks.map((block) => block.id));
  for (const batch of batches) {
    const sourceIds = batch.plan.retryBlocks.map((block) => block.sourceId);
    if (!sourceIds.length) continue;
    for (const sourceId of sourceIds) {
      if (seen.has(sourceId)) continue;
      seen.add(sourceId);
      if (!knownBlocks.has(sourceId)) { recordExcluded("missing-block"); continue; }
      if (covered.has(sourceId)) { recordExcluded("covered"); continue; }
      if (excluded.has(sourceId)) { recordExcluded(excludedReasons.get(sourceId) ?? "excluded"); continue; }
      selected.add(sourceId);
    }
  }
  for (const blockId of excluded) {
    if (seen.has(blockId) || !knownBlocks.has(blockId)) continue;
    seen.add(blockId);
    recordExcluded(excludedReasons.get(blockId) ?? "excluded");
  }
  return { blocks: orderBlocksByPriority(blocks.filter((block) => selected.has(block.id))), excluded: excludedCounts };
}

export function planCoverage(blocks: TextBlock[], entries: TranslationEntry[], skippedBlocks: number[], uncoveredBlocks: number[] = []): CoveragePlan {
  const blockIds = new Set(blocks.map((block) => block.id));
  const covered = new Set([...pairedIds(entries)].filter(id => blockIds.has(id)));
  const confirmed = new Set(blocks.filter(block => block.sourceText.trim()).map(block => block.id));
  const skipped = uniqueKnown(skippedBlocks, blockIds).filter(id => !covered.has(id) && !confirmed.has(id));
  const explicitUncovered = uniqueKnown(uncoveredBlocks, blockIds).filter((id) => !covered.has(id) && !skipped.includes(id));
  const derivedUncovered = blocks.map((block) => block.id).filter((id) => !covered.has(id) && !skipped.includes(id));
  const unresolvedSet = new Set([...explicitUncovered, ...derivedUncovered]);
  const unresolved = blocks.map((block) => block.id).filter((id) => unresolvedSet.has(id));
  const retryBlocks = unresolved.flatMap((sourceId, id) => {
    const block = blocks.find((candidate) => candidate.id === sourceId);
    return block ? [{ ...block, id, sourceId }] : [];
  });
  return { coveredBlocks: [...covered].sort((a, b) => a - b), skippedBlocks: [...skipped].sort((a, b) => a - b), uncoveredBlocks: unresolved, retryBlocks };
}

export function splitCoveragePlan(plan: CoveragePlan, batchSize = 8): CoveragePlan[] {
  const size = Math.max(1, Math.floor(batchSize));
  const batches: CoveragePlan[] = [];
  for (let offset = 0; offset < plan.retryBlocks.length; offset += size) {
    const retryBlocks = plan.retryBlocks.slice(offset, offset + size);
    if (!retryBlocks.length) continue;
    batches.push({ ...plan, retryBlocks, uncoveredBlocks: retryBlocks.map((block) => block.sourceId) });
  }
  return batches;
}

export function adaptiveBatchSize(blockCount: number): number {
  if (blockCount > 16) return 4;
  return 6;
}

export function splitProviderBatches(blocks: TextBlock[], batchSize = adaptiveBatchSize(blocks.length)): CoveragePlan[] {
  const plan = planCoverage(orderBlocksByPriority(blocks), [], [], blocks.map((block) => block.id));
  return splitCoveragePlan(plan, batchSize);
}

/** Sort blocks by text area so the largest regions enter the budget first. */
export function orderBlocksByPriority(blocks: TextBlock[]): TextBlock[] {
  return [...blocks].sort(compareBlockPriority);
}

/** Order retry batches by their highest-priority block, preserving reading order on ties. */
export function orderCoveragePlans(plans: CoveragePlan[]): CoveragePlan[] {
  return [...plans].sort((left, right) => {
    const leftBlock = left.retryBlocks[0];
    const rightBlock = right.retryBlocks[0];
    if (!leftBlock && !rightBlock) return 0;
    if (!leftBlock) return 1;
    if (!rightBlock) return -1;
    return compareBlockPriority(leftBlock, rightBlock);
  });
}

/** Run plans with a fixed worker count; plans that cannot start stay explicitly queued. */
export async function runCoveragePool<T>(
  plans: CoveragePlan[],
  concurrency: number,
  canStart: (plan: CoveragePlan, index: number) => boolean,
  run: (plan: CoveragePlan, index: number) => Promise<T>
): Promise<CoveragePoolResult<T>> {
  const completed: Array<{ index: number; plan: CoveragePlan; value: T }> = [];
  const skipped: Array<{ index: number; plan: CoveragePlan }> = [];
  const workerCount = Math.max(1, Math.floor(concurrency));
  let cursor = 0;
  let active = 0;
  let peakConcurrency = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      const plan = plans[index];
      if (!plan) return;
      if (!canStart(plan, index)) {
        skipped.push({ index, plan });
        continue;
      }
      active++;
      peakConcurrency = Math.max(peakConcurrency, active);
      try {
        completed.push({ index, plan, value: await run(plan, index) });
      } finally {
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(workerCount, plans.length) }, () => worker()));
  completed.sort((left, right) => left.index - right.index);
  skipped.sort((left, right) => left.index - right.index);
  return { completed, skipped: skipped.map((item) => item.plan), peakConcurrency };
}

function compareBlockPriority(left: TextBlock, right: TextBlock): number {
  const areaDifference = blockArea(right) - blockArea(left);
  if (areaDifference) return areaDifference;
  return left.rect.y - right.rect.y || left.rect.x - right.rect.x || left.id - right.id;
}

function blockArea(block: TextBlock): number {
  return Math.max(0, block.rect.w) * Math.max(0, block.rect.h);
}

export function mergeRetryResult(first: ProviderResult, retry: ProviderResult, plan: CoveragePlan): ProviderResult {
  const remapped = remapPlanResult(retry, plan);
  const remappedEntries = remapped.entries;
  const repaired = pairedIds(remappedEntries);
  const entries = [...first.entries.filter(item => !repaired.has(item.blockId)), ...remappedEntries]
    .map((entry, id) => ({ ...entry, id }));
  const covered = pairedIds(entries);
  const skipped = new Set([...first.skippedBlocks, ...remapped.skippedBlocks].filter(id => !covered.has(id)));
  const skippedSources = { ...first.skippedSources, ...remapped.skippedSources };
  for (const id of covered) delete skippedSources[id];
  const uncovered = [...new Set([
    ...first.uncoveredBlocks,
    ...plan.retryBlocks.map((block) => block.sourceId)
  ])].filter((id) => !covered.has(id) && !skipped.has(id));
  return { ...first, entries, skippedSources, skippedBlocks: [...skipped].sort((a, b) => a - b), uncoveredBlocks: [...new Set(uncovered)].sort((a, b) => a - b), warning: [first.warning, remapped.warning].filter(Boolean).join("; ") || undefined, usage: retry.usage ?? first.usage };
}

export function requestForCoverage(request: ProviderRequest, plan: CoveragePlan, dataUrl: string): ProviderRequest {
  return { ...request, requestId: crypto.randomUUID(), attempt: Math.min(2, request.attempt + 1), skipCache: plan.retryBlocks.length === 1, blocks: originalBlocks(plan), image: { dataUrl, width: request.image.width, height: request.image.height } };
}

export function classifyBackfillResult(result: ProviderResult, blockId: number): { covered: boolean; empty: boolean; status: "no-text" | "ok" } {
  const empty = result.entries.length === 0;
  return { covered: result.entries.some((entry) => entry.blockId === blockId), empty, status: empty ? "no-text" : "ok" };
}

export function requestForBatch(request: ProviderRequest, plan: CoveragePlan, dataUrl: string): ProviderRequest {
  return { ...request, requestId: crypto.randomUUID(), blocks: originalBlocks(plan), image: { dataUrl, width: request.image.width, height: request.image.height } };
}

export function mergeBatchResult(first: ProviderResult, batch: ProviderResult, plan: CoveragePlan): ProviderResult {
  const remapped = remapPlanResult(batch, plan);
  const merged = mergeRetryResult(first, remapped, {
    ...plan,
    retryBlocks: plan.retryBlocks.map((block) => ({ ...block, id: block.sourceId }))
  });
  const elapsedMs = (first.usage?.elapsedMs ?? 0) + (batch.usage?.elapsedMs ?? 0);
  const inputTokens = (first.usage?.inputTokens ?? 0) + (batch.usage?.inputTokens ?? 0);
  const outputTokens = (first.usage?.outputTokens ?? 0) + (batch.usage?.outputTokens ?? 0);
  return {
    ...merged,
    cached: first.cached && batch.cached,
    usage: {
      elapsedMs,
      ...(first.usage?.inputTokens !== undefined || batch.usage?.inputTokens !== undefined ? { inputTokens } : {}),
      ...(first.usage?.outputTokens !== undefined || batch.usage?.outputTokens !== undefined ? { outputTokens } : {}),
      cacheHit: first.usage?.cacheHit === true && batch.usage?.cacheHit === true
    }
  };
}

function remapPlanResult(batch: ProviderResult, plan: CoveragePlan): ProviderResult {
  const invalidIds: unknown[] = [];
  const preferLocalIds = shouldPreferLocalIds(batch, plan);
  const remapped: ProviderResult = {
    ...batch,
    entries: batch.entries.flatMap((entry) => {
      const sourceId = sourceIdForPlanId(entry.blockId, plan, preferLocalIds);
      if (sourceId === undefined) invalidIds.push(entry.blockId);
      return sourceId === undefined ? [] : [{ ...entry, blockId: sourceId }];
    }),
    skippedBlocks: batch.skippedBlocks.flatMap((id) => {
      const sourceId = sourceIdForPlanId(id, plan, preferLocalIds);
      if (sourceId === undefined) invalidIds.push(id);
      return sourceId === undefined ? [] : [sourceId];
    }),
    uncoveredBlocks: batch.uncoveredBlocks.flatMap((id) => {
      const sourceId = sourceIdForPlanId(id, plan, preferLocalIds);
      if (sourceId === undefined) invalidIds.push(id);
      return sourceId === undefined ? [] : [sourceId];
    }),
    warning: combineWarnings(batch.warning, invalidIds.map((id) => `invalid-provider-id:${String(id)}`))
  };
  return remapped;
}

function uniqueKnown(values: number[], known: Set<number>): number[] { return [...new Set(values.filter((id) => Number.isInteger(id) && known.has(id)))]; }

function originalBlocks(plan: CoveragePlan): TextBlock[] {
  return plan.retryBlocks.map(({ sourceId, ...block }) => ({ ...block, id: sourceId }));
}

function sourceIdForPlanId(id: number, plan: CoveragePlan, preferLocalIds = false): number | undefined {
  const sourceIds = new Set(plan.retryBlocks.map((block) => block.sourceId));
  const localIndex = plan.retryBlocks[id];
  if (preferLocalIds && localIndex) return localIndex.sourceId;
  if (sourceIds.has(id)) return id;
  if (localIndex) return localIndex.sourceId;
  return plan.retryBlocks.find((block) => block.id === id)?.sourceId;
}

function shouldPreferLocalIds(result: ProviderResult, plan: CoveragePlan): boolean {
  const sourceIds = new Set(plan.retryBlocks.map((block) => block.sourceId));
  const ids = [...result.entries.map((entry) => entry.blockId), ...result.skippedBlocks, ...result.uncoveredBlocks];
  return ids.some((id) => !sourceIds.has(id) && plan.retryBlocks[id] !== undefined);
}

function combineWarnings(base: string | undefined, invalidIds: string[]): string | undefined {
  const warnings = [base, ...invalidIds].filter(Boolean);
  return warnings.length ? warnings.join("; ") : undefined;
}
