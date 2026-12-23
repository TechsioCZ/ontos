import { Effect, Result, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import { normalizeLexicalText, tokenizeLexicalText } from '../../src/search/lexical/text.ts';
import { CoreSearchProjectionDocumentSchema, CoreSearchProjectionHitSchema } from '../../src/search/projection.ts';
import { buildStructuredIndexDocument } from '../../src/search/structured/build.ts';
import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import {
  compareCoreSearchText,
  CORE_SEARCH_TIER_MECHANISMS,
  coreSearchStableJson,
  coreSearchStructuredCursorAfter,
  CoreSearchStructuredCursorSchema,
  CoreSearchStructuredPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredCodeState,
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredPage,
  CoreSearchTierMechanism,
} from '../../src/search/structured/contracts.ts';
import { evaluateStructuredPage, structuredMemoryRowId } from '../../src/search/structured/evaluate.ts';
import type { StructuredPageWindow } from '../../src/search/structured/evaluate.ts';
import {
  STRUCTURED_MAX_TOKEN_CODE_POINTS,
  STRUCTURED_VALUE_POSITION_GAP,
  structuredFacetUnitKey,
  structuredValueKey,
} from '../../src/search/structured/model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  LexemePosition,
  LexemeVector,
  MorphologyLexicon,
  ResolvedBound,
  ResolvedFilter,
  ResolvedOrder,
  ResolvedRankAdjustment,
  StructuredCompiledEdge,
  StructuredIndexDocument,
  StructuredIndexMember,
  StructuredIndexNumber,
  StructuredRoleSpan,
  StructuredScopeSnapshot,
  StructuredScoreQueries,
  TsQueryNode,
  TypoCandidate,
  TypoCandidateSource,
  WeightClass,
  WeightRestriction,
} from '../../src/search/structured/model.ts';
import { countTypoTerms, typoIndexKeys } from '../../src/search/structured/typo.ts';

/*
 * Fixtures are index documents in the exact shape the builder emits (surface lexemes `t:<folded>`,
 * positions per field value, role spans, member values inherited from the product) and compiled
 * queries in the exact shape the compiler emits. Both are written out by hand here so that the
 * evaluator is specified on its own.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'brand', typo: true, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
    { key: 'description', typo: false, weightClass: 'D' },
  ],
});
const weightOfRole = new Map<string, WeightClass>(profile.roles.map(({ key, weightClass }) => [key, weightClass]));

type Terms = Readonly<Record<string, readonly string[]>>;
type NumberSpec = readonly [facet: string, unit: string, value: string];
interface FieldSpec {
  readonly role: string;
  readonly text: string;
}
interface MemberSpec {
  readonly key: string;
  readonly label?: string;
  readonly numbers?: readonly NumberSpec[];
  /** Absent = inherits the product price; null = unknown. */
  readonly price?: string | null;
  readonly terms?: Terms;
}
interface CodeSpec {
  readonly kind: string;
  readonly member?: string;
  readonly state: CoreSearchStructuredCodeState;
  readonly value: string;
}
interface ProductSpec {
  readonly brand?: string;
  readonly codes?: readonly CodeSpec[];
  readonly description?: string;
  readonly id: string;
  readonly members?: readonly MemberSpec[];
  readonly numbers?: readonly NumberSpec[];
  /** Absent or null = unknown. */
  readonly price?: string | null;
  readonly terms?: Terms;
  readonly title: string;
}

/** Positional vector of field values given in profile role order, with the span of every role. */
const vectorOf = (fields: readonly FieldSpec[]) => {
  const lexemes = new Map<string, LexemePosition[]>();
  const spans: StructuredRoleSpan[] = [];
  let position = 0;
  for (const { role, text } of fields) {
    const from = position + 1;
    for (const token of tokenizeLexicalText(text)) {
      position += 1;
      const lexeme = `t:${token.normalized}`;
      lexemes.set(lexeme, [...(lexemes.get(lexeme) ?? []), { position, weight: weightOfRole.get(role) ?? 'D' }]);
    }
    spans.push({ from, role, to: position });
    position += STRUCTURED_VALUE_POSITION_GAP;
  }
  const vector: LexemeVector = new Map([...lexemes].toSorted(([left], [right]) => compareCoreSearchText(left, right)));
  return { spans, vector };
};
const shortOf = (vector: LexemeVector): LexemeVector => {
  const short = new Map<string, readonly LexemePosition[]>();
  for (const [lexeme, positions] of vector) {
    const kept = positions.filter(({ weight }) => weight !== 'D');
    if (kept.length > 0) {
      short.set(lexeme, kept);
    }
  }
  return short;
};
const valueKeysOf = (terms: Terms | undefined): readonly string[] =>
  Object.entries(terms ?? {}).flatMap(([facet, values]) => values.map((value) => structuredValueKey(facet, value)));
const numbersOf = (numbers: readonly NumberSpec[] | undefined): readonly StructuredIndexNumber[] =>
  (numbers ?? []).map(([facet, unit, value]) => ({ facetUnit: structuredFacetUnitKey(facet, unit), value }));
const optionalField = (role: string, text: string | undefined): readonly FieldSpec[] =>
  text === undefined ? [] : [{ role, text }];
const sorted = (keys: readonly string[]): readonly string[] => keys.toSorted(compareCoreSearchText);

const product = (spec: ProductSpec): StructuredIndexDocument => {
  const { spans, vector } = vectorOf([
    { role: 'title', text: spec.title },
    ...optionalField('brand', spec.brand),
    ...optionalField('description', spec.description),
  ]);
  const productValueKeys = sorted(valueKeysOf(spec.terms));
  const productNumbers = numbersOf(spec.numbers);
  const productPrice = spec.price ?? null;
  const members = (spec.members ?? []).map((member, ordinal): StructuredIndexMember => {
    const text = vectorOf(optionalField('variant-label', member.label));
    const ownValueKeys = sorted(valueKeysOf(member.terms));
    return {
      key: member.key,
      lexemes: member.label === undefined ? null : text.vector,
      metrics: [member.price === undefined ? productPrice : member.price],
      numbers: [...numbersOf(member.numbers), ...productNumbers],
      ordinal,
      ownValueKeys,
      roleSpans: member.label === undefined ? [] : text.spans,
      valueKeys: sorted([...ownValueKeys, ...productValueKeys]),
    };
  });
  const [first, ...rest] = members;
  const virtual: StructuredIndexMember = {
    key: null,
    lexemes: null,
    metrics: [productPrice],
    numbers: productNumbers,
    ordinal: 0,
    ownValueKeys: [],
    roleSpans: [],
    valueKeys: productValueKeys,
  };
  return {
    codes: (spec.codes ?? []).map(({ kind, member, state, value }) => ({
      kind,
      ordinal: member === undefined ? null : members.findIndex(({ key }) => key === member),
      state,
      target: member ?? 'product',
      value,
    })),
    fingerprint: 'a'.repeat(64),
    full: vector,
    hasMemberText: members.some(({ lexemes }) => lexemes !== null),
    hit: Schema.decodeSync(CoreSearchProjectionHitSchema)({
      archived: false,
      facets: [],
      metadata: [],
      ref: { moduleId: 'test.catalog', resourceId: spec.id, resourceType: 'test.catalog.product', tenantId },
      title: spec.title,
    }),
    members: first === undefined ? [virtual] : [first, ...rest],
    productMetrics: [productPrice],
    productValueKeys,
    requiredResourceIds: [],
    resourceId: spec.id,
    roleSpans: spans,
    short: shortOf(vector),
    titleKey: tokenizeLexicalText(spec.title)
      .map(({ normalized }) => normalized)
      .join(' '),
    titleSort: spec.title,
    typoTerms: [],
  };
};

const snapshotOf = (...specs: readonly ProductSpec[]): StructuredScopeSnapshot => ({
  activeRevision: '3',
  documents: specs.map(product).toSorted((left, right) => compareCoreSearchText(left.resourceId, right.resourceId)),
  invalidationRevision: '1',
  profile,
  scopeId: '7',
  typoTerms: new Map(),
});

const nameOrder: ResolvedOrder = { direction: 'asc', kind: 'name' };
const compiledOf = ({ prefilter, ...parts }: Partial<CompiledStructuredQuery> = {}): CompiledStructuredQuery => ({
  counts: [],
  edges: [],
  filters: [],
  fingerprint: 'f'.repeat(64),
  leaves: [],
  order: nameOrder,
  prefilter,
  queryKey: null,
  scoreQueries: [],
  tierFormulas: [],
  ...parts,
});

const termsFilter = (facet: string, ...values: readonly string[]): ResolvedFilter => ({
  facet,
  kind: 'terms',
  valueKeys: values.map((value) => structuredValueKey(facet, value)),
});
interface BoundsSpec {
  readonly max?: ResolvedBound;
  readonly min?: ResolvedBound;
}
const rangeFilter = (facet: string, unit: string, bounds: BoundsSpec): ResolvedFilter => ({
  facet,
  facetUnit: structuredFacetUnitKey(facet, unit),
  kind: 'range',
  unit,
  ...bounds,
});
const priceFilter = (members: 'all' | 'matching', bounds: BoundsSpec): ResolvedFilter => ({
  kind: 'metric-range',
  members,
  metric: 'price',
  metricIndex: 0,
  ...bounds,
});
const priceOrder = (direction: 'asc' | 'desc', members: 'all' | 'matching' = 'matching'): ResolvedOrder => ({
  direction,
  kind: 'metric',
  members,
  metric: 'price',
  metricIndex: 0,
});
const inclusive = (value: string): ResolvedBound => ({ inclusive: true, value });
const exclusive = (value: string): ResolvedBound => ({ inclusive: false, value });

/** One mandatory query slot: the token, an approved synonym target, and the selected typo terms. */
interface SlotSpec {
  readonly synonym?: string;
  readonly token: string;
  readonly typos?: readonly string[];
}
const surface = (token: string, weights?: WeightRestriction): TsQueryNode =>
  weights === undefined
    ? { kind: 'lexeme', prefix: false, text: `t:${token}` }
    : { kind: 'lexeme', prefix: false, text: `t:${token}`, weights };
const anyOf = (tokens: readonly string[], weights?: WeightRestriction): TsQueryNode => ({
  items: tokens.map((token) => surface(token, weights)),
  kind: 'or',
});
const leaf = (index: number): LeafFormula => ({ index, kind: 'leaf' });
const synonymRule = { ruleRef: 'rule.tv', ruleRevision: '4' };
const LEVELS = ['direct', 'morphology', 'synonym', 'typo'] as const;

/**
 * The compiled form of an AND of slots at the lexical levels direct, morphology, synonym, typo
 * (cumulative). Slot s owns three leaves: 3s the token, 3s+1 its synonym target, 3s+2 the token
 * or one of its typo terms.
 */
const textQuery = (...slots: readonly SlotSpec[]): Partial<CompiledStructuredQuery> => {
  const tokensAt = ({ synonym, token, typos }: SlotSpec, level: number): readonly string[] => [
    token,
    ...(level >= 2 && synonym !== undefined ? [synonym] : []),
    ...(level >= 3 ? (typos ?? []) : []),
  ];
  return {
    edges: slots.flatMap(({ synonym }, slot): readonly StructuredCompiledEdge[] => {
      const original = {
        end: slot + 1,
        leaves: [3 * slot, 3 * slot, 3 * slot, 3 * slot + 2],
        start: slot,
      };
      const rule = {
        end: slot + 1,
        leaves: [null, null, 3 * slot + 1, 3 * slot + 1],
        start: slot,
        synonym: synonymRule,
      };
      return synonym === undefined ? [original] : [original, rule];
    }),
    leaves: slots.flatMap(({ synonym, token, typos }): readonly TsQueryNode[] => [
      surface(token),
      synonym === undefined ? { kind: 'false' } : surface(synonym),
      anyOf([token, ...(typos ?? [])]),
    ]),
    prefilter: { kind: 'true' },
    queryKey: slots.map(({ token }) => token).join(' '),
    scoreQueries: slots.map((slot) =>
      LEVELS.map((_, level): StructuredScoreQueries => [
        anyOf(tokensAt(slot, level), 'A'),
        anyOf(tokensAt(slot, level), 'AB'),
        anyOf(tokensAt(slot, level), 'ABC'),
      ]),
    ),
    tierFormulas: LEVELS.map((mechanism, level) => ({
      formula: {
        items: slots.map((_, slot): LeafFormula => {
          if (level < 2) {
            return leaf(3 * slot);
          }
          return { items: [leaf(level === 2 ? 3 * slot : 3 * slot + 2), leaf(3 * slot + 1)], kind: 'or' };
        }),
        kind: 'and',
      },
      mechanism,
    })),
  };
};

