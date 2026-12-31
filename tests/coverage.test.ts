import { describe, expect, it } from "vitest";
import { SingleBlockRetries } from "../src/providers/single-retry.js";
import type { ProviderRequest, TextBlock, TranslationEntry, ProviderResult } from "../src/shared/contracts.js";
import { BackfillPolicy, EmptyRetryPolicy, classifyBackfillResult, mergeBatchResult, mergeRetryResult, orderCoveragePlans, planCoverage, requestForBatch, requestForCoverage, runCoveragePool, selectBackfillBlocks, selectBackfillDetails, splitCoveragePlan, splitProviderBatches } from "../src/providers/coverage.js";

describe("provider-skipped single retries", () => {
  const candidate = (id: number) => ({ ...areaBlock(id, 0, 0, 20, 30), sourceText: "PATH..." });
  const signal = new AbortController().signal;

  it("recovers two of five skips despite a failed request", async () => {
    const ids = [1, 2, 3, 4, 5];
    const retries = new SingleBlockRetries();
    const page = result([entry(0)], ids, []);
    await retries.run(page, ids.map(candidate), () => 0.5, async ({ id }) => {
      if (id === 3) throw new Error("network");
      return result(id % 2 ? [] : [entry(id)], [], []);
    }, signal);
    expect(retries.stats).toEqual({ attempted: 5, succeeded: 2 });
    expect(page.entries.map(e => e.blockId)).toEqual([0, 2, 4]);
    expect(page.skippedBlocks).toEqual([1, 3, 5]);
    for (const e of page.entries.slice(1)) expect(e).toMatchObject({ status: "translated", warning: "single-block-retry" });
  });

  it("recovers a 400 px² skip at 0.3 likelihood", async () => {
    const retries = new SingleBlockRetries();
    const page = result([], [1], []);
    const small = candidate(1);
    small.rect.h = 20;
    await retries.run(page, [small], () => 0.3, async ({ id }) => result([entry(id)], [], []), signal);
    expect(retries.stats).toEqual({ attempted: 1, succeeded: 1 });
    expect(page.entries[0]).toMatchObject({ blockId: 1, warning: "single-block-retry" });
  });

  it("sends only eight requests for nine eligible skips at the thresholds", async () => {
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const blocks = ids.map(candidate);
    for (const block of blocks) block.rect.w = 10;
    const sent: number[] = [];
    await new SingleBlockRetries().run(result([], ids, []), blocks, () => 0.25, async ({ id }) => {
      sent.push(id);
      return result([], [], []);
    }, signal);
    expect(sent).toEqual(ids.slice(0, 8));
  });

  it("shares the deadline and eight attempts across batches", async () => {
    for (const duration of [30_000, 1]) {
      let now = 0;
      const retries = new SingleBlockRetries(() => now);
      const page = result([], [1, 2, 3, 4, 5, 6, 7, 8, 9], []);
      for (const id of page.skippedBlocks) {
        await retries.run(page, [candidate(id)], () => 1, async () => {
          now += duration;
          return result([], [], []);
        }, signal);
      }
      expect(now).toBe(Math.min(60_000, duration * 8));
    }
  });

  it("retries a skipped bubble even without a transcription or a high score", async () => {
    const page = result([], [28], []);
    const bubble: TextBlock = { ...areaBlock(28, 0, 0, 40, 22), source: "bubble" };
    await new SingleBlockRetries().run(page, [bubble], () => 0, async ({ id }) => result([entry(id)], [], []), signal);
    expect(page.entries[0]).toMatchObject({ blockId: 28, warning: "single-block-retry" });
    expect(page.skippedBlocks).toEqual([]);
  });

  it("rejects low likelihood, small area, blank text and non-skipped blocks", async () => {
    const retries = new SingleBlockRetries();
    const blocks = [candidate(1), candidate(2), candidate(3), candidate(4)];
    blocks[1].rect.w = 9;
    blocks[2].sourceText = " ";
    await retries.run(result([], [1, 2, 3], [4]), blocks, b => b.id === 1 ? 0.24 : 1, async () => result([], [], []), signal);
    expect(retries.stats.attempted).toBe(0);
  });
});

