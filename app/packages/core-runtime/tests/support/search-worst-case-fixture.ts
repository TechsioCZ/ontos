import { Schema } from 'effect';

import { AccessTeamIdSchema } from '../../src/access/decision/authority.ts';
import type { AccessTeamId } from '../../src/access/decision/authority.ts';
import type { ListAccessPredicate, ListRowProjection } from '../../src/access/decision/list-access.ts';
import { CurrencyCodeSchema, LegalEntityIdSchema, PrincipalIdSchema, RecordKeySchema } from '../../src/access/ids.ts';
import type { LegalEntityId, PrincipalId } from '../../src/access/ids.ts';
import { coreSearchStaffUnitKey } from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffEntryColumns,
  CoreSearchStaffUnitInput,
  CoreSearchStaffVisibility,
} from '../../src/search/foundation/contracts.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
} from '../../src/search/lexical/morphology/cs-lexicon.ts';
import {
  CoreSearchDecimalSchema,
  CoreSearchModuleIdSchema,
  CoreSearchResourceTypeSchema,
  coreSearchStableDigest,
  CoreSearchStructuredProfileSchema,
  canonicalCoreSearchDecimal,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchDecimal,
  CoreSearchFactSource,
  CoreSearchStructuredDocument,
  CoreSearchStructuredProfile,
} from '../../src/search/structured/contracts.ts';

/*
 * The shared worst-case Search fixture (G-BOUND, P-3, F-2). Every value is a pure function of its
 * indexes: no randomness, no clock, no environment. Owner facts are kept in owner terms (localized
 * texts, typed codes, a category tree, staff visibility columns, the owner's grants) so every
 * consumer (Core, Catalog, Commerce Search, OntOS Search) derives its own representation from the
 * same data.
 *
 * Bounds:
 * - Core: a document holds at most 1,000 members and 4,000 codes. Heavy Products sit exactly on
 *   both. Nothing else legal is capped: one facet holds more than 64 values, a member carries more
 *   than eight text fields, a member text is longer than 1,000 characters, a document carries more
 *   than 64 text fields, and the category closure is 128 levels deep.
 * - Owner (Catalog): a Product title holds at most 240 characters, a factual text 4,000, a member
 *   name 240, a SKU comparison key 240 code points; GTINs carry a valid check digit.
 */

export const SEARCH_WORST_CASE_LOCALES = ['cs', 'en'] as const;
export type SearchWorstCaseLocale = (typeof SEARCH_WORST_CASE_LOCALES)[number];
export type SearchWorstCaseText = Readonly<Record<SearchWorstCaseLocale, string>>;

/** Core's member and code bounds; a heavy Product sits exactly on both. */
export const SEARCH_WORST_CASE_MEMBERS = 1000;
export const SEARCH_WORST_CASE_CODES = 4000;
/** Root plus 127 descendants on one chain. */
export const SEARCH_WORST_CASE_CATEGORY_DEPTH = 128;
/** Values of the member-level compatibility facet on every hundredth heavy member. */
export const SEARCH_WORST_CASE_WIDE_FACET_VALUES = 80;
/** Catalog bounds the fixture reaches. */
export const SEARCH_WORST_CASE_OWNER_BOUNDS = {
  factualText: 4000,
  memberName: 240,
  skuCodePoints: 240,
  title: 240,
} as const;

/** A phrase that starts before and ends after character 1,000 of every long member description. */
export const SEARCH_WORST_CASE_SEGMENT_PHRASE = {
  cs: 'červená pohovka s taburetem',
  en: 'red sofa with footstool',
} as const satisfies SearchWorstCaseText;
/** Index of the first phrase character inside a long member description. */
export const SEARCH_WORST_CASE_SEGMENT_PHRASE_START = 990;
/** Appears only in the title of the last light Product (sparse late match). */
export const SEARCH_WORST_CASE_LATE_SENTINEL = 'xylofonista';
/**
 * Colour and size values that both occur on every anti-correlated heavy Product but never on one
 * member of it (colour = i mod 40 and size = i mod 25 meet only where both agree mod 5).
 */
export const SEARCH_WORST_CASE_ANTI_CORRELATED = { colour: 'colour-01', size: 'size-00' } as const;
/** Appears in staff titles that most callers may not see (non-inference probe). */
export const SEARCH_WORST_CASE_STAFF_PROBE = 'zlatokop';

const ANTI_CORRELATED = 'anti-correlated';
const ALL_NONUNIFORM = 'all-nonuniform';
const LIGHT = 'light' as const;
export const SEARCH_WORST_CASE_HEAVY_KINDS = [ANTI_CORRELATED, ALL_NONUNIFORM] as const;
type HeavyKind = (typeof SEARCH_WORST_CASE_HEAVY_KINDS)[number];
export type SearchWorstCaseProductKind = HeavyKind | typeof LIGHT;

/** G-PLAN corpus: about 5,000 entries including five Products at 1,000 Variants. */
export const SEARCH_WORST_CASE_DEFAULT_SIZE = { heavyProducts: 5, lightProducts: 4995 } as const;
export interface SearchWorstCaseSize {
  readonly heavyProducts: number;
  readonly lightProducts: number;
}

export const SEARCH_WORST_CASE_TENANT_ID = 'd2600000-0000-4000-8000-000000000001';

export interface SearchWorstCaseCode {
  readonly kind: 'gtin' | 'sku';
  readonly state: 'current' | 'historical';
  /** The member's Variant id, or its Package Definition id for a package-level GTIN. */
  readonly target: string;
  readonly targetKind: 'package' | 'variant';
  readonly value: string;
}

export interface SearchWorstCaseAxisValue {
  readonly facet: 'colour' | 'material' | 'size';
  readonly label: SearchWorstCaseText;
  readonly value: string;
}

export interface SearchWorstCaseAttribute {
  readonly role: string;
  readonly text: SearchWorstCaseText;
}

export interface SearchWorstCaseMember {
  readonly attributes: readonly SearchWorstCaseAttribute[];
  readonly axes: readonly SearchWorstCaseAxisValue[];
  readonly codes: readonly SearchWorstCaseCode[];
  /**
   * Controlled compatibility values; the label of each is the value itself in every locale. Core
   * indexes every label as one value of `SEARCH_WORST_CASE_COMPATIBILITY_ROLE`, never joined.
   */
  readonly compatibility: readonly string[];
  readonly description: SearchWorstCaseText;
  /** The Variant id. */
  readonly key: string;
  readonly name: SearchWorstCaseText;
  readonly packageId: string;
  /** Canonical decimal; absent = unknown. */
  readonly price?: string;
  readonly stock: string;
  /** Canonical decimal in centimetres. */
  readonly width: string;
}

