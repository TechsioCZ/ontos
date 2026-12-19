import { Result } from 'effect';

import {
  coreSearchStaffRelatedRef,
  coreSearchStaffUnitKey,
  coreSearchStaffVisibleDocuments,
  decideCoreSearchOccurrences,
} from '../foundation/contracts.ts';
import { CoreSearchProjectionInvalid } from '../projection.ts';
import { structuredLeadingTitleHolds } from './build.ts';
import { structuredCodeHasPrefix } from './code-prefix.ts';
import {
  compareCoreSearchDecimal,
  compareCoreSearchText,
  CORE_SEARCH_TIER_MECHANISMS,
  coreSearchStableDigest,
  coreSearchStructuredCursorAfter,
} from './contracts.ts';
import type {
  CoreSearchStructuredCodeMatch,
  CoreSearchStructuredCount,
  CoreSearchStructuredCountBucket,
  CoreSearchStructuredHit,
  CoreSearchStructuredMetricMembers,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredOccurrenceDecision,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredSlotEvidence,
  CoreSearchTierMechanism,
  LexicalTierMechanism,
} from './contracts.ts';
import {
  STRUCTURED_KEY_SEPARATOR,
  STRUCTURED_LEADING_TITLE_SCORE,
  STRUCTURED_MAX_ADJUSTMENT,
  STRUCTURED_TIER_SCORE_STEP,
  STRUCTURED_UNPINNED_ORDER,
} from './model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  LexemePosition,
  LexemeVector,
  ResolvedBound,
  ResolvedCountRequest,
  ResolvedFilter,
  ResolvedOrder,
  ResolvedRankAdjustment,
  StructuredCompiledEdge,
  StructuredIndexCode,
  StructuredIndexDocument,
  StructuredIndexMember,
  StructuredRoleSpan,
  StructuredScopeSnapshot,
  TsQueryNode,
  WeightClass,
} from './model.ts';
import { evaluateNormalTsQuery, evaluateTsQuery, withoutTsQueryPrefixes } from './tsquery.ts';

/*
 * The executable specification of a structured page read. The SQL path must return exactly what
 * this module returns for the same snapshot and the same compiled query.
 *
 * A path is one member of a document (the virtual member when it has none). A path is live when
 * it satisfies the text or code condition (every path in browse). A live path that passes every
 * terms and range filter is a matched path. A document is a hit when it has a matched path and its
 * product metrics satisfy every metric-range filter.
 *
 * Every prospective count is defined by one rule: replace the count's own filter by a hypothetical
 * one and evaluate the real membership rule again, metrics included. The extremes of a range count
 * lift the facet's range filter, in whatever unit it was asked in, instead: they are the values on
 * the selected paths of that wider result.
 * Totals and counts are taken over the whole visible population; the cursor never narrows them.
 *
 * Row visibility of a staff corpus (`StructuredScopeSnapshot.visibility`) is applied first: an
 * invisible document is not a candidate, a path, a count, a rank neighbour or a total, and a
 * visible one is evaluated as the caller sees it (`coreSearchStaffCallerDocument`): text of a
 * hidden weight class and a hidden title do not exist for the caller.
 *
 * Occurrence evidence (`StructuredIndexDocument.occurrences`) is decided for page hits only, over
 * all qualifying occurrences: incident on a matched path and satisfying the consulted operand (the
 * slot's leaf inside the value's span, or a probed code of the hit). Every indexed occurrence has
 * the owner's MATCH grant; a source that denies it is never indexed.
 */

type RangeFilter = Extract<ResolvedFilter, { readonly kind: 'range' }>;
type MetricFilter = Extract<ResolvedFilter, { readonly kind: 'metric-range' }>;
type TermsCount = Extract<ResolvedCountRequest, { readonly kind: 'terms' }>;
type RangeCount = Extract<ResolvedCountRequest, { readonly kind: 'range' }>;
type MetricCount = Extract<ResolvedCountRequest, { readonly kind: 'metric-range' }>;
type RangeCountResult = Extract<CoreSearchStructuredCount, { readonly kind: 'range' }>;
type MetricCountResult = Extract<CoreSearchStructuredCount, { readonly kind: 'metric-range' }>;
type RelevanceOrder = Extract<ResolvedOrder, { readonly kind: 'relevance' }>;
type Bounds = Pick<RangeFilter, 'max' | 'min'>;
type MutableBounds = { -readonly [Key in keyof Bounds]: Bounds[Key] };
type MutableBucket = { -readonly [Key in keyof CoreSearchStructuredCountBucket]: CoreSearchStructuredCountBucket[Key] };
type MutableRangeCount = { -readonly [Key in keyof RangeCountResult]: RangeCountResult[Key] };
type MutableMetricCount = { -readonly [Key in keyof MetricCountResult]: MetricCountResult[Key] };
type MutableHit = { -readonly [Key in keyof CoreSearchStructuredHit]: CoreSearchStructuredHit[Key] };
type MutablePage = { -readonly [Key in keyof CoreSearchStructuredPage]: CoreSearchStructuredPage[Key] };
/**
 * The private order of one hit, never sent to a client. The parts compare left to right:
 * - relevance: `k1` 0 for the protected current-code tier else 1; `k2` the unpinned sentinel or
 *   the pin order of a pinned hit outside the protected tier; `k3` the negated rank score; `k4`
 *   title (empty when hidden). All parts ascend.
 * - metric: `k1` 0 for a known metric, 1 for unknown; `k3` the metric decimal, empty when unknown;
 *   equal and unknown metrics are ordered by the identity alone.
 * - name: `k3` the complete folded title key, `k4` the complete title, both in the order direction.
 * `k5` is the resource id and `k6` the unit key of a staff entry (absent in a public slice): the
 * identity, always ascending, the last tie-breaks of every order.
 */
interface RankKey {
  readonly k1: number;
  readonly k2: number;
  readonly k3: string;
  readonly k4: string;
  readonly k5: string;
  readonly k6?: string;
}
type KeyComparison = (left: RankKey, right: RankKey) => number;

const TERMS = 'terms';
const TERM = 'term';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const RELEVANCE = 'relevance';
const METRIC = 'metric';
const ALL_MEMBERS: CoreSearchStructuredMetricMembers = 'all';
const CURRENT = 'current';
const HISTORICAL = 'historical';
const BROAD = 'broad';
const DESC = 'desc';
const PIN = 'pin';
const BOOST = 'boost';
const SYNONYM = 'synonym';
const DIRECT: LexicalTierMechanism = 'direct';
const EXACT_TITLE: CoreSearchTierMechanism = 'exact_title';
const HISTORICAL_CODE: CoreSearchTierMechanism = 'historical_code';
const KIND_LEAF = 'leaf';
const KIND_AND = 'and';
const KIND_TRUE = 'true';
const ITEMS_KEY = 'items';
const LAST_TIER_POSITION = CORE_SEARCH_TIER_MECHANISMS.length - 1;
const SCORED_CLASSES: readonly WeightClass[] = ['A', 'B', 'C'];
const UNSCORED_CLASS: WeightClass = 'D';
const CONTINUATION_REASON = 'Core Search continuation belongs to a changed projection generation or request';

