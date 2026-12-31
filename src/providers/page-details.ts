import type { Rect } from "../shared/contracts.js";
import { isCreditLine } from "../render/quality.js";

type Size = { width: number; height: number };
interface Line { kind: string; en: string; zh: string; box: number[] }
interface Target { rect: Rect; replace?: Line }

function valid(line: Line): boolean {
  const b = line?.box;
  return typeof line?.kind === "string" && typeof line.en === "string" && line.en.length <= 512 &&
    typeof line.zh === "string" && line.zh.length <= 512 &&
    Array.isArray(b) && b.length === 4 && b.every(n => Number.isFinite(n) && n >= 0) &&
    b[2] > 0 && b[3] > 0 && b[0] + b[2] <= 1000 && b[1] + b[3] <= 1000;
}

const isHeading = (line: Line) => /^(caption|sign)$/.test(line.kind) &&
  line.box[1] < 240 && line.box[2] >= 220 && line.box[3] >= 25 &&
  !isCreditLine({ sourceText: line.en }) && !/^(chapter|vol\.?|part)\s+\d/i.test(line.en);

/** Limit close-ups to a missing heading or an isolated vertical effect in
 * another script. Never send all dialogue again just to review one effect. */
export function detailTargets(page: Size, lines: Line[]): Target[] {
  const input = lines.filter(valid);
  const targets: Target[] = [];
  if (input.some(l => /^chapter\s+\d/i.test(l.en)) && !input.some(isHeading)) {
    targets.push({ rect: { x: 0, y: 0, w: page.width, h: Math.ceil(page.height * 0.24) } });
  }
  if (!input.some(l => l.kind === "dialogue" && /[a-z]{3}/i.test(l.en))) return targets;
  for (const line of input) {
    const [x, y, w, h] = line.box;
    if (line.kind !== "sfx" || !/[\p{Script=Katakana}\p{Script=Hiragana}]/u.test(line.en) ||
        h * page.height < 2 * w * page.width || w > 110 || h > 250) continue;
    if (input.some(l => l !== line && l.kind === "sfx" &&
        Math.abs(l.box[0] - x) < w && Math.abs(l.box[1] - y) < h * 0.65)) continue;
    const left = Math.max(0, Math.floor((x - w * 0.7) * page.width / 1000));
    const top = Math.max(0, Math.floor((y - h * 0.28) * page.height / 1000));
    const right = Math.min(page.width, Math.ceil((x + w * 1.8) * page.width / 1000));
    const bottom = Math.min(page.height, Math.ceil((y + h * 1.18) * page.height / 1000));
    targets.push({ replace: line, rect: { x: left, y: top, w: right - left, h: bottom - top } });
    break;
  }
  return targets;
}

/** Map validated close-up coordinates back to the page. The original
 * transcription survives a failed request or an unrelated neighbouring crop. */
export function reconcileDetail(page: Size, lines: Line[], target: Target, detail: Line[]): Line[] {
  const { x, y, w, h } = target.rect;
  const mapped = detail.slice(0, 32).filter(valid).filter(l => l.zh.trim() && /\p{L}/u.test(l.en)).map(line => {
    const [a, b, c, d] = line.box;
    const left = Math.round((1000 * x + a * w) / page.width);
    const top = Math.round((1000 * y + b * h) / page.height);
    return { ...line, box: [left, top, Math.round((1000 * x + (a + c) * w) / page.width) - left,
      Math.round((1000 * y + (b + d) * h) / page.height) - top] };
  }).filter(valid);
  if (!target.replace) {
    const titles = mapped.filter(isHeading);
    return titles.length === 1 ? [...lines, titles[0]] : lines;
  }
  const [a, b, c, d] = target.replace.box;
  const effects = mapped.filter(l => l.kind === "sfx" && Math.abs(l.box[0] - a) < c &&
    l.box[1] + l.box[3] > b - d * 0.2 && l.box[1] < b + d);
  const vertical = effects.filter(l => l.box[3] >= d * 0.4 && l.box[2] * page.width < l.box[3] * page.height);
  if (vertical.length !== 1) return lines;
  const main = vertical[0];
  const small = effects.filter(l => l !== main && l.box[1] + l.box[3] <= main.box[1] + d * 0.08 &&
    l.box[2] * page.width > l.box[3] * page.height && /[a-z]{2}/i.test(l.en));
  return [...lines.map(l => l === target.replace ? main : l), ...(small.length === 1 ? small : [])];
}
