import { Context } from 'effect';
import type { Effect } from 'effect';

import type { CoreSearchStaffEntryColumns, CoreSearchStaffVisibility } from '../foundation/contracts.ts';
import type { MorphologyIdentity } from '../lexical/contracts.ts';
import type { CoreSearchProjectionHit, CoreSearchProjectionUnavailableError } from '../projection.ts';
import type { StructuredCodePrefixRange } from './code-prefix.ts';
import type {
  CoreSearchStructuredDocument,
  CoreSearchStructuredCodeCompatibility,
  CoreSearchStructuredCodeState,
  CoreSearchStructuredMetricMembers,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredOrderDirection,
  CoreSearchStructuredProfile,
  CoreSearchTierMechanism,
  CoreSearchWeightClass,
  LexicalTierMechanism,
} from './contracts.ts';

/*
 * Lexeme format. Lexemes are built by the application, never by a text-search configuration.
 * Every namespace is one character plus a colon.
 */

/** Surface token of a document or member field, positional. */
export const STRUCTURED_LEXEME_SURFACE = 't:';
/** Attested morphology lexeme (base-36 lexeme id), at the position of its surface token. */
export const STRUCTURED_LEXEME_MORPHOLOGY = 'm:';
/** Member-level surface token inside the document vectors (one position in short, none in full). */
export const STRUCTURED_LEXEME_MEMBER_SURFACE = 'u:';
/** Member-level morphology lexeme inside the document vectors. */
export const STRUCTURED_LEXEME_MEMBER_MORPHOLOGY = 'n:';
/** Term facet value marker (base-36 key id), positionless, full vector only. */
export const STRUCTURED_LEXEME_FACET = 'f:';
/** Separates the base-36 scope id from the lexeme in the full vector and in the prefilter. */
export const STRUCTURED_SCOPE_SEPARATOR = '|';
/** Separates facet from value, and facet from unit, in dictionary keys. */
export const STRUCTURED_KEY_SEPARATOR = '\u0000';

/*
 * Logical bounds of one structured document. Core accepts everything inside them: up to 1,000
 * members and 4,000 codes, any number of distinct values in one facet and any number of text field
 * values per level included (a logical value is one owner value, not one storage row, so neither
 * the values of a facet nor those of a level have a bound of their own; a category facet carries
 * the whole ancestor closure, however many categories that is). Nothing inside them is rejected for a storage reason
 * or cut to fit: storage splits the logical document into bounded physical segments that keep the
 * logical field, value and phrase identity (`search/foundation/contracts.ts`). One value can span
 * segments; one phrase never crosses two values. One more member or code than the bound is
 * invalid.
 */

/** Members of one document. */
export const STRUCTURED_MAX_MEMBERS = 1000;
/** Codes of one document, product-level and member-level together. */
export const STRUCTURED_MAX_CODES = 4000;
/** UTF-16 code units of one text field value, on either level. */
export const STRUCTURED_MAX_FIELD_TEXT_LENGTH = 16_000;
/** Facets of one level. */
export const STRUCTURED_MAX_LEVEL_FACETS = 64;
/** Entries of the page's scope one group document may require (`requiredResourceIds`). */
export const STRUCTURED_MAX_REQUIRED_RESOURCES = 30;
/** Why a unit whose profile `requiresPageEntries` is refused as the page: it has no page to require entries of. */
export const STRUCTURED_GROUP_ONLY_REASON = 'Core Search reads a unit that requires page entries only as a group';
/** Why a group read that withholds page entries is refused for a unit whose profile requires none: it has none to withhold. */
export const STRUCTURED_WITHHELD_UNREQUIRED_REASON =
  'Core Search withholds page entries only from a group unit that requires them';

/*
 * Physical segment bounds. A logical value set or position axis that exceeds one physical row or
 * vector is stored as several segments; every segment carries its logical identity (first slot,
 * or the logical position of its physical position zero), so evaluation over the segments equals
 * evaluation over the logical document.
 */

