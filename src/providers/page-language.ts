import type { GlossaryEntry, Rect } from "../shared/contracts.js";

type Pair = { sourceText: string; translatedText: string; textRect?: Rect };

// Established series spellings for saved dictionaries that list a surname
// only. Never infer the kanji of an unknown name from its pronunciation.
const fullNames = [
  { given: "Shie", surname: "Hourai", family: "蓬莱", preferred: "蓬莱志惠", variants: ["蓬莱希依"] }
];

function reviewNames<T extends Pair>(entries: T[], glossary: GlossaryEntry[], terms: Set<string>) {
  const names = new Map(glossary.map(({ from, to }) => [from.trim().toLowerCase(), to]));
  for (const { given, surname, family, preferred, variants } of fullNames) {
    const full = `${given} ${surname}`.toLowerCase();
    if (names.get(surname.toLowerCase()) !== family || names.has(given.toLowerCase()) ||
        names.has(full) || names.has(`${surname} ${given}`.toLowerCase()) ||
        variants.some(variant => terms.has(variant))) continue;
    entries = entries.map(entry => {
      const source = ` ${entry.sourceText.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
      if (!source.includes(` ${full} `)) return entry;
      terms.add(preferred);
      const translatedText = variants.reduce((text, variant) => text.replaceAll(variant, preferred), entry.translatedText);
      return translatedText === entry.translatedText ? entry : { ...entry, translatedText, lines: undefined };
    });
  }
  return entries;
}

/** A bilingual sound label and its annotation describe one action but
 * occupy two distinct regions. Do not shorten verbs in actual speech. */
function reviewSounds<T extends Pair>(entries: T[], glossary: GlossaryEntry[]) {
  const latin = /^(?:wipe|rub|scrub)(?:\.{2,}|…+)$/i;
  const kana = /^(?:ゴシ|ごし){1,2}[・.…]+$/u;
  if (glossary.some(({ from }) => /^(?:wipe|rub|scrub|ゴシ|ごし)/i.test(from))) return entries;
  const labels = entries.filter(e => latin.test(e.sourceText));
  const paired = new Set<T>();
  for (const sound of entries.filter(e => kana.test(e.sourceText))) {
    const matches = labels.filter(label => {
      const a = label.textRect, b = sound.textRect;
      if (!a || !b) return false;
      return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y && Math.abs(b.y - a.y - a.h) < a.h;
    });
    if (matches.length === 1) { paired.add(matches[0]); paired.add(sound); }
  }
  return entries.map(entry => paired.has(entry) && /^(摩擦|擦拭|揉擦)…+$/u.test(entry.translatedText)
    ? { ...entry, translatedText: "擦……", lines: undefined } : entry);
}

/** Review only after all crops are back. Never change cached responses or
 * override the reader's glossary. A board alone is not proof of a game. */
export function reviewPageLanguage<T extends Pair>(entries: T[], target: string, glossary: GlossaryEntry[] = []) {
  const terms = new Set(glossary.map(item => item.to).filter(term => term.length > 1));
  if (!/^zh\b/i.test(target)) return { entries, terms: [...terms] };
  entries = reviewSounds(reviewNames(entries, glossary, terms), glossary);
  const context = entries.map(item => item.sourceText).join("\n");
  const game = /\b(?:shogi|chess|hisha|checkmate|rook|pawn|bishop|gambit)\b/i.test(context) &&
    /\b(?:board|moves?|matches|match|opponent|pieces?|opening|defen[cs]e)\b/i.test(context);
  if (game) for (const term of ["居飞车", "振飞车", "角头步", "王车易位", "将军抽车"]) terms.add(term);
  // Honorifics belong on the same line as their name when space allows.
  for (const term of glossary) if (/^\p{Script=Han}{2,4}$/u.test(term.to)) {
    for (const suffix of ["君", "先生", "小姐", "老师"]) terms.add(term.to + suffix);
  }
  const literal = /\b(?:school|students?|entrance|university|college|grades?|finals?|qualification|pro|professional|promotion|certification|medical|classroom|study|pass(?:ed)?|failed)\b/i;
  const keep = glossary.some(({ to }) => to.includes("考试"));
  if (!game || keep || literal.test(context)) return { entries, terms: [...terms] };
  return { terms: [...terms], entries: entries.map(entry => {
    const source = entry.sourceText.replace(/([a-z])[-‐]\s*(?=[a-z])/gi, "$1");
    if (!/["“‘「](?:examination|test|exam)["”’」]/i.test(source)) return entry;
    const translatedText = entry.translatedText.replace(/(["“‘「])考试(["”’」])/gu, "$1考验$2");
    return translatedText === entry.translatedText ? entry : { ...entry, translatedText, lines: undefined };
  }) };
}
