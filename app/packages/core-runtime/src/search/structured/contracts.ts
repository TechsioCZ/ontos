import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { Context, Effect, Order, Predicate, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { OperationalScope } from '../../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import { LexicalRequestSchema, MorphologyIdentitySchema } from '../lexical/contracts.ts';
import type { LexicalFailure } from '../lexical/contracts.ts';
import {
  STRUCTURED_MAX_CODES,
  STRUCTURED_MAX_FIELD_TEXT_LENGTH,
  STRUCTURED_MAX_LEVEL_FACETS,
  STRUCTURED_MAX_MEMBERS,
  STRUCTURED_MAX_REQUIRED_RESOURCES,
} from './model.ts';
import type {
  CoreSearchGenerationState,
  CoreSearchProjectionHit,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailableError,
} from '../projection.ts';

/*
 * This module is the dependency root of Core Search data contracts: `projection.ts` imports its
 * values, and this module imports `projection.ts` for types only, so the two never form a runtime
 * import cycle.
 */

type UnparsedStableJsonInput = typeof Schema.Unknown.Type;

const stableKeyPattern = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;
const revisionPattern = /^(?:0|[1-9]\d*)$/u;
const TERM = 'term';
const TERMS = 'terms';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const CURRENT = 'current';
const HISTORICAL = 'historical';
const STRICT = 'strict';
const BROAD = 'broad';
const ASC = 'asc';
const DESC = 'desc';
const RELEVANCE = 'relevance';
const METRIC = 'metric';
const ZERO = '0';
const MATCHING = 'matching';
const ALL = 'all';
const MAX_FRACTION_DIGITS = 12;

const MAX_BOUNDED_TEXT_LENGTH = 300;
export const CoreSearchBoundedTextSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_BOUNDED_TEXT_LENGTH),
);

/** Derive a display title without shortening the separately indexed source text. */
export const coreSearchDisplayTitle = (text: string): string => {
  if (text.length <= MAX_BOUNDED_TEXT_LENGTH) {
    return text;
  }
  const end = MAX_BOUNDED_TEXT_LENGTH - 1;
  const prefix = text.slice(0, end);
  const wholeCharacters = prefix.isWellFormed() ? prefix : prefix.slice(0, -1);
  if (/\s/u.test(text.charAt(end))) {
    return `${wholeCharacters.trimEnd()}…`;
  }
  let boundary = wholeCharacters.length;
  while (boundary > 0 && !/\s/u.test(wholeCharacters.charAt(boundary - 1))) {
    boundary -= 1;
  }
  return `${(boundary === 0 ? wholeCharacters : wholeCharacters.slice(0, boundary)).trimEnd()}…`;
};

const oneLine = (text: string): string => text.replaceAll(/\s+/gu, ' ').trim();

/** A stored hit title read back: the record's title and, when its owner gave one, its one line of context. */
export interface CoreSearchHitTitleParts {
  readonly context?: string;
  readonly title: string;
}

/** Separates a hit's own title from its one-line context inside the stored hit title. */
export const CORE_SEARCH_HIT_CONTEXT_SEPARATOR = '\n';

/** The longest context a hit carries; the title keeps the rest of the bounded hit title. */
export const CORE_SEARCH_HIT_CONTEXT_MAX_LENGTH = 120;

/**
 * The hit title an owner stores for a record: its title and, when the owner has facts that tell records of the same
 * title apart (a due date, a customer, a status), one line of context after `CORE_SEARCH_HIT_CONTEXT_SEPARATOR`.
 * The whole stays within the bounded hit title: the context is shortened to what the title leaves, so the title is
 * never cut for it.
 */
export const coreSearchHitTitle = (title: string, context?: string): string => {
  const line = oneLine(context ?? '');
  const shownTitle = coreSearchDisplayTitle(oneLine(title));
  const budget = Math.min(
    CORE_SEARCH_HIT_CONTEXT_MAX_LENGTH,
    MAX_BOUNDED_TEXT_LENGTH - CORE_SEARCH_HIT_CONTEXT_SEPARATOR.length - shownTitle.length,
  );
  if (line === '' || budget < 1) {
    return shownTitle;
  }
  if (line.length <= budget) {
    return `${shownTitle}${CORE_SEARCH_HIT_CONTEXT_SEPARATOR}${line}`;
  }
  const prefix = line.slice(0, budget - 1);
  const wholeCharacters = prefix.isWellFormed() ? prefix : prefix.slice(0, -1);
  return `${shownTitle}${CORE_SEARCH_HIT_CONTEXT_SEPARATOR}${wholeCharacters.trimEnd()}…`;
};

/** A stored hit title read back as the record's title and, when its owner gave one, its one line of context. */
export const splitCoreSearchHitTitle = (hitTitle: string): CoreSearchHitTitleParts => {
  const at = hitTitle.indexOf(CORE_SEARCH_HIT_CONTEXT_SEPARATOR);
  if (at === -1) {
    return { title: hitTitle };
  }
  const context = hitTitle.slice(at + CORE_SEARCH_HIT_CONTEXT_SEPARATOR.length).trim();
  const title = hitTitle.slice(0, at).trim();
  return context === '' ? { title } : { context, title };
};

/**
 * Split an unbounded owner value into consecutive field texts within the field length bound, preserving every
 * character: a split falls after the last whitespace of the second half of a chunk, else at the bound, never
 * between the halves of a surrogate pair.
 */
export const coreSearchFieldTexts = (value: string): readonly string[] => {
  const texts: string[] = [];
  let start = 0;
  while (value.length - start > STRUCTURED_MAX_FIELD_TEXT_LENGTH) {
    const limit = start + STRUCTURED_MAX_FIELD_TEXT_LENGTH;
    const chunk = value.slice(start, limit);
    const boundary = /\s\S*$/u.exec(chunk)?.index;
    let end = chunk.isWellFormed() ? limit : limit - 1;
    if (boundary !== undefined && boundary > STRUCTURED_MAX_FIELD_TEXT_LENGTH / 2) {
      end = start + boundary + 1;
    }
    texts.push(value.slice(start, end));
    start = end;
  }
  texts.push(value.slice(start));
  return texts;
};
const stableKey = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(stableKeyPattern),
);
export const CoreSearchModuleIdSchema = stableKey.pipe(Schema.brand('ModuleId'));
const NUL = '\u0000';
export const isCoreSearchPostgresText = (text: string): boolean => !text.includes(NUL) && text.isWellFormed();
const representable = Schema.makeFilter(isCoreSearchPostgresText);

export const CoreSearchResourceIdSchema = CoreSearchBoundedTextSchema.pipe(Schema.brand('ResourceId'));
const structuredResourceId = CoreSearchResourceIdSchema.check(representable);
export const CoreSearchResourceTypeSchema = stableKey.pipe(Schema.brand('ResourceType'));
export const CoreSearchTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));
/** Decimal text of a non-negative counter (active revision, invalidation revision, scope id). */
export const CoreSearchRevisionSchema = Schema.String.check(Schema.isPattern(revisionPattern));
/** Largest PostgreSQL `bigint`, as decimal text. */
const POSTGRES_BIGINT_MAX = '9223372036854775807';
/** Whether canonical decimal digits stay at or below `POSTGRES_BIGINT_MAX`; equal lengths compare as numbers. */
const withinPostgresBigint = (digits: string): boolean =>
  digits.length < POSTGRES_BIGINT_MAX.length ||
  (digits.length === POSTGRES_BIGINT_MAX.length && digits <= POSTGRES_BIGINT_MAX);
/**
 * Decimal text of a positive PostgreSQL signed `bigint`: `1` to `9223372036854775807`, without a
 * leading zero. The one domain of every version and epoch a store keeps in a `bigint` column
 * (projection versions, staff entry and tombstone versions, unit, rebuild and next epochs), so a
 * value is refused at decode time rather than by the database. Opaque fact revisions stored as
 * text keep `CoreSearchRevisionSchema`.
 */
