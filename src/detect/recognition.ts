import type { Rect } from "../shared/contracts.js";
import { isCreditLine } from "../render/quality.js";

export interface RecognizedRegion { rect: Rect; sourceText: string; confidence: number; }

const asian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function legible({ sourceText, confidence }: RecognizedRegion) {
  const letters = sourceText.replace(/[^\p{L}]/gu, "");
  if (!letters || /[�\u0000-\u001f]/u.test(sourceText) || isCreditLine({ sourceText })) return false;
  // An emphatic ending is common on short dialogue and sound effects.
  const body = sourceText.replace(/\s/g, "").replace(/[?!？！…。]+$/u, "");
  if (letters.length < body.length * 0.52) return false;
  if (/^(?:z{3,}|[嘭砰啪咚哗轰啊哦哎嗯喂哇えあおわはうっ헉악앗])$/iu.test(body)) return confidence >= 90;
  if (/^(.)\1{2,}$/iu.test(letters)) return false;
  if (asian.test(letters)) return letters.length >= 2 && confidence >= (letters.length > 3 ? 72 : 85);
  if (!/[aeiouy]/i.test(letters) && !/^(?:psst|brr|shh|hmm|grr|tsk|zzz|mph|ugh|tch)\w*$/i.test(letters)) return false;
  if (letters.length < 3) return /^(?:go|hi|no|ok|oh|ah|ow|up|ha|it|do|me|we|he|so|my|yo|eh)$/i.test(letters) && confidence >= 86;
  return confidence >= (letters.length < 5 ? 84 : 72);
}

function join(a: RecognizedRegion, b: RecognizedRegion, separator: string) {
  const p = a.rect, q = b.rect;
  const x = Math.min(p.x, q.x), y = Math.min(p.y, q.y);
  a.rect = { x, y, w: Math.max(p.x + p.w, q.x + q.w) - x, h: Math.max(p.y + p.h, q.y + q.h) - y };
  a.confidence = (a.confidence * a.sourceText.length + b.confidence * b.sourceText.length) / (a.sourceText.length + b.sourceText.length);
  a.sourceText += separator + b.sourceText;
}

/** Level 5 TSV rows are words. Break long gaps even on a shared baseline,
 * then join only closely spaced lines with an overlapping center column. */
export function readRegions(tsv: string, width: number, height: number, vertical = false): RecognizedRegion[] {
  const rows: RecognizedRegion[] = [];
  let previous = "";
  for (const row of tsv.split(/\r?\n/)) {
    const cols = row.split("\t");
    if (cols[0] !== "5" || !cols[11]?.trim()) continue;
    const [x, y, w, h, confidence] = cols.slice(6, 11).map(Number);
    if (![x,y,w,h].every(Number.isInteger) || !(confidence >= 40 && confidence <= 100) ||
        x < 0 || y < 0 || w < 2 || h < 4 || x + w > width || y + h > height) continue;
    const word = { rect: { x, y, w, h }, sourceText: cols[11].trim(), confidence };
    const key = cols.slice(1, 5).join(":");
    const last = rows.at(-1);
    // A high-contrast byline can be split into two OCR blocks. Reconstruct
    // the byline before filtering low-confidence surnames from the page.
    const byline = !vertical && last && /^by\s+\p{L}+$/iu.test(last.sourceText) &&
      Math.abs(last.rect.y - y) <= h * 0.2 && Math.abs(last.rect.h - h) <= h * 0.25 &&
      Math.abs(x - last.rect.x - last.rect.w) <= h * 0.6 &&
      isCreditLine({ sourceText: `${last.sourceText} ${word.sourceText}` });
    if (last && (key === previous || byline) && (vertical
      ? y - last.rect.y - last.rect.h < Math.max(w, last.rect.w) * 1.6
      : x - last.rect.x - last.rect.w < Math.max(h, last.rect.h) * 1.6)) {
      join(last, word, asian.test(word.sourceText) ? "" : " ");
    } else rows.push(word);
    previous = key;
  }
  const groups: { region: RecognizedRegion; last: Rect }[] = [];
  for (const line of rows.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)) {
    const r = line.rect;
    const group = !vertical && groups.find(({ last: p }) => {
      const gap = r.y - p.y - p.h, size = Math.max(p.h, r.h);
      const overlap = Math.min(r.x + r.w, p.x + p.w) - Math.max(r.x, p.x);
      return gap >= -0.2 * size && gap < 0.78 * size && Math.min(p.h, r.h) >= size * 0.5 &&
        overlap >= 0.65 * Math.min(p.w, r.w) && Math.abs(r.x + r.w / 2 - p.x - p.w / 2) < Math.max(r.w, p.w) * 0.4;
    });
    if (group) {
      join(group.region, line, asian.test(line.sourceText) ? "" : " ");
      group.last = r;
    } else groups.push({ region: line, last: r });
  }
  return groups.map(g => g.region).filter(legible).slice(0, 128);
}
