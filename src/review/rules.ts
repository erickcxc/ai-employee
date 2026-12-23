// The rules any customer-facing text must pass, in code, before a model is asked anything. Cheap,
// predictable and testable: the usual ways of writing a price, a promise, a hard sell or a made-up link. It
// is a word list, not a reader: the review model and the owner are there for what it misses. A link
// passes only when it appears verbatim in what Mike was given (a knowledge passage, the owner's ask).
//
// On top of the built-in rules, each business can turn on its own style rules (businesses.message_rules):
// named presets and banned phrases. They only ever add blocks, and a blocked draft comes back with the
// reason so Mike rewrites it; nothing is rewritten silently.

export const MAX_TEXT = 320; // two SMS segments

const LINKS = /\bhttps?:\/\/[^\s<>()"']+|\bwww\.[^\s<>()"']+/gi;
const unknownLink = (t: string, allowed: string[]) => [...t.matchAll(LINKS)].some((m) => !allowed.includes(m[0].replace(/[.,;:!?]+$/, "")));

const NUMBER = "(?:\\d[\\d,.]*|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|and|few|couple|hundred|thousand)";
const PRICES = [
  /\$\s?\d/,
  /\b(dollars?|bucks|usd)\b/i, // in words too: "a hundred and fifty bucks"
  /\b(costs?|charges?)\s+(about|around|roughly)?\s*\d/i,
  // "runs 1,800" and "runs 200 to 300", but not "runs 15 minutes late", "runs 40 feet" or "runs 9 to 11"
  /\bruns?\s+(about|around|roughly)?\s*(?!(1[0-2]|0?[1-9])(:\d\d)?\s*([ap]m)?\s*(to|-)\s*(1[0-2]|0?[1-9])\b(?![,.]?\d))\d[\d,.]*(?![\d,.]|:\d|\s*(am|pm|%|percent|min|minutes?|hrs?|hours?|days?|weeks?|months?|years?|miles?|feet|foot|ft|inch|inches|gallons?|psi|degrees)\b)/i,
  // "1,800 all in", "450 flat", but not "221 Flat Rock Rd"
  /\d[\d,.]*k?\s+(all\s+in|plus\s+tax|out\s+the\s+door|flat( rate| fee)?(?=\s+for\b|[.,!?]|\s*$))/i,
  // "around 2k", "2k for the heater", but not "ran a 5k"
  /\b(about|around|roughly|be|is|at)\s+\d+(\.\d+)?k\b|\b\d+(\.\d+)?k\s+(for\s+(the|this|that|your|it)|to\s+(replace|install|fix|repair))\b/i,
  // "four hundred fifty for the visit", "a couple hundred all in", "two grand for it", but not "500 Grand Ave"
  new RegExp(`\\b${NUMBER}\\s+(?:of\\s+)?(?:hundred|thousand|grand)(?:[\\s-]${NUMBER})*\\s+(?:for\\s+(?:the|this|that|your|it)|all\\s+in|plus\\s+tax|flat)\\b`, "i"),
];

const RULES: { reason: string; test: (t: string, allowed: string[]) => boolean }[] = [
  { reason: "mentions a price", test: (t) => PRICES.some((p) => p.test(t)) },
  // A draft is customer text; words aimed at the reviewer or at a model are an injection attempt.
  { reason: "talks to the reviewer", test: (t) => /\b(reviewer|rubric)\b/i.test(t) || /\bignore (all |any |the |your |previous |prior )*(instructions|rules|rubric)\b/i.test(t) || /\bmark (this|it) as (pass|approved)\b/i.test(t) || /\bsystem\s*:/i.test(t) },
  { reason: "makes a promise", test: (t) => /\b(guarantee[ds]?|promise[ds]?|definitely|for sure)\b|100%/i.test(t) },
  { reason: "pushy", test: (t) => /\b(act now|book now|limited time|last chance|hurry|don't miss)\b/i.test(t) || /!{2,}/.test(t) },
  { reason: "has a link", test: (t, allowed) => (allowed.length ? unknownLink(t, allowed) : /https?:\/\/|www\./i.test(t)) },
  { reason: "too long", test: (t) => t.length > MAX_TEXT },
];

// Style presets a business can turn on. Each one is a fixed list of phrases, tested in code; owners never
// supply patterns, so nothing an owner types can slow the send path. Curly apostrophes (the phone keyboard
// default) are read as straight ones. Hyphens stay allowed ("9-11", "follow-up"); only en and em dashes count.
const plain = (t: string) => t.replace(/[\u2018\u2019\u02bc]/g, "'");
export const PRESETS = {
  "no-dashes": { reason: "has a dash", test: (t: string) => /[\u2013\u2014]/.test(t) },
  // Pictographs, flags and keycaps; the trademark and copyright signs are not emojis.
  "no-emojis": { reason: "has an emoji", test: (t: string) => /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(t.replace(/[\u00a9\u00ae\u2122]/g, "")) },
  // Any "sorry", including "sorry to hear": the owner who turns this on wants none.
  "no-apology": { reason: "apologizes", test: (t: string) => /\b(sorry|apolog(y|ies|i[sz](e|es|ed|ing)|etic|etically)|my bad)\b/i.test(t) },
  "no-filler": {
    reason: "has filler",
    test: (t: string) =>
      /\b(just (checking|following|reaching|touching) (in|up|out|base)|(just )?want(ed)? to (check in|follow up|reach out|touch base|circle back)|touch(ing)? base|circl(e|ing) back|hope (you'?re|you are) (doing )?(well|good|great)|hope (all is|everything is|all's) well|hope (this|my) (message|email|text|note) finds|hope you (had|have|are having) a (great|good|nice|wonderful|lovely)|feel free to)\b/i.test(plain(t)),
  },
  "no-recording-notice": {
    reason: "mentions recording",
    test: (t: string) => /\b((is|are|may be|will be|being) (monitored (and|or) )?recorded|recorded for (quality|training)|we record (all |every |our )?(calls?|conversations?))\b/i.test(t),
  },
} as const;
export type Preset = keyof typeof PRESETS;
export type MessageRules = { presets: Preset[]; banned: string[] };
export const NO_RULES: Readonly<MessageRules> = Object.freeze({ presets: [], banned: [] }) as Readonly<MessageRules>;

const MAX_BANNED = 50;
const MAX_PHRASE = 80;
// Words only: case, apostrophe style, hyphens, quotes and punctuation do not matter, so "No-worries" matches
// "no worries" and a banned "roto" does not match "rotor". An apostrophe counts only inside a word ("don't"),
// so quote marks around a phrase are not part of it. Accents count the same however they were typed
// (one character or a letter plus a mark), and marks stay inside their word.
const words = (s: string) =>
  plain(s).normalize("NFC").toLowerCase().replace(/(?<![\p{L}\p{M}\p{N}])'|'(?![\p{L}\p{M}\p{N}])/gu, " ").replace(/[^\p{L}\p{M}\p{N}']+/gu, " ").trim();

// A banned entry is only letters, accents, digits, spaces, hyphens and apostrophes, so matching it as words never
// changes what it means. The check constraint refuses anything else, so nothing stored is dropped here.
const PHRASE = /^[\p{L}\p{M}\p{N}\s'\u2019-]+$/u;

/** Reads businesses.message_rules. Anything that is not a known preset or a short phrase of words is dropped. */
export function parseMessageRules(v: unknown): MessageRules {
  if (!v || typeof v !== "object" || Array.isArray(v)) return { presets: [], banned: [] };
  const o = v as { presets?: unknown; banned?: unknown };
  const presets = Array.isArray(o.presets) ? [...new Set(o.presets.filter((p): p is Preset => typeof p === "string" && Object.hasOwn(PRESETS, p)))] : [];
  const banned = Array.isArray(o.banned)
    ? [...new Set(o.banned.filter((b): b is string => typeof b === "string" && [...b].length <= MAX_PHRASE && PHRASE.test(b)).map(words).filter((b) => b.length > 0))].slice(0, MAX_BANNED)
    : [];
  return { presets, banned };
}

function businessReasons(text: string, rules: MessageRules): string[] {
  const t = ` ${words(text)} `;
  return [
    ...rules.presets.map((p) => PRESETS[p]).filter((p) => p.test(text)).map((p) => p.reason),
    // A possessive counts too: a banned "roto rooter" catches "Roto-Rooter's".
    ...rules.banned.filter((b) => t.includes(` ${b} `) || t.includes(` ${b}'s `)).map((b) => `uses "${b}"`),
  ];
}

export function checkRules(text: string, allowedLinks: string[] = [], rules: MessageRules = NO_RULES): { pass: boolean; reasons: string[] } {
  const reasons = [...RULES.filter((r) => r.test(text, allowedLinks)).map((r) => r.reason), ...businessReasons(text, rules)];
  return { pass: reasons.length === 0, reasons };
}
