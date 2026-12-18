import { Effect, Option, Result } from 'effect';

import { withOptional } from '../../access/decision/optional.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { LexicalAnalyzerUnavailable } from '../lexical/analyzer-unavailable.ts';
import type { LexicalFailure, LexicalPolicy, LexicalScope } from '../lexical/contracts.ts';
import { LexicalInvalid } from '../lexical/invalid.ts';
import { prepareLexicalQuery, sameLexicalScope, sameMorphologyIdentity } from '../lexical/prepare.ts';
import type { LexicalEdge } from '../lexical/prepare.ts';
import type { LexicalToken } from '../lexical/text.ts';
import { LexicalTooComplex } from '../lexical/too-complex.ts';
import { CoreSearchProjectionInvalid, coreSearchStructuredSliceReadable } from '../projection.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import {
  structuredEqualityProbe,
  structuredFacetMarkerLexeme,
  structuredLeadingKey,
  structuredMemberProbe,
  structuredPrefixProbes,
  structuredTitleKey,
} from './build.ts';
import { structuredCodePrefixRanges } from './code-prefix.ts';
import {
  canonicalCoreSearchDecimal,
  CORE_SEARCH_LEXICAL_TIER_MECHANISMS,
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
} from './contracts.ts';
import type {
  CoreSearchRankAdjustment,
  CoreSearchStructuredCountRequest,
  CoreSearchStructuredFilter,
  CoreSearchStructuredOrder,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
  LexicalTierMechanism,
} from './contracts.ts';
import {
  STRUCTURED_LEXEME_MORPHOLOGY,
  STRUCTURED_LEXEME_SURFACE,
  STRUCTURED_MAX_FACET_MARKER_BYTES,
  STRUCTURED_MAX_LEAVES,
  STRUCTURED_MAX_PREFILTER_OPERANDS,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_WEIGHT_RESTRICTIONS,
  structuredFacetUnitKey,
  structuredId36,
  structuredValueKey,
} from './model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  MorphologyLexicon,
  ResolvedBound,
  ResolvedCountRequest,
  ResolvedFilter,
  ResolvedOrder,
  ResolvedRankAdjustment,
  StructuredCompiledEdge,
  StructuredLeadingTitle,
  StructuredScoreQueries,
  StructuredStatedGraph,
  TsQueryLexemeNode,
  TsQueryNode,
  TypoCandidateSource,
  WeightRestriction,
} from './model.ts';
import { measureTsQuery, simplifyTsQuery, TSQUERY_MAX_STORAGE_BYTES } from './tsquery.ts';
import type { TsQuerySummaryCache } from './tsquery.ts';
import { expandTypoTokens } from './typo.ts';
import type { TypoTokenExpansion } from './typo.ts';

/*
 * Query compiler of the structured engine. It turns one decoded page request into the object both
 * the SQL path and the pure evaluator execute. The lexical part starts from the edge graph of
 * `prepareLexicalQuery` (slot validation and synonym rules live there and nowhere else):
 *
 * - every edge gets one single-field expression per lexical level; level k admits the mechanisms
 *   of the first k + 1 lexical tiers in the request's priority order (Core order without one);
 * - an original edge is as bad as its worst token, so at level k each of its tokens may only use
 *   the mechanisms level k admits; a synonym edge exists from the level that admits `synonym`, and
 *   its target tokens always compare by equality or by attested inflection, never by word prefix
 *   or typo, and keep the synonym reason;
 * - equal expressions are one leaf; the formula of a level is the dynamic programme over slot
 *   boundaries `F(n) = true`, `F(i) = OR over edges from i of (leaf AND F(end))`, grouped by end.
 *
 * The lexical request must belong to the slice it is compiled against (`lexicalScopeFits`): the
 * structured index stores no lexical scope per field, so the caller passes the lexical scope of
 * the selected slice and this is the only place where it meets the request, the profile and the
 * operational scope.
 *
 * Term-filter markers are not part of the compiled prefilter: a marker is made from the dictionary
 * key id the scope allocated, which only the store knows. The store never adds markers itself; it
 * calls `finalizeStructuredPrefilter`, which adds the markers of exactly the filters every
 * candidate must pass (`structuredMarkerFilters`) and checks the caps on the final query.
 */

const KIND_AND = 'and';
const KIND_EXCEPT = 'except';
const KIND_FALSE = 'false';
const KIND_LEAF = 'leaf';
const KIND_LEXEME = 'lexeme';
const KIND_OR = 'or';
const KIND_PHRASE = 'phrase';
const KIND_TRUE = 'true';
const DIRECT = 'direct';
const MORPHOLOGY = 'morphology';
const SYNONYM = 'synonym';
const TYPO = 'typo';
const ENABLED = 'enabled';
const RELEVANCE = 'relevance';
const METRIC = 'metric';
const METRIC_RANGE = 'metric-range';
const RANGE = 'range';
const TERMS = 'terms';
const PIN = 'pin';
const RESOURCES = 'resources';
const EXACT_TITLE = 'exact_title';
const HISTORICAL_CODE = 'historical_code';
const TOO_MANY_EXPANSIONS = 'expansions';
const TOO_MUCH_WORK = 'work';
/** PostgreSQL stores no U+0000 in `text`, so no query text sent as a parameter may carry one. */
const NUL = '\u0000';

/** A one code point token matches exactly; word prefix needs at least two. */
const MIN_PREFIX_CODE_POINTS = 2;

const TRUE_FORMULA: LeafFormula = { kind: KIND_TRUE };
const FALSE_FORMULA: LeafFormula = { kind: KIND_FALSE };
const FALSE_QUERY: TsQueryNode = { kind: KIND_FALSE };

export type CompileStructuredQueryError =
  | LexicalFailure
  | CoreSearchProjectionInvalid
  | CoreSearchProjectionUnavailableError;