const weights = { A: 8, B: 4, C: 2, D: 1 };
const relevance = (
  adjustments: readonly ResolvedRankAdjustment[] = [],
  parts: {
    readonly classWeights?: Readonly<Record<WeightClass, number>>;
    readonly priorities?: readonly CoreSearchTierMechanism[];
  } = {},
): ResolvedOrder => ({
  adjustments,
  classWeights: parts.classWeights ?? weights,
  kind: 'relevance',
  priorities: parts.priorities ?? CORE_SEARCH_TIER_MECHANISMS,
});

const window = (parts: Partial<StructuredPageWindow> = {}): StructuredPageWindow => ({
  include: { matchedMembers: 10, total: true },
  pageSize: 50,
  ...parts,
});
const run = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  parts: Partial<StructuredPageWindow> = {},
): CoreSearchStructuredPage => Result.getOrThrow(evaluateStructuredPage(snapshot, compiled, window(parts)));
const ids = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);
/** The opaque keyset position of a resource's entry: its row handle, never its rank. */
const rowKey = (snapshot: StructuredScopeSnapshot, resourceId: string) => {
  const document = snapshot.documents.find((candidate) => candidate.resourceId === resourceId);
  return document === undefined ? undefined : { rowId: structuredMemoryRowId(snapshot.scopeId, document) };
};
const after = (cursor: CoreSearchStructuredCursorInput | undefined) =>
  cursor === undefined ? undefined : Schema.decodeSync(CoreSearchStructuredCursorSchema)(cursor);
/** Reads every page of `pageSize` and returns the resource ids of each page. */
const readAll = (
  snapshot: StructuredScopeSnapshot,
  compiled: CompiledStructuredQuery,
  pageSize: number,
): readonly (readonly string[])[] => {
  const pages: (readonly string[])[] = [];
  let page = run(snapshot, compiled, { pageSize });
  pages.push(ids(page));
  while (page.next !== undefined && pages.length < 20) {
    const cursor = after(page.next);
    page = cursor === undefined ? page : run(snapshot, compiled, { after: cursor, pageSize });
    pages.push(ids(page));
  }
  return pages;
};

/*
 * Shirts. Alfa: M/red and L/blue. Beta: L/red. Gama: L/blue and S/red. Delta is a cap without
 * variants: red at product level, no size. Brand is a product-level value.
 */
const shirts = snapshotOf(
  {
    id: 'p1',
    members: [
      { key: 'a1', terms: { color: ['red'], size: ['m'] } },
      { key: 'a2', terms: { color: ['blue'], size: ['l'] } },
    ],
    terms: { brand: ['acme'] },
    title: 'Triko Alfa',
  },
  {
    id: 'p2',
    members: [{ key: 'b1', terms: { color: ['red'], size: ['l'] } }],
    terms: { brand: ['acme'] },
    title: 'Triko Beta',
  },
  {
    id: 'p3',
    members: [
      { key: 'c1', terms: { color: ['blue'], size: ['l'] } },
      { key: 'c2', terms: { color: ['red'], size: ['s'] } },
    ],
    terms: { brand: ['zeta'] },
    title: 'Triko Gama',
  },
  { id: 'p4', terms: { brand: ['acme'], color: ['red'] }, title: 'Cepice Delta' },
);

describe('filters on member paths', () => {
  it('requires every member-level condition on one member', () => {
    // Alfa has blue (on L) and M (on red), never together.
    const blueAndM = run(shirts, compiledOf({ filters: [termsFilter('color', 'blue'), termsFilter('size', 'm')] }));
    expect(blueAndM.hits).toEqual([]);
    expect(blueAndM.total).toBe(0);

    const blueAndL = run(shirts, compiledOf({ filters: [termsFilter('color', 'blue'), termsFilter('size', 'l')] }));
    expect(ids(blueAndL)).toEqual(['p1', 'p3']);
    expect(blueAndL.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['a2'], ['c1']]);
  });

  it('does not match blue M / red L when the filter asks for blue and L', () => {
    const duo = snapshotOf({
      id: 'duo',
      members: [
        { key: 'd1', terms: { color: ['blue'], size: ['m'] } },
        { key: 'd2', terms: { color: ['red'], size: ['l'] } },
      ],
      terms: { brand: ['acme'] },
      title: 'Triko Duo',
    });
    expect(run(duo, compiledOf({ filters: [termsFilter('color', 'blue'), termsFilter('size', 'l')] })).total).toBe(0);
    // OR within the color facet, AND with the size facet, still on one member.
    const either = run(duo, compiledOf({ filters: [termsFilter('color', 'blue', 'red'), termsFilter('size', 'l')] }));
    expect(either.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['d2']]);
    // A product-level value holds on every path, so it combines with any member.
    const brandAndM = run(duo, compiledOf({ filters: [termsFilter('brand', 'acme'), termsFilter('size', 'm')] }));
    expect(brandAndM.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['d1']]);
  });

  it('evaluates a document without members as one virtual member and reports no member key for it', () => {
    const red = run(shirts, compiledOf({ filters: [termsFilter('color', 'red')] }));
    expect(ids(red)).toEqual(['p4', 'p1', 'p2', 'p3']);
    expect(red.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([[], ['a1'], ['b1'], ['c2']]);
    expect(red.hits.every((hit) => hit.tier === undefined && !hit.protected && hit.slots === undefined)).toBe(true);
  });

  it('caps matched members by the request and keeps member order', () => {
    const all = run(shirts, compiledOf(), { include: { matchedMembers: 1, total: false } });
    expect(all.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([[], ['a1'], ['b1'], ['c1']]);
    expect(all.total).toBeUndefined();
  });
});

const listed = (limit: number) =>
  run(
    shirts,
    compiledOf({
      counts: [
        {
          facet: 'size',
          filterIndex: 0,
          kind: 'terms',
          limit,
          valueKeys: ['m', 'xl', 'l'].map((value) => structuredValueKey('size', value)),
        },
      ],
      filters: [termsFilter('size', 'm'), termsFilter('color', 'red')],
    }),
  ).counts;

/** Purple is on no product; color has no filter. */
const listedColors = (limit: number) =>
  run(
    shirts,
    compiledOf({
      counts: [
        {
          facet: 'color',
          filterIndex: null,
          kind: 'terms',
          limit,
          valueKeys: ['purple', 'red'].map((value) => structuredValueKey('color', value)),
        },
      ],
    }),
  ).counts;

describe('prospective terms counts', () => {
  const selection = [termsFilter('size', 'm'), termsFilter('color', 'red')];

  it('counts L as the result of M/red with L added to the size facet: 2', () => {
    const page = run(
      shirts,
      compiledOf({
        counts: [
          { facet: 'size', filterIndex: 0, kind: 'terms', limit: 10 },
          { facet: 'color', filterIndex: 1, kind: 'terms', limit: 10 },
          { facet: 'brand', filterIndex: null, kind: 'terms', limit: 10 },
        ],
        filters: selection,
      }),
    );
    expect(ids(page)).toEqual(['p1']);
    expect(page.counts).toEqual([
      // L: Alfa (M/red) and Beta (L/red). S: Alfa and Gama (S/red). M is the selection itself.
      {
        facet: 'size',
        kind: 'terms',
        values: [
          { count: 2, value: 'l' },
          { count: 2, value: 's' },
          { count: 1, value: 'm' },
        ],
      },
      // Among M members only red exists; blue would add nothing and has no row on such a path.
      { facet: 'color', kind: 'terms', values: [{ count: 1, value: 'red' }] },
      // An unfiltered facet counts the current result.
      { facet: 'brand', kind: 'terms', values: [{ count: 1, value: 'acme' }] },
    ]);
  });

  it('equals the total of the real query with the value added, for every value', () => {
    const page = run(
      shirts,
      compiledOf({ counts: [{ facet: 'size', filterIndex: 0, kind: 'terms', limit: 10 }], filters: selection }),
    );
    const [sizes] = page.counts;
    const counted = sizes?.kind === 'terms' ? sizes.values : [];
    expect(counted).toHaveLength(3);
    for (const { count, value } of counted) {
      const real = run(shirts, compiledOf({ filters: [termsFilter('size', 'm', value), termsFilter('color', 'red')] }));
      expect(real.total).toBe(count);
    }
  });

  it('returns listed values in request order, zero included, and caps by limit', () => {
    // XL exists nowhere: adding it to the selection leaves the current result, one product.
    expect(listed(10)).toEqual([
      {
        facet: 'size',
        kind: 'terms',
        values: [
          { count: 1, value: 'm' },
          { count: 1, value: 'xl' },
          { count: 2, value: 'l' },
        ],
      },
    ]);
    expect(listed(1)).toEqual([{ facet: 'size', kind: 'terms', values: [{ count: 1, value: 'm' }] }]);
  });

  it('keeps a listed value nobody carries, with count zero, ahead of the limit', () => {
    // No filter on color: adding purple selects purple alone, which no product has.
    expect(listedColors(1)).toEqual([{ facet: 'color', kind: 'terms', values: [{ count: 0, value: 'purple' }] }]);
    expect(listedColors(2)).toEqual([
      {
        facet: 'color',
        kind: 'terms',
        values: [
          { count: 0, value: 'purple' },
          { count: 4, value: 'red' },
        ],
      },
    ]);
  });

  it('counts several facets together exactly as each one alone, in request order', () => {
    const requests: CompiledStructuredQuery['counts'] = [
      { facet: 'brand', filterIndex: null, kind: 'terms', limit: 10 },
      { facet: 'color', filterIndex: 1, kind: 'terms', limit: 10 },
      {
        facet: 'size',
        filterIndex: 0,
        kind: 'terms',
        limit: 10,
        valueKeys: ['xl', 'l'].map((value) => structuredValueKey('size', value)),
      },
      { facet: 'size', filterIndex: 0, kind: 'terms', limit: 10 },
    ];
    const together = run(shirts, compiledOf({ counts: requests, filters: selection })).counts;
    const alone = requests.flatMap(
      (request) => run(shirts, compiledOf({ counts: [request], filters: selection })).counts,
    );
    expect(together).toEqual(alone);
    expect(together.map((count) => (count.kind === 'terms' ? count.facet : count.kind))).toEqual([
      'brand',
      'color',
      'size',
      'size',
    ]);
    expect(together[2]).toEqual({
      facet: 'size',
      kind: 'terms',
      values: [
        { count: 1, value: 'xl' },
        { count: 2, value: 'l' },
      ],
    });
  });

  it('orders discovered values by count descending, then value, and applies the limit', () => {
    const page = run(shirts, compiledOf({ counts: [{ facet: 'color', filterIndex: null, kind: 'terms', limit: 1 }] }));
    // red: all four products; blue: Alfa and Gama.
    expect(page.counts).toEqual([{ facet: 'color', kind: 'terms', values: [{ count: 4, value: 'red' }] }]);
  });

  /*
   * Levna is M at 100, Draha is L at 500. With size M and a price up to 200 over the matching
   * members, adding L keeps Levna and does not admit Draha: L counts 1 although no entry that
   * carries L is in that result.
   */
  const priced = snapshotOf(
    { id: 'q1', members: [{ key: 'm', price: '100', terms: { size: ['m'] } }], title: 'Levna' },
    { id: 'q2', members: [{ key: 'l', price: '500', terms: { size: ['l'] } }], title: 'Draha' },
  );
  const pricedFilters = (...sizes: readonly string[]) => [
    termsFilter('size', ...sizes),
    priceFilter('matching', { max: inclusive('200') }),
  ];
  const sizeCounts = (limit: number, values?: readonly string[]) =>
    run(
      priced,
      compiledOf({
        counts: [
          values === undefined
            ? { facet: 'size', filterIndex: 0, kind: 'terms', limit }
            : {
                facet: 'size',
                filterIndex: 0,
                kind: 'terms',
                limit,
                valueKeys: values.map((value) => structuredValueKey('size', value)),
              },
        ],
        filters: pricedFilters('m'),
      }),
    ).counts;

  it('discovers a value whose positive count comes only from entries that do not carry it', () => {
    expect(run(priced, compiledOf({ filters: pricedFilters('m', 'l') })).total).toBe(1);
    expect(sizeCounts(10, ['l'])).toEqual([{ facet: 'size', kind: 'terms', values: [{ count: 1, value: 'l' }] }]);
    expect(sizeCounts(10)).toEqual([
      {
        facet: 'size',
        kind: 'terms',
        values: [
          { count: 1, value: 'l' },
          { count: 1, value: 'm' },
        ],
      },
    ]);
    // L wins the count tie by value, so it is the one value a limit of one returns.
    expect(sizeCounts(1)).toEqual([{ facet: 'size', kind: 'terms', values: [{ count: 1, value: 'l' }] }]);
  });

  /*
   * Mix has S at 50, M at 150 and L without a price; Solo has L at 120; Pair has S at 300 and L
   * at 90. Whether a size admits an entry depends on the minimum over the members it selects.
   */
  const mixed = snapshotOf(
    {
      id: 'x1',
      members: [
        { key: 's', price: '50', terms: { size: ['s'] } },
        { key: 'm', price: '150', terms: { size: ['m'] } },
        { key: 'l', price: null, terms: { size: ['l'] } },
      ],
      title: 'Mix',
    },
    { id: 'x2', members: [{ key: 'l', price: '120', terms: { size: ['l'] } }], title: 'Solo' },
    {
      id: 'x3',
      members: [
        { key: 's', price: '300', terms: { size: ['s'] } },
        { key: 'l', price: '90', terms: { size: ['l'] } },
      ],
      title: 'Pair',
    },
  );

  it('equals the real total under metric filters of both scopes, for every size and selection', () => {
    for (const members of ['matching', 'all'] as const) {
      for (const selected of [['m'], ['s'], ['l'], ['s', 'm']]) {
        const price = priceFilter(members, { max: inclusive('200'), min: inclusive('100') });
        const page = run(
          mixed,
          compiledOf({
            counts: [
              {
                facet: 'size',
                filterIndex: 0,
                kind: 'terms',
                limit: 10,
                valueKeys: ['s', 'm', 'l', 'xl'].map((value) => structuredValueKey('size', value)),
              },
              { facet: 'size', filterIndex: 0, kind: 'terms', limit: 10 },
            ],
            filters: [termsFilter('size', ...selected), price],
          }),
        );
        const [listedSizes, discovered] = page.counts;
        const counted = listedSizes?.kind === 'terms' ? listedSizes.values : [];
        expect(counted.map(({ value }) => value)).toEqual(['s', 'm', 'l', 'xl']);
        const totals = counted.map(
          ({ value }) => run(mixed, compiledOf({ filters: [termsFilter('size', ...selected, value), price] })).total,
        );
        expect(counted.map(({ count }) => count)).toEqual(totals);
        // Discovery returns exactly the existing values with a positive count, best first.
        expect(discovered?.kind === 'terms' ? discovered.values : []).toEqual(
          counted
            .filter(({ count, value }) => count > 0 && value !== 'xl')
            .toSorted((left, right) => right.count - left.count || compareCoreSearchText(left.value, right.value)),
        );
      }
    }
  });

  it('recomputes the matching minimum of each hypothetical selection', () => {
    const page = run(
      mixed,
      compiledOf({
        counts: [{ facet: 'size', filterIndex: 0, kind: 'terms', limit: 10 }],
        filters: [termsFilter('size', 'm'), priceFilter('matching', { max: inclusive('200'), min: inclusive('100') })],
      }),
    );
    expect(ids(page)).toEqual(['x1']);
    // S would pull the minimum of Mix to 50 and counts zero. L makes Mix unknown and drops it,
    // admits Solo (120) and not Pair (90): one product.
    expect(page.counts).toEqual([
      {
        facet: 'size',
        kind: 'terms',
        values: [
          { count: 1, value: 'l' },
          { count: 1, value: 'm' },
        ],
      },
    ]);
  });
});