interface PathState {
  /** A probed current code of this path (of the whole entry under broad compatibility). */
  readonly currentCode: boolean;
  readonly historicalCode: boolean;
  /** Leaf i holds on the document text or on this member's text. */
  readonly leafBits: readonly boolean[];
  readonly live: boolean;
  readonly member: StructuredIndexMember;
  /** Per filter index; a metric-range filter never fails a path. */
  readonly passes: readonly boolean[];
  /** A code of the path starts with a probe (`code-prefix.ts`). */
  readonly prefixCode: boolean;
  /** Best lexical level of this path; null = no text match. */
  readonly textLevel: number | null;
  /** Own and inherited term value keys. */
  readonly values: ReadonlySet<string>;
}
interface EntryState {
  /** The probed codes of the document. */
  readonly codes: readonly StructuredIndexCode[];
  readonly document: StructuredIndexDocument;
  readonly paths: readonly PathState[];
  /** The codes of the document a probe starts; empty without prefix lookup. */
  readonly prefixCodes: readonly StructuredIndexCode[];
}
interface ResultEntry {
  readonly entry: EntryState;
  readonly matched: readonly PathState[];
}
interface RankedEntry extends ResultEntry {
  readonly key: RankKey;
  /** A relevance pin places the hit, outside the protected tier. */
  readonly pinned: boolean;
  readonly protectedTier: boolean;
  /** The row handle of the entry (`structuredMemoryRowId`). */
  readonly rowId: string;
  readonly textLevel: number | null;
  readonly tier: CoreSearchTierMechanism | undefined;
}
/** What a page read takes from the request itself; everything else is in the compiled query. */
export type StructuredPageWindow = Pick<CoreSearchStructuredPageRequest, 'after' | 'include' | 'pageSize'>;
interface MetricUse {
  readonly members: CoreSearchStructuredMetricMembers;
  readonly metricIndex: number;
}
interface Extremes {
  readonly max?: string;
  readonly min?: string;
}

/** The formula over leaf truths; a leaf is asked only when the formula still depends on it. */
const evaluateFormula = (formula: LeafFormula, holds: (leaf: number) => boolean): boolean => {
  if (formula.kind === KIND_LEAF) {
    return holds(formula.index);
  }
  if (!(ITEMS_KEY in formula)) {
    return formula.kind === KIND_TRUE;
  }
  return formula.kind === KIND_AND
    ? formula.items.every((item) => evaluateFormula(item, holds))
    : formula.items.some((item) => evaluateFormula(item, holds));
};

const aboveMinimum = (value: string, bound: ResolvedBound | undefined): boolean => {
  if (bound === undefined) {
    return true;
  }
  const order = compareCoreSearchDecimal(value, bound.value);
  return order > 0 || (order === 0 && bound.inclusive);
};
const belowMaximum = (value: string, bound: ResolvedBound | undefined): boolean => {
  if (bound === undefined) {
    return true;
  }
  const order = compareCoreSearchDecimal(value, bound.value);
  return order < 0 || (order === 0 && bound.inclusive);
};
const withinBounds = (value: string, bounds: Bounds): boolean =>
  aboveMinimum(value, bounds.min) && belowMaximum(value, bounds.max);

/** Same facet and same unit only: a value is never converted between units. */
const memberHasNumber = (member: StructuredIndexMember, facetUnit: string, bounds: Bounds): boolean =>
  member.numbers.some((number) => number.facetUnit === facetUnit && withinBounds(number.value, bounds));

const memberPasses = (member: StructuredIndexMember, values: ReadonlySet<string>, filter: ResolvedFilter): boolean => {
  if (filter.kind === TERMS) {
    return filter.valueKeys.some((valueKey) => values.has(valueKey));
  }
  return filter.kind === RANGE ? memberHasNumber(member, filter.facetUnit, filter) : true;
};

const isBrowse = (compiled: CompiledStructuredQuery): boolean =>
  compiled.queryKey === null && compiled.codes === undefined;

/** The leaves of a document's own text, as the caller sees it. */
const ownLeafBits = (document: StructuredIndexDocument, compiled: CompiledStructuredQuery): readonly boolean[] =>
  compiled.leaves.map((leaf) => evaluateNormalTsQuery(leaf, document.full));

/**
 * The leaves of every document of a staff population: its own, or those of a document of the same population its
 * `related` names (`coreSearchStaffRelatedRef`), which the caller sees with what its own unit hides hidden.
 */
const populationLeafBits = (
  population: readonly StructuredIndexDocument[],
  compiled: CompiledStructuredQuery,
  aliases: StructuredScopeSnapshot['aliases'],
): ReadonlyMap<StructuredIndexDocument, readonly boolean[]> => {
  const own = new Map(population.map((document) => [document, ownLeafBits(document, compiled)] as const));
  // A document is named by its own record key and by every alias key of its record.
  const byRef = new Map(
    population.flatMap((document) => {
      const { staff } = document;
      const bits = own.get(document);
      if (staff === undefined || bits === undefined) {
        return [];
      }
      const { recordKey } = staff.listAccess;
      const keys = [recordKey, ...(aliases?.get(coreSearchStaffUnitKey(staff.unit))?.get(recordKey) ?? [])];
      return keys.map((key) => [coreSearchStaffRelatedRef({ recordKey: key, unit: staff.unit }), bits] as const);
    }),
  );
  return new Map(
    population.map((document) => {
      const bits = own.get(document) ?? [];
      const related = (document.staff?.related ?? []).flatMap((ref) => {
        const target = byRef.get(coreSearchStaffRelatedRef(ref));
        return target === undefined ? [] : [target];
      });
      return [document, bits.map((bit, index) => bit || related.some((target) => target[index] === true))] as const;
    }),
  );
};

const pathStates = (
  document: StructuredIndexDocument,
  compiled: CompiledStructuredQuery,
  documentBits: readonly boolean[] = ownLeafBits(document, compiled),
): EntryState => {
  const probes = new Set(compiled.codes?.probes);
  const codes = document.codes.filter((code) => probes.has(code.value));
  const prefixes = compiled.codes?.prefixes ?? [];
  const prefixCodes = document.codes.filter(({ value }) => structuredCodeHasPrefix(prefixes, value));
  const broad = compiled.codes?.compatibility === BROAD;
  const incident = (member: StructuredIndexMember) => (code: StructuredIndexCode) =>
    broad || code.ordinal === null || code.ordinal === member.ordinal;
  const browse = isBrowse(compiled);
  const paths = document.members.map((member): PathState => {
    const { lexemes } = member;
    const leafBits = compiled.leaves.map(
      (leaf, index) => documentBits[index] === true || (lexemes !== null && evaluateNormalTsQuery(leaf, lexemes)),
    );
    const level = compiled.tierFormulas.findIndex(({ formula }) =>
      evaluateFormula(formula, (leaf) => leafBits[leaf] === true),
    );
    const textLevel = level === -1 ? null : level;
    const own = codes.filter(incident(member));
    const currentCode = own.some((code) => code.state === CURRENT);
    const historicalCode = own.some((code) => code.state === HISTORICAL);
    const prefixCode = prefixCodes.some(incident(member));
    const values = new Set(member.valueKeys);
    return {
      currentCode,
      historicalCode,
      leafBits,
      live: browse || textLevel !== null || currentCode || historicalCode || prefixCode,
      member,
      passes: compiled.filters.map((filter) => memberPasses(member, values, filter)),
      prefixCode,
      textLevel,
      values,
    };
  });
  return { codes, document, paths, prefixCodes };
};

/** Minimum over the members; unknown (null) when the set is empty or any member is unknown. */
const minimumMetric = (members: readonly StructuredIndexMember[], metricIndex: number): string | null => {
  let minimum: string | null = null;
  for (const member of members) {
    const value = member.metrics[metricIndex] ?? null;
    if (value === null) {
      return null;
    }
    minimum = minimum === null || compareCoreSearchDecimal(value, minimum) < 0 ? value : minimum;
  }
  return minimum;
};

