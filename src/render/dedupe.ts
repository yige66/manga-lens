import type { Rect, TextBlock, TranslationEntry } from "../shared/contracts.js";

export interface DedupSkippedEntry {
  entryId: number;
  blockId: number;
  reason: "duplicate-fragment" | "duplicate-region" | "duplicate-line";
}

export interface TranslationDedupeResult {
  entries: TranslationEntry[];
  skipped: DedupSkippedEntry[];
}

/** Resolve overlaps largest first, before source-based dedupe can prefer a smaller block. */
export function renderDuplicateIds(entries: TranslationEntry[], blocks: ReadonlyMap<number, TextBlock>): Set<number> {
  const candidates = entries.flatMap(entry => {
    const rect = blocks.get(entry.blockId)?.rect;
    const text = comparableText(normalizeText(entry.translatedText.normalize("NFKC").toLowerCase()));
    return rect && area(rect) && text ? [{ id: entry.id, rect, text }] : [];
  }).sort((a, b) => area(b.rect) - area(a.rect));
  const kept: typeof candidates = [];
  const duplicates = new Set<number>();
  for (const candidate of candidates) {
    const { rect, text } = candidate;
    const duplicate = kept.some(other => {
      if (!text.includes(other.text) && !other.text.includes(text)) return false;
      const overlap = area(intersection(rect, other.rect));
      return overlap >= 0.5 * (area(rect) + area(other.rect) - overlap);
    });
    if (duplicate) duplicates.add(candidate.id);
    else kept.push(candidate);
  }
  return duplicates;
}

/** Preserve translated entries from earlier render batches while preferring fuller text. */
export function mergeTranslationEntries(previous: TranslationEntry[], current: TranslationEntry[]): TranslationEntry[] {
  const merged = new Map<number, TranslationEntry>();
  for (const entry of previous) merged.set(entry.blockId, entry);
  for (const entry of current) {
    const existing = merged.get(entry.blockId);
    if (!existing || effectiveTranslatedLength(entry.translatedText) >= effectiveTranslatedLength(existing.translatedText)) merged.set(entry.blockId, entry);
  }
  return [...merged.values()];
}

/** Pick a longer same-group candidate when the retained dedupe survivor cannot be erased. */
export function chooseEraseResidualFallback(survivors: TranslationEntry[], candidates: TranslationEntry[], attemptedIds: Set<number>): TranslationEntry | undefined {
  const survivorIds = new Set(survivors.map((entry) => entry.id));
  return candidates
    .filter((entry) => !survivorIds.has(entry.id) && !attemptedIds.has(entry.id))
    .sort((left, right) => normalizedSourceLength(right.sourceText) - normalizedSourceLength(left.sourceText) || Array.from(right.translatedText).length - Array.from(left.translatedText).length || left.id - right.id)[0];
}

/**
 * Keep the most complete translation for overlapping detector fragments in the
 * same bubble. Skipped fragments remain available to the erase-coverage path.
 */
export function dedupeTranslationEntries(blocks: TextBlock[], entries: TranslationEntry[]): TranslationDedupeResult {
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const active = entries.map(() => true);
  const skipped: DedupSkippedEntry[] = [];

  for (let leftIndex = 0; leftIndex < entries.length; leftIndex++) {
    if (!active[leftIndex]) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < entries.length; rightIndex++) {
      if (!active[rightIndex]) continue;
      const leftBlock = blockById.get(entries[leftIndex].blockId);
      const rightBlock = blockById.get(entries[rightIndex].blockId);
      if (!leftBlock || !rightBlock || !sameBubble(leftBlock.rect, rightBlock.rect)) continue;

      const leftText = normalizeText(entries[leftIndex].translatedText);
      const rightText = normalizeText(entries[rightIndex].translatedText);
      if (!leftText || !rightText) continue;

      const duplicateIndex = chooseDuplicateIndex(leftIndex, rightIndex, leftText, rightText, entries, blockById);
      if (duplicateIndex === undefined) continue;
      active[duplicateIndex] = false;
      skipped.push({ entryId: entries[duplicateIndex].id, blockId: entries[duplicateIndex].blockId, reason: "duplicate-fragment" });
      if (duplicateIndex === leftIndex) break;
    }
  }

  const region = dedupeOverlappingRegions(blocks, entries.filter((_entry, index) => active[index]));
  const sameLine = dedupeSameLineEntries(blocks, region.entries);
  return { entries: sameLine.entries, skipped: [...skipped, ...region.skipped, ...sameLine.skipped] };
}