describe('numeric ranges', () => {
  const weights5to8 = snapshotOf(
    { id: 'n1', numbers: [['weight', 'kg', '5']], title: 'Cinka 5' },
    { id: 'n2', numbers: [['weight', 'kg', '7.5']], title: 'Cinka 7' },
    { id: 'n3', numbers: [['weight', 'g', '6000']], title: 'Cinka gramy' },
    {
      id: 'n4',
      members: [
        { key: 'short', numbers: [['length', 'cm', '60']] },
        { key: 'long', numbers: [['length', 'cm', '80']] },
      ],
      numbers: [['weight', 'kg', '12']],
      title: 'Tyc',
    },
  );

  it('honours inclusive and exclusive bounds and never converts units', () => {
    const closedOpen = run(
      weights5to8,
      compiledOf({ filters: [rangeFilter('weight', 'kg', { max: exclusive('7.5'), min: inclusive('5') })] }),
    );
    expect(ids(closedOpen)).toEqual(['n1']);
    const closed = run(
      weights5to8,
      compiledOf({ filters: [rangeFilter('weight', 'kg', { max: inclusive('7.5'), min: exclusive('5') })] }),
    );
    expect(ids(closed)).toEqual(['n2']);
    // 6000 g is inside 5 to 8 kg numerically after a conversion Core never performs.
    const kilograms = run(
      weights5to8,
      compiledOf({ filters: [rangeFilter('weight', 'kg', { max: inclusive('8'), min: inclusive('5') })] }),
    );
    expect(ids(kilograms)).toEqual(['n1', 'n2']);
    expect(
      ids(run(weights5to8, compiledOf({ filters: [rangeFilter('weight', 'g', { min: inclusive('5') })] }))),
    ).toEqual(['n3']);
  });

  it('applies a member-level range on the member that carries the value', () => {
    const long = run(
      weights5to8,
      compiledOf({
        filters: [
          rangeFilter('length', 'cm', { min: inclusive('70') }),
          rangeFilter('weight', 'kg', { min: inclusive('10') }),
        ],
      }),
    );
    expect(long.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['long']]);
  });

  it('reports the selectable extremes and prospective buckets without the own range filter', () => {
    const page = run(
      weights5to8,
      compiledOf({
        counts: [
          {
            buckets: ['6', '10'],
            facet: 'weight',
            facetUnit: structuredFacetUnitKey('weight', 'kg'),
            filterIndex: 0,
            kind: 'range',
            unit: 'kg',
          },
          {
            facet: 'length',
            facetUnit: structuredFacetUnitKey('length', 'cm'),
            filterIndex: null,
            kind: 'range',
            unit: 'cm',
          },
        ],
        filters: [rangeFilter('weight', 'kg', { max: inclusive('6') })],
      }),
    );
    expect(ids(page)).toEqual(['n1']);
    expect(page.counts).toEqual([
      {
        buckets: [
          { count: 1, to: '6' },
          { count: 1, from: '6', to: '10' },
          { count: 1, from: '10' },
        ],
        facet: 'weight',
        kind: 'range',
        max: '12',
        min: '5',
        unit: 'kg',
      },
      // Tyc weighs 12 kg and is outside the weight filter, so no length is selectable.
      { facet: 'length', kind: 'range', unit: 'cm' },
    ]);
  });

  it('reads the extremes from the result without the own range filter, not from one value at a time', () => {
    const rods = snapshotOf({
      id: 'rod',
      members: [
        { key: 'short', numbers: [['length', 'cm', '10']], price: '100' },
        { key: 'long', numbers: [['length', 'cm', '20']], price: '500' },
      ],
      title: 'Tyc',
    });
    const page = run(
      rods,
      compiledOf({
        counts: [
          {
            buckets: ['15'],
            facet: 'length',
            facetUnit: structuredFacetUnitKey('length', 'cm'),
            filterIndex: 0,
            kind: 'range',
            unit: 'cm',
          },
        ],
        filters: [
          rangeFilter('length', 'cm', { max: inclusive('12') }),
          priceFilter('matching', { max: inclusive('200') }),
        ],
      }),
    );
    expect(page.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['short']]);
    // Without the length filter both members are selected and the minimum price is still 100, so
    // the lengths span 10 to 20. A filter on the upper bucket alone selects only the member at 500.
    expect(page.counts).toEqual([
      {
        buckets: [
          { count: 1, to: '15' },
          { count: 0, from: '15' },
        ],
        facet: 'length',
        kind: 'range',
        max: '20',
        min: '10',
        unit: 'cm',
      },
    ]);
  });

  it('counts a bucket whose own selection passes a matching price minimum that the lifted selection fails', () => {
    const rods = snapshotOf({
      id: 'rod',
      members: [
        { key: 'short', numbers: [['length', 'cm', '10']], price: '50' },
        { key: 'long', numbers: [['length', 'cm', '20']], price: '500' },
      ],
      title: 'Tyc',
    });
    const page = run(
      rods,
      compiledOf({
        counts: [
          {
            buckets: ['15'],
            facet: 'length',
            facetUnit: structuredFacetUnitKey('length', 'cm'),
            filterIndex: 0,
            kind: 'range',
            unit: 'cm',
          },
        ],
        filters: [
          rangeFilter('length', 'cm', { max: inclusive('12') }),
          priceFilter('matching', { min: inclusive('100') }),
        ],
      }),
    );
    expect(page.hits).toEqual([]);
    // Without the length filter both members are selected and their minimum price, 50, fails the
    // minimum, so no length is counted. The upper bucket alone selects only the long member at 500,
    // which passes: the bucket counts the product although the lifted selection does not.
    expect(page.counts).toEqual([
      {
        buckets: [
          { count: 0, to: '15' },
          { count: 1, from: '15' },
        ],
        facet: 'length',
        kind: 'range',
        unit: 'cm',
      },
    ]);
  });
});

/*
 * One product: red is available at 100, blue is unavailable at 500. The product metric is the
 * minimum over the matching members, or over all members, as each use of the metric says.
 */
const availability = snapshotOf({
  id: 'cena',
  members: [
    { key: 'red', price: '100', terms: { availability: ['in-stock'], color: ['red'] } },
    { key: 'blue', price: '500', terms: { availability: ['sold-out'], color: ['blue'] } },
  ],
  title: 'Triko Cena',
});

const priceOf = (filter: ResolvedFilter, members: 'all' | 'matching') =>
  run(availability, compiledOf({ filters: [filter], order: priceOrder('asc', members) })).hits.map(
    ({ matchedMembers, metric }) => ({ matchedMembers, metric }),
  );

const blueUpTo200 = (members: 'all' | 'matching') =>
  run(
    availability,
    compiledOf({ filters: [termsFilter('color', 'blue'), priceFilter(members, { max: inclusive('200') })] }),
  );

describe('minimum metric and its member scope', () => {
  it('is 100 for the available red member under both scopes', () => {
    const expected = [{ matchedMembers: ['red'], metric: { key: 'price', value: '100' } }];
    expect(priceOf(termsFilter('availability', 'in-stock'), 'matching')).toEqual(expected);
    expect(priceOf(termsFilter('availability', 'in-stock'), 'all')).toEqual(expected);
  });

  it('is 500 over the matching unavailable blue member and 100 over all members', () => {
    expect(priceOf(termsFilter('availability', 'sold-out'), 'matching')).toEqual([
      { matchedMembers: ['blue'], metric: { key: 'price', value: '500' } },
    ]);
    expect(priceOf(termsFilter('availability', 'sold-out'), 'all')).toEqual([
      { matchedMembers: ['blue'], metric: { key: 'price', value: '100' } },
    ]);
  });

  it('applies a metric range to the metric of its scope', () => {
    expect(blueUpTo200('matching').total).toBe(0);
    const overAll = blueUpTo200('all');
    expect(overAll.total).toBe(1);
    // Without a metric order the hit reports the metric of the first metric-range filter.
    expect(overAll.hits[0]?.metric).toEqual({ key: 'price', value: '100' });
    expect(overAll.hits[0]?.matchedMembers).toEqual(['blue']);
  });
});

/*
 * Alfa 300 and Delta 50 are known. Beta has no price. Gama has a red member at 100 and a blue
 * member without a price: its minimum cannot be proven, so it is unknown, not 100 and not zero.
 */
const prices = snapshotOf(
  { id: 'u1', price: '300', title: 'Alfa' },
  { id: 'u2', title: 'Beta' },
  {
    id: 'u3',
    members: [
      { key: 'g1', price: '100', terms: { color: ['red'] } },
      { key: 'g2', price: null, terms: { color: ['blue'] } },
    ],
    title: 'Gama',
  },
  { id: 'u4', price: '50', title: 'Delta' },
);

const metricOfGama = (page: CoreSearchStructuredPage) =>
  page.hits.find(({ document }) => document.ref.resourceId === 'u3')?.metric;