/** `all`: every member of the document; `matching`: the members of the selected paths. */
const productMetric = (entry: EntryState, selected: readonly PathState[], use: MetricUse): string | null =>
  minimumMetric(
    use.members === ALL_MEMBERS ? entry.document.members : selected.map(({ member }) => member),
    use.metricIndex,
  );

const passesExcept = (path: PathState, ignored: number | null): boolean =>
  path.passes.every((pass, index) => pass || index === ignored);
const passesAll = (path: PathState): boolean => passesExcept(path, null);

/**
 * The membership rule. `accept` selects the live paths of a (real or hypothetical) filter set;
 * the entry is a member when a path is selected and every metric-range filter other than
 * `ignoredFilter` holds for the product metric recomputed over that selection. Returns the
 * selected paths, or undefined when the entry is not a member.
 */
const select = (
  entry: EntryState,
  filters: readonly ResolvedFilter[],
  accept: (path: PathState) => boolean,
  ignoredFilter: number | null,
): readonly PathState[] | undefined => {
  const selected = entry.paths.filter((path) => path.live && accept(path));
  if (selected.length === 0) {
    return undefined;
  }
  const metricsHold = filters.every((filter, index) => {
    if (filter.kind !== METRIC_RANGE || index === ignoredFilter) {
      return true;
    }
    const value = productMetric(entry, selected, filter);
    return value !== null && withinBounds(value, filter);
  });
  return metricsHold ? selected : undefined;
};

const facetPrefix = (facet: string): string => `${facet}${STRUCTURED_KEY_SEPARATOR}`;

const increment = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

/** Running minimum of one metric over a set of members: unknown once any member is unknown. */
interface MetricFold {
  readonly known: boolean;
  readonly min: string | null;
}
type MetricFolds = readonly MetricFold[];
const EMPTY_FOLD: MetricFold = { known: true, min: null };

const lesserDecimal = (left: string | null, right: string | null): string | null => {
  if (left === null || right === null) {
    return left ?? right;
  }
  return compareCoreSearchDecimal(right, left) < 0 ? right : left;
};

/** The folds of a member set after one more member with these metric values joins it. */
const foldMetrics = (folds: MetricFolds, values: readonly (string | null)[]): MetricFolds =>
  folds.map((fold, index) => {
    const value = values[index] ?? null;
    return { known: fold.known && value !== null, min: lesserDecimal(fold.min, value) };
  });

/** Whether every matching-scope metric filter holds on the union of two folded member sets. */
const foldsHold = (uses: readonly MetricFilter[], left: MetricFolds, right: MetricFolds): boolean =>
  uses.every((use, index) => {
    const first = left[index] ?? EMPTY_FOLD;
    const second = right[index] ?? EMPTY_FOLD;
    const min = lesserDecimal(first.min, second.min);
    return first.known && second.known && min !== null && withinBounds(min, use);
  });

/** The metric filters over all members: their product metric does not depend on the selection. */
const allScopeMetricsHold = (entry: EntryState, filters: readonly ResolvedFilter[]): boolean =>
  filters.every((filter) => {
    if (filter.kind !== METRIC_RANGE || filter.members !== ALL_MEMBERS) {
      return true;
    }
    const value = minimumMetric(entry.document.members, filter.metricIndex);
    return value !== null && withinBounds(value, filter);
  });

interface TermsPlan {
  /** Entries in the real result that carry the value on a path passing every other filter. */
  readonly carriedByMembers: Map<string, number>;
  readonly filterIndex: number | null;
  /** Entries that are members once the value joins the selection of the facet. */
  readonly hypothetical: Map<string, number>;
  readonly prefix: string;
  /** Values seen on a live path passing every other filter, in snapshot order. */
  readonly present: Set<string>;
  readonly request: TermsCount;
  /** The listed value keys; undefined = every value of the facet. */
  readonly wanted: ReadonlySet<string> | undefined;
}
interface TermsPlans {
  readonly all: readonly TermsPlan[];
  readonly empty: MetricFolds;
  /** The plans a value key counts for, resolved once per distinct key of the snapshot. */
  readonly of: (valueKey: string) => readonly TermsPlan[];
  /** The metric filters over matching members, whose metric each hypothetical selection recomputes. */
  readonly uses: readonly MetricFilter[];
}
type PlanFolds = Map<TermsPlan, Map<string, MetricFolds>>;
interface EntryFolds {
  /** Over the paths of the real selection; undefined when it is empty. */
  readonly real: MetricFolds | undefined;
  /** Per plan and value: over the live paths that carry it and pass every filter but the plan's own. */
  readonly values: PlanFolds;
}

/** The only filter a path fails; null when it fails none, undefined when it fails several. */
const failedFilter = (path: PathState): number | null | undefined => {
  let failed: number | null = null;
  for (const [index, pass] of path.passes.entries()) {
    if (!pass) {
      if (failed !== null) {
        return undefined;
      }
      failed = index;
    }
  }
  return failed;
};

const termsPlans = (compiled: CompiledStructuredQuery, requests: readonly TermsCount[]): TermsPlans => {
  const uses = compiled.filters.filter(
    (filter): filter is MetricFilter => filter.kind === METRIC_RANGE && filter.members !== ALL_MEMBERS,
  );
  const plans = requests.map((request): TermsPlan => ({
    carriedByMembers: new Map(),
    filterIndex: request.filterIndex,
    hypothetical: new Map(),
    prefix: facetPrefix(request.facet),
    present: new Set(),
    request,
    wanted: request.valueKeys === undefined ? undefined : new Set(request.valueKeys),
  }));
  const resolved = new Map<string, readonly TermsPlan[]>();
  const of = (valueKey: string): readonly TermsPlan[] => {
    const known = resolved.get(valueKey);
    if (known !== undefined) {
      return known;
    }
    const applicable = plans.filter(
      ({ prefix, wanted }) => valueKey.startsWith(prefix) && (wanted?.has(valueKey) ?? true),
    );
    resolved.set(valueKey, applicable);
    return applicable;
  };
  return { all: plans, empty: uses.map(() => EMPTY_FOLD), of, uses };
};

/** Joins one path to the folds of a value, for every plan the path is selectable under. */
const foldValue = (
  plans: TermsPlans,
  values: PlanFolds,
  valueKey: string,
  failed: number | null,
  metrics: readonly (string | null)[],
): void => {
  for (const plan of plans.of(valueKey)) {
    if (failed === null || failed === plan.filterIndex) {
      const folds = values.get(plan) ?? new Map<string, MetricFolds>();
      folds.set(valueKey, foldMetrics(folds.get(valueKey) ?? plans.empty, metrics));
      values.set(plan, folds);
    }
  }
};

/**
 * The one traversal of the paths of an entry for every terms count: the filter failure of a path
 * is found once and its value keys are dispatched to the counts they belong to.
 */
const foldEntry = (entry: EntryState, plans: TermsPlans): EntryFolds => {
  let real: MetricFolds | undefined;
  const values: PlanFolds = new Map();
  for (const path of entry.paths) {
    const failed = path.live ? failedFilter(path) : undefined;
    if (failed !== undefined) {
      const metrics = plans.uses.map(({ metricIndex }) => path.member.metrics[metricIndex] ?? null);
      if (failed === null) {
        real = foldMetrics(real ?? plans.empty, metrics);
      }
      for (const valueKey of path.member.valueKeys) {
        foldValue(plans, values, valueKey, failed, metrics);
      }
    }
  }
  return { real, values };
};

