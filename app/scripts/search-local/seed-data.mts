/*
 * The data of one harness run: realistic records for every contributing owner, and the worst case of the
 * performance rulings (P-3, G-BOUND): one Product with 1,000 Variants and 4,000 codes (per Variant a current and a
 * historical SKU, a current and a historical GTIN) and long multi-locale texts at the owners' own length bounds.
 * Every searchable title carries the run token, so one run's records never collide with an earlier run's in the same
 * Tenant and every check can ask for exactly its own records.
 */

/** The worst case of rulings-perf.md: 1,000 members and 4,000 codes on one Product. */
export const WORST_CASE_MEMBERS = 1000;
export const WORST_CASE_CODES_PER_MEMBER = 4;

/** Canonical Catalog locale tags of the run; Czech carries diacritics and morphology, the others length. */
export const SEED_LOCALES = ['cs-CZ', 'en-GB', 'de-DE'] as const;
export type SeedLocale = (typeof SEED_LOCALES)[number];

const WORDS = {
  'cs-CZ': [
    'žlutý',
    'kůň',
    'příliš',
    'úžasný',
    'čerstvý',
    'ořechový',
    'dřevěný',
    'šroubovák',
    'řetízek',
    'vyměnitelný',
    'nerezový',
    'ochranný',
  ],
  'de-DE': [
    'Schraubendreher',
    'Edelstahl',
    'austauschbar',
    'Schutzhülle',
    'Werkstatt',
    'zuverlässig',
    'Größe',
    'Oberfläche',
  ],
  'en-GB': ['screwdriver', 'stainless', 'replaceable', 'protective', 'workshop', 'reliable', 'colour', 'finish'],
} as const satisfies Readonly<Record<SeedLocale, readonly string[]>>;

/** Deterministic text of exactly `length` characters (or fewer when the vocabulary cannot reach it exactly). */
export const longText = (locale: SeedLocale, seed: number, length: number): string => {
  const words: readonly string[] = WORDS[locale];
  // Every word with its separator is at least four characters, so this many words always reach `length`.
  const count = Math.ceil(length / 4) + 1;
  return Array.from({ length: count }, (_, index) => words[(seed + index * 7) % words.length] ?? 'x')
    .join(' ')
    .slice(0, length)
    .trimEnd();
};

/** A short lowercase run token: letters only, so every analyzer keeps it as one term. */
export const runToken = (runId: string): string =>
  `zk${runId
    .replaceAll(/[^a-f0-9]/gu, '')
    .slice(0, 10)
    .replaceAll(/\d/gu, (digit) => String.fromCodePoint(0x67 + Number(digit)))}`;

/** A GS1 GTIN-13 from a 12-digit body with its check digit. */
export const gtin13 = (body: number): string => {
  const digits = String(body).padStart(12, '0').slice(-12);
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    sum += Number(digits.charAt(index)) * (index % 2 === 0 ? 1 : 3);
  }
  return `${digits}${String((10 - (sum % 10)) % 10)}`;
};

export interface WorstCaseMemberCodes {
  readonly currentGtin: string;
  readonly currentSku: string;
  readonly historicalGtin: string;
  readonly historicalSku: string;
}

/** The four codes of member `index` of the run; distinct across members and runs of different tokens. */
export const worstCaseCodes = (token: string, index: number, runSeed: number): WorstCaseMemberCodes => ({
  currentGtin: gtin13(runSeed * 10_000 + index * 2 + 1),
  currentSku: `${token.toUpperCase()}-${String(index).padStart(4, '0')}-B`,
  historicalGtin: gtin13(runSeed * 10_000 + index * 2),
  historicalSku: `${token.toUpperCase()}-${String(index).padStart(4, '0')}-A`,
});

/** A stable numeric seed of a token, so the run's GTIN bodies stay inside 12 digits. */
export const tokenSeed = (token: string): number => {
  let seed = 7;
  for (let index = 0; index < token.length; index += 1) {
    seed = (seed * 31 + (token.codePointAt(index) ?? 0)) % 99_999_999;
  }
  return seed;
};

export interface RealisticSeed {
  readonly categories: readonly string[];
  readonly contents: readonly string[];
  readonly organizations: readonly string[];
  readonly people: readonly (readonly [first: string, last: string])[];
  readonly products: readonly string[];
  readonly projects: readonly string[];
}

/** The realistic part: a small shop's worth of records whose titles a staff member would search for. */
export const REALISTIC_SEED: RealisticSeed = {
  categories: ['Nářadí', 'Šroubováky', 'Ochranné pomůcky'],
  contents: ['Jak vybrat šroubovák', 'Reklamační řád'],
  organizations: ['Železářství Kůň s.r.o.', 'Dřevostavby Příliš a.s.'],
  people: [
    ['Žofie', 'Řeháková'],
    ['Ondřej', 'Šťastný'],
  ],
  products: ['Šroubovák nerezový', 'Ochranné brýle', 'Pracovní rukavice'],
  projects: ['Rekonstrukce dílny', 'Sklad Ostrava'],
};

/**
 * The query word of one record: letters only, unique per run and record. A rename swaps `alfa` for `omega`, which
 * shares no prefix and is far beyond any typo distance, so the old word can only still find the record if the
 * staff corpus was not updated with the owner's commit.
 */
export const recordMarker = (token: string, index: number, renamed = false): string =>
  `${renamed ? 'omega' : 'alfa'}${token}${String.fromCodePoint(0x61 + (index % 26))}${String.fromCodePoint(0x61 + Math.floor(index / 26))}`;