describe('metric ties', () => {
  const snapshot = snapshotOf(
    { id: 't1', price: '100', title: 'Zeta' },
    { id: 't2', price: '100', title: 'Alfa' },
    { id: 't3', title: 'Yota' },
    { id: 't4', title: 'Beta' },
    { id: 't5', price: '50', title: 'Omega' },
  );

  it.each([
    { direction: 'asc', pairs: [['t5', 't1'], ['t2', 't3'], ['t4']] },
    { direction: 'desc', pairs: [['t1', 't2'], ['t5', 't3'], ['t4']] },
  ] as const)('uses resource ids for $direction ties across pages', ({ direction, pairs }) => {
    const compiled = compiledOf({ order: priceOrder(direction, 'all') });
    const page = run(snapshot, compiled);
    expect(ids(page)).toEqual(pairs.flat());
    expect(readAll(snapshot, compiled, 1)).toEqual(pairs.flat().map((id) => [id]));
    expect(readAll(snapshot, compiled, 2)).toEqual(pairs);
    const hitOf = (id: string) => page.hits.find(({ document }) => document.ref.resourceId === id);
    // The key names the entry, never its rank: the metric that orders it is reported beside it.
    expect(hitOf('t1')?.key).toEqual(rowKey(snapshot, 't1'));
    expect(hitOf('t1')?.metric).toEqual({ key: 'price', value: '100' });
    expect(hitOf('t3')?.key).toEqual(rowKey(snapshot, 't3'));
    expect(hitOf('t3')?.metric).toEqual({ key: 'price' });
  });
});

describe('unknown metric', () => {
  it('sorts last in ascending and in descending order', () => {
    const ascending = run(prices, compiledOf({ order: priceOrder('asc') }));
    expect(ids(ascending)).toEqual(['u4', 'u1', 'u2', 'u3']);
    expect(ascending.hits.map(({ metric }) => metric)).toEqual([
      { key: 'price', value: '50' },
      { key: 'price', value: '300' },
      { key: 'price' },
      { key: 'price' },
    ]);
    expect(ids(run(prices, compiledOf({ order: priceOrder('desc') })))).toEqual(['u1', 'u4', 'u2', 'u3']);
  });

  it('keeps unknown last across keyset pages in both directions', () => {
    expect(readAll(prices, compiledOf({ order: priceOrder('asc') }), 1)).toEqual([['u4'], ['u1'], ['u2'], ['u3']]);
    expect(readAll(prices, compiledOf({ order: priceOrder('desc') }), 3)).toEqual([['u1', 'u4', 'u2'], ['u3']]);
    // The cursor sits on a known metric (Delta, 50) and the next page starts the unknown block.
    expect(readAll(prices, compiledOf({ order: priceOrder('desc') }), 2)).toEqual([
      ['u1', 'u4'],
      ['u2', 'u3'],
    ]);
    expect(readAll(prices, compiledOf({ order: priceOrder('desc') }), 1)).toEqual([['u1'], ['u4'], ['u2'], ['u3']]);
  });

  it('keeps a product with an unknown member last over all members, and known over matching members', () => {
    // The same four products, all red at product level except Gama, whose red member costs 100.
    const reds = snapshotOf(
      { id: 'u1', price: '300', terms: { color: ['red'] }, title: 'Alfa' },
      { id: 'u2', terms: { color: ['red'] }, title: 'Beta' },
      {
        id: 'u3',
        members: [
          { key: 'g1', price: '100', terms: { color: ['red'] } },
          { key: 'g2', price: null, terms: { color: ['blue'] } },
        ],
        title: 'Gama',
      },
      { id: 'u4', price: '50', terms: { color: ['red'] }, title: 'Delta' },
    );
    const red = (order: ResolvedOrder) => run(reds, compiledOf({ filters: [termsFilter('color', 'red')], order }));
    const ascendingAll = red(priceOrder('asc', 'all'));
    expect(ids(ascendingAll)).toEqual(['u4', 'u1', 'u2', 'u3']);
    expect(metricOfGama(ascendingAll)).toEqual({ key: 'price' });
    expect(ascendingAll.hits[3]?.matchedMembers).toEqual(['g1']);
    const descendingAll = red(priceOrder('desc', 'all'));
    expect(ids(descendingAll)).toEqual(['u1', 'u4', 'u2', 'u3']);
    expect(metricOfGama(descendingAll)).toEqual({ key: 'price' });

    const ascendingMatching = red(priceOrder('asc', 'matching'));
    expect(ids(ascendingMatching)).toEqual(['u4', 'u3', 'u1', 'u2']);
    expect(metricOfGama(ascendingMatching)).toEqual({ key: 'price', value: '100' });
    const descendingMatching = red(priceOrder('desc', 'matching'));
    expect(ids(descendingMatching)).toEqual(['u1', 'u3', 'u4', 'u2']);
    expect(metricOfGama(descendingMatching)).toEqual({ key: 'price', value: '100' });

    // On the single-product snapshot the same holds: only Gama is red there.
    expect(
      metricOfGama(
        run(prices, compiledOf({ filters: [termsFilter('color', 'red')], order: priceOrder('asc', 'all') })),
      ),
    ).toEqual({ key: 'price' });
  });

  it('never matches a metric range, whatever the bounds', () => {
    const page = run(prices, compiledOf({ filters: [priceFilter('matching', { min: inclusive('0') })] }));
    expect(ids(page)).toEqual(['u1', 'u4']);
    expect(page.total).toBe(2);
  });

  it('becomes known once the filters leave only members with a known value', () => {
    const red = [termsFilter('color', 'red')];
    const matching = run(prices, compiledOf({ filters: [...red, priceFilter('matching', { max: inclusive('100') })] }));
    expect(matching.hits.map(({ metric }) => metric)).toEqual([{ key: 'price', value: '100' }]);
    // Over all members Gama still has an unknown member.
    expect(run(prices, compiledOf({ filters: [...red, priceFilter('all', { max: inclusive('100') })] })).total).toBe(0);
  });

  it('recomputes the metric for the hypothetical selection of a prospective count', () => {
    const page = run(
      prices,
      compiledOf({
        counts: [
          {
            facet: 'color',
            filterIndex: 0,
            kind: 'terms',
            limit: 10,
            valueKeys: [structuredValueKey('color', 'red'), structuredValueKey('color', 'blue')],
          },
        ],
        filters: [termsFilter('color', 'red'), priceFilter('matching', { max: inclusive('100') })],
      }),
    );
    expect(ids(page)).toEqual(['u3']);
    // Adding blue pulls in the member without a price: the minimum is unknown and Gama drops out.
    expect(page.counts).toEqual([
      {
        facet: 'color',
        kind: 'terms',
        values: [
          { count: 1, value: 'red' },
          { count: 0, value: 'blue' },
        ],
      },
    ]);
    expect(
      run(
        prices,
        compiledOf({
          filters: [termsFilter('color', 'red', 'blue'), priceFilter('matching', { max: inclusive('100') })],
        }),
      ).total,
    ).toBe(0);
  });

  it('counts metric buckets over known metrics without the own metric filter', () => {
    const page = run(
      prices,
      compiledOf({
        counts: [
          {
            buckets: ['100'],
            filterIndex: 0,
            kind: 'metric-range',
            members: 'matching',
            metric: 'price',
            metricIndex: 0,
          },
        ],
        filters: [priceFilter('matching', { max: inclusive('60') })],
      }),
    );
    expect(ids(page)).toEqual(['u4']);
    expect(page.counts).toEqual([
      {
        buckets: [
          { count: 1, to: '100' },
          { count: 1, from: '100' },
        ],
        kind: 'metric-range',
        max: '300',
        metric: 'price',
        min: '50',
      },
    ]);
  });
});

/*
 * Query "stojan" with the selected typo term "stojen" and the code probe "stojan".
 * r1 exact title; r2 direct in the title; r3 direct in the description only; r4 typo in the title;
 * r5 current exact code (protected); r6 historical code; r7 does not match.
 */
const stands = snapshotOf(
  { id: 'r1', title: 'Stojan' },
  { id: 'r2', title: 'Stojan na kolo' },
  { description: 'stojan pro kolo', id: 'r3', terms: { brand: ['acme'] }, title: 'Drzak' },
  { id: 'r4', title: 'Stojen kovovy' },
  { codes: [{ kind: 'sku', state: 'current', value: 'stojan' }], id: 'r5', title: 'Lampa' },
  { codes: [{ kind: 'sku', state: 'historical', value: 'stojan' }], id: 'r6', title: 'Kabel' },
  { id: 'r7', title: 'Vaza' },
);
const standQuery = (order: ResolvedOrder, parts: Partial<CompiledStructuredQuery> = {}): CompiledStructuredQuery =>
  compiledOf({
    codes: { compatibility: 'strict', prefixes: [], probes: ['stojan'] },
    ...textQuery({ token: 'stojan', typos: ['stojen'] }),
    order,
    ...parts,
  });

describe('relevance order', () => {
  it('ranks the protected current code first, then tiers by priority, then the weighted field score', () => {
    const page = run(stands, standQuery(relevance()));
    expect(page.total).toBe(6);
    expect(
      page.hits.map(({ document, pinned, protected: isProtected, tier }) => ({
        id: document.ref.resourceId,
        isProtected,
        pinned,
        tier: tier ?? null,
      })),
    ).toEqual([
      // Protected: no tier, ahead of every ordinary tier.
      { id: 'r5', isProtected: true, pinned: false, tier: null },
      { id: 'r1', isProtected: false, pinned: false, tier: 'exact_title' },
      { id: 'r6', isProtected: false, pinned: false, tier: 'historical_code' },
      // Same tier: the title (class A, weight 8) outranks the description (class D, weight 1).
      { id: 'r2', isProtected: false, pinned: false, tier: 'direct' },
      { id: 'r3', isProtected: false, pinned: false, tier: 'direct' },
      { id: 'r4', isProtected: false, pinned: false, tier: 'typo' },
    ]);
    // The key is the opaque row handle of the entry; the rank stays private to Core.
    expect(page.hits[0]?.key).toEqual(rowKey(stands, 'r5'));
    expect(page.hits[0]?.codeMatches).toEqual([{ kind: 'sku', state: 'current', target: 'product' }]);
    expect(page.hits[2]?.codeMatches).toEqual([{ kind: 'sku', state: 'historical', target: 'product' }]);
  });

  it('says what matched each slot and in which roles', () => {
    const page = run(stands, standQuery(relevance()));
    expect(page.hits.map(({ slots }) => slots)).toEqual([
      undefined,
      [{ mechanism: 'direct', roles: ['title'] }],
      undefined,
      [{ mechanism: 'direct', roles: ['title'] }],
      [{ mechanism: 'direct', roles: ['description'] }],
      [{ mechanism: 'typo', roles: ['title'] }],
    ]);
  });

  it('lets class weights decide inside a tier', () => {
    const page = run(stands, standQuery(relevance([], { classWeights: { A: 1, B: 1, C: 1, D: 9 } })));
    expect(ids(page)).toEqual(['r5', 'r1', 'r6', 'r3', 'r2', 'r4']);
  });

  it('follows the permutation of the ordinary tiers', () => {
    const page = run(
      stands,
      standQuery(
        relevance([], {
          priorities: ['direct', 'exact_title', 'historical_code', 'morphology', 'synonym', 'typo'],
        }),
      ),
    );
    // Direct now outranks exact title and historical code; the protected tier does not move.
    expect(ids(page)).toEqual(['r5', 'r1', 'r2', 'r3', 'r6', 'r4']);
    expect(page.hits[1]?.tier).toBe('direct');
  });

  it('does not form the exact-title tier when the profile disables it', () => {
    const withoutExactTitle = { ...stands, profile: { ...profile, exactTitle: false } };
    const page = run(withoutExactTitle, standQuery(relevance()));
    expect(ids(page)).toEqual(['r5', 'r6', 'r1', 'r2', 'r3', 'r4']);
    expect(page.hits[2]?.tier).toBe('direct');
  });
});

const trikoQuery = (filters: readonly ResolvedFilter[], adjustments: readonly ResolvedRankAdjustment[]) =>
  compiledOf({ ...textQuery({ token: 'triko' }), filters, order: relevance(adjustments) });
/** The boosts and buries each hit ranked with, in page order. */
const attributed = (page: CoreSearchStructuredPage) =>
  page.hits.map(({ adjustments, document }) => [document.ref.resourceId, adjustments] as const);