/** `members` = the size of the real result, which an entry not carrying the value keeps under an own filter. */
const termsResult = (plan: TermsPlan, members: number): CoreSearchStructuredCount => {
  const { facet, limit, valueKeys: listed } = plan.request;
  const kept = plan.filterIndex === null ? 0 : members;
  const countOfValue = (valueKey: string) => ({
    count: (plan.hypothetical.get(valueKey) ?? 0) + kept - (plan.carriedByMembers.get(valueKey) ?? 0),
    value: valueKey.slice(plan.prefix.length),
  });
  const values =
    listed === undefined
      ? Array.from(plan.present, countOfValue)
          .filter(({ count }) => count > 0)
          .toSorted((left, right) => right.count - left.count || compareCoreSearchText(left.value, right.value))
      : listed.map(countOfValue);
  return { facet, kind: TERMS, values: values.slice(0, limit) };
};

/**
 * Count of value v = size of the real result with v added to the selection of its facet. Every
 * path is visited once for all requested facets together. Where an entry carries v on a live path
 * passing every other filter, it is evaluated under that hypothetical selection (the real selection
 * joined by those paths), its matching-scope metrics recomputed from the folded minima. Where it
 * does not carry v there it keeps its real membership, which only an own filter can give it.
 * Unlisted values are the ones present on such paths anywhere in the snapshot and surface only
 * with a positive count; listed values keep the request order and may count zero. `limit` caps
 * both. The counts are keyed by their request.
 */
const termsCounts = (
  entries: readonly EntryState[],
  compiled: CompiledStructuredQuery,
  requests: readonly TermsCount[],
): ReadonlyMap<ResolvedCountRequest, CoreSearchStructuredCount> => {
  const plans = termsPlans(compiled, requests);
  const { empty, uses } = plans;
  let members = 0;
  for (const entry of requests.length === 0 ? [] : entries) {
    const { real, values } = foldEntry(entry, plans);
    const fixed = allScopeMetricsHold(entry, compiled.filters);
    const member = fixed && real !== undefined && foldsHold(uses, real, empty);
    members += member ? 1 : 0;
    for (const [plan, folded] of values) {
      const owned = plan.filterIndex !== null;
      // Without an own filter the hypothetical selection is the carrying paths alone.
      const base = owned && real !== undefined ? real : empty;
      for (const [valueKey, folds] of folded) {
        plan.present.add(valueKey);
        if (owned && member) {
          increment(plan.carriedByMembers, valueKey);
        }
        if (fixed && foldsHold(uses, folds, base)) {
          increment(plan.hypothetical, valueKey);
        }
      }
    }
  }
  return new Map(plans.all.map((plan) => [plan.request, termsResult(plan, members)]));
};

/** Bucket i covers [b(i-1), b(i)); the first is unbounded below and the last unbounded above. */
const bucketBounds = (boundaries: readonly string[]): readonly Bounds[] =>
  Array.from({ length: boundaries.length + 1 }, (_, index) => {
    const bounds: MutableBounds = {};
    const from = boundaries[index - 1];
    const to = boundaries[index];
    if (to !== undefined) {
      bounds.max = { inclusive: false, value: to };
    }
    if (from !== undefined) {
      bounds.min = { inclusive: true, value: from };
    }
    return bounds;
  });

const bucketOf = (bounds: Bounds, count: number): CoreSearchStructuredCountBucket => {
  const bucket: MutableBucket = { count };
  if (bounds.min !== undefined) {
    bucket.from = bounds.min.value;
  }
  if (bounds.max !== undefined) {
    bucket.to = bounds.max.value;
  }
  return bucket;
};

const extremes = (values: readonly string[]): Extremes => {
  const [first] = values;
  if (first === undefined) {
    return {};
  }
  let max = first;
  let min = first;
  for (const value of values) {
    max = compareCoreSearchDecimal(value, max) > 0 ? value : max;
    min = compareCoreSearchDecimal(value, min) < 0 ? value : min;
  }
  return { max, min };
};

/**
 * Extremes: the facet's range filter is lifted in whatever unit it was asked in, the remaining
 * filters and the metrics are evaluated once per entry, and the values of the (facet, unit) are
 * read from the selected paths of every entry that stays a member. Buckets are prospective counts:
 * the facet's range filter is replaced by the bucket, so the metrics are recomputed over the paths
 * that have a value in the bucket.
 */
const rangeCount = (
  entries: readonly EntryState[],
  compiled: CompiledStructuredQuery,
  request: RangeCount,
): CoreSearchStructuredCount => {
  const { buckets, facet, facetUnit, filterIndex, unit } = request;
  const lifted = (path: PathState): boolean => passesExcept(path, filterIndex);
  /** Whether the entry is in the result once the own range filter is replaced by `bounds`. */
  const memberOf = (entry: EntryState, bounds: Bounds): boolean =>
    select(entry, compiled.filters, (path) => lifted(path) && memberHasNumber(path.member, facetUnit, bounds), null) !==
    undefined;
  const selectable = entries.flatMap((entry) =>
    (select(entry, compiled.filters, lifted, null) ?? []).flatMap(({ member }) =>
      member.numbers.flatMap((number) => (number.facetUnit === facetUnit ? [number.value] : [])),
    ),
  );
  const count: MutableRangeCount = { facet, kind: RANGE, ...extremes(selectable), unit };
  if (buckets !== undefined) {
    count.buckets = bucketBounds(buckets).map((bounds) =>
      bucketOf(bounds, entries.filter((entry) => memberOf(entry, bounds)).length),
    );
  }
  return count;
};

const metricCount = (
  entries: readonly EntryState[],
  compiled: CompiledStructuredQuery,
  request: MetricCount,
): CoreSearchStructuredCount => {
  const { buckets, filterIndex, metric } = request;
  // The product metric of every entry that is a member once the metric's own filter is lifted.
  const values = entries.flatMap((entry) => {
    const selected = select(entry, compiled.filters, passesAll, filterIndex);
    const value = selected === undefined ? null : productMetric(entry, selected, request);
    return value === null ? [] : [value];
  });
  const count: MutableMetricCount = { kind: METRIC_RANGE, ...extremes(values), metric };
  if (buckets !== undefined) {
    count.buckets = bucketBounds(buckets).map((bounds) =>
      bucketOf(bounds, values.filter((value) => withinBounds(value, bounds)).length),
    );
  }
  return count;
};

/** The counts in request order; the terms counts share one traversal of the paths. */
const countsOf = (
  entries: readonly EntryState[],
  compiled: CompiledStructuredQuery,
): readonly CoreSearchStructuredCount[] => {
  const terms = termsCounts(
    entries,
    compiled,
    compiled.counts.flatMap((request) => (request.kind === TERMS ? [request] : [])),
  );
  return compiled.counts.flatMap((request): readonly CoreSearchStructuredCount[] => {
    if (request.kind === TERMS) {
      const count = terms.get(request);
      return count === undefined ? [] : [count];
    }
    return [request.kind === RANGE ? rangeCount(entries, compiled, request) : metricCount(entries, compiled, request)];
  });
};

/** A term selector needs the value on a matched path; adjustments never look at unmatched members. */
const adjustmentApplies = (adjustment: ResolvedRankAdjustment, result: ResultEntry): boolean => {
  const { resourceId } = result.entry.document;
  if (adjustment.kind === PIN) {
    return adjustment.resourceId === resourceId;
  }
  const { selector } = adjustment;
  return selector.kind === TERM
    ? result.matched.some(({ values }) => values.has(selector.valueKey))
    : selector.resourceIds.includes(resourceId);
};

const rankAdjustment = (order: RelevanceOrder, result: ResultEntry): number => {
  let sum = 0;
  for (const adjustment of order.adjustments) {
    if (adjustment.kind !== PIN && adjustmentApplies(adjustment, result)) {
      sum += adjustment.kind === BOOST ? adjustment.amount : -adjustment.amount;
    }
  }
  return Math.max(-STRUCTURED_MAX_ADJUSTMENT, Math.min(STRUCTURED_MAX_ADJUSTMENT, sum));
};

