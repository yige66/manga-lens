import type { ImageDataLike } from "../detect/detect.js";
import type { Rect } from "../shared/contracts.js";
import { unionRect } from "./groups.js";

interface Letter extends Rect { cx: number; cy: number }

/** A short sound may be placed over a nearby face. Only move it onto an
 * isolated column of similarly sized letters, never across a rule or onto
 * another transcription. Bound work even for implausibly large input boxes. */
export function locateVerticalSound(image: ImageDataLike, rect: Rect, text: string, neighbours: readonly Rect[]): Rect | undefined {
  const word = text.trim().replace(/[.!?！？…~～—-]/gu, "");
  if (!/^[A-Za-z]{3,10}$/u.test(word) || !Object.values(rect).every(Number.isFinite) ||
      rect.w < 4 || rect.h < Math.max(20, rect.w * 1.7) || image.data.length !== image.width * image.height * 4) return;
  const reach = Math.min(image.width * 0.35, rect.h * 0.8);
  const x0 = Math.max(0, Math.floor(rect.x - reach)), y0 = Math.max(0, Math.floor(rect.y - rect.h * 0.22));
  const w = Math.min(image.width, Math.ceil(rect.x + rect.w + reach)) - x0;
  const h = Math.min(image.height, Math.ceil(rect.y + rect.h * 1.22)) - y0;
  if (w < 3 || h < 3 || w * h > 400_000) return;
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < ink.length; i++) {
    const p = ((y0 + Math.floor(i / w)) * image.width + x0 + i % w) * 4;
    if (image.data[p + 3] && image.data[p] + image.data[p + 1] + image.data[p + 2] < 510) ink[i] = 1;
  }
  const letters: Letter[] = [];
  const steps = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const scale = rect.h / word.length;
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] !== 1) continue;
    let left = w, top = h, right = 0, bottom = 0;
    const pixels = [i];
    ink[i] = 2;
    for (const j of pixels) {
      const x = j % w, y = Math.floor(j / w);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const step of steps) {
        const k = j + step;
        if (ink[k] !== 1 || Math.abs(k % w - x) > 1) continue;
        ink[k] = 2;
        pixels.push(k);
      }
    }
    const width = right - left + 1, height = bottom - top + 1;
    const density = pixels.length / (width * height);
    if (!left || !top || right === w - 1 || bottom === h - 1 || height < Math.max(5, scale * 0.34) ||
        height > scale * 1.65 || width < height * 0.18 || width > height * 1.4 || density < 0.17 || density > 0.85) continue;
    const x = x0 + left, y = y0 + top;
    letters.push({ x, y, w: width, h: height, cx: x + width / 2, cy: y + height / 2 });
    if (letters.length > 120) return;
  }
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  const columns: { rect: Rect; score: number }[] = [];
  // Components were discovered top to bottom. Only the longest plausible
  // chain from each start is considered, so a suffix cannot beat a full run.
  const linked = new Set<Letter>();
  for (const start of letters) {
    if (linked.has(start)) continue;
    const chain = [start];
    for (const a of chain) {
      const next = letters.filter(b => {
        const height = (a.h + b.h) / 2;
        return Math.abs(b.h - a.h) < height * 0.45 && Math.abs(b.cx - a.cx) <= height * 0.72 &&
          b.cy - a.cy > height * 0.58 && b.cy - a.cy < height * 1.65;
      });
      if (next.length !== 1) break;
      linked.add(next[0]);
      chain.push(next[0]);
    }
    if (chain.length < 3 || Math.abs(chain.length - word.length) > 1) continue;
    const box = unionRect(chain), last = chain.at(-1)!;
    const slope = (last.cx - start.cx) / (last.cy - start.cy);
    if (box.h < rect.h * 0.45 || box.h > rect.h * 1.4 || box.h < box.w * 1.8 || Math.abs(slope) > 0.5 ||
        chain.some(a => Math.abs(a.cx - start.cx - slope * (a.cy - start.cy)) > a.h * 0.45)) continue;
    if (neighbours.some(n => n.x < box.x + box.w && n.x + n.w > box.x && n.y < box.y + box.h && n.y + n.h > box.y)) continue;
    const mx = box.x + box.w / 2, my = box.y + box.h / 2;
    if (Math.abs(my - cy) > rect.h * 0.32) continue;
    let rule = false;
    for (let x = Math.ceil(Math.min(mx, cx)); x < Math.max(mx, cx); x++) {
      let count = 0;
      for (let y = box.y; y < box.y + box.h; y++) if (ink[(y - y0) * w + x - x0]) count++;
      if (count >= box.h * 0.92) { rule = true; break; }
    }
    if (rule) continue;
    const score = Math.hypot(mx - cx, my - cy) / rect.h + Math.abs(chain.length - word.length) * 0.12;
    const pad = Math.min(2, box.x, box.y, image.width - box.x - box.w, image.height - box.y - box.h);
    columns.push({ score, rect: { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 } });
  }
  columns.sort((a, b) => a.score - b.score);
  if (columns.length > 1 && columns[1].score - columns[0].score < 0.18) return;
  return columns[0]?.rect;
}