export const CoreSearchPositiveBigintSchema = Schema.String.check(
  Schema.isPattern(/^[1-9]\d*$/u),
  Schema.makeFilter(withinPostgresBigint),
);
/** A serving or expected epoch: a positive `bigint`, or exactly `0` for a unit that never flipped. */
export const CoreSearchServingEpochSchema = Schema.Union([Schema.Literal(ZERO), CoreSearchPositiveBigintSchema]);
/** Allocated id of one structured scope (one generation of one projection unit), decimal text. */
export const CoreSearchStructuredScopeIdSchema = CoreSearchRevisionSchema.pipe(
  Schema.brand('CoreSearchStructuredScopeId'),
);
export const CoreSearchDigestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

/** Physical identity belongs to the registered writer, never to the source ResourceRef. */
export const CoreSearchProjectionIdentitySchema = Schema.Struct({
  projectionKey: stableKey.pipe(Schema.brand('CoreSearchProjectionKey')),
  sliceKey: CoreSearchBoundedTextSchema.check(representable).pipe(Schema.brand('CoreSearchSliceKey')),
  writerModuleKey: CoreSearchModuleIdSchema,
});
export const CoreSearchProjectionUnitSchema = Schema.Struct({
  moduleId: CoreSearchModuleIdSchema,
  projection: CoreSearchProjectionIdentitySchema,
  resourceType: CoreSearchResourceTypeSchema,
  tenantId: CoreSearchTenantIdSchema,
});

/** The width in UTF-16 code units of the code point `point` (a lone surrogate counts as one code point). */
const codeUnitsOf = (point: number): 1 | 2 => (point > 0xff_ff ? 2 : 1);

/**
 * The one text order of Core Search: by Unicode code point. It equals the byte order of UTF-8 and
 * therefore PostgreSQL `COLLATE "C"`; it differs from JavaScript string comparison (UTF-16 code
 * units) whenever a supplementary character meets one in U+E000 to U+FFFF. Every text cursor part,
 * count value tie-break, typo term tie-break and snapshot order uses this comparator, so it walks
 * both texts in place and allocates nothing: sorts call it for every pair they compare.
 */
export const compareCoreSearchText = (left: string, right: string): -1 | 0 | 1 => {
  let leftAt = 0;
  let rightAt = 0;
  while (leftAt < left.length && rightAt < right.length) {
    const leftPoint = left.codePointAt(leftAt) ?? 0;
    const rightPoint = right.codePointAt(rightAt) ?? 0;
    if (leftPoint !== rightPoint) {
      return Order.Number(leftPoint, rightPoint);
    }
    leftAt += codeUnitsOf(leftPoint);
    rightAt += codeUnitsOf(rightPoint);
  }
  // Equal up to the shorter text: the text with code points left over is the longer one.
  return Order.Number(left.length - leftAt, right.length - rightAt);
};

const encodeJsonValue = Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Any));

