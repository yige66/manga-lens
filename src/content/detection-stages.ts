import type { TextBlock } from "../shared/contracts.js";
import type { DetectResult } from "../detect/detect.js";
import { mergeTextBlocks } from "../render/groups.js";
import { ART_WARNING, filterArtBlocks, filterTextBlocksByLikelihood, isCreditLine, isIsolatedSmallFragment, refineBlockToInk } from "../render/quality.js";
import type { LoadedImage } from "./image-pixels.js";

// Match the detector's rounded grayscale and dark mask on the original RGBA input.
function inputStats({ width: w, height: h, data }: ImageData) {
  let sum = 0, dark = 0;
  for (let i = 0; i < data.length; i += 4) {
    const luma = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    sum += luma;
    if (luma < 130) dark++;
  }
  const pixels = Math.max(1, w * h);
  return { w, h, avgLuma: Math.round(sum * 10 / pixels) / 10, darkPct: Math.round(dark * 1000 / pixels) / 10 };
}

export function filterDetectedBlocks(loaded: LoadedImage, candidates: TextBlock[], bubbles: Pick<DetectResult, "bubbleCandidates" | "bubbleAccepted" | "bubbleDiagnostics"> = {}) {
  const { imageData } = loaded;
  // Keep credits out of merged dialogue, contact sheets and coverage retries.
  const credits = candidates.filter(isCreditLine);
  const creditIds = new Set(credits.map(block => block.id));
  const candidateBlocks = candidates.filter(block => !creditIds.has(block.id))
    .filter((block) => block.rect.w >= 10 && block.rect.h >= 8 && block.rect.w * block.rect.h >= 100)
    .sort((left, right) => left.rect.y - right.rect.y || left.rect.x - right.rect.x);
  const mergeCapped: Array<{ blockId: number; reason: string }> = [];
  const refined = mergeTextBlocks(candidateBlocks, undefined, imageData.height, (blockId) => mergeCapped.push({ blockId, reason: "merge-capped" }), imageData.width).map((block) => refineBlockToInk(imageData, block));
  const art = filterArtBlocks(imageData, refined);
  // Art candidates may contain valid dialogue. Credits remain off limits
  // even if the whole-page service returns a box overlapping them.
  const creditRects = credits.map(block => block.rect);
  art.protectedRects.push(...creditRects);
  const { blocks } = art;
  const likelihood = filterTextBlocksByLikelihood(imageData, blocks);
  const acceptedIds = new Set(likelihood.blocks.map((block) => block.id));
  const isolatedSmallIds = new Set(blocks.filter((block) => acceptedIds.has(block.id) && isIsolatedSmallFragment(block, blocks)).map((block) => block.id));
  const providerBlocks = blocks.filter((block) => acceptedIds.has(block.id) && !isolatedSmallIds.has(block.id));
  const detectorSkipped = [...art.skipped, ...mergeCapped, ...likelihood.skipped.map((item) => ({ blockId: item.blockId, reason: item.reason })), ...[...isolatedSmallIds].map((blockId) => ({ blockId, reason: "small-label" }))];
  const dataset = globalThis.document?.documentElement?.dataset;
  if (dataset) {
    // Insertion order is execution order: the art guard precedes text likelihood.
    const counts = {
      candidates: candidates.length,
      afterTextFilter: candidateBlocks.length,
      afterMerge: refined.length,
      afterArt: blocks.length,
      afterQuality: likelihood.blocks.length,
      final: providerBlocks.length
    };
    const reasons = {
      candidates: "no-candidates",
      afterTextFilter: "below-minimum-size",
      afterMerge: "no-merged-blocks",
      afterArt: ART_WARNING,
      afterQuality: "text-likelihood",
      final: "small-label"
    };
    const stage = (Object.keys(counts) as Array<keyof typeof counts>).find(key => counts[key] === 0) ?? null;
    // Only fixed keys, numbers and bounded labels; never include pixels or URLs.
    dataset.mlBubble = JSON.stringify(bubbles.bubbleDiagnostics ?? { brightComponents: 0, top: [], topRejected: [], accepted: 0 });
    dataset.mlDetect = JSON.stringify({
      ...inputStats(imageData), source: loaded.source, ...counts, stage, reason: stage ? reasons[stage] : null,
      bubbleCandidates: bubbles.bubbleCandidates ?? 0, bubbleAccepted: bubbles.bubbleAccepted ?? 0
    });
  }
  detectorSkipped.push(...credits.map(block => ({ blockId: block.id, reason: "credit-line" })));
  return { art, providerBlocks, detectorSkipped, creditRects };
}
