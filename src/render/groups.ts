import type { Rect, TextBlock, TranslationEntry } from "../shared/contracts.js";

export interface BlockGroup {
  id: number;
  blocks: TextBlock[];
  rect: Rect;
  layoutRect: Rect;
}

export interface TranslationGroup extends BlockGroup {
  orphan?: boolean;
  entries: TranslationEntry[];
  text: string;
  preferredLines: string[];
  anchorRect: Rect;
  /** True when every entry can safely share one typeset layout. */
  sharedLayout: boolean;
  eraseBlocks: TextBlock[];
  eraseRect: Rect;
}

const GROUP_PADDING_PX = 2;
const TEXT_ANCHOR_MAX_AREA_RATIO = 0.35;

/**
 * Group only blocks that are visibly part of the same bubble. The conservative
 * intersection and centre-distance checks prevent nearby bubbles from being
 * merged just because their rectangles are large.
 */
export function groupTextBlocks(blocks: TextBlock[]): BlockGroup[] {
  if (!blocks.length) return [];
  const parents = blocks.map((_block, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parents[root] !== root) root = parents[root];
    while (parents[index] !== index) {
      const next = parents[index];
      parents[index] = root;
      index = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };

  for (let left = 0; left < blocks.length; left++) {
    for (let right = left + 1; right < blocks.length; right++) {
      if (shouldMergeBlocks(layoutRect(blocks[left]), layoutRect(blocks[right]))) union(left, right);
    }
  }

  const grouped = new Map<number, TextBlock[]>();
  blocks.forEach((block, index) => {
    const root = find(index);
    const group = grouped.get(root) ?? [];
    group.push(block);
    grouped.set(root, group);
  });

  return [...grouped.values()]
    .map((group, index) => {
      const rect = unionRect(group.map(layoutRect));
      return { id: index, blocks: [...group].sort(compareBlocks), rect, layoutRect: expandRect(rect, GROUP_PADDING_PX) };
    })
    .sort((left, right) => compareBlocks(left.blocks[0], right.blocks[0]));
}

/** Remove shorter translations whose detector rectangles are almost fully contained by another entry. */
export function trimContainedTranslationEntries(blocks: TextBlock[], entries: TranslationEntry[]): TranslationEntry[] {
  if (entries.length < 2) return entries;
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const active = entries.map(() => true);

  for (let leftIndex = 0; leftIndex < entries.length; leftIndex++) {
    if (!active[leftIndex] || entries[leftIndex].status !== "translated") continue;
    const leftBlock = blockById.get(entries[leftIndex].blockId);
    if (!leftBlock) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < entries.length; rightIndex++) {
      if (!active[rightIndex] || entries[rightIndex].status !== "translated") continue;
      const rightBlock = blockById.get(entries[rightIndex].blockId);
      if (!rightBlock) continue;
      const leftRect = layoutRect(leftBlock);
      const rightRect = layoutRect(rightBlock);
      const smallerArea = Math.min(area(leftRect), area(rightRect));
      if (!smallerArea || area(intersectRect(leftRect, rightRect)) / smallerArea < 0.9) continue;

      const leftLength = effectiveTranslatedLength(entries[leftIndex].translatedText);
      const rightLength = effectiveTranslatedLength(entries[rightIndex].translatedText);
      if (leftLength === rightLength) continue;
      const shorterIndex = leftLength < rightLength ? leftIndex : rightIndex;
      const longerIndex = shorterIndex === leftIndex ? rightIndex : leftIndex;
      const shorter = entries[shorterIndex];
      const longer = entries[longerIndex];
      const shorterLength = Math.min(leftLength, rightLength);
      const longerLength = Math.max(leftLength, rightLength);
      if (longerLength >= shorterLength * 1.3 || (endsWithEllipsis(shorter.translatedText) && !endsWithEllipsis(longer.translatedText))) active[shorterIndex] = false;
    }
  }

  return entries.filter((_entry, index) => active[index]);
}