function dedupeSameLineEntries(blocks: TextBlock[], entries: TranslationEntry[]): TranslationDedupeResult {
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const active = entries.map(() => true);
  const skipped: DedupSkippedEntry[] = [];
  for (let leftIndex = 0; leftIndex < entries.length; leftIndex++) {
    if (!active[leftIndex]) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < entries.length; rightIndex++) {
      if (!active[rightIndex]) continue;
      const leftBlock = blockById.get(entries[leftIndex].blockId);
      const rightBlock = blockById.get(entries[rightIndex].blockId);
      if (!leftBlock || !rightBlock || !sameLine(leftBlock, rightBlock)) continue;
      if (normalizedSourceLength(entries[leftIndex].sourceText) === normalizedSourceLength(entries[rightIndex].sourceText)) continue;
      const duplicateIndex = compareSourceLength(entries[leftIndex], entries[rightIndex]) >= 0 ? rightIndex : leftIndex;
      active[duplicateIndex] = false;
      skipped.push({ entryId: entries[duplicateIndex].id, blockId: entries[duplicateIndex].blockId, reason: "duplicate-line" });
      if (duplicateIndex === leftIndex) break;
    }
  }
  return { entries: entries.filter((_entry, index) => active[index]), skipped };
}

function compareSourceLength(left: TranslationEntry, right: TranslationEntry): number {
  const lengthDifference = normalizedSourceLength(left.sourceText) - normalizedSourceLength(right.sourceText);
  if (lengthDifference) return lengthDifference;
  const textDifference = normalizedSourceLength(left.translatedText) - normalizedSourceLength(right.translatedText);
  if (textDifference) return textDifference;
  return right.id - left.id;
}

function sameLine(leftBlock: TextBlock, rightBlock: TextBlock): boolean {
  const left = leftBlock.rect;
  const right = rightBlock.rect;
  const overlapY = Math.max(0, Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y));
  const shorterHeight = Math.min(left.h, right.h);
  if (!shorterHeight || overlapY / shorterHeight < 0.6) return false;
  const horizontalGap = Math.max(right.x - (left.x + left.w), left.x - (right.x + right.w), 0);
  const lineHeight = Math.min(left.h / Math.max(1, leftBlock.lineCount || 1), right.h / Math.max(1, rightBlock.lineCount || 1));
  if (horizontalGap > lineHeight * 0.5) return false;
  const unionWidth = Math.max(left.x + left.w, right.x + right.w) - Math.min(left.x, right.x);
  return unionWidth <= Math.max(left.w, right.w) * 2;
}

/** Suppress independently translated detections that occupy the same source region. */
function dedupeOverlappingRegions(blocks: TextBlock[], entries: TranslationEntry[]): TranslationDedupeResult {
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const active = entries.map(() => true);
  const ordered = entries
    .map((_entry, index) => index)
    .sort((left, right) => compareRegionPriority(entries[left], entries[right], blockById));
  const skipped: DedupSkippedEntry[] = [];

  for (let orderIndex = 0; orderIndex < ordered.length; orderIndex++) {
    const leftIndex = ordered[orderIndex];
    if (!active[leftIndex]) continue;
    const leftBlock = blockById.get(entries[leftIndex].blockId);
    if (!leftBlock) continue;
    for (let nextIndex = orderIndex + 1; nextIndex < ordered.length; nextIndex++) {
      const rightIndex = ordered[nextIndex];
      if (!active[rightIndex]) continue;
      const rightBlock = blockById.get(entries[rightIndex].blockId);
      if (!rightBlock || !sameRegion(leftBlock.rect, rightBlock.rect, entries[leftIndex].sourceText, entries[rightIndex].sourceText)) continue;
      const containedParentDuplicate = chooseContainedParentDuplicateIndex(leftIndex, rightIndex, entries, blockById);
      const duplicateIndex = containedParentDuplicate ?? rightIndex;
      active[duplicateIndex] = false;
      skipped.push({ entryId: entries[duplicateIndex].id, blockId: entries[duplicateIndex].blockId, reason: "duplicate-region" });
    }
  }

  return { entries: entries.filter((_entry, index) => active[index]), skipped };
}

