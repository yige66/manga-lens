import type { ProviderResult, TextBlock } from "../shared/contracts.js";

/** One instance per page, shared by initial and coverage batches. */
export class SingleBlockRetries {
  readonly stats = { attempted: 0, succeeded: 0 };
  private readonly attempted = new Set<number>();
  private deadline?: number;

  constructor(private readonly now = () => performance.now()) {}

  async run(
    page: ProviderResult, blocks: TextBlock[], score: (block: TextBlock) => number,
    translate: (block: TextBlock, remaining: () => number) => Promise<ProviderResult>,
    signal: AbortSignal, pageRemaining = () => Infinity
  ): Promise<void> {
    const remaining = () => Math.min(pageRemaining(), (this.deadline ?? Infinity) - this.now());
    for (const block of blocks) {
      if (this.stats.attempted >= 8 || remaining() <= 0) break;
      if (!page.skippedBlocks.includes(block.id) || this.attempted.has(block.id) ||
          page.entries.some(e => e.blockId === block.id)) continue;
      if (block.source !== "bubble" && (!block.sourceText.trim() ||
          block.rect.w * block.rect.h < 300 || score(block) < 0.25)) continue;
      signal.throwIfAborted();
      this.deadline ??= this.now() + 60_000;
      this.attempted.add(block.id);
      this.stats.attempted++;
      try {
        const response = await translate(block, remaining);
        const entry = response.entries.find(e => e.blockId === block.id && e.status === "translated" && e.translatedText.trim());
        if (!entry) continue;
        page.entries.push({ ...entry, id: page.entries.length, status: "translated", warning: "single-block-retry" });
        page.skippedBlocks = page.skippedBlocks.filter(id => id !== block.id);
        page.uncoveredBlocks = page.uncoveredBlocks.filter(id => id !== block.id);
        this.stats.succeeded++;
      } catch (error) {
        // A failed crop or provider call leaves the original skip intact.
        if (signal.aborted) throw error;
      }
    }
  }
}