/** Facet values of one physical facet segment. */
export const STRUCTURED_SEGMENT_FACET_VALUES = 64;
/** Physical positions of one vector segment (PostgreSQL keeps positions up to 16,383). */
export const STRUCTURED_SEGMENT_POSITIONS = 8192;
/**
 * Longest span, in positions from its first to its last item, a compiled positional operator may
 * have. It is the one owner of the segment overlap: whatever the lexical token budget of a phrase
 * (tighter today), a compiled phrase over more positions than this is `LexicalTooComplex`, so every
 * phrase that can match lies inside one vector segment.
 */
export const STRUCTURED_MAX_PHRASE_POSITIONS = 128;
/**
 * Positions two consecutive vector segments share, the longest compiled span minus one: a phrase of
 * at most `STRUCTURED_MAX_PHRASE_POSITIONS` positions that crosses the end of one segment lies
 * wholly inside the next.
 */
export const STRUCTURED_SEGMENT_OVERLAP_POSITIONS = STRUCTURED_MAX_PHRASE_POSITIONS - 1;

/** Tokens whose normalized form is longer are not indexed and never match. */
export const STRUCTURED_MAX_TOKEN_CODE_POINTS = 128;
/** PostgreSQL bound of the lexeme area of one tsvector (MAXSTRPOS); the byte bound of one segment. */
export const STRUCTURED_MAX_VECTOR_BYTES = 1_048_575;
/** Longest scope prefix: base 36 of the largest bigint scope id plus `|`. */
export const STRUCTURED_MAX_SCOPE_PREFIX_BYTES = 14;
/** Longest facet marker: `f:` plus base 36 of the largest integer key id. */
export const STRUCTURED_MAX_FACET_MARKER_BYTES = 8;
/** Each field value starts this many positions after the previous value; no phrase crosses values. */
export const STRUCTURED_VALUE_POSITION_GAP = 2;
/** Positions one lexeme holds in one physical vector segment (PostgreSQL MAXNUMPOS). */
export const STRUCTURED_MAX_LEXEME_POSITIONS = 256;

/** Typo vocabulary: letters only, this many code points inclusive. */
export const STRUCTURED_TYPO_MIN_CODE_POINTS = 5;
export const STRUCTURED_TYPO_MAX_CODE_POINTS = 32;
/** Terms of this length or longer index and query up to two deletions; shorter ones, one. */
export const STRUCTURED_TYPO_LONG_CODE_POINTS = 9;
/**
 * Typo terms kept per query token: distance ascending, frequency descending, term ascending in
 * `compareCoreSearchText` order.
 */
export const STRUCTURED_TYPO_TERMS_PER_TOKEN = 6;

/** Compile caps; exceeding one is `LexicalTooComplex`. */
export const STRUCTURED_MAX_LEAVES = 128;
export const STRUCTURED_MAX_PREFILTER_OPERANDS = 4000;

/** Stage page budget; a larger page is invalid and the worker splits it. */
export const STRUCTURED_MAX_PAGE_MEMBERS = 20_000;
export const STRUCTURED_MAX_PAGE_CODES = 40_000;
/** Rows one retirement transaction may delete. */
export const STRUCTURED_MAX_RETIRE_ROWS = 10_000;

/** Rank score: `(5 - tier position) * step + field score + adjustment`. */
export const STRUCTURED_TIER_SCORE_STEP = 100_000;
/**
 * Added inside a tier for a hit whose title leads with the query (`profile.leadingTitle`): above
 * every field score (32 slots at a class weight of at most 1,000), below one tier step.
 */
export const STRUCTURED_LEADING_TITLE_SCORE = 50_000;
/** `k2` of a hit no pin matches. */
export const STRUCTURED_UNPINNED_ORDER = 32_767;
/** The summed boost and bury amounts are clamped to plus or minus this value. */
export const STRUCTURED_MAX_ADJUSTMENT = 1_000_000;

const SCOPE_RADIX = 36;

/** Dictionary key of a term facet value. */
export const structuredValueKey = (facet: string, value: string): string =>
  `${facet}${STRUCTURED_KEY_SEPARATOR}${value}`;