export interface SearchWorstCaseCategory {
  readonly id: string;
  readonly label: SearchWorstCaseText;
  readonly parentId?: string;
}

export interface SearchWorstCaseBrand {
  readonly id: string;
  readonly label: SearchWorstCaseText;
}

export interface SearchWorstCaseProduct {
  /** Product-level attributes every member inherits. */
  readonly attributes: readonly SearchWorstCaseAttribute[];
  readonly brand?: SearchWorstCaseBrand;
  readonly categories: {
    /** The direct categories and every ancestor, each once, in tree order. */
    readonly closure: readonly string[];
    readonly direct: readonly string[];
  };
  readonly description: SearchWorstCaseText;
  readonly kind: SearchWorstCaseProductKind;
  readonly members: readonly SearchWorstCaseMember[];
  readonly resourceId: string;
  readonly title: SearchWorstCaseText;
}

/**
 * Staff adoption of one unit (F-3/F-4): only a unit whose complete visibility is expressible in
 * the dimensions Core Access evaluates is indexed; otherwise exact lookup only or blocked.
 */
export type SearchWorstCaseAdoption =
  | { readonly kind: 'indexed' }
  | { readonly kind: 'blocked' | 'exact-lookup-only'; readonly reason: string };

export interface SearchWorstCaseStaffEntry {
  readonly body: string;
  readonly identifiers: readonly string[];
  readonly legalEntityId: LegalEntityId;
  readonly resourceId: string;
  readonly secondary: string;
  readonly title: string;
  readonly visibility: ListRowProjection;
}

export interface SearchWorstCaseStaffUnit {
  readonly adoption: SearchWorstCaseAdoption;
  readonly entries: readonly SearchWorstCaseStaffEntry[];
  readonly key: string;
  readonly moduleId: string;
  readonly resourceType: string;
  readonly unitEpoch: string;
  readonly writerModuleKey: string;
}

export interface SearchWorstCaseStaffCaller {
  /** Authorized units with the caller's list predicate for each; any other unit is excluded. */
  readonly grants: readonly { readonly predicate: ListAccessPredicate; readonly unit: string }[];
  readonly key: string;
  readonly legalEntityIds: readonly LegalEntityId[];
  readonly principalId: PrincipalId;
  readonly teamIds: readonly AccessTeamId[];
}

export interface SearchWorstCaseCorpus {
  readonly brands: readonly SearchWorstCaseBrand[];
  readonly categories: readonly SearchWorstCaseCategory[];
  readonly products: readonly SearchWorstCaseProduct[];
  readonly staff: {
    readonly callers: readonly SearchWorstCaseStaffCaller[];
    readonly units: readonly SearchWorstCaseStaffUnit[];
  };
  readonly tenantId: string;
}

const CS: SearchWorstCaseLocale = 'cs';
const EN: SearchWorstCaseLocale = 'en';
const CURRENT = 'current';
const VARIANT = 'variant';

const CS_WORDS = [
  'pohovka',
  'křeslo',
  'stůl',
  'židle',
  'lampa',
  'koberec',
  'polštář',
  'přikrývka',
  'skříň',
  'postel',
  'komoda',
  'police',
  'zrcadlo',
  'věšák',
  'lavice',
  'červená',
  'modrá',
  'zelená',
  'žlutá',
  'černá',
  'bílá',
  'šedá',
  'hnědá',
  'dřevěná',
  'kožená',
  'sametová',
  'lněná',
  'bavlněná',
  'ocelová',
  'skleněná',
  'dubová',
  'pohodlná',
  'rozkládací',
  'úložný',
  'prostor',
  'čalounění',
  'opěrka',
  'područka',
  'nožičky',
  'snímatelný',
  'potah',
  'praní',
  'údržba',
  'záruka',
  'ložnice',
  'obývák',
  'jídelna',
  'předsíň',
] as const;
const EN_WORDS = [
  'sofa',
  'armchair',
  'table',
  'chair',
  'lamp',
  'rug',
  'cushion',
  'blanket',
  'wardrobe',
  'bed',
  'dresser',
  'shelf',
  'mirror',
  'hanger',
  'bench',
  'crimson',
  'navy',
  'olive',
  'amber',
  'ebony',
  'ivory',
  'slate',
  'walnut',
  'timber',
  'leather',
  'velvet',
  'linen',
  'cotton',
  'steel',
  'glass',
  'oak',
  'comfortable',
  'folding',
  'storage',
  'space',
  'upholstery',
  'backrest',
  'armrest',
  'legs',
  'removable',
  'cover',
  'washing',
  'care',
  'warranty',
  'bedroom',
  'living',
  'dining',
  'hallway',
] as const;
const VOCABULARY = { cs: CS_WORDS, en: EN_WORDS } as const satisfies Record<SearchWorstCaseLocale, readonly string[]>;
/** Coprime with the vocabulary size, so consecutive words cycle through the whole list. */
const WORD_STRIDE = 7;
const SEED_STRIDE = 31;

const pad = (value: number, width: number): string => String(value).padStart(width, '0');
const hex = (value: number, width: number): string => value.toString(16).padStart(width, '0');
/** Lowercase canonical UUID text; the namespace keeps resource families apart. */
const uuid = (namespace: number, index: number): string => `${hex(namespace, 8)}-0000-4000-8000-${hex(index, 12)}`;

/** Deterministic words, exactly `length` UTF-16 units, trimmed on both ends. */
const wordsOf = (locale: SearchWorstCaseLocale, seed: number, length: number): string => {
  const vocabulary = VOCABULARY[locale];
  const text = Array.from(
    { length: Math.ceil(length / 4) + 2 },
    (_, index) => vocabulary[(seed * SEED_STRIDE + index * WORD_STRIDE) % vocabulary.length],
  ).join(' ');
  const cut = text.slice(0, length);
  return cut.endsWith(' ') ? `${cut.slice(0, -1)}x` : cut;
};
/** `prefix` followed by deterministic words, exactly `length` units. */
const exactText = (prefix: string, locale: SearchWorstCaseLocale, seed: number, length: number): string =>
  `${prefix} ${wordsOf(locale, seed, length - prefix.length - 1)}`;
const localized = (build: (locale: SearchWorstCaseLocale) => string) => ({
  cs: build(CS),
  en: build(EN),
});

