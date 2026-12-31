import { expect, it } from "vitest";
import { detailTargets, reconcileDetail } from "../src/providers/page-details.js";

const page = { width: 800, height: 1200 };
const dialogue = { kind: "dialogue", en: "ARE YOU OKAY?", zh: "没事吧？", box: [40, 35, 100, 50] };
const sound = { kind: "sfx", en: "ビクビク", zh: "一颤一颤", box: [600, 320, 50, 140] };
const chapter = { kind: "caption", en: "CHAPTER 15", zh: "第15话", box: [710, 715, 120, 25] };

it("reviews an isolated vertical effect on a translated page and separates the small annotation", () => {
  const lines = [dialogue, sound];
  const [target] = detailTargets(page, lines);
  const closeup = [{ ...sound, en: "ゴシ・・・", zh: "擦……", box: [300, 370, 300, 480] },
    { kind: "sfx", en: "WIPE...", zh: "擦……", box: [320, 225, 360, 120] }];
  const result = reconcileDetail(page, lines, target, [dialogue, ...closeup]);
  expect(result.map(line => line.en)).toEqual([dialogue.en, "ゴシ・・・", "WIPE..."]);
  expect(result[1].box[1]).toBeGreaterThan(result[2].box[1]);
  expect(detailTargets(page, result)).toEqual([]);
  expect(reconcileDetail(page, lines, target, [dialogue])).toEqual(lines);
  expect(reconcileDetail(page, lines, target, [{ ...closeup[0], box: [0,0,0,15] }])).toEqual(lines);
});

it("checks a title only when absent, mapping the title but never a credit or neighbouring speech", () => {
  const lines = [chapter, dialogue];
  const [target] = detailTargets(page, lines);
  const title = { kind: "caption", en: "SUMMER NIGHTS", zh: "夏夜", box: [310, 200, 550, 220] };
  const result = reconcileDetail(page, lines, target, [title, dialogue, { ...title, en: "BY ALEX SMITH" }]);
  expect(result.map(line => line.en)).toEqual([chapter.en, dialogue.en, title.en]);
  expect(result[2].box[1]).toBeLessThan(title.box[1]);
  expect(detailTargets(page, result)).toEqual([]);
  expect(detailTargets(page, [dialogue])).toEqual([]);
});