/** Dictionary key of a numeric facet in one unit. */
export const structuredFacetUnitKey = (facet: string, unit: string): string =>
  `${facet}${STRUCTURED_KEY_SEPARATOR}${unit}`;
/** Base-36 text of a non-negative integer id (scope id, lexeme id, dictionary key id). */
export const structuredId36 = (id: bigint | number | string): string => BigInt(id).toString(SCOPE_RADIX);
/** Prefix of every lexeme of the full vector of a scope. */
export const structuredScopePrefix = (scopeId: string): string =>
  `${structuredId36(scopeId)}${STRUCTURED_SCOPE_SEPARATOR}`;

export type WeightClass = CoreSearchWeightClass;
/** Weight restriction of a query lexeme: the classes it may match. Absent = any class. */
export const STRUCTURED_WEIGHT_RESTRICTIONS = ['A', 'AB', 'ABC'] as const;
export type WeightRestriction = (typeof STRUCTURED_WEIGHT_RESTRICTIONS)[number];

export interface LexemePosition {
  readonly position: number;
  readonly weight: WeightClass;
}
/**
 * Keys in `compareCoreSearchText` order; an empty array is a positionless lexeme. Positions ascend and are
 * unique per lexeme. Exactly what `renderTsVector` sends to PostgreSQL.
 */
export type LexemeVector = ReadonlyMap<string, readonly LexemePosition[]>;

export interface TsQueryLexemeNode {
  readonly kind: 'lexeme';
  readonly prefix: boolean;
  readonly text: string;
  readonly weights?: WeightRestriction;
}

export type TsQueryNode =
  | TsQueryLexemeNode
  | { readonly items: readonly TsQueryNode[]; readonly kind: 'and' | 'or' }
  /** Adjacent items (distance one). Each item is a lexeme, an `except`, or an `or` of those. */
  | { readonly items: readonly TsQueryNode[]; readonly kind: 'phrase' }
  /**
   * `item` at a position p at which none of `excluded` occurs. Rendered `( item <0> !( e1 | e2 ) )`.
   * Valid wherever a lexeme is, including as a phrase alternative. The engine builds it only over
   * positional lexemes (t:, x:, m: of document and member vectors).
   */
  | {
      readonly excluded: readonly [TsQueryLexemeNode, ...TsQueryLexemeNode[]];
      readonly item: TsQueryLexemeNode;
      readonly kind: 'except';
    }
  | { readonly kind: 'true' | 'false' };

/**
 * The positions the widest positional operator of a query spans, from its first to its last item:
 * a phrase of n slots spans n positions, an exclusion or a lone lexeme one, a constant none. A
 * compiled query is inside the segment overlap exactly when this is at most
 * `STRUCTURED_MAX_PHRASE_POSITIONS`.
 */
export const structuredPositionalSpan = (node: TsQueryNode): number => {
  if (node.kind === 'phrase') {
    return Math.max(node.items.length, ...node.items.map(structuredPositionalSpan));
  }
  if (node.kind === 'except' || node.kind === 'lexeme') {
    return 1;
  }
  return 'items' in node ? Math.max(0, ...node.items.map(structuredPositionalSpan)) : 0;
};

/** Boolean formula over leaf indexes of `CompiledStructuredQuery.leaves`. */
export type LeafFormula =
  | { readonly index: number; readonly kind: 'leaf' }
  | { readonly items: readonly LeafFormula[]; readonly kind: 'and' | 'or' }
  | { readonly kind: 'true' | 'false' };

/** Synchronous attested inflection lookup used by the index builder and the query compiler. */
export interface MorphologyLexicon {
  readonly identity: MorphologyIdentity;
  /** Attested lexeme ids of a folded form, ascending; empty = unknown form, no morphology match. */
  readonly lookup: (folded: string) => readonly number[];
}

/**
 * How the stores obtain the lexicon of a profile whose analyzer is `morphology`. `resolve` returns
 * the lexicon whose identity equals the given one in all four parts, including an older
 * dictionary version that is still loadable, or `undefined`. An unresolvable identity, or a
 * missing service, makes a build or a read of that profile `CoreSearchProjectionUnavailable`; it
 * never degrades to indexing or querying without morphology.
 */