describe('rank adjustments', () => {
  it('lets a pin cross an ordinary tier but not the current exact code', () => {
    const page = run(stands, standQuery(relevance([{ kind: 'pin', order: 0, resourceId: 'r4' }])));
    // The typo hit jumps over exact title, historical code and direct; the protected hit stays first.
    expect(ids(page)).toEqual(['r5', 'r4', 'r1', 'r6', 'r2', 'r3']);
    expect(page.hits[1]?.pinned).toBe(true);
    expect(page.hits[1]?.tier).toBe('typo');
    expect(page.hits.filter(({ pinned }) => pinned)).toHaveLength(1);
  });

  it('orders pins by their position and never pins the protected hit', () => {
    const page = run(
      stands,
      standQuery(
        relevance([
          { kind: 'pin', order: 3, resourceId: 'r4' },
          { kind: 'pin', order: 1, resourceId: 'r3' },
          { kind: 'pin', order: 0, resourceId: 'r5' },
        ]),
      ),
    );
    expect(ids(page)).toEqual(['r5', 'r3', 'r4', 'r1', 'r6', 'r2']);
    expect(page.hits.map(({ pinned, protected: isProtected }) => ({ isProtected, pinned }))).toEqual([
      { isProtected: true, pinned: false },
      { isProtected: false, pinned: true },
      { isProtected: false, pinned: true },
      { isProtected: false, pinned: false },
      { isProtected: false, pinned: false },
      { isProtected: false, pinned: false },
    ]);
  });

  it('lets boost and bury cross ordinary tiers but never the protected tier', () => {
    const page = run(
      stands,
      standQuery(
        relevance([
          {
            amount: 1_000_000,
            kind: 'boost',
            selector: { kind: 'term', valueKey: structuredValueKey('brand', 'acme') },
          },
          { amount: 1_000_000, kind: 'boost', selector: { kind: 'resources', resourceIds: ['r3', 'r5'] } },
          { amount: 1_000_000, kind: 'bury', selector: { kind: 'resources', resourceIds: ['r5', 'r1'] } },
        ]),
      ),
    );
    // r3 crosses exact title and historical code; r1 is buried below the typo hit.
    expect(ids(page)).toEqual(['r5', 'r3', 'r6', 'r2', 'r4', 'r1']);
    expect(page.hits.some(({ pinned }) => pinned)).toBe(false);
  });

  it('names the boosts and buries each hit ranked with, only when asked, and none for the protected hit', () => {
    const adjustments: readonly ResolvedRankAdjustment[] = [
      { kind: 'pin', order: 0, resourceId: 'r4' },
      { amount: 1_000_000, kind: 'boost', selector: { kind: 'term', valueKey: structuredValueKey('brand', 'acme') } },
      { amount: 1_000_000, kind: 'boost', selector: { kind: 'resources', resourceIds: ['r3', 'r5'] } },
      { amount: 1_000_000, kind: 'bury', selector: { kind: 'resources', resourceIds: ['r5', 'r1'] } },
      { amount: 10, kind: 'bury', selector: { kind: 'resources', resourceIds: ['r3'] } },
    ];
    const compiled = standQuery(relevance(adjustments));
    const shopper = run(stands, compiled);
    const explained = run(stands, compiled, { include: { adjustments: true, matchedMembers: 10, total: true } });
    // Asking for the attribution changes nothing else, and a read that does not ask carries none.
    expect(explained.hits.map((hit) => Struct.omit(hit, ['adjustments']))).toEqual(shopper.hits);
    expect(shopper.hits.some((hit) => 'adjustments' in hit)).toBe(false);
    expect(
      explained.hits.map(({ adjustments: applied, document }) => [document.ref.resourceId, applied] as const),
    ).toEqual([
      // Protected: its rank ignores both the boost and the bury its selectors name.
      ['r5', []],
      // Pinned only: the pin is `pinned`, never an attributed adjustment.
      ['r4', []],
      // Brand boost, resource boost and a bury at once.
      ['r3', [1, 2, 4]],
      ['r6', []],
      ['r2', []],
      ['r1', [3]],
    ]);
    expect(explained.hits.map(({ pinned }) => pinned)).toEqual([false, true, false, false, false, false]);
  });

  it('names a boost applied to a pinned hit and to a historical code hit, though only the latter moves', () => {
    const include = { adjustments: true, matchedMembers: 10, total: true } as const;
    const pin: ResolvedRankAdjustment = { kind: 'pin', order: 0, resourceId: 'r4' };
    const boost: ResolvedRankAdjustment = {
      amount: 1_000_000,
      kind: 'boost',
      selector: { kind: 'resources', resourceIds: ['r4', 'r6'] },
    };
    const pinnedOnly = run(stands, standQuery(relevance([pin])), { include });
    const boosted = run(stands, standQuery(relevance([pin, boost])), { include });
    // The pinned typo hit keeps the position of its pin; the historical code hit crosses the exact title.
    expect(ids(pinnedOnly)).toEqual(['r5', 'r4', 'r1', 'r6', 'r2', 'r3']);
    expect(ids(boosted)).toEqual(['r5', 'r4', 'r6', 'r1', 'r2', 'r3']);
    expect(attributed(boosted)).toEqual([
      ['r5', []],
      ['r4', [1]],
      ['r6', [1]],
      ['r1', []],
      ['r2', []],
      ['r3', []],
    ]);
    expect(boosted.hits.map(({ pinned }) => pinned)).toEqual([false, true, false, false, false, false]);
  });

  it('attributes a value boost only where a matched Variant carries the value, as the rank applies it', () => {
    const red: ResolvedRankAdjustment = {
      amount: 1_000_000,
      kind: 'boost',
      selector: { kind: 'term', valueKey: structuredValueKey('color', 'red') },
    };
    const include = { adjustments: true, matchedMembers: 10, total: true } as const;
    // Size L leaves Alfa its blue L and Gama its blue L only: their red Variants do not match, Beta's red L does.
    const large = [termsFilter('size', 'l')];
    expect(ids(run(shirts, trikoQuery(large, [])))).toEqual(['p1', 'p2', 'p3']);
    const boosted = run(shirts, trikoQuery(large, [red]), { include });
    expect(attributed(boosted)).toEqual([
      ['p2', [0]],
      ['p1', []],
      ['p3', []],
    ]);
    // Unfiltered, every Triko has a matched red Variant: each is attributed and the order is unchanged.
    expect(attributed(run(shirts, trikoQuery([], [red]), { include }))).toEqual([
      ['p1', [0]],
      ['p2', [0]],
      ['p3', [0]],
    ]);
  });

  it('clamps the summed adjustment of a hit to one million', () => {
    const page = run(
      stands,
      standQuery(
        relevance([
          {
            amount: 1_000_000,
            kind: 'boost',
            selector: { kind: 'term', valueKey: structuredValueKey('brand', 'acme') },
          },
          { amount: 1_000_000, kind: 'boost', selector: { kind: 'resources', resourceIds: ['r3', 'r1'] } },
        ]),
      ),
    );
    // Direct r3 is boosted twice and exact-title r1 once: unclamped, r3 would outrank r1.
    expect(ids(page)).toEqual(['r5', 'r1', 'r3', 'r6', 'r2', 'r4']);
  });

  it('never changes membership, total or counts', () => {
    const counts = [{ facet: 'brand', filterIndex: null, kind: 'terms' as const, limit: 10 }];
    const plain = run(stands, standQuery(relevance(), { counts }));
    const adjusted = run(
      stands,
      standQuery(
        relevance([
          { kind: 'pin', order: 0, resourceId: 'r7' },
          { amount: 500, kind: 'boost', selector: { kind: 'resources', resourceIds: ['r7'] } },
          { amount: 900_000, kind: 'bury', selector: { kind: 'resources', resourceIds: ['r2'] } },
        ]),
        { counts },
      ),
    );
    expect(ids(adjusted).toSorted()).toEqual(ids(plain).toSorted());
    expect(ids(adjusted)).not.toContain('r7');
    expect(adjusted.total).toBe(plain.total);
    expect(adjusted.counts).toEqual(plain.counts);
    expect(adjusted.counts).toEqual([{ facet: 'brand', kind: 'terms', values: [{ count: 1, value: 'acme' }] }]);
  });

  it('lets ascending matching price reverse exact-code relevance without counting a sold-out bargain', () => {
    const stock = { availability: ['in-stock'] };
    const catalog = (basicPrice: string) =>
      snapshotOf(
        {
          codes: [{ kind: 'sku', state: 'current', value: 'stojan' }],
          id: 'exact',
          members: [
            { key: 'excluded', price: '10', terms: { availability: ['sold-out'] } },
            { key: 'premium', price: '500', terms: stock },
          ],
          title: 'Lampa',
        },
        { id: 'direct', members: [{ key: 'basic', price: basicPrice, terms: stock }], title: 'Stojan na kolo' },
      );
    const search = (order: ResolvedOrder, basicPrice = '100') =>
      run(catalog(basicPrice), standQuery(order, { filters: [termsFilter('availability', 'in-stock')] }));

    const ranked = search(relevance());
    expect(ranked.total).toBe(2);
    expect(ids(ranked)).toEqual(['exact', 'direct']);
    expect(ranked.hits[0]?.protected).toBe(true);
    expect(ranked.hits[1]?.tier).toBe('direct');

    const cheapest = search(priceOrder('asc', 'matching'));
    expect(cheapest.total).toBe(2);
    expect(ids(cheapest)).toEqual(['direct', 'exact']);
    expect(cheapest.hits.map(({ matchedMembers, metric }) => ({ matchedMembers, metric }))).toEqual([
      { matchedMembers: ['basic'], metric: { key: 'price', value: '100' } },
      { matchedMembers: ['premium'], metric: { key: 'price', value: '500' } },
    ]);
    // Changing only the matching member price must move the hit back, independent of title or id order.
    expect(ids(search(priceOrder('asc', 'matching'), '600'))).toEqual(['exact', 'direct']);
  });

  it('is bypassed under a non-relevance order, where nothing is protected', () => {
    const page = run(stands, standQuery(nameOrder));
    expect(ids(page)).toEqual(['r3', 'r6', 'r5', 'r1', 'r2', 'r4']);
    expect(page.hits.some((hit) => hit.protected)).toBe(false);
    expect(page.hits.map(({ tier }) => tier)).toEqual([
      'direct',
      'historical_code',
      undefined,
      'exact_title',
      'direct',
      'typo',
    ]);
    expect(ids(run(stands, standQuery({ direction: 'desc', kind: 'name' })))).toEqual([
      'r4',
      'r2',
      'r1',
      'r5',
      'r6',
      'r3',
    ]);
  });
});

const wordsQuery = (...tokens: readonly string[]) =>
  compiledOf({ ...textQuery(...tokens.map((token) => ({ token }))), order: relevance() });

describe('text on member paths', () => {
  const shirt = snapshotOf({
    id: 't1',
    members: [
      { key: 'v1', label: 'cervene M' },
      { key: 'v2', label: 'modre XL' },
    ],
    title: 'Triko',
  });

  it('does not combine the text of two members', () => {
    expect(run(shirt, wordsQuery('triko', 'cervene', 'xl')).total).toBe(0);
  });

  it('matches document text plus the text of one member and reports that member', () => {
    const page = run(shirt, wordsQuery('triko', 'cervene', 'm'));
    expect(page.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['v1']]);
    expect(page.hits[0]?.slots).toEqual([
      { mechanism: 'direct', roles: ['title'] },
      { mechanism: 'direct', roles: ['variant-label'] },
      { mechanism: 'direct', roles: ['variant-label'] },
    ]);
    // Document-only text matches on every member.
    expect(run(shirt, wordsQuery('triko')).hits[0]?.matchedMembers).toEqual(['v1', 'v2']);
  });

  it('keeps only members that pass the filters among the text matches', () => {
    const sized = snapshotOf({
      id: 't2',
      members: [
        { key: 'v1', label: 'cervene', terms: { size: ['m'] } },
        { key: 'v2', label: 'cervene', terms: { size: ['xl'] } },
        { key: 'v3', label: 'modre', terms: { size: ['xl'] } },
      ],
      title: 'Triko',
    });
    const page = run(sized, { ...wordsQuery('cervene'), filters: [termsFilter('size', 'xl')] });
    expect(page.hits.map(({ matchedMembers }) => matchedMembers)).toEqual([['v2']]);
  });
});

