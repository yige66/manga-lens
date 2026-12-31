import type { RecognizedRegion } from "../detect/recognition.js";
import type { Rect, TextBlock } from "../shared/contracts.js";
import { isCreditLine } from "../render/quality.js";
import { unionRect } from "../render/groups.js";
import { locateVerticalSound } from "../render/vertical-sound.js";

const letters = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function overlap(a: Rect, b: Rect) {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return w * h / Math.min(a.w * a.h, b.w * b.h);
}

/** Index letters in reading order. A few bad glyphs or a split OCR line
 * must not prevent an otherwise unique match. Never use area alone. */
function evidence(fragment: string, text: string) {
  if (!fragment || !text) return 0;
  if (fragment === text) return 1;
  if (fragment.length >= 3 && text.includes(fragment)) return 0.96;
  if (fragment.length < 5) return 0;
  const pairs = new Set<string>();
  for (let i = 1; i < text.length; i++) pairs.add(text.slice(i - 1, i + 1));
  let shared = 0;
  for (let i = 1; i < fragment.length; i++) if (pairs.has(fragment.slice(i - 1, i + 1))) shared++;
  return Math.min(shared, pairs.size) / (fragment.length - 1);
}

function distance(a: Rect, b: Rect) {
  return Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2);
}

/** A chapter label can sit in a narrow white gutter just beyond a panel.
 * Require a unique isolated row, normal stroke density and horizontal extent.
 * A solid frame line or a second plausible row cannot authorize a move. */
function chapterRow(image: ImageData, rect: Rect): Rect {
  const { x, y, w, h } = rect;
  if (w < h * 2 || h < 8 || w * h > 60_000) return rect;
  const start = Math.max(0, y - 3 * h), end = Math.min(image.height, y + 4 * h);
  const rows: Rect[] = [];
  let top = start, previous = start, left = w, right = -1, dark = 0;
  const gap = Math.max(2, Math.floor(h * 0.1));
  for (let j = start; j < end; j++) {
    let first = w, last = -1, count = 0;
    for (let i = 0; i < w; i++) {
      const p = (j * image.width + x + i) * 4;
      if (image.data[p] + image.data[p + 1] + image.data[p + 2] >= 450) continue;
      first = Math.min(i, first); last = i; count++;
    }
    if (count >= w * 0.06) {
      if (!dark) top = j;
      previous = j; dark += count;
      left = Math.min(left, first); right = Math.max(right, last);
    } else if (dark && j - previous >= gap) {
      const height = previous + 1 - top;
      const density = dark / (height * w);
      if (top > start && height >= h * 0.45 && height <= h * 1.3 &&
          right - left >= 0.7 * w && density >= 0.16 && density <= 0.82) {
        rows.push({ x, y: top - 1, w, h: height + 2 });
      }
      left = w; right = -1; dark = 0;
    }
  }
  return rows.length === 1 ? rows[0] : rect;
}

/** Anchor each fragment once. A repeated exclamation in a second balloon
 * cannot be consumed just because its text matches the first one. */
function assign(anchors: Set<RecognizedRegion>, blocks: TextBlock[], diagonal: number) {
  const groups = new Map<number, RecognizedRegion[]>();
  const choices = blocks.map(block => ({ block, text: letters(block.sourceText) }));
  const ranked = [...anchors].map(anchor => {
    const fragment = letters(anchor.sourceText);
    const matches = choices.flatMap(({ block, text }) => {
      const score = evidence(fragment, text);
      const common = overlap(block.rect, anchor.rect);
      const d = distance(block.rect, anchor.rect) / diagonal;
      if (score < 0.67 || (common < 0.1 && (fragment.length < 5 ||
          (d > 0.23 && (score !== 1 || anchor.confidence < 88))))) return [];
      return [{ block, rank: score + common * 0.3 + (fragment === text ? 0.25 : 0) - d * 0.2 }];
    }).sort((a,b) => b.rank - a.rank);
    return { anchor, fragment, matches };
  }).sort((a,b) => (b.matches[0]?.rank ?? 0) - (a.matches[0]?.rank ?? 0));
  for (const { anchor, fragment, matches } of ranked) {
    const winner = matches[0]?.block;
    if (!winner) continue;
    const group = groups.get(winner.id) ?? [];
    if (group.some(a => letters(a.sourceText) === fragment)) continue;
    group.push(anchor);
    groups.set(winner.id, group);
    anchors.delete(anchor);
  }
  return groups;
}

/** Keep all three geometries and the stroke mask in the same coordinate
 * system. Estimate paper polarity before allowing any rectangular fill. */
function anchored(image: ImageData, id: number, sourceText: string, rect: Rect, plate: boolean, confidence: number): TextBlock {
  const { x, y, w, h } = rect;
  let dark = 0, light = 0, samples = 0;
  const step = Math.max(1, Math.floor(Math.min(w, h) / 48));
  for (let j = y; j < y + h; j += step) for (let i = x; i < x + w; i += step) {
    const offset = (j * image.width + i) * 4;
    const luma = (image.data[offset] + image.data[offset + 1] + image.data[offset + 2]) / 3;
    if (luma < 100) dark++;
    if (luma > 220) light++;
    samples++;
  }
  const inverted = dark > samples * 0.54;
  return {
    id, source: "vision", sourceText, sourceLines: sourceText.split(/\r?\n/), confidence, rect,
    forcePlate: plate && !inverted && light > samples * 0.55,
    normalizedBox: [x / image.width * 1000, y / image.height * 1000, w / image.width * 1000, h / image.height * 1000],
    orientation: h > w * 2 ? "v" : "h", manual: false, inverted, lineCount: 1,
    strokeMask: { bounds: rect, encoding: "none", threshold: inverted ? 205 : 130, dilationPx: 0 },
    foreground: inverted ? "#ffffff" : "#000000", background: inverted ? "#000000" : "#ffffff"
  };
}

