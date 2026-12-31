import { describe, expect, it } from "vitest";
import { parseGlossaryText, serializeGlossary } from "../src/options/glossary.js";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";
import { validateProviderRequest } from "../src/shared/validation.js";
import { makeRequest } from "./helpers/provider.js";

describe("glossary settings", () => {
  it("keeps Fool Night defaults when duplicate names use different casing", () => {
    const defaults = DEFAULT_SETTINGS.glossary;
    expect(defaults).toEqual(expect.arrayContaining([
      { from: "Hourai", to: "蓬莱" },
      { from: "Madoka", to: "小圆" },
      { from: "Kasumi Yasuda", to: "安田佳澄" }
    ]));
    expect(parseGlossaryText(serializeGlossary(defaults) + "\nHOURAI=X\nmadoka=Y\nKASUMI YASUDA=Z")).toEqual(defaults);
  });

  it("includes the March Comes in Like a Lion names and rank by default", () => {
    expect(DEFAULT_SETTINGS.glossary).toEqual(expect.arrayContaining([
      { from: "Nikaidou", to: "二海堂" },
      { from: "Nikai-dou", to: "二海堂" },
      { from: "Nikaidou Harunobu", to: "二海堂晴信" },
      { from: "Umino Chica", to: "羽海野千花" },
      { from: "Senzaki", to: "先崎学" },
      { from: "Kawamoto", to: "川本" },
      { from: "9-dan", to: "九段" }
    ]));
  });

  it("round-trips the entire default glossary without losing aliases", () => {
    expect(parseGlossaryText(serializeGlossary(DEFAULT_SETTINGS.glossary))).toEqual(DEFAULT_SETTINGS.glossary);
  });

  it("keeps the first mapping when a source is added again with different casing", () => {
    const text = serializeGlossary(DEFAULT_SETTINGS.glossary);
    expect(parseGlossaryText(text + "\nNIKAIDOU=二阶堂\nkawamoto=川本")).toEqual(DEFAULT_SETTINGS.glossary);
  });

  it("round-trips glossary mappings through the options text format", () => {
    const glossary = [
      { from: "Kawamoto", to: "川本" },
      { from: "now then", to: "那么" }
    ];

    expect(parseGlossaryText(serializeGlossary(glossary))).toEqual(glossary);
  });

  it("ignores blank and invalid lines while parsing", () => {
    expect(parseGlossaryText("\nKawamoto=川本\nmissing separator\n=missing from\nmissing to=\n  \nnow then=那么\n")).toEqual([
      { from: "Kawamoto", to: "川本" },
      { from: "now then", to: "那么" }
    ]);
  });

  it("accepts a provider request carrying glossary mappings", () => {
    const request = { ...makeRequest("openai"), glossary: [{ from: "Chapter", to: "话" }] };

    expect(validateProviderRequest(request)).toBe(true);
    expect(request.glossary).toEqual([{ from: "Chapter", to: "话" }]);
  });
});
