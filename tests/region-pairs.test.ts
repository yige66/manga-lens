import { expect, it } from "vitest";
import { pairRegions } from "../src/providers/region-pairs.js";
import { makeRequest } from "./helpers/provider.js";

const page = { width: 500, height: 300, data: new Uint8ClampedArray(600000).fill(255) } as ImageData;
const region = (x: number, y: number, sourceText: string) =>
  ({ rect: { x, y, w: 75, h: 20 }, confidence: 96, sourceText });
const vision = (x: number, y: number, sourceText: string, id: number) =>
  ({ ...makeRequest().blocks[0], ...region(x, y, sourceText), source: "vision" as const, id });

it("anchors swapped model boxes to the original dialogue and keeps a missed sound effect", () => {
  const local = [region(10, 15, "PLEASE WAIT!"), region(130, 15, "GO AHEAD!"), region(5, 230, "SQUEAK")];
  const blocks = pairRegions(page, local, [vision(130, 15, "Please wait!", 3), vision(10, 15, "Go ahead!", 4)], [], 5);
  expect(blocks.map(b => [b.id, b.rect.x])).toEqual([[3, 10], [4, 130], [5, 5]]);
});

it("absorbs multiple OCR lines within the same complete reply without absorbing adjacent text", () => {
  const local = [region(10, 15, "PLEASE"), region(10, 45, "WAIT!"), region(10, 80, "WAIT!")];
  const block = vision(10, 15, "Please wait!", 8);
  block.rect.h = 51;
  expect(pairRegions(page, local, [block], [], 9).map(b => b.id)).toEqual([8, 9]);
});

it("leaves a distinct reply inside an oversized box for repair and protects its pixels", () => {
  const local = [region(10, 20, "WAIT!"), region(130, 20, "RUN!")];
  const wide = vision(10, 20, "WAIT, PLEASE!", 5);
  wide.rect.w = 195;
  expect(pairRegions(page, local, [wide], [], 6).map(b => [b.id, b.sourceText, b.rect]))
    .toEqual([[5, "WAIT, PLEASE!", local[0].rect], [6, "RUN!", local[1].rect]]);
});

it("keeps ordinary imperatives and prepositions that can also introduce credits", () => {
  const items = ["COVER ME!", "BY THE WAY", "Translation: A"];
  expect(pairRegions(page, [], items.map((s,i) => vision(5, 50 * i, s, i)), [], 3)
    .map(b => b.sourceText)).toEqual(items.slice(0,2));
});

it("recovers displaced captions even when OCR slightly misreads a word or its confidence rounds up", () => {
  const local = [{ ...region(12, 110, "CAN I WEAR SNEAKERS?"), confidence: 87.6 },
    region(122, 210, "EVERYONE 15 GOING TO BE THERE.")];
  const blocks = pairRegions(page, local, [
    vision(18, 71, "CAN I WEAR SNEAKERS?", 2),
    vision(120, 167, "Everyone IS going to be there.", 3)
  ], [], 4);
  expect(blocks.map(b => b.rect)).toEqual(local.map(a => a.rect));
});

it("anchors a displaced chapter number in the gutter, never on an ambiguous pair of rows", () => {
  const source = { ...page, data: page.data.slice() } as ImageData;
  const input = vision(300, 100, "CHAPTER 21", 12);
  const row = (top: number) => {
    for (let x = 302; x < 374; x++) for (let y = top; y < top + 15; y++) {
      if (x % 8 < 3 || y === top) source.data.fill(0, (y * page.width + x) * 4, (y * page.width + x) * 4 + 3);
    }
  };
  row(145);
  expect(pairRegions(source, [], [input], [], 13)[0].rect.y).toBeGreaterThanOrEqual(142);
  const displaced = vision(300, 145, "LOOK AT THAT!", 13);
  const anchor = region(300, 196, displaced.sourceText);
  expect(pairRegions(source, [anchor], [input, displaced], [], 14)[0].rect.y).toBeGreaterThanOrEqual(142);
  expect(pairRegions(source, [], [input, displaced], [], 14)[0].rect).toEqual(input.rect);
  row(56);
  expect(pairRegions(source, [], [input], [], 13)[0].rect).toEqual(input.rect);
});
