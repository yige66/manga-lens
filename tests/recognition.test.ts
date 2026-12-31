import { expect, it } from "vitest";
import { readRegions } from "../src/detect/recognition.js";

const word = (line: number, x: number, y: number, text: string, score = 94) =>
  `5\t1\t${line}\t1\t1\t1\t${x}\t${y}\t50\t14\t${score}\t${text}`;

it("groups adjacent lines of one bubble but not the neighboring balloon", () => {
  const page = [word(1, 604, 130, "READY?"), word(2, 600, 150, "GO!"), word(3, 695, 153, "WAIT!")];
  const result = readRegions(page.join("\n"), 780, 1100);
  expect(result.map(item => item.sourceText)).toEqual(["READY? GO!", "WAIT!"]);
  expect(result[0].rect).toEqual({ x: 600, y: 130, w: 54, h: 34 });
});

it("rejects low confidence, illegible fragments, repeated strokes and punctuation even on a noisy page", () => {
  const page = ["...", "�#%", "IIIIII", "qzxvjq", "1%", "||=", "X", "???", "Â©"].map((text, i) => word(i, 20, i * 47, text));
  expect(readRegions([...page, word(15, 110, 115, "face", 27)].join("\n"), 400, 600)).toEqual([]);
});

it.each(["SQUEAK", "GO!", "待って", "안녕", "你好", "ドン!!", "え？", "嘭！", "GO!!", "Zzz"])("accepts a single legible region: %s", text => {
  expect(readRegions(word(1, 22, 40, text), 200, 100).map(region => region.sourceText)).toEqual([text]);
});

it("does not offer translation for a watermark or a credit alone", () => {
  for (const text of ["BY KASUMI YASUDA", "www.example.org", "Translation: K"]) {
    expect(readRegions(word(1, 22, 40, text), 200, 100)).toEqual([]);
  }
});

it("recognizes a byline split by the engine across same-baseline blocks", () => {
  const byline = [word(1, 20, 40, "BY KASUMI", 93), word(2, 73, 40, "YASUDA", 64)];
  expect(readRegions(byline.join("\n"), 500, 600)).toEqual([]);
  const dialogue = [word(1, 20, 40, "BY THE"), word(2, 73, 40, "WAY!")];
  expect(readRegions(dialogue.join("\n"), 500, 600).map(r => r.sourceText).join(" ")).toBe("BY THE WAY!");
});
