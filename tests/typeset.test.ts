import { describe, expect, it } from "vitest";
import { fitText, fitVisionText, readableFontRange, validateGlyphLayout } from "../src/render/typeset.js";

const measure = (text: string, fontSize: number) => ({ width: [...text].length * fontSize, height: fontSize, ascent: fontSize * 0.8 });

describe("typesetting", () => {
  it("keeps a dash attached to a phrase between two names in a narrow column", () => {
    const text = "直指二海堂——居飞车的求道者！！";
    const result = fitVisionText(text, { x: 0, y: 0, w: 73, h: 155 }, measure, 850, ["二海堂", "居飞车"]);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.some(line => /^—+$/.test(line))).toBe(false);
    expect(result.lines.some(line => line.includes("——"))).toBe(true);
    expect(result.lines.some(line => line.includes("居飞车"))).toBe(true);
    expect(result.fontSize).toBeGreaterThanOrEqual(14);
  });

  it("uses spare height for repeated emphasis rather than shrinking a tall caption around its last quote", () => {
    const text = "紧接着……他又使出了惊人的“试探”！！";
    const result = fitVisionText(text, { x: 0, y: 0, w: 66, h: 181 }, measure, 850);
    expect(result.overflow).toBe(false);
    expect(result.fontSize).toBeGreaterThanOrEqual(15);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.slice(-2)).toEqual(["“试探”", "！！"]);
    const speech = "矛头直指一心钻研居飞车的二海堂！！";
    const dialogue = fitVisionText(speech, { x: 0, y: 0, w: 71, h: 162 }, measure, 850, ["居飞车", "二海堂"]);
    expect(dialogue.lines.some(line => line.includes("居飞车"))).toBe(true);
    expect(dialogue.lines.at(-1)).not.toBe("！！");
  });

  it("reflows a short quoted word with its closing punctuation in a narrow caption", () => {
    const text = "紧接着……他又使出了惊人的“试探”！！";
    const measureInk = (line: string, size: number) => ({ ...measure(line, size), endSpace: line.endsWith("！") ? size * 0.55 : 0 });
    const result = fitText(text, { x: 0, y: 0, w: 65, h: 181 }, measureInk, { maxFontSize: 20, minFontSize: 8 });
    expect(result.overflow).toBe(false);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.at(-1)).toContain("“试探”！！");
  });

  it("uses the largest readable size for a sign-sized box", () => {
    const box = { x: 0, y: 0, w: 75, h: 110 };
    const range = readableFontRange(box, "\u84ec\u83b1\u5bb6\u5b85\u90b8\u3002\u5979\u7684\u623f\u95f4", "THE HOURAI FAMILY MANOR. SHE'S ROOM");
    const result = fitText("\u84ec\u83b1\u5bb6\u5b85\u90b8\u3002\u5979\u7684\u623f\u95f4", box, measure, { orientation: "h", ...range, lineHeight: 1.18 });

    expect(range).toEqual({ minFontSize: 14, maxFontSize: 18 });
    expect(result.fontSize).toBe(18);
    expect(result.overflow).toBe(false);
  });

  it("keeps Chinese word pairs together when wrapping a sign", () => {
    const text = "蓬莱家宅邸，诗绘的房间";
    const result = fitText(text, { x: 0, y: 0, w: 75, h: 110 }, measure, { orientation: "h", maxFontSize: 18, minFontSize: 18, lineHeight: 1.18 });

    expect(result.lines).toEqual(["蓬莱", "家宅邸，", "诗绘", "的房间"]);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.some((line, index) => index > 0 && /^[邸绘]/u.test(line))).toBe(false);
  });

  it("fits a narrow horizontal block without stacking one character per line", () => {
    const result = fitText("第13块测试译文", { x: 0, y: 0, w: 40, h: 80 }, measure, { orientation: "h", maxFontSize: 18, minFontSize: 10, lineHeight: 1.18 });
    const hasAdjacentSingleCharacterLines = result.lines.some((line, index) => line.length === 1 && result.lines[index + 1]?.length === 1);

    expect(result.lines.length).toBeLessThanOrEqual(4);
    expect(hasAdjacentSingleCharacterLines).toBe(false);
    expect(result.overflow).toBe(false);
  });

  it("flags an impossible horizontal 14x120 block instead of drawing a singleton stack", () => {
    const result = fitText("abcdefgh", { x: 0, y: 0, w: 14, h: 120 }, measure, { orientation: "h", maxFontSize: 18, minFontSize: 10, lineHeight: 1.18 });

    expect(result.overflow).toBe(true);
    expect(result.warning).toBe("narrow-block");
  });

  it("switches a compact inferred vertical block to horizontal wrapping", () => {
    const result = fitText("第13块测试译文", { x: 0, y: 0, w: 40, h: 80 }, measure, { orientation: "v", maxFontSize: 18, minFontSize: 10, lineHeight: 1.18 });

    expect(result.lines).toEqual(["第13", "块测试", "译文"]);
    expect(result.overflow).toBe(false);
  });

  it("preserves a confirmed four-character sound effect as one upright column", () => {
    const result = fitText("呼呼——", { x: 0, y: 0, w: 32, h: 85 }, measure, { orientation: "v", keepVertical: true });
    expect(result.overflow).toBe(false);
    expect(result.glyphs.map(g => g.x)).toEqual([16, 16, 16, 16]);
  });

  it("applies the readable range to vertical text too", () => {
    const box = { x: 0, y: 0, w: 30, h: 90 };
    const range = readableFontRange(box, "\u5929\u5730\u4eba", "VERTICAL SIGN");
    const result = fitText("\u5929\u5730\u4eba", box, measure, { orientation: "v", ...range, lineHeight: 1.18 });

    expect(result.fontSize).toBeGreaterThanOrEqual(10);
    expect(result.overflow).toBe(false);
  });

  it("fits a horizontal sentence from 26px down and preserves requested lines", () => {
    const result = fitText("这是一个很长的中文句子", { x: 0, y: 0, w: 90, h: 42 }, measure, { orientation: "h", lineCount: 2, maxFontSize: 26, minFontSize: 8, lineHeight: 1.18, preserveLineCount: true });
    expect(result.fontSize).toBeGreaterThanOrEqual(8);
    expect(result.fontSize).toBeLessThanOrEqual(26);
    expect(result.lines).toHaveLength(2);
    expect(result.overflow).toBe(false);
    expect(result.lineHeight).toBeCloseTo(result.fontSize * 1.18, 5);
  });

  it("uses 6px as the minimum and compresses line height before reporting overflow", () => {
    const result = fitText("abcd", { x: 0, y: 0, w: 24, h: 5.31 }, measure, { orientation: "h", maxFontSize: 26, minFontSize: 6, lineHeight: 1.18 });
    expect(result.fontSize).toBe(6);
    expect(result.lineHeight).toBeCloseTo(6 * 1.05, 5);
    expect(result.overflow).toBe(false);
  });

  it("honors an explicit minimum font size when the box is too small", () => {
    const result = fitText("abcd", { x: 0, y: 0, w: 6, h: 5 }, measure, { orientation: "h", maxFontSize: 26, minFontSize: 10, lineHeight: 1.18 });
    expect(result.fontSize).toBeGreaterThanOrEqual(10);
    expect(result.overflow).toBe(true);
  });

  it("keeps line-start punctuation with the preceding line", () => {
    const result = fitText("ab!cd", { x: 0, y: 0, w: 12, h: 30 }, measure, { orientation: "h", maxFontSize: 6, minFontSize: 6, lineHeight: 1.18 });
    expect(result.lines.slice(1).every((line) => !/^[!?.,、）」]/u.test(line))).toBe(true);
    expect(result.lines.join("")).toBe("ab!cd");
  });

  it("honors provider lines before wrapping and reports overflow at the minimum size", () => {
    const result = fitText("甲乙丙丁", { x: 0, y: 0, w: 24, h: 12 }, measure, { orientation: "h", preferredLines: ["甲乙", "丙丁"], lineCount: 2, maxFontSize: 26, minFontSize: 8, preserveLineCount: true });
    expect(result.lines).toEqual(["甲乙", "丙丁"]);
    expect(result.overflow).toBe(true);
  });

  it("lays vertical graphemes from right to left", () => {
    const result = fitText("天地人", { x: 0, y: 0, w: 30, h: 90 }, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });
    expect(result.lines).toEqual(["天", "地", "人"]);
    expect(result.glyphs).toHaveLength(3);
    expect(result.glyphs[0].x).toBe(result.glyphs[1].x);
    expect(result.glyphs[1].x).toBe(result.glyphs[2].x);
    expect(result.glyphs[0].y).toBeLessThan(result.glyphs[1].y);
    expect(result.glyphs[1].y).toBeLessThan(result.glyphs[2].y);
    expect(result.overflow).toBe(false);
  });

  it("caps vertical columns by the box width and keeps a full font step between them", () => {
    const result = fitText("12345", { x: 0, y: 0, w: 78, h: 229 }, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });
    const spaced = fitText("12345678901234567", { x: 0, y: 0, w: 78, h: 229 }, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });
    const columns = new Map(spaced.glyphs.map((glyph) => [glyph.column, glyph.x]));
    const xs = [...columns.values()];

    expect(columns.size).toBeLessThanOrEqual(Math.floor(78 / result.fontSize));
    expect(columns.size).toBeGreaterThanOrEqual(2);
    expect(xs.slice(1).every((x, index) => Math.abs(x - xs[index]) >= spaced.fontSize)).toBe(true);
    expect(spaced.textRect.w).toBeLessThanOrEqual(79);
  });

  it("reduces vertical font size until a narrow multi-column block fits", () => {
    const result = fitText("12345678901", { x: 0, y: 0, w: 34, h: 150 }, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });

    expect(result.fontSize).toBeLessThan(26);
    expect(result.overflow).toBe(false);
    expect(result.glyphs.every((glyph) => glyph.x >= result.textRect.x && glyph.x <= result.textRect.x + result.textRect.w)).toBe(true);
  });

  it("reports overflow when even the minimum vertical font cannot fit the box", () => {
    const result = fitText("12345678901", { x: 0, y: 0, w: 8, h: 18 }, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });

    expect(result.fontSize).toBe(8);
    expect(result.overflow).toBe(true);
  });

  it("shrinks the 25-character vertical layout until glyph columns are separated", () => {
    const box = { x: 0, y: 0, w: 79, h: 226 };
    const result = fitText("1234567890123456789012345", box, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });

    expect(result.fontSize).toBeLessThanOrEqual(21);
    expect(validateGlyphLayout(result, box)).toEqual({ ok: true });
  });

  it("keeps the 27-character vertical layout valid in a 97x194 box", () => {
    const box = { x: 0, y: 0, w: 97, h: 194 };
    const result = fitText("123456789012345678901234567", box, measure, { orientation: "v", maxFontSize: 26, minFontSize: 8, lineHeight: 1.18 });

    expect(validateGlyphLayout(result, box)).toEqual({ ok: true });
    expect(result.overflow).toBe(false);
  });

  it("rejects a manually constructed overlapping vertical layout", () => {
    const box = { x: 0, y: 0, w: 20, h: 200 };
    const result = fitText("12345", box, measure, { orientation: "v", maxFontSize: 26, minFontSize: 26, lineHeight: 1.18 });
    const validation = validateGlyphLayout(result, box);

    expect(result.overflow || (validation.ok === false && validation.reason === "column-overlap")).toBe(true);
  });
});
