import { expect, it } from "vitest";
import { reviewPageLanguage } from "../src/providers/page-language.js";

const game = [
  { sourceText: "His next move on the board.", translatedText: "他在棋盘上的下一步。" },
  { sourceText: "Static Hisha!", translatedText: "居飞车！" },
  { sourceText: 'Now for the "EXAM-INATION"!', translatedText: "现在轮到“考试”了！" }
];

it("reviews a quoted metaphor against the whole game after crop repair without altering saved responses", () => {
  const result = reviewPageLanguage(game, "zh-CN", []);
  expect(result.entries[2].translatedText).toBe("现在轮到“考验”了！");
  expect(result.terms).toContain("居飞车");
  expect(game[2].translatedText).toBe("现在轮到“考试”了！");
});

it("preserves literal exams, explicit terminology, unquoted dialogue and unrelated languages", () => {
  for (const sample of ["SCHOOL", "finals", "qualification", "pro exam", "grade", "university"]) {
    const input = [...game, { sourceText: sample, translatedText: "说明" }];
    expect(reviewPageLanguage(input, "zh-CN", []).entries).toEqual(input);
  }
  expect(reviewPageLanguage(game.slice(2), "zh-CN", []).entries).toEqual(game.slice(2));
  expect(reviewPageLanguage(game, "ja", []).entries).toEqual(game);
  expect(reviewPageLanguage(game, "zh-CN", [{ from: "examination", to: "考试" }]).entries).toEqual(game);
  const literal = [...game.slice(0, 2), { sourceText: "He passed the exam!", translatedText: "他通过考试了！" }];
  expect(reviewPageLanguage(literal, "zh-CN", []).entries).toEqual(literal);
});

it("normalizes a known full-name variant only with matching source and the series glossary", () => {
  const saved = [{ from: "Hourai", to: "蓬莱" }];
  const entry = { sourceText: "SHIE HOURAI answered.", translatedText: "蓬莱希依回答了。" };
  const other = { ...entry, sourceText: "She answered." };
  const result = reviewPageLanguage([entry, other], "zh-CN", saved);
  expect(result.entries[0].translatedText).toBe("蓬莱志惠回答了。");
  expect(result.entries[1]).toEqual(other);
  expect(result.terms).toContain("蓬莱志惠");
  expect(reviewPageLanguage([entry], "zh-CN", [...saved, { from: "Shie", to: "希依" }]).entries).toEqual([entry]);
  expect(reviewPageLanguage([entry], "zh-CN", []).entries).toEqual([entry]);
  expect(reviewPageLanguage([entry], "ja", saved).entries).toEqual([entry]);
});

it("uses a sound rather than a noun for bilingual effects without changing the prose or a glossary", () => {
  const labels = [{ sourceText: "RUB...", translatedText: "擦拭……", textRect: { x: 576, y: 409, w: 45, h: 31 } },
    { sourceText: "ゴシ・・・", translatedText: "摩擦……", textRect: { x: 571, y: 436, w: 38, h: 142 } }];
  const prose = { sourceText: "It reduces friction.", translatedText: "它能减少摩擦……" };
  const sounds = reviewPageLanguage([...labels, prose], "zh-CN").entries;
  expect(sounds.map(e => e.translatedText)).toEqual(["擦……", "擦……", prose.translatedText]);
  expect(reviewPageLanguage(labels, "zh-CN", [{ from: "ゴシ", to: "摩擦" }]).entries).toEqual(labels);
  expect(reviewPageLanguage(labels.slice(1), "zh-CN").entries).toEqual(labels.slice(1));
});

it("leaves effects alone when their locations are missing or in different panels", () => {
  const sound = { sourceText: "ゴシ・・・", translatedText: "摩擦……", textRect: { x: 571, y: 436, w: 38, h: 142 } };
  for (const textRect of [undefined, { x: 22, y: 409, w: 45, h: 31 }, { x: 576, y: 15, w: 45, h: 31 }]) {
    const labels = [{ sourceText: "WIPE...", translatedText: "擦拭……", textRect }, sound];
    expect(reviewPageLanguage(labels, "zh-CN").entries).toEqual(labels);
  }
});