export interface CompileStructuredQueryInput {
  /** Canonical approved subset from the owner read gate, absent on unrestricted reads. */
  readonly approvedResourceIds?: readonly string[] | undefined;
  /**
   * The lexical scope of the selected slice, from the owner of the slice, never from the request:
   * the storefront (commerce) or consumer scope and legal entity (OntOS search), language and
   * tenant whose documents the scope `scopeId` holds. A lexical request of any other scope fails.
   */
  readonly lexicalScope: LexicalScope;
  /** The lexicon of the profile's analyzer; required when the lexical policy enables morphology. */
  readonly lexicon: MorphologyLexicon | undefined;
  readonly profile: CoreSearchStructuredProfile;
  readonly request: CoreSearchStructuredPageRequest;
  readonly scope: OperationalScope;
  /** Decimal text of the active scope id, used only to salt typo keys. */
  readonly scopeId: string;
  readonly typo: TypoCandidateSource;
}

type Bound = NonNullable<Extract<CoreSearchStructuredFilter, { readonly kind: typeof RANGE }>['max']>;

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason });

const codePointLength = (text: string): number => text.match(/./gsu)?.length ?? 0;

interface Bounds {
  readonly max?: Bound;
  readonly min?: Bound;
}

const resolveBound = (bound: Bound | undefined): ResolvedBound | undefined =>
  bound === undefined ? bound : { inclusive: bound.inclusive, value: canonicalCoreSearchDecimal(bound.value) };

const withBounds = <Base extends object>(base: Base, bounds: Bounds) =>
  withOptional(withOptional(base, 'max', resolveBound(bounds.max)), 'min', resolveBound(bounds.min));

const metricIndexOf = (
  profile: CoreSearchStructuredProfile,
  metric: string,
): Result.Result<number, CoreSearchProjectionInvalid> => {
  const index = profile.metrics.indexOf(metric);
  return index === -1
    ? Result.fail(invalid('Core Search structured request names a metric its profile does not declare'))
    : Result.succeed(index);
};

const resolveFilter = (
  filter: CoreSearchStructuredFilter,
  profile: CoreSearchStructuredProfile,
): Result.Result<ResolvedFilter, CoreSearchProjectionInvalid> => {
  if (filter.kind === TERMS) {
    return Result.succeed({
      facet: filter.facet,
      kind: filter.kind,
      valueKeys: filter.values.map((value) => structuredValueKey(filter.facet, value)),
    });
  }
  if (filter.kind === RANGE) {
    return Result.succeed(
      withBounds(
        {
          facet: filter.facet,
          facetUnit: structuredFacetUnitKey(filter.facet, filter.unit),
          kind: filter.kind,
          unit: filter.unit,
        },
        filter,
      ),
    );
  }
  return Result.map(metricIndexOf(profile, filter.metric), (metricIndex) =>
    withBounds({ kind: filter.kind, members: filter.members, metric: filter.metric, metricIndex }, filter),
  );
};

/** Index of the filter on the same facet, (facet, unit) or metric; null when the target is not filtered. */
const ownFilterIndex = (
  count: CoreSearchStructuredCountRequest,
  filters: readonly CoreSearchStructuredFilter[],
): number | null => {
  const index = filters.findIndex((filter) => {
    if (count.kind === TERMS) {
      return filter.kind === TERMS && filter.facet === count.facet;
    }
    if (count.kind === RANGE) {
      return filter.kind === RANGE && filter.facet === count.facet && filter.unit === count.unit;
    }
    return filter.kind === METRIC_RANGE && filter.metric === count.metric;
  });
  return index === -1 ? null : index;
};

const withBuckets = <Base extends object>(base: Base, buckets: readonly string[] | undefined) =>
  withOptional(base, 'buckets', buckets?.map(canonicalCoreSearchDecimal));

const resolveCount = (
  count: CoreSearchStructuredCountRequest,
  filters: readonly CoreSearchStructuredFilter[],
  profile: CoreSearchStructuredProfile,
): Result.Result<ResolvedCountRequest, CoreSearchProjectionInvalid> => {
  const filterIndex = ownFilterIndex(count, filters);
  if (count.kind === TERMS) {
    return Result.succeed(
      withOptional(
        { facet: count.facet, filterIndex, kind: count.kind, limit: count.limit },
        'valueKeys',
        count.values?.map((value) => structuredValueKey(count.facet, value)),
      ),
    );
  }
  if (count.kind === RANGE) {
    return Result.succeed(
      withBuckets(
        {
          facet: count.facet,
          facetUnit: structuredFacetUnitKey(count.facet, count.unit),
          filterIndex,
          kind: count.kind,
          unit: count.unit,
        },
        count.buckets,
      ),
    );
  }
  return Result.map(metricIndexOf(profile, count.metric), (metricIndex) =>
    withBuckets(
      { filterIndex, kind: count.kind, members: count.members, metric: count.metric, metricIndex },
      count.buckets,
    ),
  );
};

const resolveAdjustment = (adjustment: CoreSearchRankAdjustment): ResolvedRankAdjustment => {
  if (adjustment.kind === PIN) {
    return { kind: adjustment.kind, order: adjustment.order, resourceId: adjustment.resourceId };
  }
  const { selector } = adjustment;
  return {
    amount: adjustment.amount,
    kind: adjustment.kind,
    selector:
      selector.kind === RESOURCES
        ? { kind: selector.kind, resourceIds: selector.resourceIds }
        : { kind: selector.kind, valueKey: structuredValueKey(selector.facet, selector.value) },
  };
};

const resolveOrder = (
  order: CoreSearchStructuredOrder,
  profile: CoreSearchStructuredProfile,
): Result.Result<ResolvedOrder, CoreSearchProjectionInvalid> => {
  if (order.kind === RELEVANCE) {
    return Result.succeed({
      adjustments: order.adjustments.map(resolveAdjustment),
      classWeights: order.classWeights,
      kind: order.kind,
      priorities: order.priorities,
    });
  }
  if (order.kind === METRIC) {
    return Result.map(metricIndexOf(profile, order.metric), (metricIndex) => ({
      direction: order.direction,
      kind: order.kind,
      members: order.members,
      metric: order.metric,
      metricIndex,
    }));
  }
  return Result.succeed({ direction: order.direction, kind: order.kind });
};