export interface StructuredMorphologyLexiconResolver {
  readonly resolve: (identity: MorphologyIdentity) => MorphologyLexicon | undefined;
}
export class StructuredMorphologyLexicons extends Context.Service<
  StructuredMorphologyLexicons,
  StructuredMorphologyLexiconResolver
>()('@app/core-runtime/search/structured/model/StructuredMorphologyLexicons') {}

/**
 * Where the field values of one profile role sit in a positional vector: `from` to `to`
 * inclusive. Positions are consumed in profile role order, so a role owns one contiguous span and
 * a single-field expression matches a role exactly when it matches the vector restricted to that
 * span. A role without indexed text has no span.
 */
export interface StructuredRoleSpan {
  readonly from: number;
  readonly role: string;
  readonly to: number;
}

export interface StructuredIndexNumber {
  /** `structuredFacetUnitKey(facet, unit)`. */
  readonly facetUnit: string;
  /** `canonicalCoreSearchDecimal` text. */
  readonly value: string;
}
/** One path of a document: a real member, or the virtual member of a member-less document. */
export interface StructuredIndexMember {
  /** Null only for the virtual member. */
  readonly key: string | null;
  /** Member text only, positional, unprefixed; null when the member has no text. */
  readonly lexemes: LexemeVector | null;
  /**
   * Positional by `profile.metrics`: own value, else the inherited product value, as
   * `canonicalCoreSearchDecimal` text; null = unknown.
   */
  readonly metrics: readonly (string | null)[];
  /** Own and inherited numeric facet values. */
  readonly numbers: readonly StructuredIndexNumber[];
  readonly ordinal: number;
  /** `structuredValueKey` of the term values this member carries itself, sorted. */
  readonly ownValueKeys: readonly string[];
  /** Role spans of `lexemes`, in profile role order; empty when the member has no text. */
  readonly roleSpans: readonly StructuredRoleSpan[];
  /** `structuredValueKey` of own and inherited product term values, sorted. */
  readonly valueKeys: readonly string[];
}
export interface StructuredIndexCode {
  readonly kind: string;
  /** Member ordinal; null = product-level code. */
  readonly ordinal: number | null;
  readonly state: CoreSearchStructuredCodeState;
  readonly target: string;
  readonly value: string;
}
export interface StructuredIndexDocument {
  readonly codes: readonly StructuredIndexCode[];
  readonly facetDictionary?: CoreSearchStructuredDocument['facetDictionary'];
  /** Digest of the structured content; detects a reused version with different content. */
  readonly fingerprint: string;
  /** Unprefixed: all document lexemes positional, member lexemes and facet markers positionless. */
  readonly full: LexemeVector;
  readonly hasMemberText: boolean;
  readonly hit: CoreSearchProjectionHit;
  readonly members: readonly [StructuredIndexMember, ...StructuredIndexMember[]];
  /**
   * Occurrence rows of the fact sources the document declares (`coreSearchDocumentOccurrences`),
   * in document order; absent when it declares none. Occurrence evidence is computed over all of
   * them, for page hits only.
   */
  readonly occurrences?: readonly CoreSearchStructuredOccurrence[];
  /** Positional by `profile.metrics`, `canonicalCoreSearchDecimal` text; null = unknown. */
  readonly productMetrics: readonly (string | null)[];
  /** `structuredValueKey` of the product-level term values, sorted. */
  readonly productValueKeys: readonly string[];
  /**
   * The resource ids of the page's scope the document requires, distinct and sorted (`requiredResourceIds` of its
   * structured content); empty for a document that requires none.
   */
  readonly requiredResourceIds: readonly string[];
  readonly resourceId: string;
  /** Role spans of the document lexemes of `full`, in profile role order. */
  readonly roleSpans: readonly StructuredRoleSpan[];
  /** Weight classes A to C positional, plus distinct member lexemes at one position each. */
  readonly short: LexemeVector;
  /** Visibility columns of an entry of a staff corpus; absent in a public slice. */
  readonly staff?: CoreSearchStaffEntryColumns;
  /**
   * Set only on the caller view of a staff entry whose title the caller's field grants deny
   * (`coreSearchStaffCallerDocument`): the title takes no part, `titleKey`, `titleSort` and the
   * hit title are empty and the exact-title tier never holds.
   */
  readonly titleHidden?: true;
  /**
   * Folded token-joined title, always built: it is the first key of the name order. The profile's
   * `exactTitle` decides only whether the `exact_title` tier is evaluated against it.
   */
  readonly titleKey: string;
  /** Displayed title. */
  readonly titleSort: string;
  /** Distinct typo-eligible terms of the document, sorted; none for a document that requires entries. */
  readonly typoTerms: readonly string[];
}
export interface StructuredScopeSnapshot {
  readonly activeRevision: string;
  /**
   * The alias keys of a staff corpus's records, by unit key and record key: a related entry that names an alias
   * (`coreSearchStaffRelatedRef` of the unit and the alias key) names the record's entry.
   */
  readonly aliases?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** Sorted by `resourceId` in `compareCoreSearchText` order. */
  readonly documents: readonly StructuredIndexDocument[];
  readonly invalidationRevision: string;
  readonly profile: CoreSearchStructuredProfile;
  readonly scopeId: string;
  /** Term to document frequency; only terms with a positive frequency. */
  readonly typoTerms: ReadonlyMap<string, number>;
  /**
   * Row visibility of a staff corpus: the caller's authorized unit set and the serving epoch of
   * every unit. It is applied before matching, ordering, counting and limiting, and so are the
   * field parts the caller's grants hide (`coreSearchStaffCallerDocument`); a document without
   * staff columns is never visible. Absent for a public slice, whose slice is its
   * visibility partition.
   */
  readonly visibility?: CoreSearchStaffVisibility;
}