/** Long description with `SEARCH_WORST_CASE_SEGMENT_PHRASE` crossing character 1,000. */
const segmentedDescription = (locale: SearchWorstCaseLocale, seed: number, length: number): string => {
  const phrase = SEARCH_WORST_CASE_SEGMENT_PHRASE[locale];
  const head = wordsOf(locale, seed, SEARCH_WORST_CASE_SEGMENT_PHRASE_START - 1);
  const tail = wordsOf(locale, seed + 1, length - SEARCH_WORST_CASE_SEGMENT_PHRASE_START - phrase.length - 1);
  return `${head} ${phrase} ${tail}`;
};

const gtinCheckDigit = (body: string): number => {
  const digits = Array.from(body, Number);
  const weighted = digits.reduce(
    (sum, digit, index) => sum + digit * ((digits.length - 1 - index) % 2 === 0 ? 3 : 1),
    0,
  );
  return (10 - (weighted % 10)) % 10;
};
/** A GTIN with its GS1 check digit appended to `body`. */
export const searchWorstCaseGtin = (body: string): string => `${body}${gtinCheckDigit(body)}`;

/** The owner's grants of one fact (Catalog terms), each decided on its own. */
export interface SearchWorstCaseGrant {
  readonly display: boolean;
  /** Exact-code lookup: the owner's authority to index a code; Core's MATCH bit of a code source. */
  readonly lookup: boolean;
  /** Lexical MATCH: Core's MATCH bit of a text source; never of a code. */
  readonly match: boolean;
}
/** The owner's grants of every fact kind of the fixture; Core sources and Catalog uses both derive from them. */
export const SEARCH_WORST_CASE_GRANTS = {
  currentSku: { display: true, lookup: true, match: true },
  gtin: { display: true, lookup: true, match: false },
  historicalSku: { display: false, lookup: true, match: false },
  text: { display: true, lookup: false, match: true },
} as const satisfies Record<string, SearchWorstCaseGrant>;
/** The grants of one code: current SKU, historical SKU or GTIN (Variant and package level alike). */
export const searchWorstCaseCodeGrant = (code: Pick<SearchWorstCaseCode, 'kind' | 'state'>): SearchWorstCaseGrant => {
  if (code.kind === 'gtin') {
    return SEARCH_WORST_CASE_GRANTS.gtin;
  }
  return code.state === 'current' ? SEARCH_WORST_CASE_GRANTS.currentSku : SEARCH_WORST_CASE_GRANTS.historicalSku;
};

const PRODUCT_NAMESPACE = 0x10_00_00_00;
const VARIANT_NAMESPACE = 0x20_00_00_00;
const PACKAGE_NAMESPACE = 0x30_00_00_00;
const CATEGORY_NAMESPACE = 0x40_00_00_00;
const BRAND_NAMESPACE = 0x50_00_00_00;
const STAFF_ENTRY_NAMESPACE = 0x60_00_00_00;
const PRINCIPAL_NAMESPACE = 0x70_00_00_00;
const TEAM_NAMESPACE = 0x71_00_00_00;
const LEGAL_ENTITY_NAMESPACE = 0x72_00_00_00;

/* Category tree: one 128-deep chain, three 23-deep branches and eight shallow categories, all under one root. */
const BRANCHES = 3;
const BRANCH_DEPTH = 23;
const SHALLOW_CATEGORIES = 8;
const CHAIN_END = SEARCH_WORST_CASE_CATEGORY_DEPTH;
const SHALLOW_START = CHAIN_END + BRANCHES * BRANCH_DEPTH;
const CATEGORY_COUNT = SHALLOW_START + SHALLOW_CATEGORIES;
const categoryId = (index: number): string => uuid(CATEGORY_NAMESPACE, index);
const categoryParent = (index: number): number | undefined => {
  if (index === 0) {
    return undefined;
  }
  if (index < CHAIN_END) {
    return index - 1;
  }
  if (index < SHALLOW_START) {
    return (index - CHAIN_END) % BRANCH_DEPTH === 0 ? 0 : index - 1;
  }
  return 0;
};
const categories: readonly SearchWorstCaseCategory[] = Array.from({ length: CATEGORY_COUNT }, (_, index) => {
  const parent = categoryParent(index);
  const label = localized((locale) =>
    exactText(locale === CS ? `Kategorie ${index}` : `Category ${index}`, locale, index, 48),
  );
  return parent === undefined
    ? { id: categoryId(index), label }
    : { id: categoryId(index), label, parentId: categoryId(parent) };
});
const ancestorsOf = (index: number): readonly number[] => {
  const parent = categoryParent(index);
  return parent === undefined ? [] : [parent, ...ancestorsOf(parent)];
};
const categoriesOf = (direct: readonly number[]) => ({
  closure: [...new Set(direct.flatMap((index) => [index, ...ancestorsOf(index)]))]
    .toSorted((left, right) => left - right)
    .map(categoryId),
  direct: direct.map(categoryId),
});
const HEAVY_DIRECT_CATEGORIES = [
  CHAIN_END - 1,
  ...Array.from({ length: BRANCHES }, (_, branch) => CHAIN_END + (branch + 1) * BRANCH_DEPTH - 1),
  ...Array.from({ length: SHALLOW_CATEGORIES }, (_, shallow) => SHALLOW_START + shallow),
];

const brands: readonly SearchWorstCaseBrand[] = Array.from({ length: 3 }, (_, index) => ({
  id: uuid(BRAND_NAMESPACE, index),
  label: localized((locale) => exactText(locale === CS ? `Značka ${index}` : `Brand ${index}`, locale, index, 24)),
}));

const AXIS_WORDS = 3;
const axisValue = (
  facet: SearchWorstCaseAxisValue['facet'],
  value: number,
  labels: SearchWorstCaseText,
): SearchWorstCaseAxisValue => ({
  facet,
  label: localized((locale) => `${labels[locale]} ${value}`),
  value: `${facet}-${pad(value, 2)}`,
});
const COLOUR_LABEL = { cs: 'barva', en: 'colour' } satisfies SearchWorstCaseText;
const SIZE_LABEL = { cs: 'velikost', en: 'size' } satisfies SearchWorstCaseText;
const MATERIAL_LABEL = { cs: 'materiál', en: 'material' } satisfies SearchWorstCaseText;