const collect = <Value>(
  results: readonly Result.Result<Value, CoreSearchProjectionInvalid>[],
): Result.Result<readonly Value[], CoreSearchProjectionInvalid> => {
  const values: Value[] = [];
  for (const result of results) {
    if (Result.isFailure(result)) {
      return Result.fail(result.failure);
    }
    values.push(result.success);
  }
  return Result.succeed(values);
};

interface ResolvedRequest {
  readonly counts: readonly ResolvedCountRequest[];
  readonly filters: readonly ResolvedFilter[];
  readonly order: ResolvedOrder;
}

const resolveRequest = (
  request: CoreSearchStructuredPageRequest,
  profile: CoreSearchStructuredProfile,
): Result.Result<ResolvedRequest, CoreSearchProjectionInvalid> =>
  Result.flatMap(collect(request.filters.map((filter) => resolveFilter(filter, profile))), (filters) =>
    Result.flatMap(collect(request.counts.map((count) => resolveCount(count, request.filters, profile))), (counts) =>
      Result.map(resolveOrder(request.order, profile), (order) => ({ counts, filters, order })),
    ),
  );

/**
 * The lexical tier mechanisms best first: the request's priority permutation without the two
 * non-lexical tiers, or the Core order when the order is not relevance.
 */
const lexicalLevels = (order: CoreSearchStructuredOrder): readonly LexicalTierMechanism[] =>
  order.kind === RELEVANCE
    ? order.priorities.flatMap((mechanism) =>
        mechanism === EXACT_TITLE || mechanism === HISTORICAL_CODE ? [] : [mechanism],
      )
    : CORE_SEARCH_LEXICAL_TIER_MECHANISMS;

/**
 * The lexicon a query may use: none when the policy disables morphology. An enabled policy needs
 * the profile to index the same analyzer identity and the lexicon of exactly that identity;
 * otherwise the query fails instead of silently matching without morphology: `missing-dictionary`
 * when no lexicon was supplied, `identity` for any identity mismatch, as in the lexical matcher.
 */
const queryLexicon = (
  policy: LexicalPolicy,
  profile: CoreSearchStructuredProfile,
  lexicon: MorphologyLexicon | undefined,
): Result.Result<Option.Option<MorphologyLexicon>, LexicalAnalyzerUnavailable> => {
  if (policy.morphology.kind !== ENABLED) {
    return Result.succeed(Option.none());
  }
  const { identity } = policy.morphology;
  if (profile.analyzer.kind !== MORPHOLOGY || !sameMorphologyIdentity(profile.analyzer.identity, identity)) {
    return Result.fail(new LexicalAnalyzerUnavailable({ code: 'identity' }));
  }
  if (lexicon === undefined) {
    return Result.fail(new LexicalAnalyzerUnavailable({ code: 'missing-dictionary' }));
  }
  return sameMorphologyIdentity(lexicon.identity, identity)
    ? Result.succeed(Option.some(lexicon))
    : Result.fail(new LexicalAnalyzerUnavailable({ code: 'identity' }));
};

/** Lexeme alternatives of one edge token, per mechanism. */
interface TokenProbes {
  readonly direct: readonly TsQueryNode[];
  readonly morphology: readonly TsQueryLexemeNode[];
  readonly typo: readonly TsQueryNode[];
}
interface EdgeProbes {
  readonly synonym: boolean;
  readonly tokens: readonly TokenProbes[];
}
interface ProbeContext {
  /** Present only when the policy enables morphology. */
  readonly lexicon: MorphologyLexicon | undefined;
  readonly prefix: boolean;
  readonly typoTerms: ReadonlyMap<string, TypoTokenExpansion['terms']>;
}

const lexemeNode = (text: string): TsQueryLexemeNode => ({ kind: KIND_LEXEME, prefix: false, text });

const tokenProbes = (token: LexicalToken, original: boolean, context: ProbeContext): TokenProbes => {
  const equality = structuredEqualityProbe(token.normalized);
  const prefixed = original && context.prefix && codePointLength(token.normalized) >= MIN_PREFIX_CODE_POINTS;
  const lexemeIds =
    context.lexicon !== undefined && token.expandable ? [...new Set(context.lexicon.lookup(token.normalized))] : [];
  return {
    direct: [
      ...(equality.kind === KIND_OR ? equality.items : [equality]),
      ...(prefixed ? structuredPrefixProbes(token) : []),
    ],
    morphology: lexemeIds.map((id) => lexemeNode(`${STRUCTURED_LEXEME_MORPHOLOGY}${structuredId36(id)}`)),
    // Typo terms are keyed by folded text; an exact-only token that folds to the same text has none.
    typo:
      original && token.expandable
        ? (context.typoTerms.get(token.normalized) ?? []).map(({ term }) =>
            lexemeNode(`${STRUCTURED_LEXEME_SURFACE}${term}`),
          )
        : [],
  };
};

const edgeProbes = (edge: LexicalEdge, context: ProbeContext): EdgeProbes => {
  const original = edge.via.kind === 'original';
  return { synonym: !original, tokens: edge.tokens.map((token) => tokenProbes(token, original, context)) };
};

const alternativesNode = (alternatives: readonly TsQueryNode[]): TsQueryNode => {
  const [only] = alternatives;
  return alternatives.length === 1 && only !== undefined ? only : { items: alternatives, kind: KIND_OR };
};

const morphologyOnly = (token: TokenProbes): readonly TsQueryNode[] => {
  const [first, ...rest] = token.direct.filter((probe) => probe.kind === KIND_LEXEME);
  return first === undefined
    ? token.morphology
    : token.morphology.map((item) => ({ excluded: [first, ...rest], item, kind: KIND_EXCEPT }));
};