describe('synonym tier', () => {
  const screens = snapshotOf({ id: 's1', title: 'Televizor OLED' }, { id: 's2', title: 'TV stolek' });

  it('keeps the synonym reason and ranks a direct match above it', () => {
    const page = run(screens, compiledOf({ ...textQuery({ synonym: 'televizor', token: 'tv' }), order: relevance() }));
    expect(ids(page)).toEqual(['s2', 's1']);
    expect(page.hits.map(({ slots, tier }) => ({ slots, tier }))).toEqual([
      { slots: [{ mechanism: 'direct', roles: ['title'] }], tier: 'direct' },
      { slots: [{ mechanism: 'synonym', roles: ['title'], synonym: synonymRule }], tier: 'synonym' },
    ]);
  });
});

const otherRule = { ruleRef: 'rule.obrazovka', ruleRevision: '7' };
const tvRuleEdge: StructuredCompiledEdge = { end: 2, leaves: [null, null, 2, 2], start: 0, synonym: synonymRule };
const otherRuleEdge: StructuredCompiledEdge = { end: 2, leaves: [null, null, 3, 3], start: 0, synonym: otherRule };
const reportedCover = (...covers: readonly StructuredCompiledEdge[]) => {
  const compiled = compiledOf({
    edges: [{ end: 1, leaves: [0, 0, 0, 0], start: 0 }, { end: 2, leaves: [1, 1, 1, 1], start: 1 }, ...covers],
    leaves: [surface('led'), surface('tv'), surface('televizor'), surface('obrazovka')],
    order: relevance(),
    prefilter: { kind: 'true' },
    queryKey: 'led tv',
    scoreQueries: [0, 1].map(() =>
      LEVELS.map((): StructuredScoreQueries => [surface('led'), surface('led'), surface('led')]),
    ),
    tierFormulas: LEVELS.map((mechanism, level) => ({
      formula:
        level < 2
          ? { items: [leaf(0), leaf(1)], kind: 'and' }
          : { items: [{ items: [leaf(0), leaf(1)], kind: 'and' }, leaf(2), leaf(3)], kind: 'or' },
      mechanism,
    })),
  });
  const page = run(snapshotOf({ id: 'e3', title: 'Televizor obrazovka' }), compiled);
  expect(page.hits.map(({ tier }) => tier)).toEqual(['synonym']);
  return page.hits[0]?.slots;
};

describe('slot evidence', () => {
  /*
   * Twenty-four slots. Each of the first twenty-three has three alternatives that hold, the last
   * one has none, so every chain of single-slot edges dead-ends; a synonym spanning all slots is
   * the only cover and comes last in prepare order. Trying the chains one by one would take 3^23
   * steps.
   */
  it('finds the spanning synonym behind alternatives that share a failing suffix', () => {
    const slotCount = 24;
    const lastSlot = slotCount - 1;
    const never: TsQueryNode = { kind: 'false' };
    const compiled = compiledOf({
      edges: [
        ...Array.from({ length: lastSlot }, (_, slot) =>
          Array.from({ length: 3 }, (): StructuredCompiledEdge => ({
            end: slot + 1,
            leaves: [0, 0, 0, 0],
            start: slot,
          })),
        ).flat(),
        { end: slotCount, leaves: [1, 1, 1, 1], start: lastSlot },
        { end: slotCount, leaves: [null, null, 2, 2], start: 0, synonym: synonymRule },
      ],
      leaves: [surface('sada'), surface('chybi'), surface('televizor')],
      order: relevance(),
      prefilter: { kind: 'true' },
      queryKey: 'dlouhy dotaz',
      scoreQueries: Array.from({ length: slotCount }, () =>
        LEVELS.map((): StructuredScoreQueries => [never, never, never]),
      ),
      tierFormulas: LEVELS.map((mechanism, level) => ({
        formula: level < 2 ? { kind: 'false' } : leaf(2),
        mechanism,
      })),
    });
    const page = run(snapshotOf({ id: 'e1', title: 'Sada televizor' }), compiled);
    expect(page.hits.map(({ tier }) => tier)).toEqual(['synonym']);
    expect(page.hits[0]?.slots).toEqual(
      Array.from({ length: slotCount }, () => ({ mechanism: 'synonym', roles: ['title'], synonym: synonymRule })),
    );
  });

  it('prefers the first covering edge in prepare order', () => {
    // Slot 0 has a direct edge that holds and a synonym over both slots; slot 1 holds directly.
    const compiled = compiledOf({
      edges: [
        { end: 1, leaves: [0, 0, 0, 0], start: 0 },
        { end: 2, leaves: [1, 1, 1, 1], start: 1 },
        { end: 2, leaves: [null, null, 2, 2], start: 0, synonym: synonymRule },
      ],
      leaves: [surface('led'), surface('tv'), surface('televizor')],
      order: relevance(),
      prefilter: { kind: 'true' },
      queryKey: 'led tv',
      scoreQueries: [0, 1].map(() =>
        LEVELS.map((): StructuredScoreQueries => [surface('led'), surface('led'), surface('led')]),
      ),
      tierFormulas: LEVELS.map((mechanism, level) => ({
        formula:
          level < 2
            ? { items: [leaf(0), leaf(1)], kind: 'and' }
            : { items: [{ items: [leaf(0), leaf(1)], kind: 'and' }, leaf(2)], kind: 'or' },
        mechanism,
      })),
    });
    const page = run(
      snapshotOf({ id: 'e1', title: 'LED televizor' }, { id: 'e2', title: 'LED TV televizor' }),
      compiled,
    );
    expect(page.hits.map(({ document, slots, tier }) => ({ id: document.ref.resourceId, slots, tier }))).toEqual([
      {
        id: 'e2',
        slots: [
          { mechanism: 'direct', roles: ['title'] },
          { mechanism: 'direct', roles: ['title'] },
        ],
        tier: 'direct',
      },
      {
        id: 'e1',
        slots: [
          { mechanism: 'synonym', roles: ['title'], synonym: synonymRule },
          { mechanism: 'synonym', roles: ['title'], synonym: synonymRule },
        ],
        tier: 'synonym',
      },
    ]);
  });
  it('reports the first of two covering synonym edges, whichever comes first in prepare order', () => {
    // Neither slot holds directly: both rule edges cover both slots at the synonym level.
    const spanning = (synonym: typeof synonymRule) => [
      { mechanism: 'synonym', roles: ['title'], synonym },
      { mechanism: 'synonym', roles: ['title'], synonym },
    ];
    expect(reportedCover(tvRuleEdge, otherRuleEdge)).toEqual(spanning(synonymRule));
    expect(reportedCover(otherRuleEdge, tvRuleEdge)).toEqual(spanning(otherRule));
  });
});

const codeQuery = (compatibility: 'broad' | 'strict', probe: string, filters: readonly ResolvedFilter[] = []) =>
  compiledOf({ codes: { compatibility, prefixes: [], probes: [probe] }, filters, order: relevance() });

const brandAndSibling = (label: string) =>
  snapshotOf({
    brand: 'Blue',
    codes: [{ kind: 'sku', member: 'm1', state: 'current', value: 'blue' }],
    id: 'blue',
    members: [
      { key: 'm1', label: 'Red', terms: { color: ['red'] } },
      { key: 'm2', label },
    ],
    title: 'Shirt',
  });

describe('exact codes', () => {
  const coded = snapshotOf({
    codes: [
      { kind: 'ean', member: 'm1', state: 'current', value: '8590001' },
      { kind: 'ean', member: 'm2', state: 'historical', value: '8590002' },
    ],
    id: 'c1',
    members: [
      { key: 'm1', terms: { color: ['red'] } },
      { key: 'm2', terms: { color: ['blue'] } },
    ],
    title: 'Baterie',
  });

  it('distinguishes inherited brand text from a matching sibling beyond the member cap', () => {
    const query = { ...codeQuery('strict', 'blue'), ...textQuery({ token: 'blue' }) };
    const page = run(brandAndSibling('Blue'), query, { include: { matchedMembers: 1, total: true } });
    expect(page.hits[0]?.matchedMembers).toEqual(['m1']);
    expect(page.hits[0]?.slots?.[0]?.roles).toEqual(['brand']);
    expect(page.hits[0]?.hasCompetingMemberText).toBe(true);
    expect(run(brandAndSibling('Green'), query).hits[0]?.hasCompetingMemberText).toBeUndefined();
    const expanded = { ...query, ...textQuery({ token: 'blue', typos: ['bleu'] }) };
    expect(run(brandAndSibling('Bleu'), expanded).hits[0]?.hasCompetingMemberText).toBe(true);
    expect(run(brandAndSibling('Bleu'), query).hits[0]?.hasCompetingMemberText).toBeUndefined();
    expect(
      run(brandAndSibling('Blue'), { ...query, filters: [termsFilter('color', 'red')] }).hits[0]
        ?.hasCompetingMemberText,
    ).toBeUndefined();
  });

  it('binds a member code to its member under strict compatibility', () => {
    const page = run(coded, codeQuery('strict', '8590001'));
    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]?.matchedMembers).toEqual(['m1']);
    expect(page.hits[0]?.protected).toBe(true);
    expect(page.hits[0]?.codeMatches).toEqual([{ kind: 'ean', member: 'm1', state: 'current', target: 'm1' }]);
    // The coded member is red; a blue filter leaves no path that holds both.
    expect(run(coded, codeQuery('strict', '8590001', [termsFilter('color', 'blue')])).total).toBe(0);
  });

  it('accepts a code anywhere on the entry under broad compatibility', () => {
    const page = run(coded, codeQuery('broad', '8590001', [termsFilter('color', 'blue')]));
    expect(page.hits[0]?.matchedMembers).toEqual(['m2']);
    expect(page.hits[0]?.protected).toBe(true);
    expect(page.hits[0]?.codeMatches).toEqual([{ kind: 'ean', member: 'm1', state: 'current', target: 'm1' }]);
  });

  it('puts a historical code into its ordinary tier, unprotected', () => {
    const page = run(coded, codeQuery('strict', '8590002'));
    expect(page.hits[0]?.protected).toBe(false);
    expect(page.hits[0]?.tier).toBe('historical_code');
    expect(page.hits[0]?.matchedMembers).toEqual(['m2']);
  });
});

describe('keyset continuation', () => {
  const compiled = standQuery(relevance([{ kind: 'pin', order: 0, resourceId: 'r4' }]));

  it('walks the whole result in order without gaps or repeats', () => {
    expect(readAll(stands, compiled, 2)).toEqual([
      ['r5', 'r4'],
      ['r1', 'r6'],
      ['r2', 'r3'],
    ]);
    expect(readAll(stands, compiled, 4)).toEqual([
      ['r5', 'r4', 'r1', 'r6'],
      ['r2', 'r3'],
    ]);
    expect(readAll(stands, standQuery({ direction: 'desc', kind: 'name' }), 5)).toEqual([
      ['r4', 'r2', 'r1', 'r5', 'r6'],
      ['r3'],
    ]);
  });

  it('issues a cursor only when a hit follows, and keeps total and basis on every page', () => {
    const first = run(stands, compiled, { pageSize: 4 });
    expect(first.next).toEqual({
      activeRevision: '3',
      fingerprint: 'f'.repeat(64),
      invalidationRevision: '1',
      key: rowKey(stands, 'r6'),
      scopeId: '7',
      version: 2,
    });
    const cursor = after(first.next);
    const second = run(stands, compiled, cursor === undefined ? {} : { after: cursor, pageSize: 4 });
    expect(second.next).toBeUndefined();
    expect(second.total).toBe(6);
    expect(second.basis).toEqual(first.basis);
    expect(run(stands, compiled, { pageSize: 6 }).next).toBeUndefined();
  });

  it('continues after any returned hit from its key', () => {
    const first = run(stands, compiled, { pageSize: 4 });
    const [, second] = first.hits;
    const cursor = second === undefined ? undefined : after(coreSearchStructuredCursorAfter(first.basis, second.key));
    expect(cursor).toBeDefined();
    expect(ids(run(stands, compiled, cursor === undefined ? {} : { after: cursor }))).toEqual(['r1', 'r6', 'r2', 'r3']);
  });

  it('refuses a cursor of another revision, scope or request', () => {
    const cursor = after(run(stands, compiled, { pageSize: 2 }).next);
    expect(cursor).toBeDefined();
    const attempt = (snapshot: StructuredScopeSnapshot, query: CompiledStructuredQuery) => {
      const result = evaluateStructuredPage(snapshot, query, window(cursor === undefined ? {} : { after: cursor }));
      return Result.isFailure(result) ? result.failure._tag : 'page';
    };
    expect(attempt(stands, compiled)).toBe('page');
    expect(attempt({ ...stands, activeRevision: '4' }, compiled)).toBe('CoreSearchProjectionInvalid');
    expect(attempt({ ...stands, invalidationRevision: '2' }, compiled)).toBe('CoreSearchProjectionInvalid');
    expect(attempt({ ...stands, scopeId: '8' }, compiled)).toBe('CoreSearchProjectionInvalid');
    expect(attempt(stands, { ...compiled, fingerprint: 'e'.repeat(64) })).toBe('CoreSearchProjectionInvalid');
  });
});