/** The member role of the controlled compatibility labels: one field value per label. */
export const SEARCH_WORST_CASE_COMPATIBILITY_ROLE = 'attribute-compatibility';
const MEMBER_ROLES = {
  care: 'attribute-care',
  compatibility: SEARCH_WORST_CASE_COMPATIBILITY_ROLE,
  composition: 'attribute-composition',
  notes: 'attribute-notes',
  origin: 'attribute-origin',
  usage: 'attribute-usage',
} as const;
/** The member's free-text attributes; its compatibility values are controlled values (`compatibility`), not a text. */
const memberAttributes = (seed: number): readonly SearchWorstCaseAttribute[] => [
  { role: MEMBER_ROLES.care, text: localized((locale) => wordsOf(locale, seed + 1, 200)) },
  { role: MEMBER_ROLES.composition, text: localized((locale) => wordsOf(locale, seed + 2, 120)) },
  { role: MEMBER_ROLES.origin, text: localized((locale) => wordsOf(locale, seed + 3, 80)) },
  { role: MEMBER_ROLES.usage, text: localized((locale) => wordsOf(locale, seed + 4, 300)) },
  { role: MEMBER_ROLES.notes, text: localized((locale) => wordsOf(locale, seed + 5, 1000)) },
];

const compatibilityValue = (value: number): string => `compat-${pad(value, 3)}`;
const LONG_MEMBER_EVERY = 100;
const LONG_MEMBER_TEXT = SEARCH_WORST_CASE_OWNER_BOUNDS.factualText;
const SHORT_MEMBER_TEXT = 600;
const MEMBER_NAME_LENGTH = 160;
/**
 * Axis moduli (colour, size, material) and how often a member's price is unknown. Every Product's
 * axis tuples are pairwise distinct, as Catalog's active-combination key requires: colour and size
 * fix the member modulo 200 (anti-correlated) and the material (3 times the member, modulo 125)
 * separates the five members that share them; 7, 11 and 13 are pairwise coprime.
 */
const HEAVY_MEMBER_PATHS = {
  [ALL_NONUNIFORM]: { moduli: [7, 11, 13], unknownPriceEvery: 89 },
  [ANTI_CORRELATED]: { moduli: [40, 25, 125], unknownPriceEvery: 97 },
} as const satisfies Record<HeavyKind, { moduli: readonly [number, number, number]; unknownPriceEvery: number }>;

const heavyCodes = (product: number, member: number, variantId: string, packageId: string) => {
  const sku = `WC${pad(product, 2)}-${pad(member, 4)}`;
  const body = `2${pad(product, 3)}${pad(member, 4)}0000`;
  const codes: readonly SearchWorstCaseCode[] = [
    { kind: 'sku', state: CURRENT, target: variantId, targetKind: VARIANT, value: sku },
    { kind: 'sku', state: 'historical', target: variantId, targetKind: VARIANT, value: `${sku}-OLD` },
    { kind: 'gtin', state: CURRENT, target: variantId, targetKind: VARIANT, value: searchWorstCaseGtin(body) },
    { kind: 'gtin', state: CURRENT, target: packageId, targetKind: 'package', value: searchWorstCaseGtin(`1${body}`) },
  ];
  return codes;
};

const heavyMember = (kind: HeavyKind, product: number, member: number): SearchWorstCaseMember => {
  const key = uuid(VARIANT_NAMESPACE + product, member);
  const packageId = uuid(PACKAGE_NAMESPACE + product, member);
  const seed = product * SEARCH_WORST_CASE_MEMBERS + member;
  const [colours, sizes, materials] = HEAVY_MEMBER_PATHS[kind].moduli;
  const wide = member % LONG_MEMBER_EVERY === 0;
  const compatibility = wide
    ? Array.from({ length: SEARCH_WORST_CASE_WIDE_FACET_VALUES }, (_, value) => compatibilityValue(value))
    : [compatibilityValue(member % SEARCH_WORST_CASE_WIDE_FACET_VALUES)];
  const price = canonicalCoreSearchDecimal(`${1000 + ((member * 37) % 5000)}.${pad(member % 100, 2)}`);
  const withPrice = member % HEAVY_MEMBER_PATHS[kind].unknownPriceEvery === 0 ? {} : { price };
  return {
    attributes: memberAttributes(seed),
    axes: [
      axisValue('colour', member % colours, COLOUR_LABEL),
      axisValue('size', member % sizes, SIZE_LABEL),
      axisValue('material', (member * AXIS_WORDS) % materials, MATERIAL_LABEL),
    ],
    codes: heavyCodes(product, member, key, packageId),
    compatibility,
    description: localized((locale) =>
      wide ? segmentedDescription(locale, seed, LONG_MEMBER_TEXT) : wordsOf(locale, seed, SHORT_MEMBER_TEXT),
    ),
    key,
    name: localized((locale) =>
      exactText(locale === CS ? `Varianta ${member}` : `Variant ${member}`, locale, seed, MEMBER_NAME_LENGTH),
    ),
    packageId,
    ...withPrice,
    stock: String(member % 13),
    width: `${40 + (member % 120)}.5`,
  };
};

/** The Product-level attribute every heavy Product carries and all its members inherit. */
export const SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE = 'attribute-assembly';
const PRODUCT_ATTRIBUTE_LENGTH = 400;

const heavyProduct = (index: number): SearchWorstCaseProduct => {
  const kind = SEARCH_WORST_CASE_HEAVY_KINDS[index % SEARCH_WORST_CASE_HEAVY_KINDS.length] ?? ANTI_CORRELATED;
  const correlated = kind === ANTI_CORRELATED;
  const title = localized((locale) =>
    exactText(
      locale === CS ? `Pohovka Komfort těžká ${index}` : `Sofa Comfort heavy ${index}`,
      locale,
      index,
      SEARCH_WORST_CASE_OWNER_BOUNDS.title,
    ),
  );
  const shared = {
    attributes: [
      {
        role: SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE,
        text: localized((locale) => wordsOf(locale, index + SEED_STRIDE, PRODUCT_ATTRIBUTE_LENGTH)),
      },
    ],
    categories: categoriesOf(correlated ? HEAVY_DIRECT_CATEGORIES : []),
    description: localized((locale) => wordsOf(locale, index, SEARCH_WORST_CASE_OWNER_BOUNDS.factualText)),
    kind,
    members: Array.from({ length: SEARCH_WORST_CASE_MEMBERS }, (_, member) => heavyMember(kind, index, member)),
    resourceId: uuid(PRODUCT_NAMESPACE, index),
    title,
  };
  const [brand] = brands;
  return correlated && brand !== undefined ? { ...shared, brand } : shared;
};

