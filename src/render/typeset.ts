import type { EntryStyle, Rect } from "../shared/contracts.js";

export interface TextMeasure {
  width: number;
  height?: number;
  ascent?: number;
  /** Measured unused space after a line-final punctuation glyph, in pixels. */
  endSpace?: number;
}
export type MeasureText = (text: string, fontSize: number, style?: EntryStyle) => TextMeasure;
export interface FontRange {
  minFontSize: number;
  maxFontSize: number;
}

export function readableFontRange(box: Rect, text: string, sourceText = "", pageWidth = 1000): FontRange {
  const scale = Math.max(0.8, Math.min(2, pageWidth / 1000));
  // A long speech can occupy a tall, narrow bubble too. Do not apply the
  // smaller sign cap to a paragraph simply because it contains Latin letters.
  const signLike = box.w <= 90 * scale && box.h >= 70 * scale && Array.from(text.trim()).length >= 6 &&
    sourceText.trim().length <= 40 && /[A-Za-z]/u.test(sourceText);
  const cap = Math.max(6, Math.floor(Math.min(box.w, box.h * 0.85)));
  const minFontSize = Math.min(cap, Math.round((signLike ? 14 : 10) * scale));
  const maxFontSize = Math.min(cap, Math.round((signLike ? 18 : 28) * scale));
  return { minFontSize, maxFontSize };
}
export interface TypesetOptions {
  orientation?: "h" | "v";
  /** Preserve the column direction of a confirmed tall sound effect. */
  keepVertical?: boolean;
  /** A final repeated exclamation can occupy its own row in a tall caption. */
  emphasisRow?: boolean;
  align?: "left" | "center" | "right";
  maxFontSize?: number;
  minFontSize?: number;
  lineHeight?: number;
  lineCount?: number;
  preserveLineCount?: boolean;
  preferredLines?: string[];
  /** Prefer complete reader-defined names, even across provider line hints. */
  terms?: readonly string[];
  style?: EntryStyle;
}
export interface GlyphPlacement { text: string; x: number; y: number; column: number; line: number; width?: number; height?: number; }

export function shouldPreferHorizontalNarrow(text: string, box: Rect, orientation: "h" | "v"): boolean {
  return orientation === "v" && box.w <= 45 && box.h <= box.w * 3 && Array.from(text.replace(/\r/g, "").replace(/\n/g, "")).length >= 4;
}

export interface TypesetResult { fontSize: number; lineHeight: number; lines: string[]; glyphs: GlyphPlacement[]; textRect: Rect; overflow: boolean; measuredWidth: number; measuredHeight: number; warning?: "narrow-block" | "narrow-overflow"; }

export type GlyphLayoutValidation = { ok: true } | { ok: false; reason: "out-of-box" | "column-overlap" };

/** Validate the painted bounds of a vertical layout before it reaches the canvas. */
export function validateGlyphLayout(typeset: TypesetResult, box: Rect): GlyphLayoutValidation {
  const tolerance = 1;
  const glyphs = typeset.glyphs;
  const minGlyphWidth = Math.min(...glyphs.map((glyph) => glyph.width ?? typeset.fontSize), typeset.fontSize);
  for (const glyph of glyphs) {
    const width = glyph.width ?? typeset.fontSize;
    const height = glyph.height ?? typeset.fontSize;
    const left = glyph.x - width / 2;
    const right = glyph.x + width / 2;
    const top = glyph.y;
    const bottom = glyph.y + height;
    if (left < box.x - tolerance || right > box.x + box.w + tolerance || top < box.y - tolerance || bottom > box.y + box.h + tolerance) return { ok: false, reason: "out-of-box" };
  }
  const columns = new Map<number, { left: number; right: number }>();
  for (const glyph of glyphs) {
    const width = glyph.width ?? typeset.fontSize;
    const left = glyph.x - width / 2;
    const right = glyph.x + width / 2;
    const current = columns.get(glyph.column);
    if (current) { current.left = Math.min(current.left, left); current.right = Math.max(current.right, right); }
    else columns.set(glyph.column, { left, right });
  }
  const ordered = [...columns.entries()].sort(([left], [right]) => left - right);
  for (let index = 1; index < ordered.length; index++) {
    const [previousColumn, previous] = ordered[index - 1];
    const [column, current] = ordered[index];
    if (column - previousColumn !== 1) continue;
    const gap = Math.max(0, Math.max(previous.left - current.right, current.left - previous.right));
    if (gap + tolerance < minGlyphWidth * 0.9) return { ok: false, reason: "column-overlap" };
  }
  return { ok: true };
}