export function groupTranslationEntries(blocks: TextBlock[], entries: TranslationEntry[], eraseOnlyBlockIds: number[] = [], onTrim?: (entry: TranslationEntry) => void): TranslationGroup[] {
  if (!entries.length) return [];
  const trimmedEntries = trimContainedTranslationEntries(blocks, entries);
  // Report the trim decision even if orphan recovery later restores the block.
  if (onTrim && trimmedEntries.length !== entries.length) {
    const retained = new Set(trimmedEntries);
    for (const entry of entries) if (!retained.has(entry)) onTrim(entry);
  }
  const entriesByBlock = new Map<number, TranslationEntry[]>();
  for (const entry of trimmedEntries) entriesByBlock.set(entry.blockId, [...(entriesByBlock.get(entry.blockId) ?? []), entry]);
  const entryByBlock = new Map([...entriesByBlock].map(([blockId, blockEntries]) => [blockId, blockEntries[0]]));
  const eraseOnly = new Set(eraseOnlyBlockIds);
  for (const entry of entries) eraseOnly.delete(entry.blockId);
  const groups: TranslationGroup[] = groupTextBlocks(blocks.filter((block) => entryByBlock.has(block.id))).map((group) => {
    const extraBlocks = blocks.filter((block) => eraseOnly.has(block.id) && nearby(layoutRect(block), group.rect));
    const coverageBlocks = [...new Map([...group.blocks, ...extraBlocks].map((block) => [block.id, block])).values()].sort(compareBlocks);
    const rect = unionRect(coverageBlocks.map(layoutRect));
    const coverageGroup: BlockGroup = { ...group, blocks: coverageBlocks, rect, layoutRect: expandRect(rect, GROUP_PADDING_PX) };
    const eraseBlocks = [...new Map([...coverageBlocks, ...blocks.filter((block) => !coverageBlocks.some((candidate) => candidate.id === block.id) && intersectsOrWithinGap(layoutRect(block), rect, 10))].map((block) => [block.id, block])).values()].sort(compareBlocks);
    const groupEntries = coverageBlocks
      .flatMap((block) => entriesByBlock.get(block.id) ?? [])
      .sort((left, right) => {
        const leftBlock = coverageBlocks.find((block) => block.id === left.blockId);
        const rightBlock = coverageBlocks.find((block) => block.id === right.blockId);
        return leftBlock && rightBlock ? compareBlocks(leftBlock, rightBlock) : left.blockId - right.blockId;
      });
    // A wide translated block is its own banner anchor even when neighbouring
    // detector fragments are included only for erase coverage.
    const anchorBlocks = group.blocks.length === 1 && layoutRect(group.blocks[0]).w / Math.max(1, layoutRect(group.blocks[0]).h) >= 4
      ? group.blocks
      : findTextAnchorBlocks(blocks, coverageGroup, entryByBlock);
    return {
      ...coverageGroup,
      anchorRect: unionRect(anchorBlocks.map(anchorRect)),
      entries: groupEntries,
      text: groupEntries.map((entry) => entry.translatedText.trim()).filter(Boolean).join("\n"),
      preferredLines: groupEntries.flatMap((entry) => entry.lines?.filter(Boolean) ?? entry.translatedText.split(/\r?\n/u).filter(Boolean)),
      sharedLayout: entriesShareLayout(groupEntries, blocks),
      eraseBlocks,
      eraseRect: expandRect(unionRect(eraseBlocks.map(eraseRect)), GROUP_PADDING_PX)
    };
  });

  appendOrphanGroups(groups, blocks, entries, eraseOnly);
  return groups;
}

/** Append one single-block fallback per missing translation block after containment trimming. */
export function appendOrphanGroups(groups: TranslationGroup[], blocks: TextBlock[], entries: TranslationEntry[], eraseOnly: ReadonlySet<number>): void {
  // A block can contribute erase coverage without contributing any text.
  const groupedEntryBlocks = new Set(groups.flatMap((group) => group.entries.map((entry) => entry.blockId)));
  const orphans = new Map<number, TranslationEntry>();
  for (const entry of entries) {
    if (groupedEntryBlocks.has(entry.blockId)) continue;
    const best = orphans.get(entry.blockId);
    if (!best || effectiveTranslatedLength(entry.translatedText) > effectiveTranslatedLength(best.translatedText)) {
      orphans.set(entry.blockId, entry);
    }
  }
  for (const block of blocks) {
    const entry = orphans.get(block.id);
    if (!entry) continue;
    orphans.delete(block.id);
    const rect = layoutRect(block);
    const extras = blocks.filter((other) => other.id !== block.id && eraseOnly.has(other.id) && nearby(layoutRect(other), rect));
    const eraseBlocks = [block, ...extras].sort(compareBlocks);
    groups.push({
      id: groups.length, orphan: true, blocks: [block], entries: [entry],
      rect, layoutRect: expandRect(rect, GROUP_PADDING_PX), anchorRect: anchorRect(block),
      text: entry.translatedText.trim(), sharedLayout: true,
      preferredLines: entry.lines?.filter(Boolean) ?? entry.translatedText.split(/\r?\n/u).filter(Boolean),
      eraseBlocks, eraseRect: expandRect(unionRect(eraseBlocks.map(eraseRect)), GROUP_PADDING_PX)
    });
  }
}

