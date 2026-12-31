import type { ProviderRequest, TextBlock } from "../../src/shared/contracts.js";

const block: TextBlock = {
  id: 0,
  rect: { x: 4, y: 4, w: 24, h: 16 },
  normalizedBox: [125, 125, 750, 500],
  orientation: "h",
  sourceText: "",
  sourceLines: [],
  strokeMask: { bounds: { x: 4, y: 4, w: 24, h: 16 }, encoding: "none", threshold: 130, dilationPx: 0 },
  foreground: "#000000",
  background: "#ffffff",
  confidence: 0.9,
  inverted: false,
  lineCount: 1,
  manual: false
};

export function makeRequest(provider: "bridge" | "openai" = "bridge"): ProviderRequest {
  return {
    version: "1",
    requestId: "request-1",
    pageId: "page-1",
    provider,
    sourceLang: "auto",
    targetLang: "zh-CN",
    sourceIdentity: "https://example.test/p01.jpg|32x32|hash",
    generation: 0,
    detectorVersion: "s1-prep-v1",
    styleVersion: "s2-default",
    image: { dataUrl: "data:image/png;base64,AA==", width: 32, height: 32 },
    blocks: [block],
    glossary: [{ from: "Akira", to: "晶" }],
    styleHints: { preserveLineCount: true, allowedOrientations: ["h", "v"], maxFontSize: 26, minFontSize: 6 },
    attempt: 0
  };
}