export interface ResolvedBound {
  readonly inclusive: boolean;
  /** `canonicalCoreSearchDecimal` text. */
  readonly value: string;
}
/**
 * A request filter with dictionary keys instead of ids. The index of a filter in
 * `CompiledStructuredQuery.filters` is its bit in the per-path `fails` mask.
 */
export type ResolvedFilter =
  | {
      readonly facet: string;
      readonly kind: 'terms';
      /** `structuredValueKey` of every selected value, in request order. */
      readonly valueKeys: readonly string[];
    }
  | {
      readonly facet: string;
      /** `structuredFacetUnitKey(facet, unit)`. */
      readonly facetUnit: string;
      readonly kind: 'range';
      readonly max?: ResolvedBound;
      readonly min?: ResolvedBound;
      readonly unit: string;
    }
  | {
      readonly kind: 'metric-range';
      readonly max?: ResolvedBound;
      /** The member policy of this metric; equal on every use of the metric in the request. */
      readonly members: CoreSearchStructuredMetricMembers;
      readonly metric: string;
      /** Index of the metric in `profile.metrics`. */
      readonly metricIndex: number;
      readonly min?: ResolvedBound;
    };
/**
 * `filterIndex` is the index of the filter on the same facet or metric, whose bit a prospective
 * count ignores; a range count lifts the range filter of its facet in whatever unit it was asked
 * in. Null when the target is not filtered.
 */
export type ResolvedCountRequest =
  | {
      readonly facet: string;
      readonly filterIndex: number | null;
      readonly kind: 'terms';
      readonly limit: number;
      /** `structuredValueKey` of the listed values, in request order; absent = top `limit` values. */
      readonly valueKeys?: readonly string[];
    }
  | {
      /** Strictly ascending `canonicalCoreSearchDecimal` boundaries. */
      readonly buckets?: readonly string[];
      readonly facet: string;
      readonly facetUnit: string;
      readonly filterIndex: number | null;
      readonly kind: 'range';
      readonly unit: string;
    }
  | {
      /** Strictly ascending `canonicalCoreSearchDecimal` boundaries. */
      readonly buckets?: readonly string[];
      readonly filterIndex: number | null;
      readonly kind: 'metric-range';
      readonly members: CoreSearchStructuredMetricMembers;
      readonly metric: string;
      readonly metricIndex: number;
    };