function block(id: number): TextBlock {
  const rect = { x: id * 20 + 4, y: 4, w: 12, h: 12 };
  return {
    id,
    rect,
    normalizedBox: [id * 100, 40, 80, 80],
    orientation: "h",
    sourceText: "",
    sourceLines: [],
    strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 },
    foreground: "#202020",
    background: "#ffffff",
    confidence: 0.9,
    inverted: false,
    lineCount: 1,
    manual: false
  };
}

function areaBlock(id: number, x: number, y: number, w: number, h: number): TextBlock {
  return { ...block(id), rect: { x, y, w, h }, strokeMask: { ...block(id).strokeMask, bounds: { x, y, w, h } } };
}

function entry(blockId: number, id = blockId): TranslationEntry {
  return {
    id,
    blockId,
    sourceText: "source",
    translatedText: `译文${blockId}`,
    textRect: { ...block(blockId).rect },
    style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false },
    confidence: 0.9,
    overflow: false,
    status: "translated"
  };
}

function result(entries: TranslationEntry[], skippedBlocks: number[], uncoveredBlocks: number[]): ProviderResult {
  return { version: "1", requestId: "r", pageId: "p", provider: "bridge", targetLang: "zh-CN", cached: false, entries, skippedBlocks, uncoveredBlocks };
}