/** The padded box is shared by both writing modes. Explicit minimums can still
 * report overflow so callers may retry in a larger bubble without losing text. */
export function fitText(text: string, box: Rect, measure: MeasureText, options: TypesetOptions = {}): TypesetResult {
  const requested = options.orientation ?? options.style?.orientation ?? "h";
  const orientation = !options.keepVertical && shouldPreferHorizontalNarrow(text, box, requested) ? "h" : requested;
  const minFontSize = Math.max(6, Math.floor(options.minFontSize ?? 6));
  const maxFontSize = Math.max(minFontSize, Math.floor(Math.min(box.h * 0.85, box.w, options.maxFontSize ?? options.style?.fontSize ?? 26)));
  const ratio = Math.max(1.1, Math.min(1.25, options.lineHeight ?? options.style?.lineHeight ?? 1.18));
  const inset = Math.min(8, Math.floor(Math.min(box.w, box.h) * 0.025));
  const inner = { x: box.x + inset, y: box.y + inset, w: box.w - 2 * inset, h: box.h - 2 * inset };
  if (orientation === "v") return fitVertical(text, inner, measure, { ...options, maxFontSize, minFontSize, lineHeight: ratio });

  const normalized = text.replace(/[\r\n]+/g, "").trim();
  const preferred = (options.preferredLines ?? text.split(/\r?\n/)).map(line => line.trim()).filter(Boolean);
  // Keep short quoted names and moves intact. Like glossary terms, these
  // remain breakable if even the smallest readable size cannot hold them.
  const terms = options.terms?.filter(term => term.length > 1 && normalized.includes(term)) ?? [];
  terms.push(...(normalized.match(/[“‘「『《][\p{Script=Han}]{1,4}[”’」』》]/gu) ?? []));
  if (normalized.includes("——")) terms.push("——");
  const target = options.preserveLineCount ? options.lineCount ?? preferred.length : Infinity;
  const align = options.align ?? options.style?.align ?? "center";
  const chars = Array.from(normalized);
  const emphasis = options.emphasisRow ? normalized.match(/[!?！？]{2,}$/u)?.[0] : undefined;
  const emphasisAt = emphasis ? chars.length - emphasis.length : -1;
  const interiors = termInteriors(normalized, chars, terms);
  const splitsTerm = (lines: string[]) => {
    if (!interiors.size) return false;
    let offset = 0;
    return lines.some(line => {
      offset += Array.from(line).length;
      return interiors.has(offset);
    });
  };
  const usePreferred = preferred.length > 1 && preferred.join("") === normalized && !splitsTerm(preferred) &&
    preferred.every(line => Array.from(line).length > 1 && !isLineStartForbidden(line[0]) && !openingMark.test(line));
  const breaks = new Set<number>();
  let offset = 0;
  for (const word of tokenizeLine(normalized)) {
    offset += Array.from(word).length;
    breaks.add(offset);
  }
  let fallback: TypesetResult | undefined;
  let bestPenalty = Infinity;
  let reviewFloor = minFontSize;
  for (let size = maxFontSize; size >= minFontSize; size--) {
    const widths = new Map<string, TextMeasure>();
    const metrics = (value: string) => {
      if (!widths.has(value)) widths.set(value, measure(value, size, options.style));
      return widths.get(value)!;
    };
    const width = (value: string) => metrics(value).width;
    const endSpace = (value: string) => metrics(value).endSpace ?? 0;
    const lineWidth = (value: string) => width(value) - endSpace(value);
    // Keep the legacy subpixel tolerance only for explicit tiny caption boxes.
    const tiny = inner.h < 6 && size === 6;
    const capacity = Math.min(target, Math.floor((inner.h - size + 0.001) / (size * 1.1)) + 1);
    // A whole-run measurement cheaply rules out oversized candidates. Leave
    // room for kerning changes and whitespace removed at line boundaries.
    if (size > minFontSize && lineWidth(normalized.replace(/\s+/g, "")) > inner.w * capacity * 1.05) continue;
    const candidates: string[][] = [];
    if (usePreferred && (preferred.length <= capacity || options.preserveLineCount) && preferred.every(line => lineWidth(line) <= inner.w)) {
      candidates.push(preferred);
    }
    // Hints win a tie, but should not force an orphan, a split number or
    // six short lines when a natural layout fits at the very same size.
    if (!candidates.length || !options.preserveLineCount) {
      const lines = wrapBalanced(chars, breaks, inner.w, width, { interiors, endSpace, emphasisAt });
      candidates.push(lines);
      if (lines.length > Math.min(capacity, 5) && capacity > 0) {
        candidates.push(wrapBalanced(chars, breaks, inner.w, width, { compact: true, interiors, endSpace, emphasisAt }));
      }
    }
    let reachedLimit = false;
    for (const lines of candidates) {
      // A run that cannot fit vertically needs no full line measurement.
      // Still measure the last attempt to report its actual overflow bounds.
      if (lines.length > capacity && size > minFontSize) continue;
      const measuredWidth = Math.max(0, ...lines.map(lineWidth));
      const lineHeight = tiny ? size * 1.05 : lines.length === 1 ? size * ratio :
        Math.max(size * 1.1, Math.min(size * ratio, (inner.h - size) / (lines.length - 1)));
      const measuredHeight = tiny ? lines.length * lineHeight : size + (lines.length - 1) * lineHeight;
      const singleton = lines.length >= 3 && lines.every(line => Array.from(line).length === 1);
      const fits = !singleton && lines.length <= target && measuredWidth <= inner.w &&
        measuredHeight <= inner.h + (tiny ? 1 : 0.001);
      if (!fits && (size > minFontSize || fallback)) continue;
      const result = createHorizontalResult(lines, inner, size, lineHeight, measuredWidth, measuredHeight, align, width, lineWidth, !fits);
      if (!fits) {
        if (singleton || (inner.w <= 60 && width("国国") > inner.w)) result.warning = "narrow-block";
        fallback = result;
        continue;
      }
      const splitNumber = lines.some((line, index) => /\d$/.test(line) && /^\d/.test(lines[index + 1] ?? ""));
      const splitTerm = splitsTerm(lines);
      const stranded = lines.length > 1 && lines.some((line, index) => {
        // An opening interjection is a natural pause. A particle left over
        // from a previous phrase belongs with the preceding word.
        if (!index && /^\p{Script=Han}[…！？]+$/u.test(line)) return false;
        return /^\p{Script=Han}\p{P}+$/u.test(line) || (index > 0 && isCjkParticle(line[0]) && isLineStartForbidden(line[1]));
      });
      const orphan = lines.length > 1 && lines.some(line => Array.from(line).length === 1 || /^—+$/u.test(line));
      // This pass competes against an already valid but very small layout.
      // Prefer legibility once names, numbers and quoted words are intact.
      if (options.emphasisRow && !orphan && !splitTerm && !splitNumber && lines.at(-1) === emphasis) return result;
      // Compare word boundaries across sizes as well as within a single size.
      // Whitespace may be trimmed at Latin line breaks, so only compare an
      // exact reconstruction with the source offsets.
      let boundary = 0, wordSplits = 0;
      if (!splitTerm && lines.length > 1 && lines.join("") === normalized) {
        for (const line of lines.slice(0, -1)) {
          boundary += Array.from(line).length;
          if (!breaks.has(boundary) && isHan(chars[boundary - 1]) && isHan(chars[boundary])) wordSplits++;
        }
      }
      const penalty = (orphan ? 32 : 0) + (splitNumber || splitTerm ? 16 : 0) +
        (lines.length > 5 ? 8 : 0) + (stranded ? 4 : 0) + Math.min(3, wordSplits);
      if (!penalty) return result;
      if (bestPenalty === Infinity) {
        // Give short replies and detached punctuation a little more room to
        // reflow than an ordinary word split, without shrinking indefinitely.
        const shortReply = wordSplits > 0 && chars.length <= 5 && isLineStartForbidden(chars.at(-1));
        const shortPhrase = splitTerm || (wordSplits > 0 && chars.length <= 10);
        const scale = splitTerm ? 0.6 : stranded ? 0.7 : shortReply ? 0.75 : shortPhrase ? 0.8 : 0.85;
        reviewFloor = Math.max(minFontSize, Math.floor(size * scale));
      }
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        fallback = result;
      }
      // Never stop on a split glossary term: a smaller candidate can still
      // fit the whole phrase, even when the first fit was several rows taller.
      if (bestPenalty < 8 && size <= reviewFloor) reachedLimit = true;
    }
    if (reachedLimit && fallback) return fallback;
  }
  return fallback!;
}