/** The single-field expression of an edge under the admitted mechanisms; undefined = cannot match. */
const edgeExpression = (edge: EdgeProbes, admitted: ReadonlySet<LexicalTierMechanism>): TsQueryNode | undefined => {
  if (edge.synonym && !admitted.has(SYNONYM)) {
    return undefined;
  }
  const direct = admitted.has(DIRECT);
  const operands = edge.tokens.map((token) => {
    if (edge.synonym) {
      return [...token.direct, ...token.morphology];
    }
    const morphology = admitted.has(MORPHOLOGY) && !direct ? morphologyOnly(token) : token.morphology;
    return [
      ...(direct ? token.direct : []),
      ...(admitted.has(MORPHOLOGY) ? morphology : []),
      ...(admitted.has(TYPO) ? token.typo : []),
    ];
  });
  if (operands.some((alternatives) => alternatives.length === 0)) {
    return undefined;
  }
  const items = operands.map(alternativesNode);
  const [only] = items;
  return items.length === 1 && only !== undefined ? only : { items, kind: KIND_PHRASE };
};

interface LeafGraph {
  readonly edges: readonly StructuredCompiledEdge[];
  readonly leaves: readonly TsQueryNode[];
}

/**
 * One identity per distinct query node, built from the identities of its parts: a lexeme by its
 * text, prefix and weight restriction, an exclusion or a junction by the identities of its
 * operands. Two nodes get the same identity exactly when every one of those fields agrees, which
 * is the equality the leaves need; the whole expression is never serialised to compare it.
 */
const nodeIdentity = (): ((node: TsQueryNode) => number) => {
  const TRUE_IDENTITY = 0;
  const FALSE_IDENTITY = 1;
  let next = 2;
  const identities = new Map<TsQueryNode, number>();
  /** Text to `prefix and weights` to identity: neither part of a lexeme key can collide. */
  const lexemes = new Map<string, Map<string, number>>();
  const excepts = new Map<string, number>();
  const junctions = new Map<string, Map<string, number>>();
  const lexemeIdentity = (node: TsQueryLexemeNode): number => {
    const byModifiers = lexemes.get(node.text) ?? new Map<string, number>();
    const modifiers = `${node.prefix ? 'prefix:' : ''}${node.weights ?? ''}`;
    const existing = byModifiers.get(modifiers);
    if (existing !== undefined) {
      return existing;
    }
    const identity = next;
    next += 1;
    byModifiers.set(modifiers, identity);
    lexemes.set(node.text, byModifiers);
    return identity;
  };
  const identityOf = (node: TsQueryNode): number => {
    const cached = identities.get(node);
    if (cached !== undefined) {
      return cached;
    }
    let identity: number;
    if (node.kind === KIND_LEXEME) {
      identity = lexemeIdentity(node);
    } else if (node.kind === KIND_EXCEPT) {
      const key = [lexemeIdentity(node.item), ...node.excluded.map(lexemeIdentity)].join(',');
      const existing = excepts.get(key);
      identity = existing ?? next;
      if (existing === undefined) {
        next += 1;
        excepts.set(key, identity);
      }
    } else if (node.kind === KIND_AND || node.kind === KIND_OR || node.kind === KIND_PHRASE) {
      const byOperands = junctions.get(node.kind) ?? new Map<string, number>();
      const key = node.items.map(identityOf).join(',');
      const existing = byOperands.get(key);
      identity = existing ?? next;
      if (existing === undefined) {
        next += 1;
        byOperands.set(key, identity);
        junctions.set(node.kind, byOperands);
      }
    } else {
      identity = node.kind === KIND_TRUE ? TRUE_IDENTITY : FALSE_IDENTITY;
    }
    identities.set(node, identity);
    return identity;
  };
  return identityOf;
};

/** One expression per edge and level; equal expressions share one leaf. */
const internLeaves = (
  prepared: readonly LexicalEdge[],
  probes: readonly EdgeProbes[],
  levels: readonly LexicalTierMechanism[],
): LeafGraph => {
  const identityOf = nodeIdentity();
  const known = new Map<number, number>();
  const leaves: TsQueryNode[] = [];
  const intern = (node: TsQueryNode): number => {
    const identity = identityOf(node);
    const index = known.get(identity) ?? leaves.length;
    if (index === leaves.length) {
      known.set(identity, index);
      leaves.push(node);
    }
    return index;
  };
  const admittedAt = levels.map((_, level) => new Set(levels.slice(0, level + 1)));
  const edges = prepared.map((edge, index): StructuredCompiledEdge => {
    const edgeLeaves = admittedAt.map((admitted) => {
      const probe = probes[index];
      const expression = probe === undefined ? undefined : edgeExpression(probe, admitted);
      return expression === undefined ? null : intern(expression);
    });
    return withOptional(
      { end: edge.end, leaves: edgeLeaves, start: edge.start },
      'synonym',
      edge.via.kind === SYNONYM ? { ruleRef: edge.via.ruleRef, ruleRevision: edge.via.ruleRevision } : undefined,
    );
  });
  return { edges, leaves };
};

const leafChoice = (indexes: readonly number[]): LeafFormula => {
  const items = indexes.map((index): LeafFormula => ({ index, kind: KIND_LEAF }));
  const [only] = items;
  return items.length === 1 && only !== undefined ? only : { items, kind: KIND_OR };
};

/** `(leaf choice) AND rest`, flat; the rest of a path is shared by every edge that ends there. */
const withRest = (choice: LeafFormula, rest: LeafFormula): LeafFormula => {
  if (rest.kind === KIND_TRUE) {
    return choice;
  }
  return { items: [choice, ...(rest.kind === KIND_AND ? rest.items : [rest])], kind: KIND_AND };
};

/** Distinct level leaves of the edges from `start`, grouped by the boundary they end at, ascending. */
const leavesByEnd = (
  edges: readonly StructuredCompiledEdge[],
  level: number,
  start: number,
): readonly (readonly [number, readonly number[]])[] => {
  const groups = new Map<number, Set<number>>();
  for (const edge of edges) {
    const leaf = edge.leaves[level];
    if (edge.start === start && leaf !== undefined && leaf !== null) {
      groups.set(edge.end, (groups.get(edge.end) ?? new Set<number>()).add(leaf));
    }
  }
  return [...groups]
    .toSorted(([left], [right]) => left - right)
    .map(([end, leaves]): readonly [number, readonly number[]] => [end, [...leaves]]);
};