const lightMember = (product: number, member: number): SearchWorstCaseMember => {
  const key = uuid(VARIANT_NAMESPACE + product, member);
  const packageId = uuid(PACKAGE_NAMESPACE + product, member);
  const seed = product * 3 + member;
  const sku = `WL${pad(product, 5)}-${member}`;
  const variantCode: SearchWorstCaseCode = {
    kind: 'sku',
    state: CURRENT,
    target: key,
    targetKind: VARIANT,
    value: sku,
  };
  const gtin: readonly SearchWorstCaseCode[] =
    member === 0
      ? [
          {
            kind: 'gtin',
            state: CURRENT,
            target: key,
            targetKind: VARIANT,
            value: searchWorstCaseGtin(`3${pad(product, 5)}${pad(member, 2)}0000`),
          },
        ]
      : [];
  const compatibility = [compatibilityValue(seed % SEARCH_WORST_CASE_WIDE_FACET_VALUES)];
  return {
    attributes: memberAttributes(seed).slice(0, 2),
    axes: [axisValue('colour', seed % 40, COLOUR_LABEL), axisValue('size', seed % 25, SIZE_LABEL)],
    codes: [variantCode, ...gtin],
    compatibility,
    description: localized((locale) => wordsOf(locale, seed, 120)),
    key,
    name: localized((locale) =>
      exactText(locale === CS ? `Varianta ${member}` : `Variant ${member}`, locale, seed, 48),
    ),
    packageId,
    price: `${100 + (seed % 900)}`,
    stock: String(seed % 7),
    width: `${30 + (seed % 90)}`,
  };
};

const lightProduct = (index: number, last: boolean): SearchWorstCaseProduct => {
  const sentinel = last ? ` ${SEARCH_WORST_CASE_LATE_SENTINEL}` : '';
  const shared = {
    attributes: [],
    categories: categoriesOf([SHALLOW_START + (index % SHALLOW_CATEGORIES)]),
    description: localized((locale) => wordsOf(locale, index, 300)),
    kind: LIGHT,
    members: Array.from({ length: 1 + (index % 3) }, (_, member) => lightMember(index, member)),
    resourceId: uuid(PRODUCT_NAMESPACE, index),
    title: localized((locale) =>
      exactText(
        locale === CS ? `Pohovka Komfort ${index}${sentinel}` : `Sofa Comfort ${index}${sentinel}`,
        locale,
        index,
        80,
      ),
    ),
  };
  const brand = brands[index % brands.length];
  return index % 5 === 0 || brand === undefined ? shared : { ...shared, brand };
};

/* Staff corpus: every MicroVertical F-4 indexes now, plus one exact-lookup-only and one blocked unit. */
const INDEXED_UNITS = [
  ['party.registry', 'party.registry.party'],
  ['commerce.catalog', 'commerce.catalog.product'],
  ['projects.core', 'projects.project'],
  ['commerce.content', 'commerce.content.content'],
  ['commerce.customer-context', 'commerce.customer-context.retail-customer-profile'],
  ['commerce.market-catalog', 'commerce.market-catalog.market'],
  ['commerce.inventory', 'commerce.inventory.stock-item'],
  ['payment.term-catalog', 'payment.term-catalog.payment-term'],
  ['pricing.price-group-catalog', 'pricing.price-group-catalog.price-group'],
  ['commerce.tax', 'commerce.tax.tax-rule'],
  ['commerce.storefront-registry', 'commerce.storefront-registry.storefront-application'],
  ['commerce.assortment', 'commerce.assortment.stable-rule'],
  ['commerce.order', 'commerce.order.order'],
] as const;
type IndexedModule = (typeof INDEXED_UNITS)[number][0];
const PARTY: IndexedModule = 'party.registry';
const CUSTOMER: IndexedModule = 'commerce.customer-context';
const ORDER: IndexedModule = 'commerce.order';
const PROJECTS: IndexedModule = 'projects.core';
/** Units whose rows are owned by a person: assignee, team and entrustment restrict them. */
const OWNED_MODULES: ReadonlySet<string> = new Set([PARTY, CUSTOMER, ORDER, PROJECTS]);
const ENTRIES_PER_UNIT = 40;
const PROBE_EVERY = 10;
const PROBE_OFFSET = 7;
const ORDER_AMOUNT_STEP = 250_000;
const CZK = CurrencyCodeSchema.make('CZK');

const principal = (index: number): PrincipalId => PrincipalIdSchema.make(uuid(PRINCIPAL_NAMESPACE, index));
const team = (index: number): AccessTeamId => AccessTeamIdSchema.make(uuid(TEAM_NAMESPACE, index));
const legalEntity = (index: number): LegalEntityId => LegalEntityIdSchema.make(uuid(LEGAL_ENTITY_NAMESPACE, index));
const holder = (principalId: PrincipalId) => ({ _tag: 'Principal' as const, principalId });
const REP_NORTH = principal(1);
const REP_SOUTH = principal(2);
const MANAGER = principal(3);
const NORTH = team(1);
const SOUTH = team(2);
const LEGAL_ENTITIES = [legalEntity(1), legalEntity(2)] as const;
/** Core's identity of a unit whose module writes its own entries. */
const unitKey = (moduleId: string, resourceType: string): string =>
  coreSearchStaffUnitKey({ moduleId, resourceType, writerModuleKey: moduleId });
const recordKey = (unit: number, entry: number) => RecordKeySchema.make(`${unit}:${entry}`);

const assignees = [REP_NORTH, REP_SOUTH, MANAGER, undefined] as const;
const teamsOf = [[NORTH], [SOUTH], []] as const;
const visibilityOf = (unit: number, moduleId: string, entry: number): ListRowProjection => {
  const owned = OWNED_MODULES.has(moduleId);
  const assigned = owned ? assignees[entry % assignees.length] : undefined;
  const base: ListRowProjection = {
    recordKey: recordKey(unit, entry),
    teamIds: teamsOf[entry % teamsOf.length] ?? [],
  };
  const withAssignee = assigned === undefined ? base : { ...base, assigned: holder(assigned) };
  const withEntrustment = owned && entry % 5 === 0 ? { ...withAssignee, entrusted: holder(REP_SOUTH) } : withAssignee;
  return moduleId === ORDER
    ? { ...withEntrustment, amount: { currency: CZK, minor: (entry + 1) * ORDER_AMOUNT_STEP } }
    : withEntrustment;
};