function fitVertical(text: string, box: Rect, measure: MeasureText, options: TypesetOptions & { maxFontSize: number; minFontSize: number; lineHeight: number }): TypesetResult {
  const graphemes = Array.from(text.replace(/\r/g, "").replace(/\n/g, ""));
  const minFontSize = Math.max(8, options.minFontSize);
  let best: TypesetResult | undefined;
  for (let fontSize = options.maxFontSize; fontSize >= minFontSize; fontSize--) {
    const glyphMetrics = graphemes.map((grapheme) => measure(grapheme, fontSize, options.style));
    for (const ratio of new Set([options.lineHeight, 1.1])) {
      const lineHeight = fontSize * ratio;
      const naturalCapacity = Math.max(1, 1 + Math.floor((box.h - fontSize) / lineHeight));
      const columnTexts = wrapBalanced(graphemes, new Set(), naturalCapacity, () => 1, { compact: true, trim: false });
      const minGlyphWidth = Math.min(...glyphMetrics.map((metric) => metric.width), fontSize);
      const columnStep = fontSize + minGlyphWidth * 0.9;
      const maxColumns = Math.floor(box.w / fontSize);
      const columns = columnTexts.length;
      const capacity = Math.max(...columnTexts.map(column => Array.from(column).length));
      const layoutWidth = Math.max(minGlyphWidth, (columns - 1) * columnStep + minGlyphWidth);
      const layoutHeight = fontSize + (Math.min(graphemes.length, capacity) - 1) * lineHeight;
      const glyphs: GlyphPlacement[] = [];
      columnTexts.forEach((value, column) => {
        const x = box.x + box.w / 2 + ((columns - 1) / 2 - column) * columnStep;
        Array.from(value).forEach((text, line) => {
          const metric = glyphMetrics[glyphs.length];
          const y = box.y + Math.max(0, (box.h - layoutHeight) / 2) + line * lineHeight;
          glyphs.push({ text, x, y, column, line, width: metric.width, height: metric.height ?? fontSize });
        });
      });
      let textRect: Rect;
      if (glyphs.length) {
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        glyphs.forEach((glyph, index) => {
          const glyphWidth = glyphMetrics[index].width;
          const glyphHeight = glyphMetrics[index].height ?? fontSize;
          minX = Math.min(minX, glyph.x - glyphWidth / 2);
          maxX = Math.max(maxX, glyph.x + glyphWidth / 2);
          minY = Math.min(minY, glyph.y);
          maxY = Math.max(maxY, glyph.y + glyphHeight);
        });
        textRect = { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
      } else {
        textRect = { x: box.x + box.w / 2, y: box.y, w: 0, h: 0 };
      }
      const fits = columns <= maxColumns && layoutWidth <= box.w + 1 && layoutHeight <= box.h + 1 && textRect.x >= box.x - 1 && textRect.x + textRect.w <= box.x + box.w + 1 && textRect.y >= box.y - 1 && textRect.y + textRect.h <= box.y + box.h + 1 && validateGlyphLayout({ fontSize, lineHeight, lines: graphemes, glyphs, textRect, overflow: false, measuredWidth: textRect.w, measuredHeight: textRect.h }, box).ok;
      const result = { fontSize, lineHeight, lines: graphemes, glyphs, textRect, overflow: !fits, measuredWidth: textRect.w, measuredHeight: textRect.h };
      best = result;
      if (fits) return result;
    }
  }
  return best ?? { fontSize: minFontSize, lineHeight: minFontSize * 1.05, lines: graphemes, glyphs: [], textRect: box, overflow: true, measuredWidth: box.w + 1, measuredHeight: box.h + 1 };
}

function createHorizontalResult(lines: string[], box: Rect, fontSize: number, lineHeight: number, measuredWidth: number, measuredHeight: number,
  align: "left" | "center" | "right", widthOf: (value: string) => number, lineWidth: (value: string) => number, overflow: boolean): TypesetResult {
  const y = box.y + Math.max(0, (box.h - measuredHeight) / 2);
  const glyphs: GlyphPlacement[] = [];
  lines.forEach((line, lineIndex) => {
    const width = lineWidth(line);
    const x = align === "left" ? box.x : align === "right" ? box.x + box.w - width : box.x + (box.w - width) / 2;
    let offset = 0;
    for (const grapheme of Array.from(line)) {
      glyphs.push({ text: grapheme, x: x + offset, y: y + lineIndex * lineHeight, column: 0, line: lineIndex });
      offset += widthOf(grapheme);
    }
  });
  const textRect: Rect = { x: align === "left" ? box.x : align === "right" ? box.x + box.w - measuredWidth : box.x + (box.w - measuredWidth) / 2, y, w: measuredWidth, h: measuredHeight };
  return { fontSize, lineHeight, lines, glyphs, textRect, overflow, measuredWidth, measuredHeight };
}

/** Vision results get the same line rules, without inheriting source breaks. */
export function fitVisionText(text: string, box: Rect, measure: MeasureText, pageWidth = 1000, terms?: readonly string[]): TypesetResult {
  const normalized = text.replace(/[\r\n]+/g, "");
  const range = readableFontRange(box, normalized, "", pageWidth);
  const result = fitText(normalized, box, measure, { ...range, terms });
  if (box.h >= 2 * box.w && /[”’」』》][!?！？]{2,}$/u.test(normalized) && result.measuredHeight < box.h * 0.7) {
    const stacked = fitText(normalized, box, measure, { ...range, terms, emphasisRow: true });
    if (!stacked.overflow && stacked.fontSize >= result.fontSize * 1.15) return stacked;
  }
  const floor = Math.max(7, Math.round(pageWidth * 0.007));
  if (!result.overflow || range.minFontSize <= floor) return result;
  return fitText(normalized, box, measure, { minFontSize: floor, maxFontSize: range.minFontSize - 1, terms });
}

/** Convert UTF-16 match offsets to the code-point boundaries used by wrapping. */
function termInteriors(text: string, chars: string[], terms: readonly string[]): Set<number> {
  const interior = new Set<number>();
  if (!terms.length) return interior;
  const offsets = new Map<number, number>();
  let offset = 0;
  for (const [index, char] of chars.entries()) {
    offsets.set(offset, index);
    offset += char.length;
  }
  for (const term of terms) {
    const length = Array.from(term).length;
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
      const start = offsets.get(at);
      if (start === undefined) continue;
      for (let i = 1; i < length; i++) interior.add(start + i);
    }
  }
  return interior;
}