/**
 * Formula of one level by dynamic programming from the last slot boundary back to the first. The
 * formula of a boundary is one object, referenced by every edge that ends there, so the result is
 * a graph whose size is linear in the edges although its expansion may not be.
 */
const tierFormula = (edges: readonly StructuredCompiledEdge[], level: number, slotCount: number): LeafFormula => {
  const formulas = new Map<number, LeafFormula>([[slotCount, TRUE_FORMULA]]);
  for (let start = slotCount - 1; start >= 0; start -= 1) {
    const alternatives = leavesByEnd(edges, level, start).flatMap(([end, leaves]) => {
      const rest = formulas.get(end) ?? FALSE_FORMULA;
      return rest.kind === KIND_FALSE ? [] : [withRest(leafChoice(leaves), rest)];
    });
    const [only] = alternatives;
    if (only === undefined) {
      formulas.set(start, FALSE_FORMULA);
    } else {
      formulas.set(start, alternatives.length === 1 ? only : { items: alternatives, kind: KIND_OR });
    }
  }
  return formulas.get(0) ?? FALSE_FORMULA;
};

/**
 * The formula as a necessary condition on the full vector: every leaf becomes "the document text
 * satisfies it, or the member-level lexemes of all its tokens are present". Shared formula nodes
 * stay shared query nodes.
 */
const prefilterOf = (formula: LeafFormula, nodes: LeafNodes): TsQueryNode => {
  const done = new Map<LeafFormula, TsQueryNode>();
  const leafQueries = new Map<number, TsQueryNode>();
  const leafQuery = (index: number): TsQueryNode => {
    const query = leafQueries.get(index) ?? { items: [nodes.leaf(index), nodes.memberProbe(index)], kind: KIND_OR };
    leafQueries.set(index, query);
    return query;
  };
  const convert = (current: LeafFormula): TsQueryNode => {
    if (current.kind === KIND_LEAF) {
      return leafQuery(current.index);
    }
    if (current.kind !== KIND_AND && current.kind !== KIND_OR) {
      return { kind: current.kind };
    }
    const query = done.get(current) ?? { items: current.items.map(convert), kind: current.kind };
    done.set(current, query);
    return query;
  };
  return convert(formula);
};

const SCORE_KEY_SEPARATOR = ',';

const restricted = (node: TsQueryNode, weights: WeightRestriction): TsQueryNode => {
  if (node.kind === KIND_LEXEME) {
    return { ...node, weights };
  }
  if (node.kind === KIND_EXCEPT) {
    return { ...node, item: { ...node.item, weights } };
  }
  return node.kind === KIND_AND || node.kind === KIND_OR || node.kind === KIND_PHRASE
    ? { items: node.items.map((item) => restricted(item, weights)), kind: node.kind }
    : node;
};

/**
 * The leaf-derived query nodes of one compile. The prefilter and every slot and level that covers
 * a leaf ask for the same member form, and every weight class asks for the same restriction of it;
 * each is one object, so the cap check over the score queries summarises it once.
 */
interface LeafNodes {
  /** The leaf expression itself, or `false` when the index is outside the graph. */
  readonly leaf: (index: number) => TsQueryNode;
  /** The member-level form of the leaf, shared by every formula and score query that uses it. */
  readonly memberProbe: (index: number) => TsQueryNode;
  /** The leaf restricted to `weights`, shared by every score query with the same classes. */
  readonly restricted: (index: number, weights: WeightRestriction) => TsQueryNode;
  /** The member-level form of the restricted leaf, shared in the same way. */
  readonly restrictedMemberProbe: (index: number, weights: WeightRestriction) => TsQueryNode;
}

const leafNodesOf = (leaves: readonly TsQueryNode[]): LeafNodes => {
  const memberProbes = new Map<number, TsQueryNode>();
  const restrictedLeaves = new Map<string, TsQueryNode>();
  const restrictedMemberProbes = new Map<string, TsQueryNode>();
  const leaf = (index: number): TsQueryNode => leaves[index] ?? FALSE_QUERY;
  const restrictedLeaf = (index: number, weights: WeightRestriction): TsQueryNode => {
    const key = `${index}${SCORE_KEY_SEPARATOR}${weights}`;
    const known = restrictedLeaves.get(key);
    if (known !== undefined) {
      return known;
    }
    const node = restricted(leaf(index), weights);
    restrictedLeaves.set(key, node);
    return node;
  };
  return {
    leaf,
    memberProbe: (index) => {
      const known = memberProbes.get(index);
      if (known !== undefined) {
        return known;
      }
      const node = structuredMemberProbe(leaf(index));
      memberProbes.set(index, node);
      return node;
    },
    restricted: restrictedLeaf,
    restrictedMemberProbe: (index, weights) => {
      const key = `${index}${SCORE_KEY_SEPARATOR}${weights}`;
      const known = restrictedMemberProbes.get(key);
      if (known !== undefined) {
        return known;
      }
      const node = structuredMemberProbe(restrictedLeaf(index, weights));
      restrictedMemberProbes.set(key, node);
      return node;
    },
  };
};

/**
 * Score queries of one slot at one level, for the short vector: the level expressions of every
 * edge covering the slot, restricted to the weight classes, each with its member-level form.
 */
const scoreQueriesOf = (leafIndexes: readonly number[], nodes: LeafNodes): StructuredScoreQueries => {
  const forWeights = (weights: WeightRestriction): TsQueryNode =>
    leafIndexes.length === 0
      ? FALSE_QUERY
      : {
          items: leafIndexes.flatMap((index) => [
            nodes.restricted(index, weights),
            nodes.restrictedMemberProbe(index, weights),
          ]),
          kind: KIND_OR,
        };
  const [a, ab, abc] = STRUCTURED_WEIGHT_RESTRICTIONS;
  return [forWeights(a), forWeights(ab), forWeights(abc)];
};