export type ResolvedRankSelector =
  | { readonly kind: 'resources'; readonly resourceIds: readonly string[] }
  /**
   * The hit carries the value on a matched member: one that satisfies the text or code condition
   * (every member in browse) and passes every filter.
   */
  | { readonly kind: 'term'; readonly valueKey: string };
export type ResolvedRankAdjustment =
  | { readonly amount: number; readonly kind: 'boost' | 'bury'; readonly selector: ResolvedRankSelector }
  | { readonly kind: 'pin'; readonly order: number; readonly resourceId: string };
export type ResolvedOrder =
  | {
      readonly adjustments: readonly ResolvedRankAdjustment[];
      readonly classWeights: Readonly<Record<WeightClass, number>>;
      readonly kind: 'relevance';
      /** All six ordinary tiers, best first. */
      readonly priorities: readonly CoreSearchTierMechanism[];
    }
  | {
      readonly direction: CoreSearchStructuredOrderDirection;
      /** Unknown last in either direction; ties by resource id ascending. */
      readonly kind: 'metric';
      readonly members: CoreSearchStructuredMetricMembers;
      readonly metric: string;
      readonly metricIndex: number;
    }
  /** Title key and title follow `direction`; the resource id always ascends. */
  | { readonly direction: CoreSearchStructuredOrderDirection; readonly kind: 'name' };

/** Per weight restriction `A`, `AB`, `ABC`; each already includes its member-distinct alternative. */
export type StructuredScoreQueries = readonly [TsQueryNode, TsQueryNode, TsQueryNode];

/**
 * One edge of the prepared lexical graph, kept so a hit can say what matched. `leaves[k]` is the
 * index in `CompiledStructuredQuery.leaves` of the edge expression at lexical level k, or null
 * where the level does not admit the edge. `synonym` is present exactly for an approved rule edge.
 */
export interface StructuredCompiledEdge {
  /** Slot boundary after the last slot the edge covers. */
  readonly end: number;
  readonly leaves: readonly (number | null)[];
  /** Index of the first slot the edge covers. */
  readonly start: number;
  readonly synonym?: { readonly ruleRef: string; readonly ruleRevision: string };
}

/**
 * The lexical graph of `CompiledStructuredQuery.edges` again, with its levels in Core order
 * (`CORE_SEARCH_LEXICAL_TIER_MECHANISMS`): `edges[i]` is the same edge as `CompiledStructuredQuery.edges[i]`,
 * its `leaves` index `leaves` here. Slot evidence is stated on it, so a reason names the most
 * specific mechanism that holds whatever order ranked the hit. It is never rendered to SQL.
 */
export interface StructuredStatedGraph {
  readonly edges: readonly StructuredCompiledEdge[];
  readonly leaves: readonly TsQueryNode[];
  readonly tierFormulas: readonly { readonly formula: LeafFormula; readonly mechanism: LexicalTierMechanism }[];
}