/** Prefer a complete containing translation over a truncated child detection. */
function chooseContainedParentDuplicateIndex(leftIndex: number, rightIndex: number, entries: TranslationEntry[], blockById: Map<number, TextBlock>): number | undefined {
  const leftBlock = blockById.get(entries[leftIndex].blockId);
  const rightBlock = blockById.get(entries[rightIndex].blockId);
  if (!leftBlock || !rightBlock) return undefined;
  const leftArea = area(leftBlock.rect);
  const rightArea = area(rightBlock.rect);
  const smallerArea = Math.min(leftArea, rightArea);
  if (!smallerArea) return undefined;
  const containment = area(intersection(leftBlock.rect, rightBlock.rect)) / smallerArea;
  if (containment < 0.9) return undefined;

  const parentIndex = leftArea >= rightArea ? leftIndex : rightIndex;
  const childIndex = parentIndex === leftIndex ? rightIndex : leftIndex;
  if (entries[parentIndex].status !== "translated" || entries[childIndex].status !== "translated") return undefined;
  const parentText = entries[parentIndex].translatedText;
  const childText = entries[childIndex].translatedText;
  const parentLength = effectiveTranslatedLength(parentText);
  const childLength = effectiveTranslatedLength(childText);
  if (parentLength >= childLength * 1.3 || (endsWithTruncationMarker(childText) && !endsWithTruncationMarker(parentText))) return childIndex;
  return undefined;
}

function effectiveTranslatedLength(value: string): number {
  return Array.from(value.trim().replace(/\s+/gu, "")).length;
}

function endsWithTruncationMarker(value: string): boolean {
  return /(?:\.{2,}|…+|⋯+)$/u.test(value.trim());
}

function compareRegionPriority(left: TranslationEntry, right: TranslationEntry, blockById: Map<number, TextBlock>): number {
  const sourceLength = normalizedSourceLength(right.sourceText) - normalizedSourceLength(left.sourceText);
  if (sourceLength) return sourceLength;
  const leftBlock = blockById.get(left.blockId);
  const rightBlock = blockById.get(right.blockId);
  const areaDifference = area(rightBlock?.rect ?? left.textRect) - area(leftBlock?.rect ?? right.textRect);
  if (areaDifference) return areaDifference;
  return left.id - right.id;
}

function normalizedSourceLength(value: string): number {
  return Array.from(value.trim().replace(/\s+/gu, "")).length;
}

function sameRegion(left: Rect, right: Rect, leftSource: string, rightSource: string): boolean {
  const overlap = intersection(left, right);
  const overlapArea = area(overlap);
  if (!overlapArea) return false;
  const leftArea = area(left);
  const rightArea = area(right);
  const smallerArea = Math.min(leftArea, rightArea);
  const largerArea = Math.max(leftArea, rightArea);
  if (!smallerArea || !largerArea) return false;
  const unionArea = leftArea + rightArea - overlapArea;
  const iou = unionArea > 0 ? overlapArea / unionArea : 0;
  const containment = overlapArea / smallerArea;
  const similarity = sourceSimilarity(leftSource, rightSource);
  return (iou >= 0.35 && similarity >= 0.5) || (containment >= 0.8 && similarity >= 0.3);
}

/** Normalized edit similarity, preserving Unicode letters and numbers; empty sources never match. */
function sourceSimilarity(left: string, right: string): number {
  const normalize = (value: string) => Array.from(value.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""));
  const a = normalize(left);
  const b = normalize(right);
  if (!a.length || !b.length) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