/**
 * The boosts and buries `rankAdjustment` sums for the hit before its clamp, as indexes in `order.adjustments`,
 * ascending; none for the protected tier, which ranks without adjustments.
 */
const hitAdjustments = (compiled: CompiledStructuredQuery, ranked: RankedEntry): readonly number[] => {
  const { order } = compiled;
  if (order.kind !== RELEVANCE || ranked.protectedTier) {
    return [];
  }
  return order.adjustments.flatMap((adjustment, index) =>
    adjustment.kind !== PIN && adjustmentApplies(adjustment, ranked) ? [index] : [],
  );
};

const pinOrder = (order: RelevanceOrder, result: ResultEntry): number => {
  const pin = order.adjustments.find((adjustment) => adjustment.kind === PIN && adjustmentApplies(adjustment, result));
  return pin?.kind === PIN ? pin.order : STRUCTURED_UNPINNED_ORDER;
};

/** Sum over the query slots of the weight of the best class whose score query holds on the short vector. */
const fieldScore = (
  order: RelevanceOrder,
  compiled: CompiledStructuredQuery,
  document: StructuredIndexDocument,
  textLevel: number | null,
): number => {
  if (textLevel === null) {
    return 0;
  }
  let total = 0;
  for (const levels of compiled.scoreQueries) {
    const queries = levels[textLevel] ?? [];
    const matched = queries.findIndex((query) => evaluateTsQuery(query, document.short));
    total += order.classWeights[SCORED_CLASSES[matched] ?? UNSCORED_CLASS];
  }
  return total;
};

const bestTextLevel = (matched: readonly PathState[]): number | null => {
  let best: number | null = null;
  for (const { textLevel } of matched) {
    if (textLevel !== null && (best === null || textLevel < best)) {
      best = textLevel;
    }
  }
  return best;
};

/** The visible title equals the query, where the profile evaluates the exact-title tier. */
const exactTitleHolds = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  document: StructuredIndexDocument,
): boolean =>
  snapshot.profile.exactTitle &&
  document.titleHidden !== true &&
  compiled.queryKey !== null &&
  document.titleKey === compiled.queryKey;

/**
 * Whether a hit ranked `tier` may have a visible title equal to the query that its tier does not
 * show: only where the order ranks the exact title below `tier`. Where the order ranks it above,
 * its own exact-title test on the stored title key has already failed for every hit not ranked
 * `exact_title`, and nothing decides otherwise.
 */
export const structuredExactTitleBelow = (
  compiled: CompiledStructuredQuery,
  tier: CoreSearchTierMechanism | undefined,
): boolean => {
  const priorities = compiled.order.kind === RELEVANCE ? compiled.order.priorities : CORE_SEARCH_TIER_MECHANISMS;
  return tier !== undefined && priorities.indexOf(EXACT_TITLE) > priorities.indexOf(tier);
};

/** Best of exact title, historical code and the lexical mechanism, in the order's priorities. */
const bestTier = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  result: ResultEntry,
  textLevel: number | null,
): CoreSearchTierMechanism | undefined => {
  const priorities = compiled.order.kind === RELEVANCE ? compiled.order.priorities : CORE_SEARCH_TIER_MECHANISMS;
  const candidates = new Set<CoreSearchTierMechanism>();
  if (exactTitleHolds(snapshot, compiled, result.entry.document)) {
    candidates.add(EXACT_TITLE);
  }
  if (result.matched.some(({ historicalCode }) => historicalCode)) {
    candidates.add(HISTORICAL_CODE);
  }
  const lexical = textLevel === null ? undefined : compiled.tierFormulas[textLevel]?.mechanism;
  if (lexical !== undefined) {
    candidates.add(lexical);
  }
  return priorities.find((mechanism) => candidates.has(mechanism));
};

const negatedScore = (score: number): string => String(score === 0 ? 0 : -score);

/** `STRUCTURED_LEADING_TITLE_SCORE` for a visible title that leads with the query, else 0. */
const leadingScore = (compiled: CompiledStructuredQuery, document: StructuredIndexDocument): number =>
  compiled.leadingTitle !== undefined &&
  document.titleHidden !== true &&
  structuredLeadingTitleHolds(document.titleKey, compiled.leadingTitle)
    ? STRUCTURED_LEADING_TITLE_SCORE
    : 0;

const UUID_VARIANT = '8';
const UUID_VERSION = '8';

/**
 * The stable row handle of an entry in the memory generation, a canonical lowercase UUID: a digest
 * of the scope and the entry identity (resource id; for a staff entry also its unit and epoch,
 * whose ledger identity is stable within the epoch). It names the entry, never its rank.
 */