/** The one object both the SQL path and the pure evaluator execute. */
export interface CompiledStructuredQuery {
  readonly codes?: {
    readonly compatibility: CoreSearchStructuredCodeCompatibility;
    /** The prefix ranges of the probes; empty when the request does not look codes up by prefix. */
    readonly prefixes: readonly StructuredCodePrefixRange[];
    readonly probes: readonly string[];
  };
  readonly counts: readonly ResolvedCountRequest[];
  /**
   * Every edge of the lexical graph, in prepare order; empty without `lexical`. Slot evidence of
   * a hit whose best lexical level is L is read on its evidence path (the lowest-ordinal matched
   * path whose text level is L): from slot 0, take the first edge in this order that starts at
   * the current slot, whose level-L leaf holds on the path and from whose `end` the remaining
   * slots can still be covered at level L. For a rule edge the mechanism is `synonym`; otherwise
   * it is `tierFormulas[j].mechanism` of the lowest level j whose leaf of that edge holds on the
   * path. The roles are the profile roles whose span of the document vector or of that member's
   * vector satisfies that leaf (`StructuredRoleSpan`).
   */
  readonly edges: readonly StructuredCompiledEdge[];
  readonly filters: readonly ResolvedFilter[];
  /**
   * Cursor fingerprint of the decoded request (filters, counts and order with their metric member
   * policies), unit, profile, binding and operational scope.
   */
  readonly fingerprint: string;
  /** The leading-title test of `profile.leadingTitle`; absent without `lexical` or without the option. */
  readonly leadingTitle?: StructuredLeadingTitle;
  /** Distinct single-field edge expressions, unprefixed; empty without `lexical`. */
  readonly leaves: readonly TsQueryNode[];
  readonly order: ResolvedOrder;
  /** Necessary condition evaluated on the full vector; undefined without `lexical`. */
  readonly prefilter: TsQueryNode | undefined;
  /** Folded token-joined raw query for the exact-title tier; null without `lexical`. */
  readonly queryKey: string | null;
  /** Indexed `[slot][level]`, levels as in `tierFormulas`; evaluated on the short vector. */
  readonly scoreQueries: readonly (readonly StructuredScoreQueries[])[];
  /**
   * Present only when the lexical levels are not in Core order. Slot evidence is then stated on
   * this graph, on the matched path whose visible text reaches its lowest level: the evidence path
   * or a path whose member a field occurrence the caller sees is recorded on
   * (`structuredEvidenceGraph`). Ranking, tiers and the statements never read it.
   */
  readonly statedGraph?: StructuredStatedGraph;
  /** One entry per lexical level, best first; level k admits the mechanisms of levels up to k. */
  readonly tierFormulas: readonly { readonly formula: LeafFormula; readonly mechanism: LexicalTierMechanism }[];
}

/**
 * Whether a title leads with the query: its leading key (`structuredLeadingKey`) equals `key`, or
 * starts with `key` and a space, or, when `prefix`, starts with `key`.
 */
export interface StructuredLeadingTitle {
  /** Connector-joined tokens of the title count as their words. */
  readonly connectorWords: boolean;
  readonly key: string;
  readonly prefix: boolean;
}

export interface TypoCandidate {
  readonly documentFrequency: number;
  readonly term: string;
}
/** Symmetric-delete lookup of a public slice: every term sharing one of the delete keys, with its slice frequency. */
export interface TypoPublicCandidateSource {
  readonly lookup: (
    keys: readonly bigint[],
  ) => Effect.Effect<readonly TypoCandidate[], CoreSearchProjectionUnavailableError>;
}
/**
 * Symmetric-delete lookup of a corpus with row visibility (the staff corpus), in two steps over one
 * page snapshot, so that candidate discovery never needs a frequency:
 *
 * 1. `lookupTerms` discovers every term of the scope dictionary sharing one of the delete keys,
 *    without a frequency and without cutting anything. The reader verifies every reached term
 *    against each token's distance budget, exceptions, prefix and inflection.
 * 2. `countVisible` counts exactly the union of the verified terms: the document frequency of each
 *    over the caller-visible population as the caller sees it, in one set-based read. A term no
 *    visible entry carries is absent; nothing hidden or global is ever counted or returned.
 *
 * The reader then drops absent terms and ranks and cuts per token (`STRUCTURED_TYPO_TERMS_PER_TOKEN`).
 */
export interface TypoStaffCandidateSource {
  readonly countVisible: (
    terms: readonly string[],
  ) => Effect.Effect<readonly TypoCandidate[], CoreSearchProjectionUnavailableError>;
  readonly lookupTerms: (
    keys: readonly bigint[],
  ) => Effect.Effect<readonly string[], CoreSearchProjectionUnavailableError>;
}
/** The typo candidate source of one read: a public slice's dictionary or the caller-visible staff lookup. */
export type TypoCandidateSource =
  | { readonly mode: 'public'; readonly source: TypoPublicCandidateSource }
  | { readonly mode: 'staff'; readonly source: TypoStaffCandidateSource };