/** `[slot][level]`; slots and levels with the same covering leaves share one triple. */
const scoreQueries = (
  graph: LeafGraph,
  nodes: LeafNodes,
  slotCount: number,
  levelCount: number,
): readonly (readonly StructuredScoreQueries[])[] => {
  const shared = new Map<string, StructuredScoreQueries>();
  return Array.from({ length: slotCount }, (_slot, slot) =>
    Array.from({ length: levelCount }, (_level, level) => {
      const leafIndexes = [
        ...new Set(
          graph.edges.flatMap((edge) => {
            const leaf = edge.leaves[level];
            return edge.start <= slot && slot < edge.end && leaf !== undefined && leaf !== null ? [leaf] : [];
          }),
        ),
      ];
      const key = leafIndexes.join(SCORE_KEY_SEPARATOR);
      const queries = shared.get(key) ?? scoreQueriesOf(leafIndexes, nodes);
      shared.set(key, queries);
      return queries;
    }),
  );
};

type LexicalPart = Pick<
  CompiledStructuredQuery,
  'edges' | 'leadingTitle' | 'leaves' | 'prefilter' | 'queryKey' | 'scoreQueries' | 'statedGraph' | 'tierFormulas'
>;

/** The lexical part of a request without `lexical`: nothing to match and no prefilter. */
const withoutLexical = (prefilter?: TsQueryNode): LexicalPart => ({
  edges: [],
  leaves: [],
  prefilter,
  queryKey: null,
  scoreQueries: [],
  tierFormulas: [],
});

const tooLarge = (query: TsQueryNode, prefix: string, summaries?: TsQuerySummaryCache): boolean =>
  measureTsQuery(query, prefix, summaries).storageBytes > TSQUERY_MAX_STORAGE_BYTES;

const prefilterTooLarge = (query: TsQueryNode, summaries?: TsQuerySummaryCache): boolean => {
  const { operands, storageBytes } = measureTsQuery(query, '', summaries);
  return (
    operands > STRUCTURED_MAX_PREFILTER_OPERANDS ||
    storageBytes + operands * STRUCTURED_MAX_SCOPE_PREFIX_BYTES > TSQUERY_MAX_STORAGE_BYTES
  );
};

// Only used for measuring: every facet marker is budgeted at its maximum encoded width.
const BUDGET_MARKER = lexemeNode('f'.repeat(STRUCTURED_MAX_FACET_MARKER_BYTES));

/** The lexical prefilter, if any, AND one OR of markers per mandatory group; never empty. */
const withMarkers = (
  prefilter: TsQueryNode | undefined,
  groups: readonly (readonly number[])[],
  marker: (id: number) => TsQueryLexemeNode,
): TsQueryNode => {
  const items = [
    ...(prefilter === undefined ? [] : [prefilter]),
    ...groups.map((ids): TsQueryNode => ({ items: ids.map(marker), kind: KIND_OR })),
  ];
  const [only] = items;
  return items.length === 1 && only !== undefined ? only : { items, kind: KIND_AND };
};

type CandidatePlanParts = Pick<CompiledStructuredQuery, 'counts' | 'filters'>;
/** What the candidate query of a read is finalized from. */
type CandidateQueryParts = Pick<CompiledStructuredQuery, 'codes' | 'counts' | 'filters' | 'prefilter'>;

/**
 * Indexes in `filters` of the `terms` filters whose facet marker every candidate must carry. The
 * candidate set is shared by the hits and by the prospective counts, and a count of a facet
 * ignores the filter on that facet: with red selected, the count of blue includes a document
 * that carries blue only. So the marker restriction of a filter is a necessary condition only
 * while no requested count targets its facet; a counted facet is left to the path evaluation.
 */
export const structuredMarkerFilters = ({ counts, filters }: CandidatePlanParts): readonly number[] => {
  const relaxed = new Set(counts.map(({ filterIndex }) => filterIndex));
  return filters.flatMap((filter, index) => (filter.kind === TERMS && !relaxed.has(index) ? [index] : []));
};

/** Selected value keys of each marker filter, in `structuredMarkerFilters` order. */
const markerValueKeys = (parts: CandidatePlanParts): readonly (readonly string[])[] =>
  structuredMarkerFilters(parts).map((index) => {
    const filter = parts.filters[index];
    return filter !== undefined && filter.kind === TERMS ? filter.valueKeys : [];
  });

/**
 * The candidate query the store sends to the GIN lookup: the compiled prefilter (absent in a
 * browse) AND, for each filter of `structuredMarkerFilters`, the OR of the markers of its selected
 * values: an AND of OR groups, so a filtered browse reads only the entries carrying a selected
 * value of every mandatory filter. A filter a prospective count must lift is not a group. `keyIds`
 * maps a `structuredValueKey` to the dictionary key id the scope allocated; a value without an id
 * is carried by no document of the scope, and a marker filter without any known value makes the
 * query `false`. Undefined when nothing narrows the candidates: a browse without mandatory groups,
 * and a code-only read, whose candidates are the probed codes. The operand and storage caps are
 * checked on this final query, with the markers the scope really has, using the maximum widths of
 * marker text and scope prefixes. Over a cap is `LexicalTooComplex` (`work`) and nothing may be
 * rendered. Unallocated values add no operands.
 */
export const finalizeStructuredPrefilter = (input: {
  readonly compiled: CandidateQueryParts;
  readonly keyIds: ReadonlyMap<string, number>;
}): Result.Result<TsQueryNode | undefined, LexicalTooComplex> => {
  const { compiled, keyIds } = input;
  const { prefilter } = compiled;
  const groups = markerValueKeys(compiled).map((valueKeys) =>
    valueKeys.flatMap((valueKey) => {
      const keyId = keyIds.get(valueKey);
      return keyId === undefined ? [] : [keyId];
    }),
  );
  if (prefilter === undefined && (compiled.codes !== undefined || groups.length === 0)) {
    return Result.succeed(prefilter);
  }
  if (groups.some((markers) => markers.length === 0)) {
    return Result.succeed(FALSE_QUERY);
  }
  return prefilterTooLarge(withMarkers(prefilter, groups, () => BUDGET_MARKER))
    ? Result.fail(new LexicalTooComplex({ code: TOO_MUCH_WORK }))
    : Result.succeed(withMarkers(prefilter, groups, (keyId) => lexemeNode(structuredFacetMarkerLexeme(keyId))));
};

