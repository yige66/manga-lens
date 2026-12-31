import type { GlossaryEntry } from "../shared/contracts.js";

interface GlossaryIssue { line: number; start: number; end: number; duplicateOf?: number; }

/** Preview and save share first-match semantics. Offsets use UTF-16, like a textarea selection. */
export function inspectGlossary(value: string) {
  const seen = new Map<string, number>();
  const entries: GlossaryEntry[] = [];
  let skipped = 0;
  let firstIssue: GlossaryIssue | undefined;
  let offset = 0;
  for (const [index, line] of value.split("\n").entries()) {
    const start = offset;
    offset += line.length + 1;
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const from = separator < 0 ? "" : line.slice(0, separator).trim();
    const to = line.slice(separator + 1).trim();
    const key = from.toLowerCase();
    const duplicateOf = seen.get(key);
    if (!from || !to || duplicateOf) {
      firstIssue ??= { line: index + 1, start, end: start + line.replace(/\r$/, "").length, duplicateOf: to ? duplicateOf : undefined };
      skipped++;
      continue;
    }
    seen.set(key, index + 1);
    entries.push({ from, to });
  }
  return { entries, firstIssue, skipped };
}

export function parseGlossaryText(value: string): GlossaryEntry[] {
  return inspectGlossary(value).entries;
}

export function serializeGlossary(entries: readonly GlossaryEntry[]): string {
  return entries.map(({ from, to }) => `${from}=${to}`).join("\n");
}