describe('name order', () => {
  it('sorts by the folded title key and breaks ties by resource id ascending in both directions', () => {
    const names = snapshotOf(
      { id: 'b', title: 'Židle' },
      { id: 'a', title: 'Židle' },
      { id: 'c', title: 'Zidle Alfa' },
      { id: 'd', title: 'Stul' },
    );
    expect(normalizeLexicalText('Židle')).toBe('zidle');
    expect(ids(run(names, compiledOf()))).toEqual(['d', 'a', 'b', 'c']);
    expect(ids(run(names, compiledOf({ order: { direction: 'desc', kind: 'name' } })))).toEqual(['c', 'a', 'b', 'd']);
  });
});

/*
 * Lexical parity with `match.ts` (design §7): the fixtures of `search-lexical.test.ts`, here read
 * through the production index builder and the production compiler. Nothing below is hand-built:
 * the documents come from `buildStructuredIndexDocument`, the query from `compileStructuredQuery`,
 * the typo vocabulary from the built documents.
 */
const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const morphologyProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'brand', typo: true, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
    { key: 'description', typo: false, weightClass: 'D' },
  ],
});
/** Attested folded forms. Lexeme 12 = stěna, 20 = televizor; "televizory" and "drevo" are unknown. */
const attested: ReadonlyMap<string, readonly number[]> = new Map([
  ['stena', [12]],
  ['stenu', [12]],
  ['televizor', [20]],
  ['televizoru', [20]],
]);
const lexicon: MorphologyLexicon = {
  identity: Schema.decodeSync(MorphologyIdentitySchema)(identityInput),
  lookup: (folded) => attested.get(folded) ?? [],
};
const builtScopeId = '7';
const unit = {
  moduleId: 'test.catalog',
  projection: { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
  resourceType: 'test.catalog.product',
  tenantId,
};
const operationalScope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-structured-evaluate-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-structured-evaluate-test',
};
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
});

/** One document per title, `d1` onwards, built by the production builder. */
const builtSnapshotWithProfile = (
  fixtureProfile: StructuredScopeSnapshot['profile'],
  ...titles: readonly string[]
): StructuredScopeSnapshot => {
  const documents = titles.map((title, index) =>
    Result.getOrThrow(
      buildStructuredIndexDocument({
        binding: {
          fingerprint: coreSearchStructuredProfileFingerprint(fixtureProfile),
          lexicalScope,
          profile: fixtureProfile,
          slicePin: coreSearchStableJson(lexicalScope),
        },
        document: Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '1',
          ref: {
            moduleId: 'test.catalog',
            resourceId: `d${index + 1}`,
            resourceType: 'test.catalog.product',
            tenantId,
          },
          searchableText: [],
          sourceRevision: 'rev-1',
          structured: { codes: [], facets: [], fields: [{ role: 'title', text: title }], members: [], metrics: [] },
          title,
        }),
        keyIds: new Map(),
        lexicon,
      }),
    ),
  );
  return {
    activeRevision: '3',
    documents,
    invalidationRevision: '1',
    profile: fixtureProfile,
    scopeId: builtScopeId,
    typoTerms: countTypoTerms(documents.map(({ typoTerms }) => typoTerms)),
  };
};

/** The slice typo dictionary of a snapshot, with the contract of the SQL lookup. */
const typoSourceOf = (snapshot: StructuredScopeSnapshot): TypoCandidateSource => {
  const rows = [...snapshot.typoTerms].map(([term, documentFrequency]) => ({
    documentFrequency,
    keys: new Set(typoIndexKeys(snapshot.scopeId, term)),
    term,
  }));
  return {
    mode: 'public',
    source: {
      lookup: (keys) =>
        Effect.succeed(
          rows
            .filter((row) => keys.some((key) => row.keys.has(key)))
            .map(({ documentFrequency, term }): TypoCandidate => ({ documentFrequency, term })),
        ),
    },
  };
};

const builtSnapshot = (...titles: readonly string[]) => builtSnapshotWithProfile(morphologyProfile, ...titles);

type Rules = LexicalRequestInput['rules'];
type Slot = LexicalRequestInput['slots'][number];
interface LexicalOptions {
  readonly morphology?: boolean;
  readonly prefix?: boolean;
  readonly priorities?: readonly CoreSearchTierMechanism[];
  readonly rules?: Rules;
  readonly typo?: boolean;
  readonly typoExceptions?: readonly string[];
}
const tokenSlot = (text: string, index: number): Slot => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
const directed = (from: string, to: string): Rules[number] => ({
  active: true,
  from,
  kind: 'directed',
  ref: `rule-${from}-${to}`,
  revision: 'rule-revision-1',
  scope: lexicalScope,
  to: [to],
});
const ruleEvidence = (from: string, to: string) => ({
  mechanism: 'synonym',
  roles: ['title'],
  synonym: { ruleRef: `rule-${from}-${to}`, ruleRevision: 'rule-revision-1' },
});

/** Hits of the query (one mandatory token slot per word) as resource id, tier and slot evidence. */
const lexicalHits = (snapshot: StructuredScopeSnapshot, query: string, options: LexicalOptions = {}) => {
  const [first = query, ...rest] = query.split(/\s+/u);
  const request = Schema.decodeSync(CoreSearchStructuredPageRequestSchema)({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: {
      query,
      request: {
        policy: {
          morphology: options.morphology === true ? { identity: identityInput, kind: 'enabled' } : { kind: 'disabled' },
          prefix: options.prefix ?? true,
          synonyms: options.rules !== undefined,
          typo:
            options.typo === true
              ? { exceptions: options.typoExceptions ?? [], kind: 'enabled', long: 2, medium: 1 }
              : { kind: 'disabled' },
        },
        rules: options.rules ?? [],
        scope: lexicalScope,
        slots: [tokenSlot(first, 0), ...rest.map((text, index) => tokenSlot(text, index + 1))],
      },
    },
    order: {
      adjustments: [],
      classWeights: { A: 1000, B: 300, C: 100, D: 10 },
      kind: 'relevance',
      priorities: options.priorities ?? CORE_SEARCH_TIER_MECHANISMS,
    },
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(snapshot.profile),
    unit,
  });
  return compileStructuredQuery({
    lexicalScope,
    lexicon,
    profile: snapshot.profile,
    request,
    scope: operationalScope,
    scopeId: snapshot.scopeId,
    typo: typoSourceOf(snapshot),
  }).pipe(
    Effect.map((compiled) => {
      const page = Result.getOrThrow(evaluateStructuredPage(snapshot, compiled, request));
      expect(page.total).toBe(page.hits.length);
      return page.hits.map(({ document, slots, tier }) => ({ id: document.ref.resourceId, slots, tier }));
    }),
  );
};

describe('lexical parity through the production compiler and index builder', () => {
  it.effect('requires every slot in any order and tells a direct word prefix apart (sten, drzak)', () =>
    Effect.gen(function* stenDrzak() {
      const holders = builtSnapshot('Držák   na\nstěnu', 'Polička na zeď');
      const direct = { mechanism: 'direct', roles: ['title'] };
      // The word prefix keeps the direct mechanism and tier; only its evidence names the prefix.
      expect(yield* lexicalHits(holders, 'STEN drzak')).toEqual([
        { id: 'd1', slots: [{ ...direct, prefixRoles: ['title'] }, direct], tier: 'direct' },
      ]);
      expect(yield* lexicalHits(holders, 'stenu drzak')).toEqual([
        { id: 'd1', slots: [direct, direct], tier: 'direct' },
      ]);
      expect(yield* lexicalHits(holders, 'sten chybi')).toEqual([]);
      // "sten" reaches "stěnu" only as a word prefix.
      expect(yield* lexicalHits(holders, 'sten drzak', { prefix: false })).toEqual([]);
    }),
  );

  it.effect('matches an adjacent transposition as a typo within the budget (phnoe, phone)', () =>
    Effect.gen(function* phnoe() {
      const phones = builtSnapshot('phone', 'blue');
      const typo = { prefix: false, typo: true };
      expect(yield* lexicalHits(phones, 'phnoe', typo)).toEqual([
        { id: 'd1', slots: [{ mechanism: 'typo', roles: ['title'] }], tier: 'typo' },
      ]);
      // Four code points have no typo budget; a disabled policy and an exception spend none.
      expect(yield* lexicalHits(phones, 'blur', typo)).toEqual([]);
      expect(yield* lexicalHits(phones, 'phnoe', { prefix: false })).toEqual([]);
      expect(yield* lexicalHits(phones, 'phnoe', { ...typo, typoExceptions: ['PHNOE'] })).toEqual([]);
      expect(yield* lexicalHits(phones, 'phnoe', { ...typo, typoExceptions: ['phone'] })).toEqual([]);
      // Equality stays direct even with typo enabled.
      expect(yield* lexicalHits(phones, 'phone', typo)).toEqual([
        { id: 'd1', slots: [{ mechanism: 'direct', roles: ['title'] }], tier: 'exact_title' },
      ]);
    }),
  );

  it.effect('applies a directed synonym once, in its direction, with the rule revision (sofa, couch)', () =>
    Effect.gen(function* sofaCouch() {
      const seats = builtSnapshot('couch', 'sofa');
      const rules = [directed('sofa', 'couch')];
      expect(yield* lexicalHits(seats, 'sofa', { prefix: false, rules })).toEqual([
        { id: 'd2', slots: [{ mechanism: 'direct', roles: ['title'] }], tier: 'exact_title' },
        { id: 'd1', slots: [ruleEvidence('sofa', 'couch')], tier: 'synonym' },
      ]);
      // The reverse direction and a request without the rule reach only the equal title.
      expect((yield* lexicalHits(seats, 'couch', { prefix: false, rules })).map(({ id }) => id)).toEqual(['d1']);
      expect((yield* lexicalHits(seats, 'sofa', { prefix: false })).map(({ id }) => id)).toEqual(['d2']);
    }),
  );

  it.effect('never chains synonyms and never expands a typo into a synonym or a synonym into a typo', () =>
    Effect.gen(function* noChaining() {
      const chain = builtSnapshot('alpha', 'bravo', 'charlie');
      const rules = [directed('alpha', 'bravo'), directed('bravo', 'charlie')];
      // alpha -> bravo applies; bravo -> charlie is not applied to its target.
      expect(
        (yield* lexicalHits(chain, 'alpha', { prefix: false, rules })).map(({ id, tier }) => ({ id, tier })),
      ).toEqual([
        { id: 'd1', tier: 'exact_title' },
        { id: 'd2', tier: 'synonym' },
      ]);
      // The typo term "alpha" of "alphx" is not a rule source.
      expect(yield* lexicalHits(chain, 'alphx', { prefix: false, rules, typo: true })).toEqual([
        { id: 'd1', slots: [{ mechanism: 'typo', roles: ['title'] }], tier: 'typo' },
      ]);
      // A synonym target is compared exactly: "televizox" is in the typo vocabulary, yet no match.
      const screens = builtSnapshot('televizox');
      expect(
        yield* lexicalHits(screens, 'tv', { prefix: false, rules: [directed('tv', 'televizor')], typo: true }),
      ).toEqual([]);
    }),
  );

  it.effect('excludes direct occurrences, not whole documents, from the morphology-only tier', () =>
    Effect.gen(function* morphologyFirst() {
      const walls = builtSnapshotWithProfile(
        { ...morphologyProfile, exactTitle: false },
        'Stěna',
        'stěnu',
        'Stěna stěnu',
      );
      const options = { morphology: true, prefix: false };
      const direct = { id: 'd1', slots: [{ mechanism: 'direct', roles: ['title'] }], tier: 'direct' };
      const priorities: readonly CoreSearchTierMechanism[] = [
        'exact_title',
        'historical_code',
        'morphology',
        'direct',
        'synonym',
        'typo',
      ];
      const morphologyFirstHits = yield* lexicalHits(walls, 'stena', { ...options, priorities });
      expect(morphologyFirstHits.find(({ id }) => id === 'd1')).toEqual(direct);
      expect(
        morphologyFirstHits
          .toSorted((left, right) => compareCoreSearchText(left.id, right.id))
          .map(({ id, tier }) => [id, tier]),
      ).toEqual([
        ['d1', 'direct'],
        ['d2', 'morphology'],
        ['d3', 'morphology'],
      ]);
      const defaultHits = yield* lexicalHits(walls, 'stena', options);
      expect(
        defaultHits
          .toSorted((left, right) => compareCoreSearchText(left.id, right.id))
          .map(({ id, tier }) => [id, tier]),
      ).toEqual([
        ['d1', 'direct'],
        ['d2', 'morphology'],
        ['d3', 'direct'],
      ]);
    }),
  );

  it.effect('matches only attested inflections and keeps the synonym reason on an inflected target', () =>
    Effect.gen(function* inflection() {
      const walls = builtSnapshot('Držák na stěnu', 'Dřevo');
      expect(yield* lexicalHits(walls, 'stena', { morphology: true, prefix: false })).toEqual([
        { id: 'd1', slots: [{ mechanism: 'morphology', roles: ['title'] }], tier: 'morphology' },
      ]);
      expect(yield* lexicalHits(walls, 'stena', { prefix: false })).toEqual([]);
      // No suffix stemming: an unknown form has no morphology match.
      expect(yield* lexicalHits(walls, 'dreveny', { morphology: true, prefix: false })).toEqual([]);

      const screens = builtSnapshot('Sklad televizorů', 'Televizory Samsung', 'Televizor OLED');
      const rules = [directed('tv', 'televizor')];
      const synonym = ruleEvidence('tv', 'televizor');
      expect(yield* lexicalHits(screens, 'tv', { morphology: true, prefix: false, rules })).toEqual([
        { id: 'd1', slots: [synonym], tier: 'synonym' },
        { id: 'd3', slots: [synonym], tier: 'synonym' },
      ]);
      // Without morphology the rule target matches by equality only.
      expect(yield* lexicalHits(screens, 'tv', { prefix: false, rules })).toEqual([
        { id: 'd3', slots: [synonym], tier: 'synonym' },
      ]);
    }),
  );
});