/** Match unique transcriptions first, then partial lines within a balloon.
 * Each leftover local anchor is a required repair, never a free skip. */
export function pairRegions(image: ImageData, anchors: RecognizedRegion[], vision: TextBlock[], candidates: TextBlock[], firstId: number): TextBlock[] {
  const pending = new Set(anchors.filter(item => !isCreditLine(item)));
  const blocks: TextBlock[] = [];
  const dialogue = vision.filter(item => !isCreditLine(item));
  const diagonal = Math.hypot(image.width, image.height);
  const groups = assign(pending, dialogue, diagonal);
  const chapters = new Set<number>();
  for (const item of dialogue) {
    const parts = groups.get(item.id) ?? [];
    const size = letters(item.sourceText).length;
    let rect = item.rect;
    if (parts.length) {
      rect = unionRect(parts.map(a => a.rect));
      const partial = parts.reduce((n, p) => n + letters(p.sourceText).length, 0) < size * 0.93;
      if (partial && ![...pending].some(a => overlap(a.rect, item.rect) > 0.3)) {
        // Extend a partial transcript only within the same local ink cluster.
        const ink = candidates.find(c => c.source !== "bubble" && overlap(c.rect, rect) > 0.7 &&
          c.rect.w * c.rect.h > rect.w * rect.h * 1.1 && c.rect.w <= rect.w * 1.65 &&
          c.rect.h <= Math.max(rect.h * 2, item.rect.h) && c.rect.h >= rect.h * 0.9);
        if (ink) rect = unionRect([ink.rect, rect]);
        else if (overlap(rect, item.rect) > 0.45 && parts.length === 1 &&
            item.rect.h > rect.h * 1.5 && item.rect.w < rect.w * 1.6) {
          // One short middle line can anchor an entire narrow column.
          const delta = Math.round(rect.y + (rect.h - item.rect.h) / 2) - item.rect.y;
          // Keep the lower envelope of both estimates for a final line
          // containing only emphasis marks, which OCR commonly drops.
          const emphasis = /[?!！？]{2,}\s*$/u.test(item.sourceText);
          rect = { x: Math.round(rect.x + (rect.w - item.rect.w) / 2),
            y: item.rect.y + (emphasis && Math.abs(delta) <= rect.h ? Math.max(0, delta) : delta),
            w: item.rect.w, h: item.rect.h };
          rect.x = Math.max(0, Math.min(rect.x, image.width - rect.w));
          rect.y = Math.max(0, Math.min(rect.y, image.height - rect.h));
        }
      }
    } else if (/^(?:chapter|part|vol(?:ume)?\.?)\s*\d+$/i.test(item.sourceText)) {
      chapters.add(item.id);
    } else if (item.forcePlate === false) {
      const neighbours = dialogue.filter(other => other !== item).map(other => other.rect);
      rect = locateVerticalSound(image, rect, item.sourceText, neighbours) ?? rect;
      if (rect.w > rect.h && rect.h < 24 && size >= 3) {
        // Tiny tilted sounds often have ascenders outside the model box.
        // Bound the search window, then let the stroke mask decide what to erase.
        const pad = Math.ceil(rect.h * 0.45);
        const x = Math.max(0, rect.x - pad), y = Math.max(0, rect.y - pad);
        const expanded = { x, y, w: Math.min(image.width, rect.x + rect.w + pad) - x,
          h: Math.min(image.height, rect.y + rect.h + pad) - y };
        if (!neighbours.some(n => overlap(n, expanded) > 0.1)) rect = expanded;
      }
    } else if (item.forcePlate && size <= 7) {
      const nearest = candidates.filter(c => !c.source && !c.inverted && c.rect.w > c.rect.h &&
        c.rect.w >= rect.w * 0.55 && c.rect.w < rect.w * 1.5 && c.rect.h >= rect.h * 0.35 &&
        c.rect.h <= rect.h * 1.65 && Math.abs(c.rect.x - rect.x) < rect.w * 0.7 &&
        distance(c.rect, rect) < diagonal * 0.13 && !anchors.some(a => overlap(a.rect, c.rect) > 0.3))
        .sort((a,b) => distance(a.rect, rect) - distance(b.rect, rect))[0];
      if (nearest) rect = nearest.rect;
    }
    blocks.push(anchored(image, item.id, item.sourceText, rect, !!item.forcePlate, item.confidence));
  }
  for (const item of pending) {
    blocks.push(anchored(image, firstId++, item.sourceText, item.rect, true, item.confidence / 100));
  }
  // Neighbours can be displaced too. Check the final OCR anchors, not the
  // original model boxes, before reserving a row in the gutter.
  for (const [i, block] of blocks.entries()) if (chapters.has(block.id)) {
    const row = chapterRow(image, block.rect);
    if (row !== block.rect && !blocks.some(b => b !== block && overlap(row, b.rect) > 0)) {
      blocks[i] = anchored(image, block.id, block.sourceText, row, true, block.confidence);
    }
  }
  // Without a whole-page transcript, include unconfirmed detector crops as
  // additional recall candidates. A graphic with no transcript isn't a debt.
  if (!vision.length) for (const block of candidates) {
    if (!blocks.some(b => overlap(block.rect, b.rect) > 0.3)) blocks.push(block);
  }
  return blocks;
}