const staffEntry = (unit: number, moduleId: string, entry: number): SearchWorstCaseStaffEntry => {
  const probe = entry % PROBE_EVERY === PROBE_OFFSET ? ` ${SEARCH_WORST_CASE_STAFF_PROBE}` : '';
  return {
    body: wordsOf(CS, unit * ENTRIES_PER_UNIT + entry, 400),
    identifiers: [`U${pad(unit, 2)}-${pad(entry, 4)}`],
    legalEntityId: LEGAL_ENTITIES[entry % LEGAL_ENTITIES.length] ?? legalEntity(1),
    resourceId: uuid(STAFF_ENTRY_NAMESPACE + unit, entry),
    secondary: wordsOf(EN, unit * ENTRIES_PER_UNIT + entry, 120),
    title: exactText(`Záznam ${unit}-${entry}`, CS, unit + entry, 60) + probe,
    visibility: visibilityOf(unit, moduleId, entry),
  };
};

const UNIT_EPOCH = '1';
const indexedUnits: readonly SearchWorstCaseStaffUnit[] = INDEXED_UNITS.map(([moduleId, resourceType], unit) => ({
  adoption: { kind: 'indexed' },
  entries: Array.from({ length: ENTRIES_PER_UNIT }, (_, entry) => staffEntry(unit, moduleId, entry)),
  key: unitKey(moduleId, resourceType),
  moduleId,
  resourceType,
  unitEpoch: UNIT_EPOCH,
  writerModuleKey: moduleId,
}));
const LOOKUP_UNIT = INDEXED_UNITS.length;
const lookupOnlyUnit: SearchWorstCaseStaffUnit = {
  adoption: {
    kind: 'exact-lookup-only',
    reason: 'Row visibility depends on a privacy decision Core Access does not evaluate',
  },
  entries: Array.from({ length: 4 }, (_, entry) => staffEntry(LOOKUP_UNIT, PARTY, entry)),
  key: unitKey(PARTY, 'party.registry.private-note'),
  moduleId: PARTY,
  resourceType: 'party.registry.private-note',
  unitEpoch: UNIT_EPOCH,
  writerModuleKey: PARTY,
};
const blockedUnit: SearchWorstCaseStaffUnit = {
  adoption: { kind: 'blocked', reason: 'Row visibility depends on the payment dispute counterparty' },
  entries: [],
  key: unitKey(ORDER, 'commerce.order.payment-dispute'),
  moduleId: ORDER,
  resourceType: 'commerce.order.payment-dispute',
  unitEpoch: UNIT_EPOCH,
  writerModuleKey: ORDER,
};

const everything: ListAccessPredicate = { groups: [] };
const ownedBy = (self: PrincipalId, ownTeam: AccessTeamId): ListAccessPredicate => ({
  groups: [
    {
      clauses: [
        { conditions: [{ _tag: 'AssignedTo', holder: holder(self) }] },
        { conditions: [{ _tag: 'EntrustedTo', holder: holder(self) }] },
        { conditions: [{ _tag: 'TeamMemberOf', teamIds: [ownTeam] }] },
      ],
    },
  ],
});
const keysOf = (unit: number, first: number, rest: readonly number[]): ListAccessPredicate => ({
  groups: [
    {
      clauses: [
        {
          conditions: [
            {
              _tag: 'RecordKeyIn',
              recordKeys: [recordKey(unit, first), ...rest.map((entry) => recordKey(unit, entry))],
            },
          ],
        },
      ],
    },
  ],
});
const unitIndex = (moduleId: string): number => INDEXED_UNITS.findIndex(([candidate]) => candidate === moduleId);
const indexedKey = (moduleId: string): string => indexedUnits[unitIndex(moduleId)]?.key ?? moduleId;
const SCOPE_WIDE_FOR_REPS = ['commerce.catalog', 'commerce.content', 'commerce.inventory'] as const;
const ORDER_CEILING_MINOR = 5_000_000;

const salesRep = (key: string, self: PrincipalId, ownTeam: AccessTeamId, legalEntityId: LegalEntityId) => {
  const owned = ownedBy(self, ownTeam);
  const caller: SearchWorstCaseStaffCaller = {
    grants: [
      ...[PARTY, CUSTOMER, PROJECTS].map((moduleId) => ({ predicate: owned, unit: indexedKey(moduleId) })),
      {
        predicate: {
          groups: [
            ...owned.groups,
            {
              clauses: [
                {
                  conditions: [
                    { _tag: 'AmountWithinCeiling', ceiling: { currency: CZK, limitMinor: ORDER_CEILING_MINOR } },
                  ],
                },
              ],
            },
          ],
        },
        unit: indexedKey(ORDER),
      },
      ...SCOPE_WIDE_FOR_REPS.map((moduleId) => ({ predicate: everything, unit: indexedKey(moduleId) })),
    ],
    key,
    legalEntityIds: [legalEntityId],
    principalId: self,
    teamIds: [ownTeam],
  };
  return caller;
};

const callers: readonly SearchWorstCaseStaffCaller[] = [
  {
    grants: indexedUnits.map(({ key }) => ({ predicate: everything, unit: key })),
    key: 'administrator',
    legalEntityIds: [...LEGAL_ENTITIES],
    principalId: MANAGER,
    teamIds: [NORTH, SOUTH],
  },
  salesRep('sales-rep-north', REP_NORTH, NORTH, legalEntity(1)),
  salesRep('sales-rep-south', REP_SOUTH, SOUTH, legalEntity(2)),
  {
    grants: [
      {
        predicate: keysOf(unitIndex(ORDER), 0, [1, 2, 3, 4, 5, 6, 8, 9, 10]),
        unit: indexedKey(ORDER),
      },
      ...['payment.term-catalog', 'pricing.price-group-catalog', 'commerce.tax'].map((moduleId) => ({
        predicate: everything,
        unit: indexedKey(moduleId),
      })),
    ],
    key: 'accountant',
    legalEntityIds: [...LEGAL_ENTITIES],
    principalId: principal(4),
    teamIds: [],
  },
  {
    grants: [PARTY, PROJECTS].map((moduleId) => ({
      predicate: keysOf(unitIndex(moduleId), 1, [2, 3, 5, 8, 13, 21, 34]),
      unit: indexedKey(moduleId),
    })),
    key: 'auditor',
    legalEntityIds: [legalEntity(1)],
    principalId: principal(5),
    teamIds: [],
  },
];

const unitIdentity = (unit: SearchWorstCaseStaffUnit) => ({
  moduleId: CoreSearchModuleIdSchema.make(unit.moduleId),
  resourceType: CoreSearchResourceTypeSchema.make(unit.resourceType),
  writerModuleKey: CoreSearchModuleIdSchema.make(unit.writerModuleKey),
});