/**
 * The leading-title test of the query under `profile.leadingTitle`: the folded query tokens, as
 * their words when a role indexes connector words; the last word may be a prefix only when the
 * policy enables word prefix and it has the code points a word prefix needs.
 */
const leadingTitleOf = (
  queryKey: string,
  profile: CoreSearchStructuredProfile,
  policy: LexicalPolicy,
): StructuredLeadingTitle | undefined => {
  if (profile.leadingTitle !== true || queryKey === '') {
    return undefined;
  }
  const connectorWords = profile.roles.some((role) => role.connectorWords === true);
  const key = structuredLeadingKey(queryKey, connectorWords);
  const last = key.slice(key.lastIndexOf(' ') + 1);
  return { connectorWords, key, prefix: policy.prefix && codePointLength(last) >= MIN_PREFIX_CODE_POINTS };
};

interface GraphInput {
  readonly edges: readonly LexicalEdge[];
  readonly leading: (queryKey: string) => StructuredLeadingTitle | undefined;
  readonly levels: readonly LexicalTierMechanism[];
  readonly probes: readonly EdgeProbes[];
  readonly query: string;
  readonly slotCount: number;
}

/**
 * The stated graph of levels that are not in Core order: the same edges interned at the Core
 * levels, leaves in normal form. Undefined for levels already in Core order, whose own graph is
 * the stated one. It is evaluated only on page hits, so the caps do not count it.
 */
const statedGraphOf = (input: GraphInput): StructuredStatedGraph | undefined => {
  const { levels } = input;
  if (
    levels.length === CORE_SEARCH_LEXICAL_TIER_MECHANISMS.length &&
    levels.every((mechanism, level) => mechanism === CORE_SEARCH_LEXICAL_TIER_MECHANISMS[level])
  ) {
    return undefined;
  }
  const graph = internLeaves(input.edges, input.probes, CORE_SEARCH_LEXICAL_TIER_MECHANISMS);
  return {
    edges: graph.edges,
    leaves: graph.leaves.map(simplifyTsQuery),
    tierFormulas: CORE_SEARCH_LEXICAL_TIER_MECHANISMS.map((mechanism, level) => ({
      formula: tierFormula(graph.edges, level, input.slotCount),
      mechanism,
    })),
  };
};

/**
 * Leaves, formulas, score queries and prefilter of the prepared graph. The caps are checked on
 * the shared graph, before anything is expanded: more than `STRUCTURED_MAX_LEAVES` distinct
 * leaves is `expansions`; a lexical prefilter over `STRUCTURED_MAX_PREFILTER_OPERANDS` operands,
 * or any query PostgreSQL could not cast, is `work`. The facet markers are not counted here:
 * how many the final candidate query has is known only once the store resolved the selected
 * values, and `finalizeStructuredPrefilter` checks the cap on that query. The prefilter cap also
 * bounds every tier formula:
 * a level admits a subset of the last level's edges, and the prefilter holds two expressions per
 * leaf occurrence of the last level's expanded formula.
 */
const compileGraph = (input: GraphInput): Result.Result<LexicalPart, LexicalTooComplex> => {
  const { levels, slotCount } = input;
  const graph = internLeaves(input.edges, input.probes, levels);
  if (graph.leaves.length > STRUCTURED_MAX_LEAVES) {
    return Result.fail(new LexicalTooComplex({ code: TOO_MANY_EXPANSIONS }));
  }
  const nodes = leafNodesOf(graph.leaves);
  const tierFormulas = levels.map((mechanism, level) => ({
    formula: tierFormula(graph.edges, level, slotCount),
    mechanism,
  }));
  const prefilter = prefilterOf(tierFormulas.at(-1)?.formula ?? FALSE_FORMULA, nodes);
  // The prefilter and the score queries share leaf nodes; one summary per node measures them all.
  const summaries: TsQuerySummaryCache = new Map();
  if (prefilterTooLarge(prefilter, summaries)) {
    return Result.fail(new LexicalTooComplex({ code: TOO_MUCH_WORK }));
  }
  const scores = scoreQueries(graph, nodes, slotCount, levels.length);
  const distinctScores = new Set(scores.flatMap((slot) => slot.flatMap((queries) => [...queries])));
  if ([...distinctScores].some((query) => tooLarge(query, '', summaries))) {
    return Result.fail(new LexicalTooComplex({ code: TOO_MUCH_WORK }));
  }
  const queryKey = structuredTitleKey(input.query);
  return Result.succeed(
    withOptional(
      withOptional(
        {
          edges: graph.edges,
          // In normal form once here: hit evidence evaluates each leaf for every hit, span and member.
          leaves: graph.leaves.map(simplifyTsQuery),
          prefilter,
          queryKey,
          scoreQueries: scores,
          tierFormulas,
        },
        'leadingTitle',
        input.leading(queryKey),
      ),
      'statedGraph',
      statedGraphOf(input),
    ),
  );
};

/**
 * Whether the lexical request names the slice it is compiled against. The request scope must equal
 * the lexical scope of the slice in every part (`sameLexicalScope`, as the lexical matcher
 * requires of a field), whatever the principal is bound to: a tenant session without a trusted
 * storefront must not apply the rules of one storefront to the documents of another. The slice
 * scope must in turn be the unit's tenant and the language the profile indexes, and the principal
 * must be allowed to use it.
 */
const lexicalScopeFits = (lexical: LexicalScope, input: CompileStructuredQueryInput): boolean => {
  const { lexicalScope, profile, request, scope } = input;
  const tenant: string = lexicalScope.tenantId;
  return (
    sameLexicalScope(lexical, lexicalScope) &&
    tenant === request.unit.tenantId &&
    lexicalScope.actualLanguage === profile.language &&
    coreSearchStructuredSliceReadable(lexicalScope, scope)
  );
};

/**
 * True when the text cannot be sent to PostgreSQL as it is: `text` holds no U+0000, and a lone
 * UTF-16 surrogate has no UTF-8 form, so the driver would send U+FFFD in its place and SQL would
 * compare another string than the pure evaluator.
 */
