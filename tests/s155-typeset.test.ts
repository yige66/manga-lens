import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fitText, fitVisionText, readableFontRange } from "../src/render/typeset.js";

const measure = (text: string, size: number) => ({ width: Array.from(text).length * size });
const box = { x: 20, y: 30, w: 120, h: 96 };

describe("S155 bubble layout", () => {
  it("resolves lettering fonts from the packaged extension and never from a reader's web server", () => {
    const css = readFileSync(new URL("../src/content/content.css", import.meta.url), "utf8");
    for (const family of ["sans", "serif"]) {
      const name = `noto-${family}-sc-chinese-simplified-400.woff2`;
      expect(css).toContain(`chrome-extension://__MSG_@@extension_id__/fonts/${name}`);
      expect(readFileSync(new URL(`../assets/fonts/${name}`, import.meta.url)).subarray(0, 4).toString()).toBe("wOF2");
    }
  });

  it("keeps short replies on one line when the whole phrase is still readable", () => {
    const result = fitVisionText("没关系。", { ...box, w: 72, h: 54 }, measure, 850);
    expect(result.lines).toEqual(["没关系。"]);
    expect(result.fontSize).toBeGreaterThanOrEqual(17);
    const narrow = fitVisionText("没关系。", { ...box, w: 43, h: 64 }, measure, 850);
    expect(narrow.fontSize).toBeGreaterThanOrEqual(17);
    expect(narrow.lines.join("")).toBe("没关系。");
  });

  it("fits and centers short replies by discounting only a measured trailing side bearing", () => {
    const bounds = { ...box, w: 59, h: 53 };
    const font = (text: string, size: number) => ({
      width: text.length * size, endSpace: /[，。]$/u.test(text) ? 0.5 * size : 0
    });
    const reply = fitVisionText("没关系。", bounds, font, 850);
    expect(reply.lines).toEqual(["没关系。"]);
    expect(reply.fontSize).toBe(16);
    expect(reply.textRect.w).toBe(56);
    expect(reply.textRect.x + reply.textRect.w / 2).toBeCloseTo(bounds.x + bounds.w / 2);
    const interior = fitText("好，走吧。", { ...bounds, w: 74 }, font, { minFontSize: 16, maxFontSize: 16 });
    expect(interior.lines).toEqual(["好，走吧。"]);
    expect(interior.glyphs[2].x - interior.glyphs[0].x).toBe(32);
  });

  it("keeps the same word boundary when there is space for a slightly larger font", () => {
    const result = fitVisionText("觉得不甘心也很正常。", { ...box, w: 99, h: 86 }, measure, 850);
    expect(result.lines.some(line => line.includes("不甘心"))).toBe(true);
    expect(result.fontSize).toBeGreaterThanOrEqual(19);
  });

  it("keeps a short exclamation on one line when a two-line break cuts through the verb", () => {
    const font = (text: string, size: number) => ({ ...measure(text, size), endSpace: /！$/u.test(text) ? size * 0.55 : 0 });
    for (const text of ["真开心啊！", "好担心啊！"]) {
      const result = fitVisionText(text, { ...box, w: 86, h: 148 }, font, 850);
      expect(result.lines).toEqual([text]);
      expect(result.fontSize).toBeGreaterThanOrEqual(18);
    }
  });

  it("keeps compound nouns before a Chinese particle together even when the segmenter splits off the suffix", () => {
    const font = (text: string, size: number) => ({ ...measure(text, size), endSpace: /？$/u.test(text) ? size * 0.55 : 0 });
    for (const noun of ["洗衣机", "运动鞋", "电影院"]) {
      const text = "有个" + noun + "吗？";
      const result = fitVisionText(text, { ...box, w: 93, h: 46 }, font, 784);
      expect(result.lines).toEqual(["有个", noun + "吗？"]);
      expect(result.fontSize).toBeGreaterThanOrEqual(19);
      expect(result.overflow).toBe(false);
    }
    const speech = fitVisionText("找到图书馆的入口", { ...box, w: 82, h: 90 }, measure, 850);
    expect(speech.lines).toContain("图书馆的");
  });

  it("keeps a demonstrative with its measure word instead of pairing it with the previous verb", () => {
    for (const [text, pair] of [["我要买这辆汽车", "这辆"], ["你要看那场比赛", "那场"],
      ["要不要和我一起被这股浊流吞没？", "这股"]]) {
      const result = fitVisionText(text, { ...box, w: text.length > 10 ? 139 : 102, h: 134 }, measure, 850);
      expect(result.lines.join("")).toBe(text);
      expect(result.lines.some(line => line.includes(pair))).toBe(true);
      expect(result.fontSize).toBeGreaterThanOrEqual(20);
    }
  });

  it("keeps a Chinese word intact when a small change of size recovers a balanced break", () => {
    const text = "觉得不甘心也很正常。";
    const result = fitVisionText(text, { ...box, w: 84, h: 61 }, measure, 850);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.some(line => line.includes("不甘心"))).toBe(true);
    expect(result.fontSize).toBeGreaterThanOrEqual(16);
    expect(result.overflow).toBe(false);
  });

  it("keeps one character followed by a comma from occupying a line by itself", () => {
    const text = "紧接着，惊人的试探来了！";
    const result = fitVisionText(text, { ...box, w: 74, h: 181 }, measure, 850);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.some(line => /^.，$/u.test(line))).toBe(false);
    expect(result.fontSize).toBeGreaterThanOrEqual(17);
  });

  it("respects an opening pause and avoids stranding a particle before a comma", () => {
    const text = "不……没事的，桐山！";
    const result = fitVisionText(text, { ...box, w: 105, h: 112 }, measure, 850);
    expect(result.lines).toEqual(["不……", "没事的，", "桐山！"]);
    expect(result.fontSize).toBeGreaterThanOrEqual(20);
  });

  it("tries a compact five-line layout before spending readability on word breaks", () => {
    const text = "而且家里人似乎都不喜欢我打听小圆的事。";
    const result = fitVisionText(text, { ...box, w: 70, h: 119 }, measure, 784);
    expect(result.lines.length).toBeLessThanOrEqual(5);
    expect(result.lines.join("")).toBe(text);
    expect(result.fontSize).toBeGreaterThanOrEqual(16);
  });

  it("keeps glossary names together in both crop and whole-page text", () => {
    const text = "滑川果然很喜欢二海堂啊……";
    const bounds = { ...box, w: 116, h: 103 };
    const terms = ["二海堂", "滑川"];
    const options = { ...readableFontRange(bounds, text, "", 850), terms, preferredLines: ["滑川果然", "很喜欢二", "海堂啊……"] };
    for (const result of [fitText(text, bounds, measure, options), fitVisionText(text, bounds, measure, 850, terms)]) {
      expect(result.overflow).toBe(false);
      expect(result.lines.join("")).toBe(text);
      expect(result.lines.some(line => line.includes("二海堂"))).toBe(true);
      expect(result.lines.at(-1)).not.toBe("啊……");
      expect(result.fontSize).toBeGreaterThanOrEqual(18);
    }
  });

  it("reserves a full line for the last name instead of splitting it in a tall bubble", () => {
    const text = "矛头直指钻研居飞车的二海堂！";
    const result = fitVisionText(text, { ...box, w: 80, h: 163 }, measure, 850, ["二海堂"]);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.at(-1)).toBe("二海堂！");
    expect(result.lines.length).toBeLessThanOrEqual(5);
    expect(result.fontSize).toBeGreaterThanOrEqual(18);
  });

  it("keeps repeated terms intact and avoids leaving a particle alone after the name", () => {
    const text = "他好像在问二海堂呢。";
    const result = fitVisionText(text, { ...box, w: 108, h: 98 }, measure, 850, ["二海堂"]);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.some(line => line.includes("二海堂"))).toBe(true);
    expect(result.lines.at(-1)).not.toBe("呢。");
    expect(result.fontSize).toBeGreaterThanOrEqual(19);
    const repeated = fitText("你好二海堂你好二海堂", box, measure, {
      terms: ["二海堂"], preferredLines: ["你好二海堂", "你好二", "海堂"]
    });
    expect(repeated.lines.join("|").match(/二海堂/g)).toHaveLength(2);
  });

  it("uses the source length to distinguish a dense speech from a short sign", () => {
    const bounds = { ...box, w: 85, h: 120 };
    const sign = readableFontRange(bounds, "欢迎光临本商店", "WELCOME TO OUR SHOP");
    const speech = readableFontRange(bounds, "欢迎光临本商店", "Thank you very much for taking the time to come and see us today.");
    expect(speech.maxFontSize).toBeGreaterThan(sign.maxFontSize);
  });

  it("keeps a long glossary term readable even when it must span lines", () => {
    const text = "这一整句话都在词表里";
    const result = fitVisionText(text, { ...box, w: 69, h: 74 }, measure, 850, [text, ""]);
    expect(result.overflow).toBe(false);
    expect(result.fontSize).toBeGreaterThanOrEqual(16);
    expect(result.lines.join("")).toBe(text);
  });
  it("avoids leaving one character with punctuation on the last line", () => {
    const result = fitVisionText("可你不是都查过了吗？", { ...box, w: 84, h: 68 }, measure);
    expect(result.lines.at(-1)).not.toBe("吗？");
  });

  it("prefers a modest reduction to a single-character line when the bubble grows", () => {
    for (const [text, w, h] of [["你尽力了。", 61, 86], ["是啊……", 72, 54]] as const) {
      const result = fitVisionText(text, { ...box, w, h }, measure, 850);
      expect(result.lines.join("")).toBe(text);
      expect(result.lines.every(line => line.length >= 2)).toBe(true);
      expect(result.fontSize).toBeGreaterThanOrEqual(17);
    }
  });
  it("scales lettering with page resolution and caps shallow boxes", () => {
    const large = readableFontRange(box, "稍等", "WAIT", 2000);
    const small = readableFontRange(box, "稍等", "WAIT", 1000);
    expect(large.minFontSize).toBeGreaterThan(small.minFontSize);
    expect(large.maxFontSize).toBeGreaterThan(small.maxFontSize);
    const shallow = fitVisionText("啊", { ...box, h: 17 }, measure);
    expect(shallow.fontSize).toBeLessThanOrEqual(17 * 0.85);
    expect(shallow.fontSize).toBeGreaterThanOrEqual(12);
  });

  it("centers vertical columns and horizontal ink with room on each side", () => {
    for (const orientation of ["v", "h"] as const) {
      const { textRect, overflow } = fitText("今天下雨", box, measure, { orientation });
      expect(overflow).toBe(false);
      expect(textRect.x + textRect.w / 2).toBeCloseTo(box.x + box.w / 2);
      expect(textRect.y + textRect.h / 2).toBeCloseTo(box.y + box.h / 2);
      expect(textRect.w).toBeLessThan(box.w);
      expect(textRect.h).toBeLessThan(box.h);
    }
  });

  it("keeps the full translation when the provider suggests partial lines", () => {
    const result = fitText("我们一起回家吧！", box, measure, { preferredLines: ["一起", "回家"] });
    expect(result.lines.join("")).toBe("我们一起回家吧！");
    expect(result.overflow).toBe(false);
  });

  it("compares natural wrapping with complete provider hints that strand a syllable or add excess lines", () => {
    for (const preferredLines of [["我们", "明天", "见。"], ["我们", "明天", "还会", "一起", "出来", "玩吗？"]]) {
      const text = preferredLines.join("");
      const result = fitText(text, { ...box, w: 240, h: 240 }, measure, { preferredLines, minFontSize: 28, maxFontSize: 28 });
      expect(result.overflow).toBe(false);
      expect(result.fontSize).toBe(28);
      expect(result.lines.join("")).toBe(text);
      expect(result.lines.length).toBeLessThanOrEqual(text.length <= 8 ? 1 : 2);
    }
  });

  it("retains an intentional balanced break when there is no reason to reflow it", () => {
    const preferredLines = ["今天下雨，", "明天放晴。"];
    const result = fitText(preferredLines.join(""), { ...box, w: 360, h: 140 }, measure, { preferredLines });
    expect(result.lines).toEqual(preferredLines);
  });

  it("balances vision lines without orphan characters or stranded punctuation", () => {
    for (const text of ["我们一起走", "今天，天气很好。", "我说：“等一下！”"]) {
      const result = fitVisionText(text, box, measure);
      expect(result.overflow).toBe(false);
      expect(result.lines.join("")).toBe(text);
      expect(result.lines.every(line => line.length > 1 && !/^[，。！？”]/u.test(line) && !/“$/u.test(line))).toBe(true);
      expect(result.lineHeight / result.fontSize).toBeGreaterThanOrEqual(1.1);
      expect(result.lineHeight / result.fontSize).toBeLessThanOrEqual(1.25);
    }
  });

  it("uses the fifth line before giving up and never substitutes an ellipsis", () => {
    const text = "今天放学以后我们一起去图书馆找几本好看的书吧";
    const result = fitVisionText(text, { ...box, w: 56, h: 64 }, measure);
    expect(result.lines.join("")).toBe(text);
    expect(result.lines.length).toBeLessThanOrEqual(5);
    expect(result.overflow).toBe(false);
    const impossible = fitVisionText(text, { ...box, w: 14, h: 12 }, measure);
    expect(impossible.overflow).toBe(true);
    expect(impossible.lines.join("")).toBe(text);
  });

  it("rescues a dense bubble above an emergency page-scale floor", () => {
    const result = fitVisionText("今天的晚饭吃什么", { ...box, w: 35, h: 20 }, measure, 1000);
    expect(result.overflow).toBe(false);
    expect(result.fontSize).toBeGreaterThanOrEqual(7);
    expect(result.lines.join("")).toBe("今天的晚饭吃什么");
  });

  it("moves a glyph with its punctuation to the next vertical column", () => {
    const result = fitText("今天下雨，回家吧", { ...box, w: 85, h: 84 }, measure, { orientation: "v", maxFontSize: 18 });
    expect(result.overflow).toBe(false);
    expect(result.glyphs.some(g => g.line === 0 && g.text === "，")).toBe(false);
  });

  it("rejects impossible font sizes before expensive per-glyph measurement", () => {
    let measurements = 0;
    fitVisionText("我们正在前往图书馆的路上，今天可以见到她吗？", { ...box, w: 110, h: 90 }, (text, size) => {
      measurements++;
      return measure(text, size);
    }, 2000);
    expect(measurements).toBeLessThan(200);
  });
});
