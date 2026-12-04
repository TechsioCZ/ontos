import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { Context, Effect, Order, Predicate, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { OperationalScope } from '../../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import { LexicalRequestSchema, MorphologyIdentitySchema } from '../lexical/contracts.ts';
import type { LexicalFailure } from '../lexical/contracts.ts';
import type {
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

export const CoreSearchBoundedTextSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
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

const codePoints = (text: string): readonly number[] => Array.from(text, (character) => character.codePointAt(0) ?? 0);

/**
 * The one text order of Core Search: by Unicode code point. It equals the byte order of UTF-8 and
 * therefore PostgreSQL `COLLATE "C"`; it differs from JavaScript string comparison (UTF-16 code
 * units) whenever a supplementary character meets one in U+E000 to U+FFFF. Every text cursor part,
 * count value tie-break, typo term tie-break and snapshot order uses this comparator.
 */
export const compareCoreSearchText = (left: string, right: string): -1 | 0 | 1 => {
  const a = codePoints(left);
  const b = codePoints(right);
  const differing = a.findIndex((point, index) => point !== b[index]);
  return differing === -1 || differing >= b.length
    ? Order.Number(a.length, b.length)
    : Order.Number(a[differing] ?? 0, b[differing] ?? 0);
};

const encodeJsonValue = Schema.encodeUnknownResult(Schema.fromJsonString(Schema.Any));

/** Canonical JSON for digests only: object keys in code-unit order, `undefined` members dropped, arrays in order. */
export const coreSearchStableJson = (value: UnparsedStableJsonInput): string => {
  if (Array.isArray(value)) {
    return `[${value.map(coreSearchStableJson).join(',')}]`;
  }
  if (Predicate.isObject(value)) {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => Order.String(left, right))
      .map(([key, entry]) => `${Result.getOrThrow(encodeJsonValue(key))}:${coreSearchStableJson(entry)}`)
      .join(',')}}`;
  }
  return Result.getOrThrow(encodeJsonValue(value));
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
const codeValue = opaqueKey;
const termValue = opaqueKey;
const unitKey = opaqueKey;

const hasUniqueTexts = (values: readonly string[]): boolean => new Set(values).size === values.length;

export const CORE_SEARCH_WEIGHT_CLASSES = ['A', 'B', 'C', 'D'] as const;
export type CoreSearchWeightClass = (typeof CORE_SEARCH_WEIGHT_CLASSES)[number];

/**
 * Index-time profile. Any change needs a new generation; a read or a change whose fingerprint
 * differs from the active scope is refused. `roles` order is the position-budget order; `metrics`
 * order is the positional layout of every metric array. A morphology analyzer needs language `cs`.
 * A profile is trusted only after it decodes against this schema.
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
  formatVersion: Schema.Literal(1),
  language: Schema.Literals(STRUCTURED_LANGUAGES),
  metrics: Schema.Array(metricKey).check(Schema.isMaxLength(16), Schema.makeFilter(hasUniqueTexts)),
  roles: Schema.NonEmptyArray(
    Schema.Struct({
      key: roleKey,
      /** Tokens of this role enter the slice typo vocabulary. */
      typo: Schema.Boolean,
      weightClass: Schema.Literals(CORE_SEARCH_WEIGHT_CLASSES),
    }),
  ).check(
    Schema.isMaxLength(32),
    Schema.makeFilter((roles) => hasUniqueTexts(roles.map(({ key }) => key))),
  ),
}).check(Schema.makeFilter(({ analyzer, language }) => analyzer.kind === 'none' || language === MORPHOLOGY_LANGUAGE));
export type CoreSearchStructuredProfile = typeof CoreSearchStructuredProfileSchema.Type;
export type CoreSearchStructuredProfileInput = typeof CoreSearchStructuredProfileSchema.Encoded;

/** True for a value that satisfies every bound of the profile schema, filters included. */

/** SHA-256 of the canonical JSON of the profile; stored on the scope row and bound into cursors. */
export const coreSearchStructuredProfileFingerprint = (profile: CoreSearchStructuredProfileInput): string =>
  coreSearchStableDigest(profile);

export const CoreSearchStructuredFacetValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal(TERM), value: termValue }),
  Schema.Struct({ kind: Schema.Literal('number'), unit: unitKey, value: CoreSearchDecimalSchema }),
]);
export type CoreSearchStructuredFacetValue = typeof CoreSearchStructuredFacetValueSchema.Type;
const structuredFacets = Schema.Array(
  Schema.Struct({
    facet: facetKey,
    values: Schema.NonEmptyArray(CoreSearchStructuredFacetValueSchema).check(Schema.isMaxLength(64)),
  }),
).check(Schema.isMaxLength(64));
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

/**
 * Structured content of one projection document. Product-level facets and metrics are inherited by
 * every member; a document without members is evaluated as one virtual member. Category facets
 * carry the full ancestor closure (consumer duty). Code values are consumer-normalized. No text
 * (field text, code target, any key) may contain U+0000: both stores refuse it at decode time,
 * before anything is staged.
 */
export const CoreSearchStructuredDocumentSchema = Schema.Struct({
  codes: Schema.Array(
    Schema.Struct({
      kind: stableKey,
      /** Absent = product-level code. */
      member: Schema.optionalKey(memberKey),
      state: structuredCodeState,
      target: CoreSearchBoundedTextSchema.check(representable),
      value: codeValue,
    }),
  ).check(Schema.isMaxLength(4000)),
  facets: structuredFacets,
  fields: Schema.Array(
    Schema.Struct({
      role: roleKey,
      text: Schema.String.check(Schema.isMaxLength(16_000), representable),
    }),
  ).check(Schema.isMaxLength(64)),
  members: Schema.Array(
    Schema.Struct({
      facets: structuredFacets,
      fields: Schema.Array(
        Schema.Struct({
          role: roleKey,
          text: Schema.String.check(Schema.isMaxLength(1000), representable),
        }),
      ).check(Schema.isMaxLength(8)),
      key: memberKey,
      metrics: structuredMetrics,
    }),
  ).check(Schema.isMaxLength(1000)),
  metrics: structuredMetrics,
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
const fieldsViolate = (fields: StructuredFields, roles: ReadonlySet<string>): boolean =>
  fields.some(({ role }) => !roles.has(role));
const metricsViolate = (metrics: StructuredMetrics, declared: ReadonlySet<string>): boolean =>
  !hasUniqueTexts(metrics.map(({ key }) => key)) || metrics.some(({ key }) => !declared.has(key));

/**
 * Bounds a schema cannot express, checked against the registered profile. Returns the reason of
 * the first violation, or `undefined` when these checks pass. The builder may still refuse the document for
 * storage bounds, which are part of the contract and identical in both stores. Numeric facet values are compared in canonical form, so `1.5` and `1.50` repeat a value.
 * A code is identified by (kind, value, state, target), the key of the stored code row: the same
 * code on one target may not be listed again for another member.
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
    limit: Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 1 })),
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

/** Highest pin position; a relevance cursor key holds a pin position or `MAX_PIN_KEY`. */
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
 * The resource id is the last tie-break and ascends in every order and direction.
 */
export const CoreSearchStructuredOrderSchema = Schema.Union([
  Schema.Struct({
    adjustments: Schema.Array(CoreSearchRankAdjustmentSchema).check(
      Schema.isMaxLength(64),
      Schema.makeFilter(pinsAreDistinct),
    ),
    classWeights: Schema.Struct({ A: classWeight, B: classWeight, C: classWeight, D: classWeight }),
    kind: Schema.Literal(RELEVANCE),
    priorities: tierPermutation,
  }),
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

/** `k2` of a hit no pin matches, and of every hit outside a relevance order's pins. */
const MAX_PIN_KEY = 32_767;
/** Bounds a folded title key: a 300-character title may grow under compatibility folding. */
const MAX_TITLE_KEY_LENGTH = 6000;
const MAX_TITLE_LENGTH = 300;
const scoreKeyPattern = /^(?:0|-?[1-9]\d{0,7})$/u;

/**
 * Keyset position of one hit. The parts compare left to right:
 * - relevance: `k1` 0 for the protected current-code tier else 1; `k2` 32767, or the pin order
 *   (0 to 19) of a pinned hit outside the protected tier; `k3` the negated rank score as integer
 *   text; `k4` title (empty when titles are hidden). All parts ascend.
 * - metric: `k1` 0 for a known metric, 1 for unknown; `k2` 0; `k3` the canonical metric decimal,
 *   empty when unknown; `k4` empty; `k1` and `k5` ascend; `k3` ascends or descends with the
 *   order direction; equal and unknown metrics are ordered by resource id alone.
 * - name: `k1` 0; `k2` 0; `k3` the folded title key, built for every document whatever the
 *   profile's `exactTitle`; `k4` title. `k3` and `k4` both ascend or both descend with the order
 *   direction.
 * `k5` is always the resource id and always ascends. `k3` of relevance and metric orders compares
 * numerically; every other text part compares with `compareCoreSearchText` (code points, equal to
 * UTF-8 bytes and PostgreSQL `COLLATE "C"`).
 */
export const CoreSearchStructuredCursorKeySchema = Schema.Struct({
  k1: Schema.Int.check(Schema.isBetween({ maximum: 1, minimum: 0 })),
  k2: Schema.Int.check(Schema.isBetween({ maximum: MAX_PIN_KEY, minimum: 0 })),
  k3: Schema.String.check(Schema.isMaxLength(MAX_TITLE_KEY_LENGTH), representable),
  k4: Schema.String.check(Schema.isMaxLength(MAX_TITLE_LENGTH), representable),
  k5: structuredResourceId,
});
export type CoreSearchStructuredCursorKey = typeof CoreSearchStructuredCursorKeySchema.Type;
export type CoreSearchStructuredCursorKeyInput = typeof CoreSearchStructuredCursorKeySchema.Encoded;

const isDecimalText = Schema.is(CoreSearchDecimalSchema);

/**
 * Whether a client-held key is one the order kind can emit. The schema bounds the parts; this
 * binds `k1` to `k3` to the order: under relevance a protected row is never pinned and any other
 * row holds a legal pin position or the unpinned sentinel. A request whose `after.key` does not
 * fit its order is `CoreSearchProjectionInvalid` (continuation) before any SQL runs.
 */
export const coreSearchStructuredCursorKeyFits = (
  order: Pick<CoreSearchStructuredOrder, 'kind'>,
  key: Pick<CoreSearchStructuredCursorKeyInput, 'k1' | 'k2' | 'k3' | 'k4'>,
): boolean => {
  if (order.kind === RELEVANCE) {
    return (
      scoreKeyPattern.test(key.k3) &&
      (key.k2 === MAX_PIN_KEY || (key.k1 === 1 && key.k2 >= 0 && key.k2 <= MAX_PIN_ORDER))
    );
  }
  if (key.k2 !== 0) {
    return false;
  }
  if (order.kind === METRIC) {
    return (
      key.k4 === '' &&
      (key.k1 === 0 ? isDecimalText(key.k3) && canonicalCoreSearchDecimal(key.k3) === key.k3 : key.k3 === '')
    );
  }
  return key.k1 === 0;
};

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

const CURSOR_VERSION = 1;
/** Opaque continuation: the basis of the page plus the key of the hit to continue after. */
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

const filterTarget = (filter: CoreSearchStructuredFilter | CoreSearchStructuredCountRequest): string => {
  if (filter.kind === TERMS) {
    return coreSearchStableJson([filter.kind, filter.facet]);
  }
  return filter.kind === RANGE
    ? coreSearchStableJson([filter.kind, filter.facet, filter.unit])
    : coreSearchStableJson([filter.kind, filter.metric]);
};
const hasDistinctTargets = (
  values: readonly (CoreSearchStructuredFilter | CoreSearchStructuredCountRequest)[],
): boolean => hasUniqueTexts(values.map(filterTarget));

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
 * `lexical` or `codes`. At most one filter and one count request per facet, per (facet, unit) and
 * per metric; the filter, the count request and the order of one metric share one `members`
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
      probes: Schema.NonEmptyArray(codeValue).check(Schema.isMaxLength(8), Schema.makeFilter(hasUniqueTexts)),
    }),
  ),
  counts: Schema.Array(CoreSearchStructuredCountRequestSchema).check(
    Schema.isMaxLength(20),
    Schema.makeFilter(hasDistinctTargets),
  ),
  filters: Schema.Array(CoreSearchStructuredFilterSchema).check(
    Schema.isMaxLength(20),
    Schema.makeFilter(hasDistinctTargets),
  ),
  include: Schema.Struct({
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
  Schema.makeFilter(({ after, order }) => after === undefined || coreSearchStructuredCursorKeyFits(order, after.key)),
);
export type CoreSearchStructuredPageRequest = typeof CoreSearchStructuredPageRequestSchema.Type;
export type CoreSearchStructuredPageRequestInput = typeof CoreSearchStructuredPageRequestSchema.Encoded;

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
 * What matched one lexical slot. `mechanism` is `synonym` for an approved rule edge, otherwise the
 * worst token mechanism of the original edge (word-prefix belongs to `direct`). `roles` are the
 * profile roles whose own field text satisfies that edge, in profile role order, never empty: two
 * roles that share a weight class stay apart. `synonym` names the approved rule and is present
 * exactly when the mechanism is `synonym`.
 */
export interface CoreSearchStructuredSlotEvidence {
  readonly mechanism: LexicalTierMechanism;
  readonly roles: readonly string[];
  readonly synonym?: { readonly ruleRef: string; readonly ruleRevision: string };
}
export interface CoreSearchStructuredHit {
  readonly codeMatches: readonly CoreSearchStructuredCodeMatch[];
  readonly document: CoreSearchProjectionHit;
  /**
   * Keyset position of this hit. `coreSearchStructuredCursorAfter(page.basis, hit.key)` continues
   * the read after it, so a consumer that drops hits can resume from the last one it returned.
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
  /** True only for a current exact code match under a relevance order. */
  readonly protected: boolean;
  /**
   * Text evidence, present exactly when the hit satisfies a lexical tier formula: one entry per
   * `lexical.request.slots` entry, in slot order, for the edges of one coherent path through the
   * query (a multi-slot synonym edge repeats on each slot it covers). It is taken on the first
   * matched member that reaches the hit's best lexical level. Weight classes are scoring data and
   * are not evidence.
   */
  readonly slots?: readonly CoreSearchStructuredSlotEvidence[];
  /** Best ordinary tier of the hit; absent in browse. */
  readonly tier?: CoreSearchTierMechanism;
}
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

export interface CoreSearchStructuredStoreService {
  /**
   * Reads one page of the active generation. A closed fence, a profile or analyzer mismatch is
   * `CoreSearchProjectionUnavailable`; a foreign or stale cursor is `CoreSearchProjectionInvalid`.
   */
  readonly queryPage: (
    request: CoreSearchStructuredPageRequestInput,
    scope: OperationalScope,
  ) => Effect.Effect<
    CoreSearchStructuredPage,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError | LexicalFailure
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