export const structuredMemoryRowId = (scopeId: string, document: StructuredIndexDocument): string => {
  const { staff } = document;
  const hex = coreSearchStableDigest(
    staff === undefined
      ? [scopeId, document.resourceId]
      : [scopeId, coreSearchStaffUnitKey(staff.unit), staff.unitEpoch, document.resourceId],
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `${UUID_VERSION}${hex.slice(13, 16)}`,
    `${UUID_VARIANT}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
};

const rank = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  result: ResultEntry,
): RankedEntry => {
  const { order } = compiled;
  const { document } = result.entry;
  const textLevel = bestTextLevel(result.matched);
  const tier = isBrowse(compiled) ? undefined : bestTier(snapshot, compiled, result, textLevel);
  const base = { ...result, pinned: false, rowId: structuredMemoryRowId(snapshot.scopeId, document), textLevel, tier };
  const k4 = order.kind === METRIC ? '' : document.titleSort;
  // The identity of a staff entry is (unit, resource id); a public slice key has no unit part.
  const tail: Pick<RankKey, 'k4' | 'k5' | 'k6'> =
    document.staff === undefined
      ? { k4, k5: document.resourceId }
      : { k4, k5: document.resourceId, k6: coreSearchStaffUnitKey(document.staff.unit) };
  if (order.kind === RELEVANCE) {
    const protectedTier = result.matched.some(({ currentCode }) => currentCode);
    const score = fieldScore(order, compiled, document, textLevel);
    const tierBase =
      tier === undefined ? 0 : (LAST_TIER_POSITION - order.priorities.indexOf(tier)) * STRUCTURED_TIER_SCORE_STEP;
    const ordinary = tierBase + leadingScore(compiled, document) + score + rankAdjustment(order, result);
    const pin = protectedTier ? STRUCTURED_UNPINNED_ORDER : pinOrder(order, result);
    return {
      ...base,
      key: {
        k1: protectedTier ? 0 : 1,
        k2: pin,
        k3: negatedScore(protectedTier ? score : ordinary),
        ...tail,
      },
      pinned: pin !== STRUCTURED_UNPINNED_ORDER,
      protectedTier,
    };
  }
  if (order.kind === METRIC) {
    const value = productMetric(result.entry, result.matched, order);
    return { ...base, key: { k1: value === null ? 1 : 0, k2: 0, k3: value ?? '', ...tail }, protectedTier: false };
  }
  return { ...base, key: { k1: 0, k2: 0, k3: document.titleKey, ...tail }, protectedTier: false };
};

/** The last tie-breaks of every order: resource id, then the unit key of a staff entry. */
const compareIdentity: KeyComparison = (left, right) =>
  compareCoreSearchText(left.k5, right.k5) || compareCoreSearchText(left.k6 ?? '', right.k6 ?? '');
const compareTail: KeyComparison = (left, right) =>
  compareCoreSearchText(left.k4, right.k4) || compareIdentity(left, right);

const keyComparison = (order: ResolvedOrder): KeyComparison => {
  if (order.kind === RELEVANCE) {
    return (left, right) =>
      left.k1 - right.k1 || left.k2 - right.k2 || Number(left.k3) - Number(right.k3) || compareTail(left, right);
  }
  const direction = order.direction === DESC ? -1 : 1;
  if (order.kind === METRIC) {
    // Unknown metrics (k1 = 1) stay last in both directions and order by resource id only.
    return (left, right) =>
      left.k1 - right.k1 ||
      (left.k1 === 0 ? direction * compareCoreSearchDecimal(left.k3, right.k3) : 0) ||
      compareIdentity(left, right);
  }
  return (left, right) =>
    direction * compareCoreSearchText(left.k3, right.k3) ||
    direction * compareCoreSearchText(left.k4, right.k4) ||
    compareIdentity(left, right);
};

/** The vector restricted to the positions of one role; positionless lexemes belong to no role. */
const withinSpan = (vector: LexemeVector, span: StructuredRoleSpan): LexemeVector => {
  const restricted = new Map<string, readonly LexemePosition[]>();
  for (const [lexeme, positions] of vector) {
    const kept = positions.filter(({ position }) => position >= span.from && position <= span.to);
    if (kept.length > 0) {
      restricted.set(lexeme, kept);
    }
  }
  return restricted;
};

const edgeLeafHolds = (edge: StructuredCompiledEdge, level: number, holds: (leaf: number) => boolean): boolean => {
  const leaf = edge.leaves[level] ?? null;
  return leaf !== null && holds(leaf);
};

type FieldOccurrenceTarget = Extract<CoreSearchStructuredOccurrence['target'], { readonly kind: 'field' }>;

/** The logical span of a field target: its offsets placed on the role span of its level. */
const targetSpan = (
  spans: readonly StructuredRoleSpan[],
  target: FieldOccurrenceTarget,
): StructuredRoleSpan | undefined => {
  const start = spans.find(({ role }) => role === target.role)?.from;
  return start === undefined ? undefined : { from: start + target.from, role: target.role, to: start + target.to };
};

/** The field occurrence's value: the leaf restricted to its span, on the axis of its level. */
const occurrenceHolds = (
  document: StructuredIndexDocument,
  matched: ReadonlyMap<number, StructuredIndexMember>,
  occurrence: CoreSearchStructuredOccurrence,
  target: FieldOccurrenceTarget,
  leaf: TsQueryNode,
): boolean => {
  if (target.level === 'product') {
    const span = targetSpan(document.roleSpans, target);
    return span !== undefined && evaluateNormalTsQuery(leaf, withinSpan(document.full, span));
  }
  const member = matched.get(occurrence.members.from);
  const span = member === undefined ? undefined : targetSpan(member.roleSpans, target);
  const lexemes = member?.lexemes ?? null;
  return span !== undefined && lexemes !== null && evaluateNormalTsQuery(leaf, withinSpan(lexemes, span));
};

/**
 * Slot occurrence evidence, one decision per role in `roles` order: over the field occurrences of
 * that role on every matched path that satisfy `leaf`.
 */
const slotOccurrences = (
  document: StructuredIndexDocument,
  occurrences: readonly CoreSearchStructuredOccurrence[],
  matchedPaths: readonly PathState[],
  leaf: TsQueryNode,
  roles: readonly string[],
): readonly CoreSearchStructuredOccurrenceDecision[] => {
  const matched = new Map(matchedPaths.map(({ member }) => [member.ordinal, member]));
  const qualifying = occurrences.filter(
    (occurrence) =>
      occurrence.target.kind === 'field' && occurrenceHolds(document, matched, occurrence, occurrence.target, leaf),
  );
  return roles.map((role) =>
    decideCoreSearchOccurrences(qualifying.filter(({ target }) => target.kind === 'field' && target.role === role)),
  );
};

/**
 * The evidence of a slot whose edge matched at `mechanism` on `roles`. A `direct` match of an
 * original edge names the roles that need a word prefix: those absent from `wholeWordRoles`, the
 * roles on which the edge's leaf without its prefix operands holds (asked only for such a match).
 */
export const structuredSlotEvidence = (
  edge: StructuredCompiledEdge,
  mechanism: LexicalTierMechanism,
  roles: readonly string[],
  wholeWordRoles: () => ReadonlySet<string>,
): CoreSearchStructuredSlotEvidence => {
  if (edge.synonym !== undefined) {
    return { mechanism: SYNONYM, roles, synonym: edge.synonym };
  }
  if (mechanism !== DIRECT) {
    return { mechanism, roles };
  }
  const wholeWord = wholeWordRoles();
  const prefixRoles = roles.filter((role) => !wholeWord.has(role));
  return prefixRoles.length === 0 ? { mechanism, roles } : { mechanism, prefixRoles, roles };
};

/** The visible text of one level of a path: each role span as its own vector, restricted once. */
export type StructuredSpanTexts = readonly { readonly role: string; readonly vector: LexemeVector }[];

/** The role spans of `vector`, each restricted to its own positions; none for a level without text. */
export const structuredSpanTexts = (
  vector: LexemeVector | null,
  spans: readonly StructuredRoleSpan[],
): StructuredSpanTexts =>
  vector === null ? [] : spans.map((span) => ({ role: span.role, vector: withinSpan(vector, span) }));

/**
 * Ordinals of the members a field occurrence the caller sees is recorded on: the members whose
 * text attests a reason (`CoreSearchFactSourceSchema`: a value without a source is never one).
 */
export const structuredAttestedMembers = (
  occurrences: readonly CoreSearchStructuredOccurrence[] | undefined,
): ReadonlySet<number> =>
  new Set(
    (occurrences ?? []).flatMap(({ members, target }) =>
      target.kind === 'field' && target.level === 'member' ? [members.from] : [],
    ),
  );

/** The graph slot evidence is stated on: its level, which of its leaves hold, and on which roles. */
export interface StructuredEvidenceGraph {
  readonly edges: readonly StructuredCompiledEdge[];
  readonly holds: (leaf: number) => boolean;
  readonly leaves: readonly TsQueryNode[];
  readonly level: number;
  /** The visible roles of the stated path whose span satisfies a leaf, product roles first. */
  readonly satisfiedBy: (leaf: TsQueryNode) => ReadonlySet<string>;
  readonly tierFormulas: CompiledStructuredQuery['tierFormulas'];
}

const satisfiedOn =
  (texts: StructuredSpanTexts) =>
  (leaf: TsQueryNode): ReadonlySet<string> =>
    new Set(texts.flatMap(({ role, vector }) => (evaluateNormalTsQuery(leaf, vector) ? [role] : [])));

/** Whether a leaf holds inside some span of `texts`; each leaf is evaluated once, when first asked. */
const leafHoldsOn = (leaves: readonly TsQueryNode[], texts: StructuredSpanTexts): ((leaf: number) => boolean) => {
  const known = new Map<number, boolean>();
  return (index) => {
    const cached = known.get(index);
    if (cached !== undefined) {
      return cached;
    }
    const leaf = leaves[index];
    const holds = leaf !== undefined && texts.some(({ vector }) => evaluateNormalTsQuery(leaf, vector));
    known.set(index, holds);
    return holds;
  };
};

/**
 * The graph the slots of a hit are stated on. With the lexical levels in Core order (no
 * `statedGraph`) it is the compiled graph on the evidence path, at the hit's best level with the
 * leaf bits it was ranked by. Otherwise it is the stated graph on the candidate path whose text
 * reaches the lowest stated level, the first in ordinal order among equals: the most specific
 * reason that holds on any candidate, whichever level ranked the hit. `candidates` are the member
 * texts of the matched paths a reason may be stated on, in ordinal order, the evidence path's
 * among them; each is read with the product text. A leaf holds where it holds inside one visible
 * role span. Each leaf is evaluated at most once on the product and once on a member, only when a
 * formula still depends on it, and no level at or below the best one found is evaluated again.
 * Undefined when no stated level holds on any candidate.
 */
export const structuredEvidenceGraph = (
  compiled: CompiledStructuredQuery,
  product: StructuredSpanTexts,
  evidence: { readonly bits: readonly boolean[]; readonly level: number; readonly member: StructuredSpanTexts },
  candidates: () => readonly StructuredSpanTexts[],
): StructuredEvidenceGraph | undefined => {
  const stated = compiled.statedGraph;
  if (stated === undefined) {
    return {
      edges: compiled.edges,
      holds: (leaf) => evidence.bits[leaf] === true,
      leaves: compiled.leaves,
      level: evidence.level,
      satisfiedBy: satisfiedOn([...product, ...evidence.member]),
      tierFormulas: compiled.tierFormulas,
    };
  }
  const onProduct = leafHoldsOn(stated.leaves, product);
  let best: StructuredEvidenceGraph | undefined;
  for (const member of candidates()) {
    const onMember = leafHoldsOn(stated.leaves, member);
    const holds = (leaf: number): boolean => onProduct(leaf) || onMember(leaf);
    const below = best?.level ?? stated.tierFormulas.length;
    const level = stated.tierFormulas.slice(0, below).findIndex(({ formula }) => evaluateFormula(formula, holds));
    if (level !== -1) {
      best = { ...stated, holds, level, satisfiedBy: satisfiedOn([...product, ...member]) };
    }
    if (best?.level === 0) {
      break;
    }
  }
  return best;
};

const edgeEvidence = (
  snapshot: StructuredScopeSnapshot,
  graph: StructuredEvidenceGraph,
  ranked: RankedEntry,
  edge: StructuredCompiledEdge,
): CoreSearchStructuredSlotEvidence | undefined => {
  const { document } = ranked.entry;
  const { satisfiedBy } = graph;
  const level = graph.tierFormulas.findIndex((_, index) => edgeLeafHolds(edge, index, graph.holds));
  const leafIndex = edge.leaves[level] ?? null;
  const leaf = leafIndex === null ? undefined : graph.leaves[leafIndex];
  const mechanism = graph.tierFormulas[level]?.mechanism;
  if (leaf === undefined || mechanism === undefined) {
    return undefined;
  }
  const satisfied = satisfiedBy(leaf);
  const roles = snapshot.profile.roles.flatMap(({ key }) => (satisfied.has(key) ? [key] : []));
  const evidence = structuredSlotEvidence(edge, mechanism, roles, () => satisfiedBy(withoutTsQueryPrefixes(leaf)));
  return document.occurrences === undefined
    ? evidence
    : { ...evidence, occurrences: slotOccurrences(document, document.occurrences, ranked.matched, leaf, roles) };
};

/** Track complete slot covers with member evidence, including alternatives to the displayed cover. */
export const structuredMemberContributesText = (
  compiled: CompiledStructuredQuery,
  bits: readonly boolean[],
  vector: LexemeVector,
  spans: readonly StructuredRoleSpan[],
): boolean => {
  // Levels are cumulative. The last admits every allowed mechanism, even when a
  // better Product-only match (e.g. direct before morphology) won the displayed slot.
  const level = compiled.tierFormulas.length - 1;
  const reachable = new Map<number, boolean>([[0, false]]);
  const count = compiled.scoreQueries.length;
  for (let slot = 0; slot < count; slot += 1) {
    const contributed = reachable.get(slot);
    if (contributed === undefined) {
      continue;
    }
    for (const edge of compiled.edges) {
      const index = edge.leaves[level];
      const end = Math.min(edge.end, count);
      if (
        edge.start !== slot ||
        end <= slot ||
        index === undefined ||
        index === null ||
        bits[index] !== true ||
        reachable.get(end) === true
      ) {
        continue;
      }
      const leaf = compiled.leaves[index];
      reachable.set(
        end,
        contributed ||
          (leaf !== undefined && spans.some((span) => evaluateNormalTsQuery(leaf, withinSpan(vector, span)))),
      );
    }
  }
  return reachable.get(count) === true;
};

const memberSpanTexts = ({ lexemes, roleSpans }: StructuredIndexMember): StructuredSpanTexts =>
  structuredSpanTexts(lexemes, roleSpans);

/**
 * Slot evidence on the evidence graph (`structuredEvidenceGraph`) of the lowest-ordinal matched
 * path that reaches the hit's best lexical level. A reason may also be stated on every matched
 * path whose member a field occurrence the caller sees is recorded on.
 */
const slotEvidence = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  ranked: RankedEntry,
): readonly CoreSearchStructuredSlotEvidence[] | undefined => {
  const path = ranked.matched.find(({ textLevel }) => textLevel === ranked.textLevel);
  if (ranked.textLevel === null || path === undefined) {
    return undefined;
  }
  const { document } = ranked.entry;
  const graph = structuredEvidenceGraph(
    compiled,
    structuredSpanTexts(document.full, document.roleSpans),
    { bits: path.leafBits, level: ranked.textLevel, member: memberSpanTexts(path.member) },
    () => {
      const attested = structuredAttestedMembers(document.occurrences);
      return ranked.matched.flatMap((candidate) =>
        candidate === path || attested.has(candidate.member.ordinal) ? [memberSpanTexts(candidate.member)] : [],
      );
    },
  );
  if (graph === undefined) {
    return undefined;
  }
  const slotCount = compiled.scoreQueries.length;
  const usable = graph.edges.filter((edge) => edge.end > edge.start && edgeLeafHolds(edge, graph.level, graph.holds));
  // Slots from which the remaining slots can be covered, found once, from the last slot backwards.
  const coverable = new Set<number>();
  const reaches = (slot: number): boolean => slot >= slotCount || coverable.has(slot);
  let from = slotCount;
  while (from > 0) {
    from -= 1;
    const start = from;
    if (usable.some((edge) => edge.start === start && reaches(edge.end))) {
      coverable.add(start);
    }
  }
  const evidence: CoreSearchStructuredSlotEvidence[] = [];
  let slot = 0;
  while (slot < slotCount) {
    const current = slot;
    const edge = usable.find((candidate) => candidate.start === current && reaches(candidate.end));
    const found = edge === undefined ? undefined : edgeEvidence(snapshot, graph, ranked, edge);
    if (edge === undefined || found === undefined) {
      return undefined;
    }
    evidence.push(...Array.from({ length: Math.min(edge.end, slotCount) - current }, () => found));
    slot = edge.end;
  }
  return evidence;
};

const compareCodes = (left: StructuredIndexCode, right: StructuredIndexCode): number =>
  compareCoreSearchText(left.kind, right.kind) ||
  compareCoreSearchText(left.value, right.value) ||
  compareCoreSearchText(left.state, right.state) ||
  compareCoreSearchText(left.target, right.target);

/**
 * The probed codes of the hit: product-level ones, those of matched members, all under broad
 * compatibility. A hit with none of them lists instead the least code a probe starts, in
 * (kind, value, state, target) order (`prefix`): one code, so its occurrence evidence can be
 * unique however many codes the prefix starts.
 */
interface HitCodes {
  readonly codes: readonly StructuredIndexCode[];
  /** The codes are the codes a probe starts: the hit has no exact one. */
  readonly prefix: boolean;
}
const hitCodes = (compiled: CompiledStructuredQuery, ranked: RankedEntry): HitCodes => {
  const broad = compiled.codes?.compatibility === BROAD;
  const matchedOrdinals = new Set(ranked.matched.map(({ member }) => member.ordinal));
  const incident = ({ ordinal }: StructuredIndexCode) => ordinal === null || broad || matchedOrdinals.has(ordinal);
  const exact = ranked.entry.codes.filter(incident);
  if (exact.length > 0) {
    return { codes: exact, prefix: false };
  }
  const [least] = ranked.entry.prefixCodes.filter(incident).toSorted(compareCodes);
  return least === undefined ? { codes: [], prefix: false } : { codes: [least], prefix: true };
};

/** Code occurrence evidence over the occurrences of the hit's probed codes. */
const codeOccurrence = (
  occurrences: readonly CoreSearchStructuredOccurrence[],
  codes: readonly StructuredIndexCode[],
): CoreSearchStructuredOccurrenceDecision =>
  decideCoreSearchOccurrences(
    occurrences.filter(
      ({ target }) =>
        target.kind === 'code' &&
        codes.some(
          ({ kind, state, target: codeTarget, value }) =>
            target.code.kind === kind &&
            target.code.state === state &&
            target.code.target === codeTarget &&
            target.code.value === value,
        ),
    ),
  );

/**
 * Probed codes of the hit in (kind, value, state, target) order: product-level ones and those of
 * matched members; every probed code of the document under broad compatibility.
 */
const codeMatches = (
  codes: readonly StructuredIndexCode[],
  ranked: RankedEntry,
): readonly CoreSearchStructuredCodeMatch[] => {
  const memberKeys = new Map(ranked.entry.document.members.map(({ key, ordinal }) => [ordinal, key]));
  return codes.toSorted(compareCodes).map(({ kind, ordinal, state, target }): CoreSearchStructuredCodeMatch => {
    const member = ordinal === null ? null : (memberKeys.get(ordinal) ?? null);
    return member === null ? { kind, state, target } : { kind, member, state, target };
  });
};

/** The order metric under a metric order, else the metric of the first metric-range filter. */
const hitMetric = (compiled: CompiledStructuredQuery, ranked: RankedEntry): CoreSearchStructuredHit['metric'] => {
  const use =
    compiled.order.kind === METRIC
      ? compiled.order
      : compiled.filters.find((filter): filter is MetricFilter => filter.kind === METRIC_RANGE);
  if (use === undefined) {
    return undefined;
  }
  const value = productMetric(ranked.entry, ranked.matched, use);
  return value === null ? { key: use.metric } : { key: use.metric, value };
};

const hitOf = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  request: StructuredPageWindow,
  ranked: RankedEntry,
): CoreSearchStructuredHit => {
  const { codes, prefix } = hitCodes(compiled, ranked);
  const { occurrences } = ranked.entry.document;
  const hit: MutableHit = {
    codeMatches: codeMatches(codes, ranked),
    document: ranked.entry.document.hit,
    key: { rowId: ranked.rowId },
    matchedMembers: ranked.matched
      .flatMap(({ member }) => (member.key === null ? [] : [member.key]))
      .slice(0, request.include.matchedMembers),
    pinned: ranked.pinned,
    protected: ranked.protectedTier,
  };
  if (request.include.adjustments === true) {
    hit.adjustments = hitAdjustments(compiled, ranked);
  }
  if (prefix) {
    hit.codePrefix = true;
  } else if (
    ranked.matched.some(
      ({ leafBits, member, textLevel }) =>
        textLevel !== null &&
        member.lexemes !== null &&
        codes.some(({ ordinal }) => ordinal !== null && ordinal !== member.ordinal) &&
        structuredMemberContributesText(compiled, leafBits, member.lexemes, member.roleSpans),
    )
  ) {
    hit.hasCompetingMemberText = true;
  }
  if (occurrences !== undefined && codes.length > 0) {
    hit.codeOccurrence = codeOccurrence(occurrences, codes);
  }
  const metric = hitMetric(compiled, ranked);
  if (metric !== undefined) {
    hit.metric = metric;
  }
  const slots = slotEvidence(snapshot, compiled, ranked);
  if (slots !== undefined) {
    hit.slots = slots;
  }
  if (ranked.tier !== undefined) {
    hit.tier = ranked.tier;
  }
  if (structuredExactTitleBelow(compiled, ranked.tier) && exactTitleHolds(snapshot, compiled, ranked.entry.document)) {
    hit.exactTitle = true;
  }
  return hit;
};

/** A decoded cursor continues only the page basis it was issued for. */
const continuationFits = (
  basis: CoreSearchStructuredPageBasis,
  after: NonNullable<StructuredPageWindow['after']>,
): boolean =>
  after.activeRevision === basis.activeRevision &&
  after.fingerprint === basis.fingerprint &&
  after.invalidationRevision === basis.invalidationRevision &&
  after.scopeId === basis.scopeId;

const continuationInvalid = (): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason: CONTINUATION_REASON });

/**
 * One page of a structured read over a scope snapshot. `compiled` is the compiled form of
 * `request`; the request itself contributes the continuation, the page size and what to include.
 * A cursor of another basis, or whose anchor row is not a hit of this read, is
 * `CoreSearchProjectionInvalid`: the client restarts.
 * Rank adjustments only reorder: membership, total and counts never depend on them.
 */
export const evaluateStructuredPage = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  request: StructuredPageWindow,
): Result.Result<CoreSearchStructuredPage, CoreSearchProjectionInvalid> => {
  const basis: CoreSearchStructuredPageBasis = {
    activeRevision: snapshot.activeRevision,
    fingerprint: compiled.fingerprint,
    invalidationRevision: snapshot.invalidationRevision,
    scopeId: snapshot.scopeId,
  };
  const { after } = request;
  if (after !== undefined && !continuationFits(basis, after)) {
    return Result.fail(continuationInvalid());
  }
  const population =
    snapshot.visibility === undefined
      ? snapshot.documents
      : coreSearchStaffVisibleDocuments(snapshot.documents, snapshot.visibility, snapshot.profile);
  const leafBits = populationLeafBits(population, compiled, snapshot.aliases);
  const entries = population.map((document) => pathStates(document, compiled, leafBits.get(document)));
  const compare = keyComparison(compiled.order);
  const ranked = entries
    .flatMap((entry): readonly RankedEntry[] => {
      const matched = select(entry, compiled.filters, passesAll, null);
      return matched === undefined ? [] : [rank(snapshot, compiled, { entry, matched })];
    })
    .toSorted((left, right) => compare(left.key, right.key));
  // The anchor is resolved in the authorized, filtered and ranked population of this read; an
  // anchor that is gone, no longer visible or no longer matching restarts the client.
  const anchor = after === undefined ? -1 : ranked.findIndex(({ rowId }) => rowId === after.key.rowId);
  if (after !== undefined && anchor === -1) {
    return Result.fail(continuationInvalid());
  }
  const remaining = ranked.slice(anchor + 1);
  const hits = remaining.slice(0, request.pageSize);
  const last = hits.at(-1);
  const page: MutablePage = {
    basis,
    counts: countsOf(entries, compiled),
    hits: hits.map((entry) => hitOf(snapshot, compiled, request, entry)),
  };
  if (last !== undefined && remaining.length > hits.length) {
    page.next = coreSearchStructuredCursorAfter(basis, { rowId: last.rowId });
  }
  if (request.include.total) {
    page.total = ranked.length;
  }
  return Result.succeed(page);
};
