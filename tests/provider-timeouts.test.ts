import { describe, expect, it } from "vitest";
import { providerBatchTimeoutMs, providerTranslationBudgetMs } from "../src/shared/provider-timeouts.js";

describe("provider batch timeout", () => {
  it("defaults the absolute translation budget by provider kind", () => {
    expect(providerTranslationBudgetMs({ kind: "openai" })).toBe(360_000);
    expect(providerTranslationBudgetMs({ kind: "bridge" })).toBe(210_000);
  });

  it("uses a configured absolute translation budget", () => {
    expect(providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: 120_000 })).toBe(120_000);
  });

  it("clamps the absolute translation budget to the supported range", () => {
    expect(providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: 59_999 })).toBe(60_000);
    expect(providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: 600_001 })).toBe(600_000);
  });

  it("defaults HTTP providers to 120 seconds", () => {
    expect(providerBatchTimeoutMs({ kind: "openai", timeoutMs: 180_000 }, 360_000)).toBe(120_000);
  });

  it("defaults bridge providers to 60 seconds", () => {
    expect(providerBatchTimeoutMs({ kind: "bridge", timeoutMs: 180_000 }, 210_000)).toBe(60_000);
  });

  it("clamps an explicit timeout to the provider timeout", () => {
    expect(providerBatchTimeoutMs({ kind: "openai", timeoutMs: 15_000, batchTimeoutMs: 90_000 }, 60_000)).toBe(15_000);
  });

  it("clamps an explicit timeout to the absolute translation budget", () => {
    expect(providerBatchTimeoutMs({ kind: "openai", timeoutMs: 180_000, batchTimeoutMs: 150_000 }, 120_000)).toBe(120_000);
  });
});