describe("provider coverage plans", () => {
  it("repairs confirmed sources despite skip flags, duplicate IDs, empty text and failed rendering", () => {
    const blocks = [0, 1, 2, 3, 4, 5].map(id => ({ ...block(id), sourceText: "Wait!" }));
    const plan = planCoverage(blocks, [entry(0), entry(0), { ...entry(1), sourceText: "" },
      { ...entry(2), translatedText: "..." }, { ...entry(3), overflow: true }, { ...entry(4), status: "failed" }], [5]);
    expect(plan.coveredBlocks).toEqual([]);
    expect(plan.uncoveredBlocks).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("replaces an invalid entry and removes its skip flag after a successful repair", () => {
    const first = result([{ ...entry(3), translatedText: "" }], [3], []);
    const plan = planCoverage([block(3)], [], []);
    const merged = mergeRetryResult(first, result([entry(3)], [], []), plan);
    expect(merged.entries.map(e => e.translatedText)).toEqual(["译文3"]);
    expect(merged.skippedBlocks).toEqual([]);
  });
  it("limits backfill to the four largest blocks", () => {
    const policy = new BackfillPolicy([1, 5, 2, 4, 3].map((n) => areaBlock(n, 0, 0, n, n)), 0);
    expect(policy.candidates.map((b) => b.id)).toEqual([5, 4, 3, 2]);
    expect(policy.skipped.map((b) => b.id)).toEqual([1]);
  });

  it("stops after two consecutive empty or uncovered responses", () => {
    const policy = new BackfillPolicy([1, 2, 3].map(block), 0);
    policy.recordResult(false);
    expect(policy.canAttempt(1)).toBe(true);
    policy.recordResult(false);
    expect(policy.canAttempt(2)).toBe(false);
  });

  it("stops at the backfill deadline and limits request timeout to remaining budget", () => {
    const policy = new BackfillPolicy([block(1)], 100);
    expect(policy.requestTimeout(100)).toBe(15000);
    expect(policy.requestTimeout(15099)).toBe(1);
    expect(policy.canAttempt(15100)).toBe(false);
  });
  it("classifies an empty backfill response as no-text", () => {
    expect(classifyBackfillResult(result([], [], []), 6)).toEqual({ covered: false, empty: true, status: "no-text" });
  });

  it("splits an oversized retry into bounded contact-sheet batches", () => {
    const blocks = [0, 1, 2, 3, 4].map(block);
    const plan = planCoverage(blocks, [entry(0)], [], [1, 2, 3, 4]);
    const batches = splitCoveragePlan(plan, 2);

    expect(batches.map((batch) => batch.retryBlocks.map((item) => item.sourceId))).toEqual([[1, 2], [3, 4]]);
    expect(batches.every((batch) => batch.retryBlocks.length <= 2)).toBe(true);
  });

  it("turns uncovered provider blocks into a stable retry sheet with local ids", () => {
    const blocks = [0, 1, 2, 3].map(block);
    const plan = planCoverage(blocks, [entry(0), entry(2)], [3], [1]);

    expect(plan.coveredBlocks).toEqual([0, 2]);
    expect(plan.skippedBlocks).toEqual([3]);
    expect(plan.uncoveredBlocks).toEqual([1]);
    expect(plan.retryBlocks.map((item) => item.id)).toEqual([0]);
    expect(plan.retryBlocks.map((item) => item.sourceId)).toEqual([1]);
  });

  it("remaps retry entries and keeps residual uncovered blocks explicit", () => {
    const blocks = [0, 1, 2].map(block);
    const first = result([entry(0)], [], [1, 2]);
    const plan = planCoverage(blocks, first.entries, first.skippedBlocks, first.uncoveredBlocks);
    const retry = result([entry(0, 0)], [1], []);
    const merged = mergeRetryResult(first, retry, plan);

    expect(merged.entries.map((item) => item.blockId)).toEqual([0, 1]);
    expect(merged.skippedBlocks).toEqual([2]);
    expect(merged.uncoveredBlocks).toEqual([]);
  });

  it("merges a single-block retry result back onto its original block id", () => {
    const blocks = [10, 11].map(block);
    const first = result([entry(10)], [], [11]);
    const plan = planCoverage(blocks, first.entries, [], first.uncoveredBlocks);
    const retry = result([entry(0, 0)], [], []);

    expect(mergeRetryResult(first, retry, plan).entries.map((item) => item.blockId)).toEqual([10, 11]);
  });

  it("stops empty retries at three blocks or the sixty second budget", () => {
    const policy = new EmptyRetryPolicy([0, 1, 2, 3, 4, 5, 6].map(block), 100);
    expect(Array.from({ length: 3 }, () => policy.next(101)?.id)).toEqual([0, 1, 2]);
    expect(policy.next(101)).toBeUndefined();
    const expired = new EmptyRetryPolicy([block(9)], 100);
    expect(expired.next(60_101)).toBeUndefined();
  });

  it("skips empty retries when fewer than thirty seconds remain", () => {
    const policy = new EmptyRetryPolicy([block(9)], 100);
    expect(policy.next(30_101)).toBeUndefined();
  });

  it("derives retry coverage when the provider omits uncoveredBlocks", () => {
    const blocks = [0, 1].map(block);
    const plan = planCoverage(blocks, [entry(0)], []);
    expect(plan.uncoveredBlocks).toEqual([1]);
    expect(plan.retryBlocks.map((item) => item.sourceId)).toEqual([1]);
  });

  it("keeps initial provider batches at sixteen blocks and maps local ids back to source ids", () => {
    const blocks = Array.from({ length: 45 }, (_, id) => block(id));
    const batches = splitProviderBatches(blocks, 16);

    expect(batches.map((batch) => batch.retryBlocks.length)).toEqual([16, 16, 13]);
    expect(batches.every((batch) => batch.retryBlocks.length <= 16)).toBe(true);
    expect(batches.flatMap((batch) => batch.retryBlocks.map((item) => item.sourceId))).toEqual(blocks.map((item) => item.id));
  });

  it("adapts initial batches to dense page size", () => {
    expect(splitProviderBatches(Array.from({ length: 30 }, (_, id) => block(id))).map((batch) => batch.retryBlocks.length)).toEqual([4, 4, 4, 4, 4, 4, 4, 2]);
    expect(splitProviderBatches(Array.from({ length: 20 }, (_, id) => block(id))).map((batch) => batch.retryBlocks.length)).toEqual([4, 4, 4, 4, 4]);
    expect(splitProviderBatches(Array.from({ length: 17 }, (_, id) => block(id))).map((batch) => batch.retryBlocks.length)).toEqual([4, 4, 4, 4, 1]);
    expect(splitProviderBatches(Array.from({ length: 16 }, (_, id) => block(id))).map((batch) => batch.retryBlocks.length)).toEqual([6, 6, 4]);
    expect(splitProviderBatches(Array.from({ length: 6 }, (_, id) => block(id))).map((batch) => batch.retryBlocks.length)).toEqual([6]);
  });

  it("uses four-block dense batches and a three-worker HTTP default", () => {
    expect(splitProviderBatches(Array.from({ length: 29 }, (_, id) => block(id))).every((batch) => batch.retryBlocks.length <= 4)).toBe(true);
  });

  it("orders dense batches by descending block area with reading order ties", () => {
    const blocks = [
      areaBlock(0, 100, 100, 10, 10),
      areaBlock(1, 20, 20, 30, 30),
      areaBlock(2, 10, 20, 30, 30),
      areaBlock(3, 0, 0, 5, 5)
    ];
    const batches = splitProviderBatches(blocks, 2);

    expect(batches.flatMap((batch) => batch.retryBlocks.map((item) => item.sourceId))).toEqual([2, 1, 0, 3]);
    expect(orderCoveragePlans([...batches]).flatMap((batch) => batch.retryBlocks.map((item) => item.sourceId))).toEqual([2, 1, 0, 3]);
  });

  it("runs a bounded pool and leaves plans queued after the absolute budget closes", async () => {
    const plans = splitProviderBatches([0, 1, 2, 3].map((id) => areaBlock(id, id, id, 10, 10)), 1);
    let active = 0;
    let peak = 0;
    let allowStarts = true;
    const pool = runCoveragePool(plans, 2, () => allowStarts, async (plan) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      allowStarts = false;
      return plan.retryBlocks[0].sourceId;
    });

    const result = await pool;
    expect(peak).toBe(2);
    expect(result.peakConcurrency).toBe(2);
    expect(result.completed.map((item) => item.value)).toEqual([0, 1]);
    expect(result.skipped.flatMap((plan) => plan.retryBlocks.map((item) => item.sourceId))).toEqual([2, 3]);
  });

  it("selects every uncovered block from a batch, even when the batch mostly returned", () => {
    const blocks = Array.from({ length: 8 }, (_, id) => block(id));
    const plan = splitProviderBatches(blocks, 8)[0];
    const partial = result([entry(0), entry(1), entry(2)], [], [3, 4, 5, 6, 7]);
    const selected = selectBackfillBlocks(blocks, partial.entries, [{ plan, result: partial, timedOut: false }], [6]);

    expect(selected.map((item) => item.id)).toEqual([3, 4, 5, 7]);
  });

  it("orders eligible uncovered blocks by descending area and excludes intentional skip reasons", () => {
    const blocks = [
      areaBlock(0, 0, 0, 10, 10),
      areaBlock(1, 0, 0, 40, 20),
      areaBlock(2, 0, 0, 20, 20),
      areaBlock(3, 0, 0, 30, 10),
      areaBlock(4, 0, 0, 50, 10)
    ];
    const plan = splitProviderBatches(blocks, 5)[0];
    const partial = result([entry(0), entry(1)], [], [2, 3, 4]);
    const selected = selectBackfillBlocks(blocks, partial.entries, [{ plan, result: partial, timedOut: false }], [2]);

    expect(selected.map((item) => item.id)).toEqual([4, 3]);
  });

  it("counts each excluded backfill source with its explicit reason", () => {
    const blocks = [0, 1, 2, 3].map(block);
    const plan = splitProviderBatches(blocks, 4)[0];
    const selection = selectBackfillDetails(blocks, [entry(0)], [{ plan, result: result([entry(0)], [], [1, 2, 3]), timedOut: false }], [2, 3], new Map([[2, "detector-likelihood"], [3, "provider-skipped"]]));

    expect(selection.blocks.map((item) => item.id)).toEqual([1]);
    expect(selection.excluded).toEqual({ covered: 1, "detector-likelihood": 1, "provider-skipped": 1 });
  });

  it("records missing blocks as excluded while retaining valid candidates", () => {
    const blocks = [0, 1].map(block);
    const plan = splitProviderBatches([0, 1, 9].map(block), 3)[0];
    const selection = selectBackfillDetails(blocks, [], [{ plan, result: result([], [], [0, 1, 9]), timedOut: false }]);

    expect(selection.blocks.map((item) => item.id)).toEqual([0, 1]);
    expect(selection.excluded).toEqual({ "missing-block": 1 });
  });

  it("does not double-count duplicate retry sources", () => {
    const blocks = [0, 1].map(block);
    const plan = splitProviderBatches(blocks, 2)[0];
    const duplicate = { ...plan, retryBlocks: [...plan.retryBlocks, { ...plan.retryBlocks[0] }] };
    const selection = selectBackfillDetails(blocks, [], [{ plan: duplicate, result: result([], [], [0, 1]), timedOut: false }]);

    expect(selection.blocks.map((item) => item.id)).toEqual([0, 1]);
    expect(selection.excluded).toEqual({});
  });

  it("sends original ids for initial batches and coverage retries", () => {
    const blocks = [16, 17, 18].map(block);
    blocks[1].source = "bubble";
    blocks[1].textLikelihood = 0.03;
    const request: ProviderRequest = { version: "1", requestId: "request", pageId: "page", provider: "bridge", sourceLang: "auto", targetLang: "zh-CN", image: { dataUrl: "data:image/png;base64,AA==", width: 128, height: 128 }, blocks, styleHints: { preserveLineCount: true, allowedOrientations: ["h", "v"], maxFontSize: 26, minFontSize: 6 }, attempt: 0 };
    const plan = splitProviderBatches(blocks, 2)[0];
    const coverage = requestForCoverage(request, plan, request.image.dataUrl);
    const batch = requestForBatch(request, plan, request.image.dataUrl);

    expect(batch.blocks.map((item) => item.id)).toEqual([16, 17]);
    expect(batch.blocks[1]).toMatchObject({ id: 17, source: "bubble", textLikelihood: 0.03 });
    expect(coverage.blocks.map((item) => item.id)).toEqual([16, 17]);
  });

  it("merges sequential initial batch responses into original block ids", () => {
    const blocks = [0, 1, 2, 3].map(block);
    const batches = splitProviderBatches(blocks, 2);
    const first = result([], [], []);
    const afterFirst = mergeBatchResult(first, result([entry(0)], [], [1]), batches[0]);
    const merged = mergeBatchResult(afterFirst, result([entry(0)], [], [1]), batches[1]);

    expect(afterFirst.entries.map((item) => item.blockId)).toEqual([0]);
    expect(batches[1].retryBlocks.map((item) => [item.id, item.sourceId])).toEqual([[2, 2], [3, 3]]);
    expect(merged.entries.map((item) => item.blockId)).toEqual([0, 2]);
    expect(merged.uncoveredBlocks).toEqual([1, 3]);
  });

  it("merges original batch ids and tolerates an unknown entry", () => {
    const blocks = [16, 17, 18].map(block);
    const plan = splitProviderBatches(blocks, 2)[0];
    const merged = mergeBatchResult(result([], [], []), result([entry(16), entry(99)], [], [17]), plan);

    expect(merged.entries.map((item) => item.blockId)).toEqual([16]);
    expect(merged.uncoveredBlocks).toEqual([17]);
    expect(merged.warning).toMatch(/invalid-provider-id:99/);
  });
});