const openingMark = /[（「『【〈《〔［“‘(]$/u;

function isLineStartForbidden(char: string | undefined): boolean {
  return Boolean(char && /^[!?,.;:！？。，、：；…）」』】〉》〕］”’)]/u.test(char));
}

/** Minimize uneven whitespace and word splits. Widths of individual glyphs
 * estimate candidates cheaply. fitText remeasures complete lines for kerning.
 * If natural breaks exceed the box height, prefer fewer lines over intact words. */
function wrapBalanced(chars: string[], breaks: Set<number>, maxWidth: number, width: (value: string) => number,
  { compact, interiors, endSpace, trim = true, emphasisAt = -1 }: {
    emphasisAt?: number;
    compact?: boolean; interiors?: Set<number>; endSpace?: (value: string) => number; trim?: boolean
  }): string[] {
  if (!chars.length) return [""];
  const costs = new Array<number>(chars.length + 1).fill(Infinity);
  const next = new Array<number>(chars.length);
  costs[chars.length] = 0;
  let tail = chars.length;
  while (tail > 0 && isLineStartForbidden(chars[tail - 1])) tail--;
  for (let start = chars.length - 1; start >= 0; start--) {
    let used = 0;
    for (let end = start + 1; end <= chars.length; end++) {
      // Repeated emphatic punctuation can be set more tightly on canvas.
      // Measure the pair as a unit, including its true right bearing.
      const last = chars[end - 1];
      const pair = end > start + 1 && /[！？]/u.test(last) && /[！？]/u.test(chars[end - 2]);
      const prior = pair && endSpace ? (end > start + 2 && /[！？]/u.test(chars[end - 3]) ? chars[end - 3] : "") + chars[end - 2] : "";
      const suffix = prior + last;
      used += prior ? width(suffix) - width(prior) : width(last);
      const visible = used - (endSpace?.(suffix) ?? 0);
      if (visible > maxWidth && end > start + 1) {
        if (!pair && /[！？]/u.test(last) && /[！？]/u.test(chars[end])) continue;
        break;
      }
      if ((end !== emphasisAt && isLineStartForbidden(chars[end])) || (end < chars.length && openingMark.test(chars[end - 1]))) continue;
      const raggedness = (1 - visible / Math.max(1, maxWidth)) ** 2;
      const split = interiors?.has(end) ? 24 : breaks.has(end) ? 0 : 4;
      const shortTail = end === chars.length && start + 1 === tail;
      const detachedDash = end === start + 2 && chars[start] === "—" && last === "—";
      const orphan = end === start + 1 || detachedDash ? 16 : shortTail ? 9 : 0;
      const cost = costs[end] + (compact ? 100 : 2) + raggedness + split + orphan;
      if (cost <= costs[start]) {
        costs[start] = cost;
        next[start] = end;
      }
    }
  }
  if (!Number.isFinite(costs[0])) return [chars.join("")];
  const lines: string[] = [];
  for (let start = 0; start < chars.length; start = next[start]) {
    const line = chars.slice(start, next[start]).join("");
    if (!trim || line.trim()) lines.push(trim ? line.trim() : line);
  }
  return lines;
}