/** Check whether all translated entries may share one typeset box. */
export function entriesShareLayout(entries: TranslationEntry[], blocks: TextBlock[]): boolean {
  if (entries.length <= 1) return true;
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const entryBlocks = entries.map((entry) => blockById.get(entry.blockId)).filter((block): block is TextBlock => Boolean(block));
  if (entryBlocks.length !== entries.length) return false;
  if (entryBlocks.every((block) => block.id === entryBlocks[0].id)) return true;
  for (let left = 0; left < entryBlocks.length; left++) {
    for (let right = left + 1; right < entryBlocks.length; right++) {
      if (!hasEntryGeometryOverlap(entryBlocks[left].rect, entryBlocks[right].rect)) return false;
    }
  }
  return true;
}

function hasEntryGeometryOverlap(left: Rect, right: Rect): boolean {
  const vertical = intersectRect(left, right).h / Math.max(1, Math.min(left.h, right.h));
  const horizontal = intersectRect(left, right).w / Math.max(1, Math.min(left.w, right.w));
  return vertical >= 0.8 && horizontal >= 0.7;
}

export function ensureTextRectInBlock(textRect: Rect, blockRect: Rect): { textRect: Rect; warning?: "anchor-mismatch" } {
  if (intersectRect(textRect, blockRect).w > 0 && intersectRect(textRect, blockRect).h > 0) return { textRect };
  const width = Math.min(textRect.w, blockRect.w);
  const height = Math.min(textRect.h, blockRect.h);
  return {
    textRect: {
      x: blockRect.x,
      y: blockRect.y,
      w: width,
      h: height
    },
    warning: "anchor-mismatch"
  };
}

function intersectsOrWithinGap(left: Rect, right: Rect, maxGap: number): boolean {
  const horizontalGap = Math.max(right.x - (left.x + left.w), left.x - (right.x + right.w), 0);
  const verticalGap = Math.max(right.y - (left.y + left.h), left.y - (right.y + right.h), 0);
  return Math.hypot(horizontalGap, verticalGap) <= maxGap;
}

function findTextAnchorBlocks(blocks: TextBlock[], group: BlockGroup, entryByBlock: Map<number, TranslationEntry>): TextBlock[] {
  const groupIds = new Set(group.blocks.map((block) => block.id));
  const entryBlocks = group.blocks.filter((block) => entryByBlock.has(block.id));
  // A retained translation must be laid out in its own detector rect. Other
  // contained blocks can still contribute erase coverage without becoming its
  // text anchor.
  if (group.blocks.length === 1 && entryBlocks.some((block) => Boolean(block.sourceText.trim()))) return entryBlocks;
  const nearbyTextBlocks = blocks.filter((block) => {
    if (groupIds.has(block.id) || entryByBlock.has(block.id) || !block.sourceText.trim()) return false;
    return isTextAnchorCandidate(anchorRect(block), group.rect);
  });
  if (nearbyTextBlocks.length) return nearbyTextBlocks;

  const containedTextBlocks = blocks.filter((block) => {
    if (groupIds.has(block.id) || entryByBlock.has(block.id)) return false;
    return isTextAnchorCandidate(anchorRect(block), group.rect);
  });
  if (containedTextBlocks.length) return containedTextBlocks;

  if (entryBlocks.length) {
    const anchor = [...entryBlocks].sort((left, right) => area(anchorRect(right)) - area(anchorRect(left)))[0];
    if (anchor) return [anchor];
  }

  const compactGroupBlocks = group.blocks.filter((block) => isTextAnchorCandidate(anchorRect(block), group.rect));
  if (compactGroupBlocks.length) return compactGroupBlocks;

  const groupTextBlocks = group.blocks.filter((block) => Boolean(block.sourceText.trim()));
  return groupTextBlocks.length ? groupTextBlocks : group.blocks;
}