/** The Core visibility columns of one entry of one unit, as its owner writes them and the store stamps the epoch. */
export const searchWorstCaseStaffColumns = (
  unit: SearchWorstCaseStaffUnit,
  entry: SearchWorstCaseStaffEntry,
): CoreSearchStaffEntryColumns => ({
  legalEntityId: entry.legalEntityId,
  listAccess: entry.visibility,
  unit: unitIdentity(unit),
  unitEpoch: unit.unitEpoch,
});

/** The registration fingerprint the fixture's decisions on one unit are taken under. */
export const searchWorstCaseRegistrationFingerprint = (key: string): string =>
  coreSearchStableDigest(['search-worst-case-registration', key]);

/**
 * What decides one caller's visible staff population: each granted unit with the caller's legal
 * entities and list predicate, and the serving epoch of every indexed unit.
 */
export const searchWorstCaseStaffVisibility = (
  staff: SearchWorstCaseCorpus['staff'],
  caller: SearchWorstCaseStaffCaller,
): CoreSearchStaffVisibility => {
  const byKey = new Map(staff.units.map((unit) => [unit.key, unit]));
  return {
    authorization: {
      units: caller.grants.flatMap(({ predicate, unit }) => {
        const granted = byKey.get(unit);
        const identity: CoreSearchStaffUnitInput | undefined =
          granted === undefined ? undefined : unitIdentity(granted);
        return identity === undefined
          ? []
          : [
              {
                hiddenTitle: false,
                hiddenWeightClasses: [],
                legalEntityIds: caller.legalEntityIds,
                predicate,
                registrationFingerprint: searchWorstCaseRegistrationFingerprint(unit),
                tenantWide: false,
                unit: identity,
              },
            ];
      }),
    },
    servingEpochs: new Map(
      staff.units.flatMap(({ adoption, key, unitEpoch }) => (adoption.kind === 'indexed' ? [[key, unitEpoch]] : [])),
    ),
  };
};

/** Builds the corpus. Equal options give an equal corpus in every process. */
export const searchWorstCaseCorpus = (
  size: SearchWorstCaseSize = SEARCH_WORST_CASE_DEFAULT_SIZE,
): SearchWorstCaseCorpus => ({
  brands,
  categories,
  products: [
    ...Array.from({ length: size.heavyProducts }, (_, index) => heavyProduct(index)),
    ...Array.from({ length: size.lightProducts }, (_, index) =>
      lightProduct(size.heavyProducts + index, index === size.lightProducts - 1),
    ),
  ],
  staff: { callers, units: [...indexedUnits, lookupOnlyUnit, blockedUnit] },
  tenantId: SEARCH_WORST_CASE_TENANT_ID,
});

/**
 * One past Core's bounds, everything else unchanged: `members` adds a 1,001st member without codes
 * (codes stay at 4,000); `codes` adds a 4,001st code on the first member (members stay at 1,000).
 */
export const searchWorstCaseBeyondBounds = (product: SearchWorstCaseProduct) => {
  const [first, ...rest] = product.members;
  const extra = heavyMember(ALL_NONUNIFORM, SEARCH_WORST_CASE_MEMBERS, product.members.length);
  return {
    codes: {
      ...product,
      members:
        first === undefined
          ? product.members
          : [
              {
                ...first,
                codes: [
                  ...first.codes,
                  {
                    kind: 'sku',
                    state: 'historical',
                    target: first.key,
                    targetKind: VARIANT,
                    value: 'WC-BEYOND-BOUND',
                  },
                ],
              } satisfies SearchWorstCaseMember,
              ...rest,
            ],
    },
    members: { ...product, members: [...product.members, { ...extra, codes: [] }] },
  } as const;
};

/* Core projection of the fixture. */

const TITLE_ROLE = 'title';
const DESCRIPTION_ROLE = 'description';
const BRAND_ROLE = 'brand';
const CATEGORY_ROLE = 'category';
const VARIANT_NAME_ROLE = 'variant-name';
const VARIANT_DESCRIPTION_ROLE = 'variant-description';
const FACT_REVISION = '1';
const axisRole = (facet: SearchWorstCaseAxisValue['facet']): string => `axis-${facet}`;
export const SEARCH_WORST_CASE_METRICS = { price: 'price', stock: 'stock' } as const;
const WIDTH = 'width';
const CENTIMETRE = 'cm';
const COMPATIBILITY = 'compatibility';
const CATEGORY_FACET = 'category';
const BRAND_FACET = 'brand';

const morphologyIdentity = {
  analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
  analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
  dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
  dictionaryVersion: CS_LEXICON_DATA_V1.dataVersion,
};
const role = (key: string, weightClass: 'A' | 'B' | 'C' | 'D', typo = false) => ({ key, typo, weightClass });
const profileRoles = [
  role(TITLE_ROLE, 'A', true),
  role(BRAND_ROLE, 'B'),
  role(VARIANT_NAME_ROLE, 'B', true),
  role(axisRole('colour'), 'B'),
  role(axisRole('size'), 'B'),
  role(axisRole('material'), 'B'),
  role(CATEGORY_ROLE, 'C'),
  role(DESCRIPTION_ROLE, 'C'),
  role(VARIANT_DESCRIPTION_ROLE, 'C'),
  role(MEMBER_ROLES.care, 'C'),
  role(MEMBER_ROLES.composition, 'C'),
  role(MEMBER_ROLES.origin, 'C'),
  role(MEMBER_ROLES.usage, 'C'),
  role(MEMBER_ROLES.notes, 'D'),
  role(MEMBER_ROLES.compatibility, 'D'),
  role(SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE, 'C'),
];