/** Plain identifiers and lexemes can be quoted directly. Delegate escaping, including lone surrogates, to the JSON codec. */
const plainJsonText = /^[ !#-[\]-\u{10FFFF}]*$/u;
const jsonString = (text: string): string =>
  plainJsonText.test(text) && text.isWellFormed() ? `"${text}"` : Result.getOrThrow(encodeJsonValue(text));

const jsonLeaf = (value: UnparsedStableJsonInput): string => {
  if (Predicate.isString(value)) {
    return jsonString(value);
  }
  if (Predicate.isNumber(value)) {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (Predicate.isBoolean(value)) {
    return value ? 'true' : 'false';
  }
  return value === null ? 'null' : Result.getOrThrow(encodeJsonValue(value));
};

/**
 * Canonical JSON for digests only: object keys in code-unit order, `undefined` members dropped, arrays in order.
 * Every search request digests its question, plan and page, so this builds one string and nothing in between.
 */
export const coreSearchStableJson = (value: UnparsedStableJsonInput): string => {
  if (Array.isArray(value)) {
    let text = '[';
    for (let index = 0; index < value.length; index += 1) {
      text += index === 0 ? coreSearchStableJson(value[index]) : `,${coreSearchStableJson(value[index])}`;
    }
    return `${text}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value).toSorted(([left], [right]) => Order.String(left, right));
    let text = '{';
    for (const [key, entry] of entries) {
      if (entry !== undefined) {
        text += `${text === '{' ? '' : ','}${jsonLeaf(key)}:${coreSearchStableJson(entry)}`;
      }
    }
    return `${text}}`;
  }
  return jsonLeaf(value);
};

/** Lower-case hex SHA-256 of the canonical JSON of `value`. */
export const coreSearchStableDigest = (value: UnparsedStableJsonInput): string =>
  Hex.encode(sha256(utf8ToBytes(coreSearchStableJson(value))));

/**
 * Exact decimal text: optional sign, at most 18 integer digits without a leading zero, at most 12
 * fraction digits. Never a float; never converted between units. The schema admits equal numbers
 * in several spellings (`299`, `299.00`, `-0`); everything stored, compared or returned uses
 * `canonicalCoreSearchDecimal`.
 */
export const CoreSearchDecimalSchema = Schema.String.check(
  Schema.isPattern(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,12})?$/u),
).pipe(Schema.brand('CoreSearchDecimal'));
export type CoreSearchDecimal = typeof CoreSearchDecimalSchema.Type;

const withoutTrailingZeros = (digits: string): string =>
  digits.endsWith(ZERO) ? withoutTrailingZeros(digits.slice(0, -1)) : digits;
const decimalParts = (value: string) => {
  const negative = value.startsWith('-');
  const [integer = ZERO, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  return { fraction: withoutTrailingZeros(fraction), integer, negative };
};

/**
 * The one canonical spelling of a decimal that matches `CoreSearchDecimalSchema`: no trailing
 * fraction zeros, no fraction point when the fraction is empty, and zero is `0` (never `-0`). It
 * equals the text PostgreSQL prints for `trim_scale(value::numeric)`. The builder, the compiler,
 * the evaluator and the SQL path all emit this form in hit metrics, count bounds, bucket
 * boundaries and cursor keys.
 */
export const canonicalCoreSearchDecimal = (value: string): string => {
  const { fraction, integer, negative } = decimalParts(value);
  const magnitude = fraction === '' ? integer : `${integer}.${fraction}`;
  return negative && magnitude !== ZERO ? `-${magnitude}` : magnitude;
};

const decimalUnits = (value: string): bigint => {
  const { fraction, integer, negative } = decimalParts(value);
  const units = BigInt(`${integer}${fraction.padEnd(MAX_FRACTION_DIGITS, ZERO)}`);
  return negative ? -units : units;
};

/** Exact numeric order of two decimals that match `CoreSearchDecimalSchema`: -1, 0 or 1. */
export const compareCoreSearchDecimal = (left: string, right: string): -1 | 0 | 1 =>
  Order.BigInt(decimalUnits(left), decimalUnits(right));

/** A field role of the profile, for example `title`, `brand` or `variant-label`. */
const roleKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64), Schema.isPattern(stableKeyPattern));
/**
 * An owner-issued opaque key (term facet value, unit, member, code value): 1 to 200 characters,
 * no control characters, so it can be joined with the U+0000 key separator. Core never folds it.
 */
const opaqueKey = Schema.String.check(
  representable,
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);
const facetKey = stableKey;
const metricKey = stableKey;
const memberKey = opaqueKey;
/** Longest code value and code probe, in Unicode scalar values. */
const MAX_CODE_SCALARS = 240;
/**
 * An owner-issued SKU or other exact code: 1 to 240 Unicode scalar values PostgreSQL can store,
 * compared exactly. Unlike `opaqueKey` it admits internal control characters other than U+0000;
 * Core never trims, folds, normalizes or hashes it (the owner normalizes).
 */
const codeValue = Schema.String.check(
  representable,
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) => (value.match(/./gsu)?.length ?? 0) <= MAX_CODE_SCALARS),
);
const termValue = opaqueKey;
const unitKey = opaqueKey;

const hasUniqueTexts = (values: readonly string[]): boolean => new Set(values).size === values.length;

export const CORE_SEARCH_WEIGHT_CLASSES = ['A', 'B', 'C', 'D'] as const;
export type CoreSearchWeightClass = (typeof CORE_SEARCH_WEIGHT_CLASSES)[number];

/**
 * Index-time profile. Any change needs a new generation; a read or a change whose fingerprint
 * differs from the active scope is refused. `roles` order is the position-budget order; `metrics`
 * order is the positional layout of every metric array. An empty `roles` list is legal: the
 * documents of that profile index no text and are found only by their exact codes, facets and
 * other fields outside the profile. A morphology analyzer needs language `cs`. A profile is
 * trusted only after it decodes against this schema.
 */
const STRUCTURED_LANGUAGES = ['cs', 'en'] as const;
/** Only Czech has an attested inflection lexicon; every other language indexes without morphology. */
const MORPHOLOGY_LANGUAGE: (typeof STRUCTURED_LANGUAGES)[number] = 'cs';
export const CoreSearchStructuredProfileSchema = Schema.Struct({
  analyzer: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('none') }),
    Schema.Struct({
      identity: MorphologyIdentitySchema.check(
        Schema.makeFilter((identity) => Object.values(identity).every(isCoreSearchPostgresText)),
      ),
      kind: Schema.Literal('morphology'),
    }),
  ]),
  /** Whether a folded title equal to the folded query forms the `exact_title` tier. */
  exactTitle: Schema.Boolean,
  formatVersion: Schema.Literal(2),
  language: Schema.Literals(STRUCTURED_LANGUAGES),
  /**
   * Inside a tier, a hit whose title begins with the query ranks before the weighted field score:
   * the title's first words equal the query's tokens, the last one by word prefix when the request
   * enables word prefix (two code points at least). When a role indexes `connectorWords`, a
   * connector-joined token of the title and of the query counts as its words. Absent (the only
   * other spelling) leaves the order as it was.
   */
  leadingTitle: Schema.optionalKey(Schema.Literal(true)),
  metrics: Schema.Array(metricKey).check(Schema.isMaxLength(16), Schema.makeFilter(hasUniqueTexts)),
  roles: Schema.Array(
    Schema.Struct({
      /**
       * Each word of a connector-joined token of this role (`Mikiny/svetry`, `Hi-Fi`, `A4/A5`) is
       * also indexed on its own, at the joined token's position: a letter word with its word forms
       * and typo vocabulary, any other word as an exact-only surface. A URL stays one token. Absent
       * (the only other spelling) indexes connector tokens whole, so existing profiles keep their
       * fingerprints and vectors.
       */
      connectorWords: Schema.optionalKey(Schema.Literal(true)),
      key: roleKey,
      /** Tokens of this role enter the slice typo vocabulary. */
      typo: Schema.Boolean,
      weightClass: Schema.Literals(CORE_SEARCH_WEIGHT_CLASSES),
    }),
  ).check(
    Schema.isMaxLength(32),
    Schema.makeFilter((roles) => hasUniqueTexts(roles.map(({ key }) => key))),
  ),
  /**
   * The unit is read only as a group beside a page, and a document may require entries of that page's scope
   * (`requiredResourceIds`): it is a candidate of a reader only while each one it requires has an entry in the scope
   * as the page reads it, decided before the group's order and limit. Such a document's visibility depends on the
   * reader, so its text enters no typo vocabulary of the unit. Absent (the only other spelling) keeps every existing
   * profile's fingerprint.
   */
  requiresPageEntries: Schema.optionalKey(Schema.Literal(true)),
}).check(Schema.makeFilter(({ analyzer, language }) => analyzer.kind === 'none' || language === MORPHOLOGY_LANGUAGE));
export type CoreSearchStructuredProfile = typeof CoreSearchStructuredProfileSchema.Type;
export type CoreSearchStructuredProfileInput = typeof CoreSearchStructuredProfileSchema.Encoded;

/** True for a value that satisfies every bound of the profile schema, filters included. */

/** SHA-256 of the canonical JSON of the profile; stored on the scope row and bound into cursors. */
export const coreSearchStructuredProfileFingerprint = (profile: CoreSearchStructuredProfileInput): string =>
  coreSearchStableDigest(profile);

/** Private owner data for a term, never part of a hit. The owner decodes and authenticates its payload. */
export const CoreSearchFacetDictionaryEntrySchema = Schema.Struct({
  facet: facetKey,
  payload: Schema.String.check(representable, Schema.isMinLength(1)),
  term: termValue,
});
export const CoreSearchFacetDictionarySchema = Schema.Struct({
  /** Owner's indexing policy. Every live document, even one without terms, must attest the same binding. */
  binding: CoreSearchDigestSchema,
  entries: Schema.Array(CoreSearchFacetDictionaryEntrySchema),
});

export const CoreSearchStructuredFacetValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(TERM), value: termValue }),
  Schema.Struct({ kind: Schema.Literal('number'), unit: unitKey, value: CoreSearchDecimalSchema }),
]);
export type CoreSearchStructuredFacetValue = typeof CoreSearchStructuredFacetValueSchema.Type;
const structuredFacets = Schema.Array(
  Schema.Struct({
    facet: facetKey,
    values: Schema.NonEmptyArray(CoreSearchStructuredFacetValueSchema),
  }),
).check(Schema.isMaxLength(STRUCTURED_MAX_LEVEL_FACETS));
const structuredMetrics = Schema.Array(
  Schema.Struct({
    key: metricKey,
    value: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('known'), value: CoreSearchDecimalSchema }),
      Schema.Struct({ kind: Schema.Literal('unknown') }),
    ]),
  }),
).check(Schema.isMaxLength(16));
const structuredCodeState = Schema.Literals([CURRENT, HISTORICAL]);

/** A BCP 47 language tag as the owner states it; Core never folds or matches it. */
const localeTag = Schema.String.check(
  Schema.isMaxLength(35),
  Schema.isPattern(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u),
);
/**
 * Where an indexed field value or code comes from: the owner fact and its revision, the locale
 * and the representation locus (page, region, cell or offset, opaque to Core) of the text, and the
 * owner's MATCH and DISPLAY grants of this occurrence. MATCH is the owner's authority to index
 * the value, and what it authorizes depends on the target: on a field it authorizes indexing the
 * text for lexical matching; on a code it authorizes indexing the value for an exact code probe
 * (the owner's governed LOOKUP of an identifier, never lexical matching of it). A document that
 * names a source denying MATCH, on a field or on a code, is refused
 * (`coreSearchStructuredDocumentViolation`); an owner omits an input it may not index rather than
 * submitting it unsourced. DISPLAY, independent of MATCH, decides only whether the reason may be
 * shown and never follows from a successful lookup. A value without a source has no occurrence and
 * is never a reason.
 */
export const CoreSearchFactSourceSchema = Schema.Struct({
  fact: opaqueKey,
  grants: Schema.Struct({ display: Schema.Boolean, match: Schema.Boolean }),
  locale: Schema.optionalKey(localeTag),
  locus: Schema.optionalKey(opaqueKey),
  revision: CoreSearchRevisionSchema,
});
export type CoreSearchFactSource = typeof CoreSearchFactSourceSchema.Type;

const structuredField = Schema.Struct({
  role: roleKey,
  source: Schema.optionalKey(CoreSearchFactSourceSchema),
  text: Schema.String.check(Schema.isMaxLength(STRUCTURED_MAX_FIELD_TEXT_LENGTH), representable),
});
/**
 * The field values of one level. A logical value is one owner value, not one storage row: the
 * number of values of a level has no bound of its own (a category closure or a compatibility
 * member carries as many labels as the owner has), only each value, the profile, the facets, the
 * members and the codes are bounded. Storage splits the values into bounded segments that keep
 * their logical slots.
 */
const structuredFields = Schema.Array(structuredField);

/**
 * Structured content of one projection document. Product-level facets and metrics are inherited by
 * every member; a document without members is evaluated as one virtual member. Category facets
 * carry the full ancestor closure (consumer duty). Code values are consumer-normalized. No text
 * (field text, code target, any key) may contain U+0000: both stores refuse it at decode time,
 * before anything is staged. The bounds are the logical bounds of `model.ts`: the product and
 * every member have the same field and facet bounds. A field value or code may name its fact
 * source; that is what occurrence evidence reports.
 */
export const CoreSearchStructuredDocumentSchema = Schema.Struct({
  codes: Schema.Array(
    Schema.Struct({
      kind: stableKey,
      /** Absent = product-level code. */
      member: Schema.optionalKey(memberKey),
      source: Schema.optionalKey(CoreSearchFactSourceSchema),
      state: structuredCodeState,
      target: CoreSearchBoundedTextSchema.check(representable),
      value: codeValue,
    }),
  ).check(Schema.isMaxLength(STRUCTURED_MAX_CODES)),
  facetDictionary: Schema.optionalKey(CoreSearchFacetDictionarySchema),
  facets: structuredFacets,
  fields: structuredFields,
  members: Schema.Array(
    Schema.Struct({
      facets: structuredFacets,
      fields: structuredFields,
      key: memberKey,
      metrics: structuredMetrics,
    }),
  ).check(Schema.isMaxLength(STRUCTURED_MAX_MEMBERS)),
  metrics: structuredMetrics,
  /** Resource ids of the page's scope the document requires; only under a profile with `requiresPageEntries`. */
  requiredResourceIds: Schema.optionalKey(
    Schema.Array(structuredResourceId).check(
      Schema.isMaxLength(STRUCTURED_MAX_REQUIRED_RESOURCES),
      Schema.makeFilter(hasUniqueTexts),
    ),
  ),
});
export type CoreSearchStructuredDocument = typeof CoreSearchStructuredDocumentSchema.Type;
export type CoreSearchStructuredDocumentInput = typeof CoreSearchStructuredDocumentSchema.Encoded;

type StructuredFacets = CoreSearchStructuredDocument['facets'];
type StructuredFields = CoreSearchStructuredDocument['fields'];
type StructuredMetrics = CoreSearchStructuredDocument['metrics'];

const KEY_SEPARATOR = NUL;
const facetValueIdentity = (value: CoreSearchStructuredFacetValue): string =>
  value.kind === TERM
    ? `t${KEY_SEPARATOR}${value.value}`
    : `n${KEY_SEPARATOR}${value.unit}${KEY_SEPARATOR}${canonicalCoreSearchDecimal(value.value)}`;
const facetsViolate = (facets: StructuredFacets): boolean =>
  !hasUniqueTexts(facets.map(({ facet }) => facet)) ||
  facets.some(({ values }) => !hasUniqueTexts(values.map(facetValueIdentity)));
/** A dictionary names every distinct term of this document exactly once, including member-only terms. */
const dictionaryViolated = ({ facetDictionary, facets, members }: CoreSearchStructuredDocument): boolean => {
  if (facetDictionary === undefined) {
    return false;
  }
  const terms = new Set<string>();
  for (const level of [facets, ...members.map((member) => member.facets)]) {
    for (const { facet, values } of level) {
      for (const value of values) {
        if (value.kind === TERM) {
          terms.add(`${facet}${KEY_SEPARATOR}${value.value}`);
        }
      }
    }
  }
  return (
    facetDictionary.entries.length !== terms.size ||
    facetDictionary.entries.some(({ facet, term }) => !terms.delete(`${facet}${KEY_SEPARATOR}${term}`))
  );
};
const fieldsViolate = (fields: StructuredFields, roles: ReadonlySet<string>): boolean =>
  fields.some(({ role }) => !roles.has(role));
const metricsViolate = (metrics: StructuredMetrics, declared: ReadonlySet<string>): boolean =>
  !hasUniqueTexts(metrics.map(({ key }) => key)) || metrics.some(({ key }) => !declared.has(key));

const fieldsDenyMatch = (fields: StructuredFields): boolean =>
  fields.some(({ source }) => source !== undefined && !source.grants.match);
/** Whether any field value of any level or any code names a source whose owner denies MATCH. */
const deniesMatch = (document: CoreSearchStructuredDocument): boolean =>
  fieldsDenyMatch(document.fields) ||
  document.members.some(({ fields }) => fieldsDenyMatch(fields)) ||
  document.codes.some(({ source }) => source !== undefined && !source.grants.match);

/**
 * Bounds a schema cannot express, checked against the registered profile. Returns the reason of
 * the first violation, or `undefined` when these checks pass. A document that passes them and the
 * schema is legal: storage segments it and never refuses or cuts it for a storage bound. Numeric
 * facet values are compared in canonical form, so `1.5` and `1.50` repeat a value.
 * A code is identified by (kind, value, state, target), the key of the stored code row: the same
 * code on one target may not be listed again for another member. No field value or code may name
 * a source that denies MATCH: a fact without the owner's authority to match is not indexed.
 */
export const coreSearchStructuredDocumentViolation = (
  document: CoreSearchStructuredDocument,
  profile: CoreSearchStructuredProfile,
): string | undefined => {
  const roles = new Set<string>(profile.roles.map(({ key }) => key));
  const metrics = new Set<string>(profile.metrics);
  const members = new Set<string>(document.members.map(({ key }) => key));
  if (members.size !== document.members.length) {
    return 'Core Search structured document repeats a member key';
  }
  if (fieldsViolate(document.fields, roles) || document.members.some(({ fields }) => fieldsViolate(fields, roles))) {
    return 'Core Search structured document uses a field role its profile does not declare';
  }
  if (
    metricsViolate(document.metrics, metrics) ||
    document.members.some((member) => metricsViolate(member.metrics, metrics))
  ) {
    return 'Core Search structured document repeats a metric or uses one its profile does not declare';
  }
  if (facetsViolate(document.facets) || document.members.some(({ facets }) => facetsViolate(facets))) {
    return 'Core Search structured document repeats a facet or a facet value';
  }
  if (dictionaryViolated(document)) {
    return 'Core Search structured facet dictionary differs from the indexed terms';
  }
  if (document.codes.some(({ member }) => member !== undefined && !members.has(member))) {
    return 'Core Search structured document binds a code to an unknown member';
  }
  if (
    !hasUniqueTexts(
      document.codes.map(({ kind, state, target, value }) => coreSearchStableJson([kind, value, state, target])),
    )
  ) {
    return 'Core Search structured document repeats a code';
  }
  if (deniesMatch(document)) {
    return 'Core Search structured document indexes a value or code whose source denies MATCH';
  }
  if (document.requiredResourceIds !== undefined && profile.requiresPageEntries !== true) {
    return 'Core Search structured document requires page entries its profile does not read';
  }
  return undefined;
};

const structuredBound = Schema.Struct({ inclusive: Schema.Boolean, value: CoreSearchDecimalSchema });
/**
 * Which members a product metric is computed over, independent of the order:
 * - `matching`: the paths that satisfy the text or code condition (every path in browse) and pass
 *   every filter other than metric ranges (MATCHING_SELECTIONS);
 * - `all`: every member of the document, whatever the text, codes and filters (PRODUCT_LEVEL).
 * The metric is the minimum over that set and is unknown when any member of the set is unknown.
 * A product with red at 100 and blue at 500, filtered to blue with a maximum of 200, is a hit
 * under `all` (minimum 100) and is not one under `matching` (minimum 500).
 */
const metricMembers = Schema.Literals([MATCHING, ALL]);
export type CoreSearchStructuredMetricMembers = typeof metricMembers.Type;
/**
 * Filters are AND-ed; values inside one `terms` filter are OR-ed and distinct. All member-level conditions must
 * hold on ONE member. `range` never converts units. `metric-range` applies to the product metric
 * over the members its `members` policy selects; an unknown metric never matches.
 */
export const CoreSearchStructuredFilterSchema = Schema.Union([
  Schema.Struct({
    facet: facetKey,
    kind: Schema.Literal(TERMS),
    values: Schema.NonEmptyArray(termValue).check(Schema.isMaxLength(50), Schema.makeFilter(hasUniqueTexts)),
  }),
  Schema.Struct({
    facet: facetKey,
    kind: Schema.Literal(RANGE),
    max: Schema.optionalKey(structuredBound),
    min: Schema.optionalKey(structuredBound),
    unit: unitKey,
  }),
  Schema.Struct({
    kind: Schema.Literal(METRIC_RANGE),
    max: Schema.optionalKey(structuredBound),
    members: metricMembers,
    metric: metricKey,
    min: Schema.optionalKey(structuredBound),
  }),
]);
export type CoreSearchStructuredFilter = typeof CoreSearchStructuredFilterSchema.Type;

const isStrictlyAscending = (boundaries: readonly string[]): boolean =>
  boundaries.every(
    (boundary, index) => index === 0 || compareCoreSearchDecimal(boundaries[index - 1] ?? boundary, boundary) < 0,
  );
const countBuckets = Schema.optionalKey(
  Schema.Array(CoreSearchDecimalSchema).check(Schema.isMaxLength(32), Schema.makeFilter(isStrictlyAscending)),
);
export const CORE_SEARCH_MAX_COUNT_TARGETS = 20;
export const CORE_SEARCH_MAX_TERM_BUCKETS = 500;

/**
 * Prospective counts: the count of a value is the size of the real result with that value added
 * to its own facet. `terms` without `values` returns the top `limit` values by count descending,
 * then value ascending in `compareCoreSearchText` order; listed `values` are distinct. Without
 * `values`, candidates are only values carried by live paths (text or code matches, or every
 * path in browse) passing all filters except this count’s own; only positive counts surface. `buckets`
 * are strictly ascending boundaries (compared numerically, so `60` and `60.0` repeat one); bucket i
 * covers [b(i-1), b(i)), the first bucket is unbounded below and the last unbounded above. A
 * `metric-range` count uses the product metric over the members its `members` policy selects,
 * recomputed for every hypothetical filter set.
 */
export const CoreSearchStructuredCountRequestSchema = Schema.Union([
  Schema.Struct({
    facet: facetKey,
    kind: Schema.Literal(TERMS),
    limit: Schema.Int.check(Schema.isBetween({ maximum: CORE_SEARCH_MAX_TERM_BUCKETS, minimum: 1 })),
    values: Schema.optionalKey(
      Schema.NonEmptyArray(termValue).check(Schema.isMaxLength(200), Schema.makeFilter(hasUniqueTexts)),
    ),
  }),
  Schema.Struct({ buckets: countBuckets, facet: facetKey, kind: Schema.Literal(RANGE), unit: unitKey }),
  Schema.Struct({
    buckets: countBuckets,
    kind: Schema.Literal(METRIC_RANGE),
    members: metricMembers,
    metric: metricKey,
  }),
]);
export type CoreSearchStructuredCountRequest = typeof CoreSearchStructuredCountRequestSchema.Type;

/** Highest pin position. */
const MAX_PIN_ORDER = 19;
const rankSelector = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('resources'),
    resourceIds: Schema.NonEmptyArray(structuredResourceId).check(Schema.isMaxLength(100)),
  }),
  Schema.Struct({ facet: facetKey, kind: Schema.Literal(TERM), value: termValue }),
]);
/**
 * Boost and bury move a hit across ordinary tiers, never across the protected current-code tier.
 * A pin places a hit that already matches first among non-protected hits, in `order`. No
 * adjustment changes membership or counts; all are bypassed under a non-relevance order.
 */
export const CoreSearchRankAdjustmentSchema = Schema.Union([
  Schema.Struct({
    amount: Schema.Int.check(Schema.isBetween({ maximum: 1_000_000, minimum: 1 })),
    kind: Schema.Literals(['boost', 'bury']),
    selector: rankSelector,
  }),
  Schema.Struct({
    kind: Schema.Literal('pin'),
    order: Schema.Int.check(Schema.isBetween({ maximum: MAX_PIN_ORDER, minimum: 0 })),
    resourceId: structuredResourceId,
  }),
]);
export type CoreSearchRankAdjustment = typeof CoreSearchRankAdjustmentSchema.Type;

export const CORE_SEARCH_LEXICAL_TIER_MECHANISMS = ['direct', 'morphology', 'synonym', 'typo'] as const;
export type LexicalTierMechanism = (typeof CORE_SEARCH_LEXICAL_TIER_MECHANISMS)[number];
/** The ordinary tiers a consumer may permute. The current exact code tier is protected and fixed. */
export const CORE_SEARCH_TIER_MECHANISMS = [
  'exact_title',
  'historical_code',
  ...CORE_SEARCH_LEXICAL_TIER_MECHANISMS,
] as const;
export type CoreSearchTierMechanism = (typeof CORE_SEARCH_TIER_MECHANISMS)[number];

const orderDirection = Schema.Literals([ASC, DESC]);
const classWeight = Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 }));
const tierPermutation = Schema.Array(Schema.Literals(CORE_SEARCH_TIER_MECHANISMS)).check(
  Schema.makeFilter(
    (priorities) => priorities.length === CORE_SEARCH_TIER_MECHANISMS.length && hasUniqueTexts(priorities),
  ),
);
const pinsAreDistinct = (adjustments: readonly CoreSearchRankAdjustment[]): boolean => {
  const pins = adjustments.flatMap((adjustment) => (adjustment.kind === 'pin' ? [adjustment] : []));
  return (
    hasUniqueTexts(pins.map(({ resourceId }) => resourceId)) &&
    new Set(pins.map(({ order }) => order)).size === pins.length
  );
};
/**
 * `relevance`: `priorities` lists all six ordinary tiers once, best first; `classWeights` are the
 * query-time weights of the index-time weight classes. `metric`: unknown values last in either
 * direction; `members` selects the metric over the matching members or over all members.
 * Metric ties (including two unknown values) break by resource id, never by title.
 * `name`: folded title key, then title, in `compareCoreSearchText` order, both ascending or both
 * descending; `{ kind: 'name' }` without a direction decodes to ascending, so the implicit and the
 * explicit ascending request are one value and one cursor fingerprint.
 * The resource id, and after it in a staff corpus the unit key, are the last tie-breaks and ascend
 * in every order and direction.
 */
const CoreSearchStructuredRelevanceOrderSchema = Schema.Struct({
  adjustments: Schema.Array(CoreSearchRankAdjustmentSchema).check(
    Schema.isMaxLength(64),
    Schema.makeFilter(pinsAreDistinct),
  ),
  classWeights: Schema.Struct({ A: classWeight, B: classWeight, C: classWeight, D: classWeight }),
  kind: Schema.Literal(RELEVANCE),
  priorities: tierPermutation,
});
export const CoreSearchStructuredOrderSchema = Schema.Union([
  CoreSearchStructuredRelevanceOrderSchema,
  Schema.Struct({
    direction: orderDirection,
    kind: Schema.Literal(METRIC),
    members: metricMembers,
    metric: metricKey,
  }),
  Schema.Struct({
    direction: orderDirection.pipe(Schema.withDecodingDefaultKey(Effect.succeed(ASC))),
    kind: Schema.Literal('name'),
  }),
]);
export type CoreSearchStructuredOrder = typeof CoreSearchStructuredOrderSchema.Type;
export type CoreSearchStructuredOrderInput = typeof CoreSearchStructuredOrderSchema.Encoded;
export type CoreSearchStructuredOrderDirection = typeof orderDirection.Type;

/**
 * The opaque row handle of one hit: a canonical lowercase UUID identifying the entry inside its
 * scope (the stored entry id; a stable per-entry handle in the memory generation). It is not an
 * ordinal of the sorted results and carries no order component: the order of the anchor is
 * derived again, inside the same authorized, filtered and ranked read, from the entry itself.
 */
export const CoreSearchStructuredRowIdSchema = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
).pipe(Schema.brand('CoreSearchStructuredRowId'));
/** Keyset position of one hit: its row handle. */
export const CoreSearchStructuredCursorKeySchema = Schema.Struct({ rowId: CoreSearchStructuredRowIdSchema });
export type CoreSearchStructuredCursorKey = typeof CoreSearchStructuredCursorKeySchema.Type;
export type CoreSearchStructuredCursorKeyInput = typeof CoreSearchStructuredCursorKeySchema.Encoded;

/**
 * What a page was read from: the active scope, its revisions and the request fingerprint. A
 * cursor is valid only for the same basis; otherwise the client restarts.
 */
export const CoreSearchStructuredPageBasisSchema = Schema.Struct({
  activeRevision: CoreSearchRevisionSchema,
  fingerprint: CoreSearchDigestSchema,
  invalidationRevision: CoreSearchRevisionSchema,
  scopeId: CoreSearchStructuredScopeIdSchema,
});
export type CoreSearchStructuredPageBasis = typeof CoreSearchStructuredPageBasisSchema.Encoded;

const CURSOR_VERSION = 2;
/**
 * Opaque continuation: the basis of the page plus the row handle of the hit to continue after. The
 * read resolves the handle at the pinned basis; a changed basis, or an anchor that is removed, no
 * longer visible or no longer matching, means the client restarts.
 */
export const CoreSearchStructuredCursorSchema = Schema.Struct({
  ...CoreSearchStructuredPageBasisSchema.fields,
  key: CoreSearchStructuredCursorKeySchema,
  version: Schema.Literal(CURSOR_VERSION),
});
export type CoreSearchStructuredCursor = typeof CoreSearchStructuredCursorSchema.Type;
export type CoreSearchStructuredCursorInput = typeof CoreSearchStructuredCursorSchema.Encoded;

/** The cursor that continues a read after any returned hit: `page.basis` plus `hit.key`. */
export const coreSearchStructuredCursorAfter = (
  basis: CoreSearchStructuredPageBasis,
  key: CoreSearchStructuredCursorKeyInput,
): CoreSearchStructuredCursorInput => ({ ...basis, key, version: CURSOR_VERSION });

/** A range filter is unique per facet; a range count is unique per (facet, unit), as a count reads one unit. */
const filterTarget = (filter: CoreSearchStructuredFilter): string => {
  if (filter.kind === TERMS) {
    return coreSearchStableJson([filter.kind, filter.facet]);
  }
  return filter.kind === RANGE
    ? coreSearchStableJson([filter.kind, filter.facet])
    : coreSearchStableJson([filter.kind, filter.metric]);
};
const countTarget = (count: CoreSearchStructuredCountRequest): string => {
  if (count.kind === TERMS) {
    return coreSearchStableJson([count.kind, count.facet]);
  }
  return count.kind === RANGE
    ? coreSearchStableJson([count.kind, count.facet, count.unit])
    : coreSearchStableJson([count.kind, count.metric]);
};
const hasDistinctFilterTargets = (filters: readonly CoreSearchStructuredFilter[]): boolean =>
  hasUniqueTexts(filters.map(filterTarget));
const hasDistinctCountTargets = (counts: readonly CoreSearchStructuredCountRequest[]): boolean =>
  hasUniqueTexts(counts.map(countTarget));

/** Every use of one metric in a request (filter, count, order) names the same member policy. */
const metricPoliciesAgree = (
  uses: readonly (CoreSearchStructuredFilter | CoreSearchStructuredCountRequest | CoreSearchStructuredOrder)[],
): boolean => {
  const policies = uses.flatMap((use) =>
    use.kind === METRIC_RANGE || use.kind === METRIC ? [{ members: use.members, metric: use.metric }] : [],
  );
  return policies.every(({ members, metric }) =>
    policies.every((other) => other.metric !== metric || other.members === members),
  );
};

/**
 * One page of a structured read. Browse = neither `lexical` nor `codes`; a relevance order needs
 * `lexical` or `codes`. At most one filter per facet and per metric; one count request per facet,
 * per (facet, unit) and per metric; the filter, the count request and the order of one metric share one `members`
 * policy; code probes are distinct. The request carries no row-visibility input: the slice is
 * the visibility partition (see `validateCoreSearchStructuredDocument`). `binding` is an opaque consumer string (configuration, lexicon and disclosure
 * revisions) bound into the cursor fingerprint. `lexical.query` is the raw query used for the
 * exact-title tier; it is never persisted or logged.
 */
export const CoreSearchStructuredPageRequestSchema = Schema.Struct({
  after: Schema.optionalKey(CoreSearchStructuredCursorSchema),
  binding: Schema.String.check(Schema.isMaxLength(300)),
  codes: Schema.optionalKey(
    Schema.Struct({
      compatibility: Schema.Literals([STRICT, BROAD]),
      /** Each probe also finds the codes it starts (`code-prefix.ts`), as a code is typed. */
      prefix: Schema.Boolean,
      probes: Schema.NonEmptyArray(codeValue).check(Schema.isMaxLength(8), Schema.makeFilter(hasUniqueTexts)),
    }),
  ),
  counts: Schema.Array(CoreSearchStructuredCountRequestSchema).check(
    Schema.isMaxLength(CORE_SEARCH_MAX_COUNT_TARGETS),
    Schema.makeFilter(hasDistinctCountTargets),
  ),
  filters: Schema.Array(CoreSearchStructuredFilterSchema).check(
    Schema.isMaxLength(20),
    Schema.makeFilter(hasDistinctFilterTargets),
  ),
  include: Schema.Struct({
    /**
     * Attribute the boosts and buries of the order to each hit (`CoreSearchStructuredHit.adjustments`). Only a staff
     * explanation asks for it; without it the read runs exactly the statements it runs otherwise.
     */
    adjustments: Schema.optionalKey(Schema.Literal(true)),
    matchedMembers: Schema.Int.check(Schema.isBetween({ maximum: 50, minimum: 0 })),
    total: Schema.Boolean,
  }),
  lexical: Schema.optionalKey(
    Schema.Struct({
      query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200), representable),
      request: LexicalRequestSchema,
    }),
  ),
  order: CoreSearchStructuredOrderSchema,
  pageSize: Schema.Int.check(Schema.isBetween({ maximum: 200, minimum: 1 })),
  profileFingerprint: CoreSearchDigestSchema,
  unit: CoreSearchProjectionUnitSchema,
}).check(
  Schema.makeFilter(
    ({ codes, lexical, order }) => order.kind !== RELEVANCE || lexical !== undefined || codes !== undefined,
  ),
  Schema.makeFilter(({ counts, filters, order }) => metricPoliciesAgree([...filters, ...counts, order])),
);
export type CoreSearchStructuredPageRequest = typeof CoreSearchStructuredPageRequestSchema.Type;
export type CoreSearchStructuredPageRequestInput = typeof CoreSearchStructuredPageRequestSchema.Encoded;

/** A read names at most this many group pages beside its page (Categories and Content). */
export const CORE_SEARCH_MAX_GROUP_PAGES = 2;
/** The most hits one group page returns. */
export const CORE_SEARCH_MAX_GROUP_PAGE_SIZE = 24;
/** The most resource ids one group page withholds (`withheld`): as many as one document may require. */
export const CORE_SEARCH_MAX_GROUP_WITHHELD = STRUCTURED_MAX_REQUIRED_RESOURCES;

/**
 * One group page read beside a page, in the same snapshot (`CoreSearchStructuredStoreService.queryPage`): a
 * lexical page of another unit in relevance order, with no cursor, total, counts, filters, codes, rank
 * adjustments or match details, so its read needs no dictionary lookup and no details statement.
 * `lexical.request` is compiled against the group unit's own profile and slice.
 */
export const CoreSearchStructuredGroupPageRequestSchema = Schema.Struct({
  binding: Schema.String.check(Schema.isMaxLength(300)),
  lexical: Schema.Struct({
    query: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200), representable),
    request: LexicalRequestSchema,
  }),
  /** Relevance without rank adjustments: merchandising applies to the page only. */
  order: CoreSearchStructuredRelevanceOrderSchema.check(
    Schema.makeFilter(({ adjustments }) => adjustments.length === 0),
  ),
  pageSize: Schema.Int.check(Schema.isBetween({ maximum: CORE_SEARCH_MAX_GROUP_PAGE_SIZE, minimum: 1 })),
  profileFingerprint: CoreSearchDigestSchema,
  unit: CoreSearchProjectionUnitSchema,
  /**
   * Resource ids of the page's scope the reader withholds: a document that requires any of them is no candidate,
   * excluded before order and limit exactly as one whose requirement the page's scope does not hold. Only a unit whose
   * profile `requiresPageEntries` takes it; absent, the read is the one without it.
   */
  withheld: Schema.optionalKey(
    Schema.NonEmptyArray(structuredResourceId).check(
      Schema.isMaxLength(CORE_SEARCH_MAX_GROUP_WITHHELD),
      Schema.makeFilter(hasUniqueTexts),
    ),
  ),
});
export type CoreSearchStructuredGroupPageRequest = typeof CoreSearchStructuredGroupPageRequestSchema.Type;
export type CoreSearchStructuredGroupPageRequestInput = typeof CoreSearchStructuredGroupPageRequestSchema.Encoded;

/** The group pages of one read, in request order, and each group unit once. */
export const CoreSearchStructuredGroupPageRequestsSchema = Schema.Array(
  CoreSearchStructuredGroupPageRequestSchema,
).check(
  Schema.isMaxLength(CORE_SEARCH_MAX_GROUP_PAGES),
  Schema.makeFilter((groups) => hasUniqueTexts(groups.map(({ unit }) => coreSearchStableJson(unit)))),
);

/**
 * The page request of one group: the group request with no cursor, total, counts, filters or details. What it
 * withholds is no part of a page request; the store applies it to the group's candidates.
 */
export const coreSearchStructuredGroupPageRequest = ({
  binding,
  lexical,
  order,
  pageSize,
  profileFingerprint,
  unit,
}: CoreSearchStructuredGroupPageRequest): CoreSearchStructuredPageRequest => ({
  binding,
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: false },
  lexical,
  order,
  pageSize,
  profileFingerprint,
  unit,
});

/** One group page: its basis and its hits, best first, at most the requested page size. */
export interface CoreSearchStructuredGroupPage {
  readonly basis: CoreSearchStructuredPageBasis;
  readonly hits: readonly CoreSearchProjectionHit[];
}

export type CoreSearchStructuredCodeState = typeof structuredCodeState.Type;
export type CoreSearchStructuredCodeCompatibility = typeof STRICT | typeof BROAD;

export interface CoreSearchStructuredCodeMatch {
  readonly kind: string;
  /** Absent = product-level code. */
  readonly member?: string;
  readonly state: CoreSearchStructuredCodeState;
  readonly target: string;
}
/**
 * What one occurrence row is incident on: a text field value or a code. A field target is stated
 * inside its own role on its level and never depends on the text of another role: its logical
 * positions are the role span's first indexed position plus `from` to `to`.
 */
export type CoreSearchStructuredOccurrenceTarget =
  | {
      /** Offset of the value's first indexed position from the first indexed position of its role. */
      readonly from: number;
      readonly kind: 'field';
      /** The level whose role span the offsets are in: the product, or the member of `members`. */
      readonly level: 'member' | 'product';
      readonly role: string;
      /** Offset of the value's last indexed position from the first indexed position of its role, inclusive. */
      readonly to: number;
      /** Index of the value among the values of its role on its level. */
      readonly value: number;
    }
  | {
      readonly code: {
        readonly kind: string;
        readonly state: CoreSearchStructuredCodeState;
        readonly target: string;
        readonly value: string;
      };
      readonly kind: 'code';
    };
/**
 * One occurrence of a declared fact source: the members it is incident on (ordinals, inclusive;
 * a product-level value is incident on every path), what it is incident on, and the source. A
 * product-level text inherited by 1,000 members is one occurrence with 1,000 logical incidences.
 */
export interface CoreSearchStructuredOccurrence {
  readonly fact: string;
  readonly grants: { readonly display: boolean; readonly match: boolean };
  readonly locale?: string;
  readonly locus?: string;
  readonly members: { readonly from: number; readonly to: number };
  readonly revision: string;
  readonly target: CoreSearchStructuredOccurrenceTarget;
}
/**
 * Occurrence evidence of one reason, decided over ALL qualifying occurrences (incident on a
 * matched path, satisfying the consulted operand), never over a truncated sample. Occurrences that
 * differ only in their positions or in their value slot are one reason; a different member
 * incidence or a different DISPLAY grant is another reason. `unique` carries the first qualifying
 * occurrence in document order; whether it may be shown is its DISPLAY grant. `ambiguous` carries
 * the first qualifying occurrence of EVERY distinct reason (two or more), in document order: Core
 * does not know which of them the consumer's caller may see, so it never bounds them, and a
 * consumer that names some must first set aside those its caller may not see.
 */
export type CoreSearchStructuredOccurrenceDecision =
  | { readonly kind: 'ambiguous'; readonly occurrences: readonly CoreSearchStructuredOccurrence[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'unique'; readonly occurrence: CoreSearchStructuredOccurrence };

/**
 * What matched one lexical slot. `mechanism` is `synonym` for an approved rule edge, otherwise the
 * worst token mechanism of the original edge (word-prefix belongs to `direct`; `prefixRoles` tells
 * it apart). `roles` are the profile roles whose own field text satisfies that edge, in profile
 * role order, never empty: two roles that share a weight class stay apart. `synonym` names the
 * approved rule and is present exactly when the mechanism is `synonym`.
 */
export interface CoreSearchStructuredSlotEvidence {
  readonly mechanism: LexicalTierMechanism;
  /**
   * Occurrence evidence of the slot, one decision per entry of `roles` in the same order: over
   * every field occurrence of that role on every matched path that satisfies the slot's consulted
   * operand, never a sample or the first displayable one. Present exactly when the document
   * declares occurrences.
   */
  readonly occurrences?: readonly CoreSearchStructuredOccurrenceDecision[];
  /**
   * The roles of `roles`, in the same order, whose text satisfies the slot's edge only through a
   * word prefix of a query token: without the prefix operands the edge does not hold on them.
   * Present, never empty, only when the mechanism is `direct`. It is evidence only: the mechanism,
   * the tier and the rank of the hit stay those of `direct`.
   */
  readonly prefixRoles?: readonly string[];
  readonly roles: readonly string[];
  readonly synonym?: { readonly ruleRef: string; readonly ruleRevision: string };
}
export interface CoreSearchStructuredHit {
  /**
   * Present exactly when the request includes `adjustments`: the indexes in `order.adjustments`, ascending, of the
   * boosts and buries applied to the hit, whose selector holds on the same matched paths as the rank decides it. They
   * are the terms of the hit's adjustment sum before its clamp to plus or minus `STRUCTURED_MAX_ADJUSTMENT`, so a
   * clamped sum leaves some of them without effect, and a pinned hit is ordered by its pin whatever they sum to. Empty
   * for a protected hit, whose rank ignores adjustments, and under an order without them. A pin is `pinned`.
   */
  readonly adjustments?: readonly number[];
  readonly codeMatches: readonly CoreSearchStructuredCodeMatch[];
  /**
   * Occurrence evidence of the code matches over the code occurrences behind `codeMatches`;
   * present exactly when the document declares occurrences and the hit has a code match.
   */
  readonly codeOccurrence?: CoreSearchStructuredOccurrenceDecision;
  /**
   * Present when `codeMatches` are the codes a probe starts, not codes equal to one: the hit has no
   * exact code match on its matched paths, only a prefix one. Such a hit is never protected and has
   * no tier of its own; it ranks after every tiered hit.
   */
  readonly codePrefix?: true;
  readonly document: CoreSearchProjectionHit;
  /**
   * Present when the visible title equals the query (`profile.exactTitle`) but the order ranks the
   * hit by a tier it ranks above the exact title (`structuredExactTitleBelow`). A `tier` of
   * `exact_title` implies it; `coreSearchStructuredExactTitle` reads both.
   */
  readonly exactTitle?: true;
  /** A different matched member contributes its own text to a complete lexical match, before member capping. */
  readonly hasCompetingMemberText?: boolean;
  /**
   * Row handle of this hit. `coreSearchStructuredCursorAfter(page.basis, hit.key)` continues the
   * read after it, so a consumer that drops hits can resume from the last one it returned.
   */
  readonly key: CoreSearchStructuredCursorKeyInput;
  /**
   * Keys of the members that satisfy the text or code condition (every member in browse) and pass
   * every filter, in member order, capped by `include.matchedMembers`.
   */
  readonly matchedMembers: readonly string[];
  /**
   * The order metric under a metric order; otherwise the metric of the first `metric-range` filter
   * in request order; otherwise absent. Either is computed over the members its `members` policy
   * selects. `value` is canonical decimal text; absent = unknown.
   */
  readonly metric?: { readonly key: string; readonly value?: string };
  /** True only for a hit a relevance pin places, outside the protected tier. */
  readonly pinned: boolean;
  /** True only for a current exact code match under a relevance order. */
  readonly protected: boolean;
  /**
   * Text evidence, present exactly when the hit satisfies a lexical tier formula: one entry per
   * `lexical.request.slots` entry, in slot order, for the edges of one coherent path through the
   * query (a multi-slot synonym edge repeats on each slot it covers). Under the Core tier order it
   * is taken on the first matched member that reaches the hit's best lexical level. Under any other
   * order it states what the Core order would: the most specific mechanism that holds on the
   * visible text of a matched member, the evidence member or one a caller-visible field occurrence
   * is recorded on, whichever member the order ranked the hit by. Weight classes are scoring data
   * and are not evidence.
   */
  readonly slots?: readonly CoreSearchStructuredSlotEvidence[];
  /** Best ordinary tier of the hit; absent in browse. */
  readonly tier?: CoreSearchTierMechanism;
}
/**
 * The visible title of the hit equals the query, whatever tier order ranked it: the title's match
 * reason is the exact title.
 */
export const coreSearchStructuredExactTitle = (hit: Pick<CoreSearchStructuredHit, 'exactTitle' | 'tier'>): boolean =>
  hit.tier === 'exact_title' || hit.exactTitle === true;

export interface CoreSearchStructuredCountBucket {
  readonly count: number;
  /** Inclusive lower boundary; absent = unbounded. */
  readonly from?: string;
  /** Exclusive upper boundary; absent = unbounded. */
  readonly to?: string;
}
export type CoreSearchStructuredCount =
  | {
      readonly facet: string;
      readonly kind: typeof TERMS;
      readonly values: readonly { readonly count: number; readonly value: string }[];
    }
  | {
      readonly buckets?: readonly CoreSearchStructuredCountBucket[];
      readonly facet: string;
      readonly kind: typeof RANGE;
      readonly max?: string;
      readonly min?: string;
      readonly unit: string;
    }
  | {
      readonly buckets?: readonly CoreSearchStructuredCountBucket[];
      readonly kind: typeof METRIC_RANGE;
      readonly max?: string;
      readonly metric: string;
      readonly min?: string;
    };
export interface CoreSearchStructuredPage {
  /** Always present, also on the last or an empty page, so the consumer can re-check currentness. */
  readonly basis: CoreSearchStructuredPageBasis;
  /** One entry per count request, in request order. */
  readonly counts: readonly CoreSearchStructuredCount[];
  /**
   * The group pages the read named, in request order, read in the snapshot of the page; absent when the read
   * named none.
   */
  readonly groups?: readonly CoreSearchStructuredGroupPage[];
  readonly hits: readonly CoreSearchStructuredHit[];
  /** Present exactly when a hit follows the last one of this page; equals the cursor after it. */
  readonly next?: CoreSearchStructuredCursorInput;
  /** Present only when `include.total` is true. */
  readonly total?: number;
}

export interface CoreSearchStructuredRetireInput {
  /** Upper bound of rows deleted by this call; at most 10,000. */
  readonly maxRows: number;
  readonly unit: typeof CoreSearchProjectionUnitSchema.Type;
}
export interface CoreSearchStructuredRetireResult {
  readonly deletedRows: number;
  /** False while superseded or abandoned generations still hold rows. */
  readonly done: boolean;
}

export const CoreSearchFacetDictionaryRequestSchema = Schema.Struct({
  binding: CoreSearchDigestSchema,
  profileFingerprint: CoreSearchDigestSchema,
  unit: CoreSearchProjectionUnitSchema,
});

/**
 * Trusted owner evidence, never part of the caller's request. Both reads must prove the exact
 * active publication, then use only its independently approved subset (which may be empty).
 */
export interface CoreSearchStructuredReadConstraint extends Pick<
  CoreSearchGenerationState,
  'activeGenerationKey' | 'activeRevision' | 'invalidationRevision'
> {
  readonly publishedResourceIds: readonly string[];
  readonly resourceIds: readonly string[];
}

export const CoreSearchStructuredReadResourceIdsSchema = Schema.Array(structuredResourceId).check(
  Schema.isMaxLength(30),
  Schema.makeFilter(hasUniqueTexts),
);

export const matchesStructuredReadFence = (
  constraint: CoreSearchStructuredReadConstraint,
  active: {
    readonly activeGenerationKey: string;
    readonly activeRevision: bigint | string;
    readonly invalidationRevision: bigint | string;
  },
): boolean =>
  constraint.activeGenerationKey === active.activeGenerationKey &&
  constraint.activeRevision === active.activeRevision.toString() &&
  constraint.invalidationRevision === active.invalidationRevision.toString();

export interface CoreSearchStructuredStoreService {
  /**
   * Reads one page of the active generation. A closed fence, a profile or analyzer mismatch is
   * `CoreSearchProjectionUnavailable`; a foreign or stale cursor is `CoreSearchProjectionInvalid`.
   * `groups` names up to two group pages of other units, read in the same snapshot after the page
   * (`page.groups`); any closed group unit fails the whole read the same way. The constraint binds the page, and a
   * group unit whose profile `requiresPageEntries` keeps only the documents whose required entries the page's scope
   * holds as the constraint narrows it. A unit with `requiresPageEntries` is never read as the page.
   */
  readonly queryPage: (
    request: CoreSearchStructuredPageRequestInput,
    scope: OperationalScope,
    constraint?: CoreSearchStructuredReadConstraint,
    groups?: readonly CoreSearchStructuredGroupPageRequestInput[],
  ) => Effect.Effect<
    CoreSearchStructuredPage,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError | LexicalFailure
  >;
  /** Distinct private terms of active public entries only. Null means missing or mixed policy, never an empty set. */
  readonly readFacetDictionary: (
    request: typeof CoreSearchFacetDictionaryRequestSchema.Encoded,
    scope: OperationalScope,
    constraint?: CoreSearchStructuredReadConstraint,
  ) => Effect.Effect<
    {
      readonly basis: Omit<CoreSearchStructuredPageBasis, 'fingerprint'>;
      readonly entries: (typeof CoreSearchFacetDictionarySchema.Type)['entries'] | null;
    },
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError
  >;
  /** Deletes one bounded batch of generations that are neither active nor staging. */
  readonly retireGenerations: (
    input: CoreSearchStructuredRetireInput,
    context: OutboxWorkerHandlerContext,
  ) => Effect.Effect<
    CoreSearchStructuredRetireResult,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError
  >;
}

export class CoreSearchStructuredStore extends Context.Service<
  CoreSearchStructuredStore,
  CoreSearchStructuredStoreService
>()('@app/core-runtime/search/structured/contracts/CoreSearchStructuredStore') {}
