import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("MAIN-world debug bridge manifest", () => {
  it("declares a separate MAIN content script", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { content_scripts: Array<{ world?: string; js: string[] }> };
    const main = manifest.content_scripts.find((script) => script.world === "MAIN");
    expect(main).toBeDefined();
    expect(main?.js ?? []).toContain("main-world.js");
  });
});