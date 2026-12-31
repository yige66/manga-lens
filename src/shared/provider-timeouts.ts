import type { ProviderKind } from "./contracts.js";

export const DEFAULT_HTTP_BATCH_TIMEOUT_MS = 120_000;
export const DEFAULT_BRIDGE_BATCH_TIMEOUT_MS = 60_000;
export const DEFAULT_HTTP_TRANSLATE_BUDGET_MS = 360_000;
export const DEFAULT_BRIDGE_TRANSLATE_BUDGET_MS = 210_000;
export const MIN_TRANSLATE_BUDGET_MS = 60_000;
export const MAX_TRANSLATE_BUDGET_MS = 600_000;

export function providerTranslationBudgetMs(config: { kind: ProviderKind; translateBudgetMs?: number }): number {
  const fallback = config.kind === "bridge" ? DEFAULT_BRIDGE_TRANSLATE_BUDGET_MS : DEFAULT_HTTP_TRANSLATE_BUDGET_MS;
  const configured = Number.isFinite(config.translateBudgetMs) ? config.translateBudgetMs as number : fallback;
  return Math.max(MIN_TRANSLATE_BUDGET_MS, Math.min(MAX_TRANSLATE_BUDGET_MS, Math.floor(configured)));
}

export function providerBatchTimeoutMs(
  config: { kind: ProviderKind; timeoutMs: number; batchTimeoutMs?: number },
  translationBudgetMs: number
): number {
  const fallback = config.kind === "bridge" ? DEFAULT_BRIDGE_BATCH_TIMEOUT_MS : DEFAULT_HTTP_BATCH_TIMEOUT_MS;
  const configured = Number.isFinite(config.batchTimeoutMs) && (config.batchTimeoutMs ?? 0) > 0 ? config.batchTimeoutMs as number : fallback;
  const providerTimeout = Number.isFinite(config.timeoutMs) ? config.timeoutMs : fallback;
  const budget = Number.isFinite(translationBudgetMs) ? translationBudgetMs : fallback;
  return Math.max(1, Math.min(configured, Math.max(1, providerTimeout), Math.max(1, budget)));
}