/** Index-time profile of the fixture for one locale; Czech carries the attested morphology analyzer. */
export const searchWorstCaseProfile = (locale: SearchWorstCaseLocale): CoreSearchStructuredProfile =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema)({
    analyzer: locale === CS ? { identity: morphologyIdentity, kind: 'morphology' } : { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language: locale,
    metrics: [SEARCH_WORST_CASE_METRICS.price, SEARCH_WORST_CASE_METRICS.stock],
    roles: profileRoles,
  });

type StructuredFacet = CoreSearchStructuredDocument['facets'][number];
type StructuredMember = CoreSearchStructuredDocument['members'][number];
type StructuredMetric = CoreSearchStructuredDocument['metrics'][number];
const decimal = (value: string): CoreSearchDecimal => CoreSearchDecimalSchema.make(value);
const termFacet = (facet: string, first: string, rest: readonly string[]): StructuredFacet => ({
  facet,
  values: [{ kind: 'term', value: first }, ...rest.map((value) => ({ kind: 'term' as const, value }))],
});

/** Deterministic identity of one owner fact; the same fact on several members has one identity. */
export const searchWorstCaseFact = {
  brand: (id: string): string => `brand/${id}`,
  category: (id: string): string => `category/${id}`,
  code: (code: Pick<SearchWorstCaseCode, 'target' | 'value'>): string => `code/${code.target}/${code.value}`,
  controlled: (value: string): string => `controlled-value/${value}`,
  product: (resourceId: string, fieldRole: string): string => `product/${resourceId}/${fieldRole}`,
  variant: (key: string, fieldRole: string): string => `variant/${key}/${fieldRole}`,
} as const;
/** A localized text fact: shown and matched (`SEARCH_WORST_CASE_GRANTS.text`). */
const textSource = (fact: string, locale: SearchWorstCaseLocale): CoreSearchFactSource => ({
  fact,
  grants: { display: SEARCH_WORST_CASE_GRANTS.text.display, match: SEARCH_WORST_CASE_GRANTS.text.match },
  locale,
  revision: FACT_REVISION,
});
/**
 * A code fact. On a code, Core's MATCH is the authority to index the value for an exact code probe,
 * which is the owner's LOOKUP grant, not Catalog's lexical MATCH; DISPLAY is the owner's DISPLAY.
 * A code the owner does not grant LOOKUP is not indexed (`searchWorstCaseDocument`).
 */
const codeSource = (code: SearchWorstCaseCode): CoreSearchFactSource => {
  const grant = searchWorstCaseCodeGrant(code);
  return {
    fact: searchWorstCaseFact.code(code),
    grants: { display: grant.display, match: grant.lookup },
    revision: FACT_REVISION,
  };
};
const productField = (
  product: SearchWorstCaseProduct,
  fieldRole: string,
  text: string,
  locale: SearchWorstCaseLocale,
) => ({
  role: fieldRole,
  source: textSource(searchWorstCaseFact.product(product.resourceId, fieldRole), locale),
  text,
});
const memberField = (
  member: SearchWorstCaseMember,
  fieldRole: string,
  text: string,
  locale: SearchWorstCaseLocale,
) => ({
  role: fieldRole,
  source: textSource(searchWorstCaseFact.variant(member.key, fieldRole), locale),
  text,
});

const memberDocument = (member: SearchWorstCaseMember, locale: SearchWorstCaseLocale): StructuredMember => {
  const [compatible, ...moreCompatible] = member.compatibility;
  const price: StructuredMetric =
    member.price === undefined
      ? { key: SEARCH_WORST_CASE_METRICS.price, value: { kind: 'unknown' } }
      : { key: SEARCH_WORST_CASE_METRICS.price, value: { kind: 'known', value: decimal(member.price) } };
  return {
    facets: [
      ...member.axes.map(({ facet, value }) => termFacet(facet, value, [])),
      ...(compatible === undefined ? [] : [termFacet(COMPATIBILITY, compatible, moreCompatible)]),
      { facet: WIDTH, values: [{ kind: 'number', unit: CENTIMETRE, value: decimal(member.width) }] },
    ],
    fields: [
      memberField(member, VARIANT_NAME_ROLE, member.name[locale], locale),
      memberField(member, VARIANT_DESCRIPTION_ROLE, member.description[locale], locale),
      ...member.axes.map(({ facet, label, value }) => ({
        role: axisRole(facet),
        source: textSource(searchWorstCaseFact.controlled(value), locale),
        text: label[locale],
      })),
      ...member.attributes.map((attribute) => memberField(member, attribute.role, attribute.text[locale], locale)),
      ...member.compatibility.map((value) => ({
        role: SEARCH_WORST_CASE_COMPATIBILITY_ROLE,
        source: textSource(searchWorstCaseFact.controlled(value), locale),
        text: value,
      })),
    ],
    key: member.key,
    metrics: [price, { key: SEARCH_WORST_CASE_METRICS.stock, value: { kind: 'known', value: decimal(member.stock) } }],
  };
};

/**
 * The logical Core document of one Product in one locale: every member path, code and value kept,
 * nothing segmented. Category facets carry the full ancestor closure, as Core requires. Every field
 * and code names its owner fact source, so each is one occurrence: Product-level ones (the inherited
 * attribute included) are incident on every member, member-level ones on their member. Every
 * controlled value label (axis or compatibility) is a field value of its own. A code the owner does
 * not grant LOOKUP is omitted, never submitted unsourced.
 */
export const searchWorstCaseDocument = (
  corpus: Pick<SearchWorstCaseCorpus, 'categories'>,
  product: SearchWorstCaseProduct,
  locale: SearchWorstCaseLocale,
): CoreSearchStructuredDocument => {
  const labels = new Map(corpus.categories.map(({ id, label }) => [id, label[locale]]));
  const [category, ...ancestors] = product.categories.closure;
  const { brand } = product;
  return {
    codes: product.members.flatMap(({ codes, key }) =>
      codes.flatMap((code) =>
        searchWorstCaseCodeGrant(code).lookup
          ? [
              {
                kind: code.kind,
                member: key,
                source: codeSource(code),
                state: code.state,
                target: code.target,
                value: code.value,
              },
            ]
          : [],
      ),
    ),
    facets: [
      ...(brand === undefined ? [] : [termFacet(BRAND_FACET, brand.id, [])]),
      ...(category === undefined ? [] : [termFacet(CATEGORY_FACET, category, ancestors)]),
    ],
    fields: [
      productField(product, TITLE_ROLE, product.title[locale], locale),
      productField(product, DESCRIPTION_ROLE, product.description[locale], locale),
      ...(brand === undefined
        ? []
        : [
            {
              role: BRAND_ROLE,
              source: textSource(searchWorstCaseFact.brand(brand.id), locale),
              text: brand.label[locale],
            },
          ]),
      ...product.categories.closure.map((id) => ({
        role: CATEGORY_ROLE,
        source: textSource(searchWorstCaseFact.category(id), locale),
        text: labels.get(id) ?? id,
      })),
      ...product.attributes.map((attribute) => productField(product, attribute.role, attribute.text[locale], locale)),
    ],
    members: product.members.map((member) => memberDocument(member, locale)),
    metrics: [],
  };
};