const hitIds = (hits: readonly { readonly id: string }[]) => hits.map(({ id }) => id);

describe('connector words of a role', () => {
  const connectorProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
    analyzer: { identity: identityInput, kind: 'morphology' },
    exactTitle: true,
    formatVersion: 2,
    language: 'cs',
    metrics: ['price'],
    roles: [
      { connectorWords: true, key: 'title', typo: true, weightClass: 'A' },
      { key: 'brand', typo: true, weightClass: 'B' },
      { key: 'variant-label', typo: false, weightClass: 'C' },
      { key: 'description', typo: false, weightClass: 'D' },
    ],
  });
  const labels = [
    'Mikiny/svetry',
    'Hi-Fi',
    'Papíry A4/A5',
    'Routery 4G/LTE',
    'Pneumatiky 205/55 R16',
    'Viz https://example.com/svetry-a-mikiny',
    'Držák/stěnu',
  ] as const;
  const exact = { prefix: false };

  it.effect('finds every word of a non-URL connector-joined label, digits included', () =>
    Effect.gen(function* connectorWords() {
      const categories = builtSnapshotWithProfile(connectorProfile, ...labels);
      expect(hitIds(yield* lexicalHits(categories, 'svetry', exact))).toEqual(['d1']);
      expect(yield* lexicalHits(categories, 'mikiny svetry', exact)).toEqual([
        {
          id: 'd1',
          slots: [
            { mechanism: 'direct', roles: ['title'] },
            { mechanism: 'direct', roles: ['title'] },
          ],
          tier: 'direct',
        },
      ]);
      expect((yield* lexicalHits(categories, 'mikiny/svetry', exact)).map(({ id, tier }) => [id, tier])).toEqual([
        ['d1', 'exact_title'],
      ]);
      expect(hitIds(yield* lexicalHits(categories, 'fi', exact))).toEqual(['d2']);
      expect(hitIds(yield* lexicalHits(categories, 'a5', exact))).toEqual(['d3']);
      expect(hitIds(yield* lexicalHits(categories, 'lte', exact))).toEqual(['d4']);
      expect(hitIds(yield* lexicalHits(categories, '55', exact))).toEqual(['d5']);
      // A URL stays one token: none of its words is found on its own.
      expect(hitIds(yield* lexicalHits(categories, 'mikiny', exact))).toEqual(['d1']);
      expect(hitIds(yield* lexicalHits(categories, 'example', exact))).toEqual([]);
    }),
  );

  it.effect('gives a letter word its word forms and typo vocabulary, and keeps a query connector token whole', () =>
    Effect.gen(function* connectorExpansion() {
      const categories = builtSnapshotWithProfile(connectorProfile, ...labels);
      expect(yield* lexicalHits(categories, 'stena', { morphology: true, prefix: false })).toEqual([
        { id: 'd7', slots: [{ mechanism: 'morphology', roles: ['title'] }], tier: 'morphology' },
      ]);
      expect(yield* lexicalHits(categories, 'svetyr', { prefix: false, typo: true })).toEqual([
        { id: 'd1', slots: [{ mechanism: 'typo', roles: ['title'] }], tier: 'typo' },
      ]);
      // A query token joined by a connector is one slot and finds only the same joined token.
      expect(hitIds(yield* lexicalHits(categories, 'svetry/mikiny', exact))).toEqual([]);
    }),
  );

  it.effect('finds a joined label longer than the token bound by each of its words', () =>
    Effect.gen(function* longJoinedLabel() {
      const long = [
        'Elektronika/počítače/notebooky/příslušenství/kabely/nabíječky/baterie/tašky/myši/klávesnice',
        'monitory/tiskárny/reproduktory/sluchátka/mikrofony/skenery',
      ].join('/');
      // Every letter is one UTF-16 unit, so the length counts code points.
      expect(long.length).toBeGreaterThan(STRUCTURED_MAX_TOKEN_CODE_POINTS);
      const categories = builtSnapshotWithProfile(connectorProfile, long, 'Kabely do auta');
      expect(hitIds(yield* lexicalHits(categories, 'notebooky', exact))).toEqual(['d1']);
      expect(hitIds(yield* lexicalHits(categories, 'skenery monitory', exact))).toEqual(['d1']);
      expect(hitIds(yield* lexicalHits(categories, 'kabely', exact)).toSorted()).toEqual(['d1', 'd2']);
      // Its words own the joined token's position, so the title role's span covers it.
      expect(categories.documents[0]?.roleSpans).toEqual(
        builtSnapshotWithProfile(connectorProfile, 'Elektronika').documents[0]?.roleSpans,
      );
      // Without the flag the joined token is over the bound and nothing of it is indexed.
      expect(hitIds(yield* lexicalHits(builtSnapshot(long), 'notebooky', exact))).toEqual([]);
    }),
  );

  it.effect('indexes connector tokens whole without the flag', () =>
    Effect.gen(function* withoutFlag() {
      const categories = builtSnapshot(...labels);
      expect(hitIds(yield* lexicalHits(categories, 'svetry', exact))).toEqual([]);
      expect(hitIds(yield* lexicalHits(categories, 'lte', exact))).toEqual([]);
      expect(hitIds(yield* lexicalHits(categories, 'mikiny/svetry', exact))).toEqual(['d1']);
    }),
  );

  it('leaves a label without connector tokens exactly as the flagless build indexes it', () => {
    const titles = ['Barové židle', 'Držák na stěnu'];
    const flagged = builtSnapshotWithProfile(connectorProfile, ...titles).documents;
    const plain = builtSnapshot(...titles).documents;
    expect(flagged.map(({ full, roleSpans, short, typoTerms }) => ({ full, roleSpans, short, typoTerms }))).toEqual(
      plain.map(({ full, roleSpans, short, typoTerms }) => ({ full, roleSpans, short, typoTerms })),
    );
    // The flag has one spelling, so a flagless profile keeps its fingerprint.
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(CoreSearchStructuredProfileSchema)({
          ...morphologyProfile,
          roles: [{ connectorWords: false, key: 'title', typo: true, weightClass: 'A' }],
        }),
      ),
    ).toBe(true);
  });
});

const tiers = (hits: readonly { readonly id: string; readonly tier?: string | undefined }[]) =>
  hits.map(({ id, tier }) => [id, tier]);

describe('leading title', () => {
  const leadingProfile = { ...morphologyProfile, leadingTitle: true as const };
  const chairs = ['Barové židle', 'Dětské židle', 'Židle kancelářské', 'Židle', 'Židle barové'] as const;

  it.effect('ranks a title that begins with the query first inside its tier, then by title', () =>
    Effect.gen(function* leadingOrder() {
      const leading = builtSnapshotWithProfile(leadingProfile, ...chairs);
      // The exact title keeps its tier above every leading title.
      expect(tiers(yield* lexicalHits(leading, 'židle', { prefix: false }))).toEqual([
        ['d4', 'exact_title'],
        ['d5', 'direct'],
        ['d3', 'direct'],
        ['d1', 'direct'],
        ['d2', 'direct'],
      ]);
      // Without the option, direct hits tie on the field score and order by title.
      expect(tiers(yield* lexicalHits(builtSnapshot(...chairs), 'židle', { prefix: false }))).toEqual([
        ['d4', 'exact_title'],
        ['d1', 'direct'],
        ['d2', 'direct'],
        ['d5', 'direct'],
        ['d3', 'direct'],
      ]);
      // The last query word leads by word prefix only while word prefix is on.
      const inflected = builtSnapshotWithProfile(leadingProfile, 'Barové židle', 'Židlemi židle');
      expect(hitIds(yield* lexicalHits(inflected, 'židle', { prefix: false }))).toEqual(['d1', 'd2']);
      expect(hitIds(yield* lexicalHits(inflected, 'židle'))).toEqual(['d2', 'd1']);
      const office = builtSnapshotWithProfile(leadingProfile, 'Kancelářské židle', 'Židle kancelářské');
      expect(hitIds(yield* lexicalHits(office, 'zidle kanc'))).toEqual(['d2', 'd1']);
      expect(hitIds(yield* lexicalHits(builtSnapshot('Kancelářské židle', 'Židle kancelářské'), 'zidle kanc'))).toEqual(
        ['d1', 'd2'],
      );
    }),
  );

  it.effect('matches a one-letter last query word exactly, never by prefix, at every word it starts', () =>
    Effect.gen(function* oneLetterWord() {
      const office = builtSnapshotWithProfile(leadingProfile, 'Kancelářské židle', 'Kancelářské ž');
      // Word prefix needs two code points, as for Products (design §7.5): the first keystroke of a word adds no
      // prefix hit, while a one-letter title word still matches exactly.
      expect(hitIds(yield* lexicalHits(office, 'kancelářské ž'))).toEqual(['d2']);
      expect(hitIds(yield* lexicalHits(office, 'kancelářské ži'))).toEqual(['d1']);
    }),
  );

  it.effect('counts a connector-joined title token as its words when a role indexes connector words', () =>
    Effect.gen(function* leadingConnector() {
      const roles = morphologyProfile.roles.map((role) =>
        role.key === 'title' ? { ...role, connectorWords: true as const } : role,
      );
      const [first, ...rest] = roles;
      const connectorLeading = {
        ...leadingProfile,
        roles: first === undefined ? morphologyProfile.roles : ([first, ...rest] as const),
      };
      const labels = ['Dětské svetry', 'Mikiny/svetry dětské', 'Svetry'];
      expect(
        tiers(yield* lexicalHits(builtSnapshotWithProfile(connectorLeading, ...labels), 'svetry', { prefix: false })),
      ).toEqual([
        ['d3', 'exact_title'],
        ['d1', 'direct'],
        ['d2', 'direct'],
      ]);
      expect(
        hitIds(yield* lexicalHits(builtSnapshotWithProfile(connectorLeading, ...labels), 'mikiny', { prefix: false })),
      ).toEqual(['d2']);
      const leadingWords = yield* lexicalHits(
        builtSnapshotWithProfile(connectorLeading, 'Svetry a mikiny', 'Mikiny/svetry'),
        'mikiny',
        { prefix: false },
      );
      expect(hitIds(leadingWords)).toEqual(['d2', 'd1']);
    }),
  );
});