function tokenizeLine(sourceLine: string): string[] {
  const tokens = sourceLine.match(/[A-Za-z0-9][A-Za-z0-9'’.]*|\s+|\p{Script=Han}+|[\s\S]/gu) ?? [];
  return tokens.flatMap((token) => /^\p{Script=Han}+$/u.test(token) ? segmentCjkWords(token) : [token]);
}

function segmentCjkWords(text: string): string[] {
  if (typeof Intl.Segmenter !== "function") return Array.from(text);
  try {
    const segments = Array.from(new Intl.Segmenter("zh", { granularity: "word" }).segment(text), ({ segment }) => segment);
    const words: string[] = [];
    let previousWasPaired = false;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const next = segments[index + 1];
      // A demonstrative starts the next noun phrase. Pairing it with the
      // preceding verb would strand its measure word on the following line.
      const startsPhrase = next && /^[这那哪]$/u.test(next) && index + 2 < segments.length;
      if (segment.length === 1 && next?.length === 1 && !startsPhrase && isHan(segment) && isHan(next)) {
        // ICU often leaves a noun suffix immediately before a particle (图书|馆|的).
        // Prefer breaking before that compound. A narrow line may still split it.
        const previous = words.at(-1);
        if (previous?.length === 2 && !isCjkParticle(segment) && /^[的吗呢吧啊呀]$/u.test(next)) {
          words[words.length - 1] += segment + next;
          previousWasPaired = false;
        } else {
          words.push(segment + next);
          previousWasPaired = true;
        }
        index++;
      } else if (segment.length === 1 && isCjkParticle(segment) && next && next.length > 1) {
        words.push(segment + next);
        previousWasPaired = false;
        index++;
      } else if (segment.length === 1 && words.length && words[words.length - 1].length > 1 && !previousWasPaired) {
        words[words.length - 1] += segment;
        previousWasPaired = false;
      } else {
        words.push(segment);
        previousWasPaired = false;
      }
    }
    return words;
  } catch {
    return Array.from(text);
  }
}

function isHan(value: string): boolean {
  return /^\p{Script=Han}+$/u.test(value);
}

function isCjkParticle(value: string): boolean {
  return /^[的地得了着过之而也吗呢吧啊呀哦哇]$/u.test(value);
}