const unrepresentableText = (text: string): boolean => text.includes(NUL) || !text.isWellFormed();

/** True when a query token or the title key of the raw query is text PostgreSQL cannot hold. */
const unrepresentable = (edges: readonly LexicalEdge[], query: string): boolean =>
  unrepresentableText(structuredTitleKey(query)) ||
  edges.some(({ tokens }) => tokens.some(({ normalized }) => unrepresentableText(normalized)));

/**
 * One lookup per folded form in one compile. The typo discovery reads the query token and each
 * candidate it verifies, and the probes of the same token read it again; a synonym target or a
 * typo term can repeat a form across tokens. The lexicon is a pure function of the profile and
 * the dictionary revision, so every read inside one compile must give the same answer. The map
 * lives for one compile only: nothing is kept across requests.
 */
const memoizedLexicon = (lexicon: MorphologyLexicon): MorphologyLexicon => {
  const lookups = new Map<string, readonly number[]>();
  return {
    identity: lexicon.identity,
    lookup: (folded) => {
      const known = lookups.get(folded);
      if (known !== undefined) {
        return known;
      }
      const lexemes = lexicon.lookup(folded);
      lookups.set(folded, lexemes);
      return lexemes;
    },
  };
};

const compileLexical = Effect.fn('CoreSearch.structured.compileLexical')(function* compileLexical(
  lexical: NonNullable<CoreSearchStructuredPageRequest['lexical']>,
  input: CompileStructuredQueryInput,
) {
  const prepared = yield* prepareLexicalQuery(lexical.request);
  // Before the lexicon or the typo source of the slice is consulted, and before any rule edge is used.
  if (!lexicalScopeFits(prepared.request.scope, input) || unrepresentable(prepared.edges, lexical.query)) {
    return yield* new LexicalInvalid({ code: 'request' });
  }
  const { policy, slots } = prepared.request;
  const lexicon = Option.getOrUndefined(yield* Effect.fromResult(queryLexicon(policy, input.profile, input.lexicon)));
  const memoized = lexicon === undefined ? undefined : memoizedLexicon(lexicon);
  const expansions = yield* expandTypoTokens({
    exceptions: prepared.typoExceptions,
    lexicon: memoized,
    policy,
    scopeId: input.scopeId,
    source: input.typo,
    tokens: prepared.edges.flatMap((edge) => (edge.via.kind === SYNONYM ? [] : edge.tokens)),
  });
  const context: ProbeContext = {
    lexicon: memoized,
    prefix: policy.prefix,
    typoTerms: new Map(expansions.map(({ terms, token }) => [token, terms])),
  };
  return yield* Effect.fromResult(
    compileGraph({
      edges: prepared.edges,
      leading: (queryKey) => leadingTitleOf(queryKey, input.profile, policy),
      levels: lexicalLevels(input.request.order),
      probes: prepared.edges.map((edge) => edgeProbes(edge, context)),
      query: lexical.query,
      slotCount: slots.length,
    }),
  );
});

/**
 * Cursor fingerprint: everything that decides membership, counts and order of the read. Filters,
 * counts and order enter in resolved form, so two spellings of one decimal are one fingerprint.
 * `after`, `pageSize` and `include` do not change the sequence and are left out. The typo terms
 * come from slice data and are covered by the revisions a cursor binds.
 */
const requestFingerprint = (
  request: CoreSearchStructuredPageRequest,
  resolved: ResolvedRequest,
  profile: CoreSearchStructuredProfile,
  scope: OperationalScope,
  approvedResourceIds: readonly string[] | undefined,
): string =>
  coreSearchStableDigest({
    approvedResourceIds,
    binding: request.binding,
    codes: request.codes,
    counts: resolved.counts,
    filters: resolved.filters,
    legalEntityId: scope.legalEntityId,
    lexical: request.lexical,
    order: resolved.order,
    principalId: scope.principalId,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    tenantId: scope.tenantId,
    trustedStorefrontId: scope.trustedStorefrontId,
    unit: request.unit,
  });

/**
 * Compiles one decoded page request against the profile of the active scope. The request must
 * have passed `CoreSearchStructuredPageRequestSchema`. Failures:
 * - `LexicalInvalid`, `LexicalUnsupported`, `LexicalTooComplex` from `prepareLexicalQuery`;
 * - `LexicalInvalid` (`request`) when the lexical scope is not the lexical scope of the slice,
 *   the slice scope is not the unit's tenant, the profile's language or one the principal may
 *   use, or a query token or the raw query holds U+0000 or a lone surrogate;
 * - `LexicalTooComplex` for the leaf, lexical prefilter and tsquery size caps (the facet markers
 *   are counted by `finalizeStructuredPrefilter`);
 * - `LexicalAnalyzerUnavailable` when the policy enables morphology the profile does not index
 *   or the supplied lexicon has another identity (`identity`), or no lexicon was supplied
 *   (`missing-dictionary`);
 * - `CoreSearchProjectionInvalid` for a metric the profile does not declare;
 * - `CoreSearchProjectionUnavailable` from the typo candidate source.
 */
export const compileStructuredQuery = Effect.fn('CoreSearch.structured.compileStructuredQuery')(
  function* compileStructuredQuery(
    input: CompileStructuredQueryInput,
  ): Effect.fn.Return<CompiledStructuredQuery, CompileStructuredQueryError> {
    const { profile, request, scope } = input;
    const resolved = yield* Effect.fromResult(resolveRequest(request, profile));
    const lexical = request.lexical === undefined ? withoutLexical() : yield* compileLexical(request.lexical, input);
    const { codes } = request;
    return withOptional(
      {
        ...lexical,
        counts: resolved.counts,
        filters: resolved.filters,
        fingerprint: requestFingerprint(request, resolved, profile, scope, input.approvedResourceIds),
        order: resolved.order,
      },
      'codes',
      codes === undefined
        ? undefined
        : {
            compatibility: codes.compatibility,
            prefixes: codes.prefix ? structuredCodePrefixRanges(codes.probes) : [],
            probes: codes.probes,
          },
    );
  },
);