function isTextAnchorCandidate(rect: Rect, coverage: Rect): boolean {
  const candidateArea = area(rect);
  const coverageArea = area(coverage);
  if (!candidateArea || !coverageArea || candidateArea >= coverageArea * TEXT_ANCHOR_MAX_AREA_RATIO) return false;
  const overlap = intersectRect(rect, coverage);
  if (area(overlap) / candidateArea < 0.5) return false;
  const centerX = rect.x + rect.w / 2;
  const centerY = rect.y + rect.h / 2;
  return centerX >= coverage.x && centerX <= coverage.x + coverage.w && centerY >= coverage.y && centerY <= coverage.y + coverage.h;
}

export function unionRect(rects: Rect[]): Rect {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  const x0 = Math.min(...rects.map((rect) => rect.x));
  const y0 = Math.min(...rects.map((rect) => rect.y));
  const x1 = Math.max(...rects.map((rect) => rect.x + rect.w));
  const y1 = Math.max(...rects.map((rect) => rect.y + rect.h));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

export function expandRect(rect: Rect, padding: number): Rect {
  const amount = Math.max(0, padding);
  return { x: rect.x - amount, y: rect.y - amount, w: rect.w + amount * 2, h: rect.h + amount * 2 };
}

export function nearby(left: Rect, right: Rect): boolean {
  if (intersectRect(left, right).w > 0 && intersectRect(left, right).h > 0) return true;
  const leftCenter = { x: left.x + left.w / 2, y: left.y + left.h / 2 };
  const rightCenter = { x: right.x + right.w / 2, y: right.y + right.h / 2 };
  return Math.hypot(leftCenter.x - rightCenter.x, leftCenter.y - rightCenter.y) < 1.2 * Math.max(left.h, right.h);
}

function shouldMergeBlocks(left: Rect, right: Rect): boolean {
  const intersection = intersectRect(left, right);
  if (intersection.w <= 0 || intersection.h <= 0) return false;
  const leftArea = area(left);
  const rightArea = area(right);
  const intersectionArea = area(intersection);
  const unionArea = leftArea + rightArea - intersectionArea;
  const iou = unionArea > 0 ? intersectionArea / unionArea : 0;
  const contained = containsRect(left, right) || containsRect(right, left);
  const containedRatio = Math.min(leftArea, rightArea) / Math.max(leftArea, rightArea, 1);
  if (iou < 0.2 && !(contained && containedRatio >= 0.7)) return false;
  const leftCenter = { x: left.x + left.w / 2, y: left.y + left.h / 2 };
  const rightCenter = { x: right.x + right.w / 2, y: right.y + right.h / 2 };
  const centreDistance = Math.hypot(leftCenter.x - rightCenter.x, leftCenter.y - rightCenter.y);
  const averageBubbleSize = (Math.min(left.w, left.h) + Math.min(right.w, right.h)) / 2;
  return centreDistance < averageBubbleSize;
}

function compareBlocks(left: TextBlock, right: TextBlock): number {
  return layoutRect(left).y - layoutRect(right).y || layoutRect(left).x - layoutRect(right).x || left.id - right.id;
}

export function layoutRect(block: TextBlock): Rect { return block.layoutRect ?? block.rect; }
export function anchorRect(block: TextBlock): Rect { return block.anchorRect ?? layoutRect(block); }
export function eraseRect(block: TextBlock): Rect { return block.eraseRect ?? layoutRect(block); }

function area(rect: Rect): number { return Math.max(0, rect.w) * Math.max(0, rect.h); }

function effectiveTranslatedLength(value: string): number {
  return Array.from(value.replace(/[\p{P}\s]+/gu, "")).length;
}

function endsWithEllipsis(value: string): boolean {
  return /(?:\.{2,}|…+|⋯+|。{2,})$/u.test(value.trim());
}

function containsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

function intersectRect(left: Rect, right: Rect): Rect {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const x1 = Math.min(left.x + left.w, right.x + right.w);
  const y1 = Math.min(left.y + left.h, right.y + right.h);
  return { x, y, w: Math.max(0, x1 - x), h: Math.max(0, y1 - y) };
}

export function mergeSameRowBlocks(blocks: TextBlock[], maxGap?: number, imageWidth?: number): TextBlock[] {
  const ordered = [...blocks].sort(compareSameRowBlocks);
  const merged: TextBlock[] = [];
  const lineHeight = median(ordered.map((block) => layoutRect(block).h).filter((height) => height > 0));
  for (const block of ordered) {
    const previous = merged[merged.length - 1];
    // Whole bubbles must retain their own provider IDs, not merge into nearby lines.
    if (previous && previous.source !== "bubble" && block.source !== "bubble") {
      const a = layoutRect(previous);
      const b = layoutRect(block);
      const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      const gap = b.x - (a.x + a.w);
      const glyphHeight = Math.min(a.h, b.h);
      const adaptiveGap = Math.max(0, Math.round(glyphHeight * 1.2));
      const allowedGap = maxGap ?? adaptiveGap;
      const union = unionRect([a, b]);
      const widthCap = Number.isFinite(imageWidth) && imageWidth !== undefined ? imageWidth * 0.9 : Number.POSITIVE_INFINITY;
      const heightCap = lineHeight > 0 ? lineHeight * 4 : Number.POSITIVE_INFINITY;
      if (overlap >= Math.min(a.h, b.h) * 0.5 && gap >= 0 && gap <= allowedGap && union.w <= widthCap && union.h <= heightCap) {
        mergeBlockGeometry(previous, block);
        previous.lineCount = Math.max(previous.lineCount, block.lineCount);
        previous.sourceText = [previous.sourceText.trim(), block.sourceText.trim()].filter(Boolean).join(" ");
        previous.sourceLines = [...previous.sourceLines, ...block.sourceLines];
        continue;
      }
    }
    merged.push({ ...block, rect: { ...layoutRect(block) }, layoutRect: { ...layoutRect(block) }, anchorRect: { ...anchorRect(block) }, eraseRect: block.eraseRect ? { ...block.eraseRect } : undefined, strokeMask: { ...block.strokeMask, bounds: { ...layoutRect(block) } } });
  }
  return merged;
}

function compareSameRowBlocks(left: TextBlock, right: TextBlock): number {
  const a = layoutRect(left);
  const b = layoutRect(right);
  const centreDelta = (a.y + a.h / 2) - (b.y + b.h / 2);
  return Math.abs(centreDelta) <= Math.min(a.h, b.h) * 0.5 ? a.x - b.x || left.id - right.id : centreDelta || a.x - b.x || left.id - right.id;
}

/**
 * Merge detector blocks that are two wrapped lines of the same paragraph.
 * The geometry is deliberately stricter than bubble grouping: matching width,
 * centre, and horizontal overlap keep neighbouring bubbles independent.
 */
export function mergeVerticalBlocks(blocks: TextBlock[], imageHeight?: number, onCapped?: (blockId: number) => void): TextBlock[] {
  const ordered = [...blocks].sort(compareBlocks);
  const merged: TextBlock[] = [];
  const memberHeights = new Map<TextBlock, number[]>();
  const memberSingleLine = new Map<TextBlock, boolean>();
  for (const block of ordered) {
    for (let index = merged.length - 1; index >= 0; index--) {
      const previous = merged[index];
      if (previous.source === "bubble" || block.source === "bubble") continue;
      const heights = [...(memberHeights.get(previous) ?? [layoutRect(previous).h]), layoutRect(block).h];
      const lineHeight = median(heights);
      if (!canMergeVertically(previous, block, memberSingleLine.get(previous) ?? previous.lineCount === 1, lineHeight)) continue;
      if (hasBlockBetween(layoutRect(previous), layoutRect(block), ordered)) continue;
      const union = unionRect([layoutRect(previous), layoutRect(block)]);
      const gap = verticalGap(layoutRect(previous), layoutRect(block));
      const heightCap = Math.max((lineHeight + gap) * 3, Number.isFinite(imageHeight) && imageHeight !== undefined ? imageHeight * 0.8 : 0);
      if (union.h > heightCap) {
        onCapped?.(block.id);
        break;
      }
      mergeBlockInto(previous, block);
      memberHeights.set(previous, heights);
      memberSingleLine.set(previous, true);
      block.id = previous.id;
      break;
    }
    if (!merged.some((candidate) => candidate.id === block.id)) {
      const cloned = cloneBlock(block);
      merged.push(cloned);
      memberHeights.set(cloned, [layoutRect(block).h]);
      memberSingleLine.set(cloned, block.lineCount === 1);
    }
  }
  return merged;
}

/** Apply the detector's horizontal and vertical paragraph passes in order. */
export function mergeTextBlocks(blocks: TextBlock[], maxGap?: number, imageHeight?: number, onCapped?: (blockId: number) => void, imageWidth?: number): TextBlock[] {
  return mergeVerticalBlocks(mergeSameRowBlocks(blocks, maxGap, imageWidth), imageHeight, onCapped);
}

function cloneBlock(block: TextBlock): TextBlock {
  return { ...block, rect: { ...layoutRect(block) }, layoutRect: { ...layoutRect(block) }, anchorRect: { ...anchorRect(block) }, eraseRect: block.eraseRect ? { ...block.eraseRect } : undefined, strokeMask: { ...block.strokeMask, bounds: { ...layoutRect(block) } } };
}

function mergeBlockInto(left: TextBlock, right: TextBlock): void {
  const primary = left.id <= right.id ? left : right;
  const ordered = layoutRect(left).y <= layoutRect(right).y ? [left, right] : [right, left];
  mergeBlockGeometry(left, right);
  left.strokeMask = { ...primary.strokeMask, bounds: left.rect };
  left.lineCount = left.lineCount + right.lineCount;
  left.sourceText = ordered.map((block) => block.sourceText.trim()).filter(Boolean).join(" ");
  left.sourceLines = ordered.flatMap((block) => block.sourceLines);
}

function mergeBlockGeometry(left: TextBlock, right: TextBlock): void {
  const rect = unionRect([layoutRect(left), layoutRect(right)]);
  const anchor = unionRect([anchorRect(left), anchorRect(right)]);
  const erase = left.eraseRect || right.eraseRect ? unionRect([eraseRect(left), eraseRect(right)]) : undefined;
  left.id = Math.min(left.id, right.id);
  left.rect = rect;
  left.layoutRect = rect;
  left.anchorRect = anchor;
  left.eraseRect = erase;
  left.normalizedBox = normalizedUnion(left.normalizedBox, right.normalizedBox);
  left.strokeMask = { ...left.strokeMask, bounds: rect };
}

function normalizedUnion(left: TextBlock["normalizedBox"], right: TextBlock["normalizedBox"]): TextBlock["normalizedBox"] {
  const x = Math.min(left[0], right[0]);
  const y = Math.min(left[1], right[1]);
  const x1 = Math.max(left[0] + left[2], right[0] + right[2]);
  const y1 = Math.max(left[1] + left[3], right[1] + right[3]);
  return [x, y, x1 - x, y1 - y];
}

function canMergeVertically(left: TextBlock, right: TextBlock, leftIsSingleLine: boolean, lineHeight: number): boolean {
  if (!leftIsSingleLine || right.lineCount !== 1 || isBalloonOutline(left) || isBalloonOutline(right)) return false;
  const leftRect = layoutRect(left);
  const rightRect = layoutRect(right);
  const upper = leftRect.y <= rightRect.y ? leftRect : rightRect;
  const lower = upper === leftRect ? rightRect : leftRect;
  const gap = verticalGap(upper, lower);
  if (gap < 0 || gap > lineHeight * 0.6) return false;
  const overlapX = intersectRect(upper, lower).w;
  const minWidth = Math.min(upper.w, lower.w);
  return overlapX / Math.max(1, minWidth) >= 0.6;
}

function verticalGap(left: Rect, right: Rect): number {
  const upper = left.y <= right.y ? left : right;
  const lower = upper === left ? right : left;
  return lower.y - (upper.y + upper.h);
}

function median(values: number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function hasBlockBetween(upper: Rect, lower: Rect, blocks: TextBlock[]): boolean {
  const gapTop = upper.y + upper.h;
  const gapBottom = lower.y;
  if (gapBottom <= gapTop) return false;
  return blocks.some((candidate) => {
    const candidateRect = layoutRect(candidate);
    if (sameRect(candidateRect, upper) || sameRect(candidateRect, lower)) return false;
    const candidateTop = candidateRect.y;
    const candidateBottom = candidateRect.y + candidateRect.h;
    return candidateBottom > gapTop && candidateTop < gapBottom;
  });
}

function isBalloonOutline(block: TextBlock): boolean {
  const rect = layoutRect(block);
  return rect.h <= 2 || rect.w <= 2;
}

function sameRect(left: Rect, right: Rect): boolean {
  return left.x === right.x && left.y === right.y && left.w === right.w && left.h === right.h;
}