function chooseDuplicateIndex(leftIndex: number, rightIndex: number, leftText: string, rightText: string, entries: TranslationEntry[], blockById: Map<number, TextBlock>): number | undefined {
  if (isSingleCharacterFragment(leftText, rightText)) return leftIndex;
  if (isSingleCharacterFragment(rightText, leftText)) return rightIndex;

  const sourceOverlapIndex = chooseSourceOverlapIndex(leftIndex, rightIndex, entries);
  if (sourceOverlapIndex !== undefined) return sourceOverlapIndex;
  if (!areDuplicateFragments(leftText, rightText)) return undefined;
  return chooseLessCompleteIndex(leftIndex, rightIndex, leftText, rightText, entries, blockById);
}

function chooseLessCompleteIndex(leftIndex: number, rightIndex: number, leftText: string, rightText: string, entries: TranslationEntry[], blockById: Map<number, TextBlock>): number {
  const left = entries[leftIndex];
  const right = entries[rightIndex];
  const leftTextLength = Array.from(leftText).length;
  const rightTextLength = Array.from(rightText).length;
  if (leftTextLength !== rightTextLength) return leftTextLength < rightTextLength ? leftIndex : rightIndex;

  const leftBlock = blockById.get(left.blockId);
  const rightBlock = blockById.get(right.blockId);
  if (leftBlock && rightBlock) {
    const leftArea = area(leftBlock.rect);
    const rightArea = area(rightBlock.rect);
    if (leftArea !== rightArea) return leftArea > rightArea ? leftIndex : rightIndex;
  }
  if (left.confidence !== right.confidence) return left.confidence >= right.confidence ? rightIndex : leftIndex;
  return left.id <= right.id ? rightIndex : leftIndex;
}

function areDuplicateFragments(leftText: string, rightText: string): boolean {
  if (leftText === rightText) return true;
  const leftComparable = comparableText(leftText);
  const rightComparable = comparableText(rightText);
  if (!leftComparable || !rightComparable) return false;
  if (leftComparable === rightComparable || leftComparable.includes(rightComparable) || rightComparable.includes(leftComparable)) return true;
  return false;
}

function isSingleCharacterFragment(text: string, otherText: string): boolean {
  return Array.from(text).length === 1 && Array.from(otherText).length > 1;
}

function chooseSourceOverlapIndex(leftIndex: number, rightIndex: number, entries: TranslationEntry[]): number | undefined {
  const left = normalizeSource(entries[leftIndex].sourceText);
  const right = normalizeSource(entries[rightIndex].sourceText);
  if (!left || !right || left === right) return undefined;
  if (left.includes(right) && right.length >= 4) return rightIndex;
  if (right.includes(left) && left.length >= 4) return leftIndex;
  return undefined;
}

function normalizeSource(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/gu, "");
}

function area(rect: Rect): number {
  return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/gu, "");
}

function comparableText(value: string): string {
  return value.replace(/[\p{P}\p{S}]+/gu, "");
}

function sameBubble(left: Rect, right: Rect): boolean {
  const smallerArea = Math.min(area(left), area(right));
  const largerArea = Math.max(area(left), area(right));
  if (!smallerArea || !largerArea) return false;
  if (containsRect(left, right) || containsRect(right, left)) return smallerArea / largerArea <= 0.35;
  if (smallerArea / largerArea <= 0.35) {
    const leftCenter = { x: left.x + left.w / 2, y: left.y + left.h / 2 };
    const rightCenter = { x: right.x + right.w / 2, y: right.y + right.h / 2 };
    return Math.hypot(leftCenter.x - rightCenter.x, leftCenter.y - rightCenter.y) < 1.2 * Math.max(left.h, right.h);
  }
  return area(intersection(left, right)) / smallerArea >= 0.5;
}

function containsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

function intersection(left: Rect, right: Rect): Rect {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const x1 = Math.min(left.x + left.w, right.x + right.w);
  const y1 = Math.min(left.y + left.h, right.y + right.h);
  return { x, y, w: Math.max(0, x1 - x), h: Math.max(0, y1 - y) };
}
