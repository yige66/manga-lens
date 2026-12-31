import type { EntryStyle, TextBlock, TranslationEntry } from "../shared/contracts.js";
import { constrainEntryStyle } from "./analyze.js";

/**
 * Choose the default face and stroke for the image before canvas measurements.
 * Inferred styles describe the source lettering, so only a strict majority of
 * explicit requests for the same packaged face and weight can change the default.
 * The result belongs to this render pass and never mutates cached provider data.
 */
export function pageLettering(entries: readonly TranslationEntry[]) {
  const votes = new Map<string, number>();
  let fontFamily: EntryStyle["fontFamily"] = "sans";
  let weight: EntryStyle["weight"] = 500;
  let inferred = true;
  for (const { style } of entries) {
    if (style.inferred || (style.fontFamily !== "sans" && style.fontFamily !== "serif")) continue;
    const key = style.fontFamily + style.weight;
    const count = (votes.get(key) ?? 0) + 1;
    votes.set(key, count);
    if (count > entries.length / 2) {
      fontFamily = style.fontFamily;
      weight = style.weight;
      inferred = false;
      break;
    }
  }
  // A neutral keyline keeps the same width and color on normal and inverted paper.
  const template: EntryStyle = {
    fontFamily, weight, inferred, fontSize: 18, align: "center", lineHeight: 1.18,
    outline: 1, outlineColor: "rgba(128,128,128,0.24)", slant: 0, shadow: 0,
    color: "#111111", fill: "#ffffff", orientation: "h", lineCount: 1
  };
  return (block: TextBlock, entry: TranslationEntry): EntryStyle => {
    const vertical = block.orientation === "v" ||
      (block.orientation === "unknown" && block.rect.h > block.rect.w * 2);
    const orientation = entry.style.inferred ? (vertical ? "v" : "h") : entry.style.orientation;
    const style = { ...template, orientation, lineCount: Math.max(1, entry.lines?.length ?? 1) };
    const local = entry.style;
    // Keep the page baseline for inconsistent suggestions; only a bounded
    // ink treatment may override it. Never install arbitrary CSS paint values.
    const hex = /^#[0-9a-f]{6}$/i;
    if (local.outline <= 3 && (local.shadow ?? 0) <= 3) {
      if (local.outline > 0 && local.outlineColor && hex.test(local.outlineColor)) {
        style.outline = local.outline;
        style.outlineColor = local.outlineColor;
      }
      if (local.shadow && local.shadow > 0 && local.shadowColor && hex.test(local.shadowColor)) {
        style.shadow = local.shadow;
        style.shadowColor = local.shadowColor;
      }
      if (local.slant && Math.abs(local.slant) <= 25) style.slant = local.slant;
      if (style.slant || style.shadow || style.outline > 1 || (local.inferred && local.weight >= 600)) style.weight = local.weight;
    }
    return style;
  };
}

/** Only the ink polarity follows the sampled paper. Keep the page stroke intact. */
export function setLetteringContrast(style: EntryStyle, fill: [number, number, number]): void {
  style.fill = "#" + fill.map(value => value.toString(16).padStart(2, "0")).join("");
  style.color = "#111111";
  constrainEntryStyle(style);
}
