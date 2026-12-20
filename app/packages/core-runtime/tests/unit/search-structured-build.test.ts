import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import { CoreSearchProjectionDocumentSchema } from '../../src/search/projection.ts';
import type { CoreSearchStructuredBinding } from '../../src/search/projection.ts';
import {
  buildStructuredIndexDocument,
  structuredDocumentValueKeys,
  structuredEqualityProbe,
  structuredFacetMarkerLexeme,
  structuredMemberProbe,
  structuredPrefixProbes,
  structuredTitleKey,
} from '../../src/search/structured/build.ts';
import {
  CoreSearchStructuredDocumentSchema,
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredProfile,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import { structuredFacetUnitKey, structuredValueKey } from '../../src/search/structured/model.ts';
import { structuredVectorFits } from '../../src/search/structured/sql/write.ts';
import type {
  LexemeVector,
  MorphologyLexicon,
  StructuredIndexDocument,
  TsQueryLexemeNode,
  TsQueryNode,
} from '../../src/search/structured/model.ts';
import { evaluateTsQuery, renderTsVector } from '../../src/search/structured/tsquery.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const profileInput: CoreSearchStructuredProfileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price', 'rating'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'brand', typo: true, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
    { key: 'description', typo: false, weightClass: 'D' },
  ],
};
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(profileInput);
const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const identity = Schema.decodeSync(MorphologyIdentitySchema)(identityInput);
const morphologyProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  ...profileInput,
  analyzer: { identity: identityInput, kind: 'morphology' },
});

/** Attested folded forms. Lexeme 10 = dětský, 11 = stůl, 12 = stěna, 40 = a homonym of "stolu". */
const forms: ReadonlyMap<string, readonly number[]> = new Map([
  ['detskeho', [10]],
  ['detsky', [10]],
  ['stena', [12]],
  ['stenu', [12]],
  ['stolu', [11, 40]],
  ['stul', [11]],
  ['tr', [99]],
]);
const lexicon: MorphologyLexicon = { identity, lookup: (folded) => forms.get(folded) ?? [] };

const emptyStructured: CoreSearchStructuredDocumentInput = {
  codes: [],
  facets: [],
  fields: [],
  members: [],
  metrics: [],
};
interface BuildOptions {
  /** Overrides of the projection document around its structured content. */
  readonly document?: Partial<typeof CoreSearchProjectionDocumentSchema.Encoded>;
  /** Allocated key ids; by default every term value of the document gets one, from 1 in key order. */
  readonly keyIds?: ReadonlyMap<string, number>;
  readonly lexicon?: MorphologyLexicon;
  readonly profile?: CoreSearchStructuredProfile;
  readonly title?: string;
}
const document = (structured: CoreSearchStructuredDocumentInput | null, options: BuildOptions) =>
  Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: 'test.catalog', resourceId: 'product-1', resourceType: 'test.catalog.product', tenantId },
    searchableText: [],
    sourceRevision: 'rev-7',
    title: options.title ?? 'Triko Basic',
    ...(structured === null ? undefined : { structured }),
    ...options.document,
  });
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId,
});
const bindingOf = (bound: CoreSearchStructuredProfile): CoreSearchStructuredBinding => ({
  fingerprint: coreSearchStructuredProfileFingerprint(bound),
  lexicalScope,
  profile: bound,
  slicePin: coreSearchStableJson(lexicalScope),
});
const attempt = (structured: CoreSearchStructuredDocumentInput | null, options: BuildOptions = {}) => {
  const decoded = document(structured, options);
  const valueKeys = decoded.structured === undefined ? [] : structuredDocumentValueKeys(decoded.structured);
  return buildStructuredIndexDocument({
    binding: bindingOf(options.profile ?? profile),
    document: decoded,
    keyIds: options.keyIds ?? new Map(valueKeys.map((valueKey, index) => [valueKey, index + 1])),
    lexicon: options.lexicon,
  });
};
const built = (structured: CoreSearchStructuredDocumentInput, options: BuildOptions = {}): StructuredIndexDocument =>
  Result.getOrThrow(attempt(structured, options));
const failureCode = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : undefined;

/** Positions of one lexeme as `<position><weight>`; `[]` = positionless; `undefined` = absent. */
const at = (vector: LexemeVector | null, lexeme: string) =>
  vector?.get(lexeme)?.map(({ position, weight }) => `${position}${weight}`);
const keys = (vector: LexemeVector | null) => [...(vector?.keys() ?? [])];

const redMember: CoreSearchStructuredDocumentInput['members'][number] = {
  facets: [
    { facet: 'color', values: [{ kind: 'term', value: 'red' }] },
    { facet: 'length', values: [{ kind: 'number', unit: 'cm', value: '68.5' }] },
    { facet: 'weight', values: [{ kind: 'number', unit: 'g', value: '300' }] },
  ],
  fields: [{ role: 'variant-label', text: 'červené M' }],
  key: 'variant-red-m',
  metrics: [
    { key: 'price', value: { kind: 'known', value: '299.00' } },
    { key: 'rating', value: { kind: 'known', value: '4.50' } },
  ],
};
const blueMember: CoreSearchStructuredDocumentInput['members'][number] = {
  facets: [{ facet: 'color', values: [{ kind: 'term', value: 'blue' }] }],
  fields: [{ role: 'variant-label', text: 'modré XL' }],
  key: 'variant-blue-xl',
  metrics: [{ key: 'price', value: { kind: 'unknown' } }],
};
const limitedMember: CoreSearchStructuredDocumentInput['members'][number] = {
  facets: [],
  fields: [{ role: 'title', text: 'Červené limitované' }],
  key: 'variant-limited',
  metrics: [],
};
/** "Triko" with three variants; brand, category, weight and the price of 500 are product-level. */
const shirt: CoreSearchStructuredDocumentInput = {
  codes: [
    { kind: 'sku', member: 'variant-red-m', state: 'current', target: 'variant-red-m', value: 'tr-001-r' },
    { kind: 'sku', state: 'historical', target: 'product', value: 'old-0042' },
    { kind: 'sku', state: 'current', target: 'product', value: 'ČR-Ab12' },
    { kind: 'gtin', member: 'variant-blue-xl', state: 'current', target: 'variant-blue-xl', value: '8590000000017' },
  ],
  facets: [
    { facet: 'brand', values: [{ kind: 'term', value: 'acme' }] },
    {
      facet: 'category',
      values: [
        { kind: 'term', value: 'obleceni' },
        { kind: 'term', value: 'obleceni/trika' },
      ],
    },
    { facet: 'weight', values: [{ kind: 'number', unit: 'g', value: '250.0' }] },
  ],
  fields: [
    { role: 'title', text: 'Triko Basic' },
    { role: 'brand', text: 'Acme' },
  ],
  members: [redMember, blueMember, limitedMember],
  metrics: [{ key: 'price', value: { kind: 'known', value: '500.00' } }],
};
const acme = structuredValueKey('brand', 'acme');
const clothing = structuredValueKey('category', 'obleceni');
const shirts = structuredValueKey('category', 'obleceni/trika');
const red = structuredValueKey('color', 'red');
const blue = structuredValueKey('color', 'blue');
const weightInGrams = structuredFacetUnitKey('weight', 'g');

it('document text is laid out in profile role order with a gap between values and a weight on every position', () => {
  const index = built(
    {
      ...emptyStructured,
      fields: [
        { role: 'description', text: 'Stůl do dětského pokoje' },
        { role: 'brand', text: 'Acme' },
        { role: 'title', text: 'Dětský stůl Basic' },
        { role: 'title', text: 'Stolu' },
      ],
    },
    { lexicon, profile: morphologyProfile },
  );
  // title 1-3 and 5, brand 7, description 9-12: every value starts two after the previous one.
  expect(at(index.full, 't:detsky')).toEqual(['1A']);
  expect(at(index.full, 't:stul')).toEqual(['2A', '9D']);
  expect(at(index.full, 't:basic')).toEqual(['3A']);
  expect(at(index.full, 't:stolu')).toEqual(['5A']);
  expect(at(index.full, 't:acme')).toEqual(['7B']);
  expect(at(index.full, 't:pokoje')).toEqual(['12D']);
  expect(index.roleSpans).toEqual([
    { from: 1, role: 'title', to: 5 },
    { from: 7, role: 'brand', to: 7 },
    { from: 9, role: 'description', to: 12 },
  ]);
  // Morphology lexemes sit at the position and weight of their surface token; homonyms stay apart.
  expect(at(index.full, 'm:a')).toEqual(['1A', '11D']);
  expect(at(index.full, 'm:b')).toEqual(['2A', '5A', '9D']);
  expect(at(index.full, 'm:14')).toEqual(['5A']);
  expect(keys(index.full)).toEqual([
    'm:14',
    'm:a',
    'm:b',
    't:acme',
    't:basic',
    't:detskeho',
    't:detsky',
    't:do',
    't:pokoje',
    't:stolu',
    't:stul',
  ]);
  // The short vector keeps classes A to C only, at the same positions.
  expect(at(index.short, 't:stul')).toEqual(['2A']);
  expect(at(index.short, 'm:a')).toEqual(['1A']);
  expect(at(index.short, 't:acme')).toEqual(['7B']);
  expect(at(index.short, 't:pokoje')).toBeUndefined();
  expect(index.hasMemberText).toBe(false);
});

it('an unknown form and a connector-bearing code receive no morphology lexeme', () => {
  // The dictionary would attest the code (sentinel lexeme 77); the builder must never ask for it.
  const asked: string[] = [];
  const recording: MorphologyLexicon = {
    identity,
    lookup: (folded) => {
      asked.push(folded);
      return folded === 'tr-001' ? [77] : (forms.get(folded) ?? []);
    },
  };
  const index = built(
    { ...emptyStructured, fields: [{ role: 'title', text: 'Dřevěný TR-001 tr' }] },
    { lexicon: recording, profile: morphologyProfile },
  );
  expect(asked).toEqual(['dreveny', 'tr']);
  expect(keys(index.full)).toEqual(['m:2r', 't:dreveny', 't:tr', 'x:tr-001']);
  expect(at(index.full, 'm:2r')).toEqual(['3A']);
  expect(at(index.full, 'm:25')).toBeUndefined();
});

const lexemeQuery = (text: string, prefix: boolean): TsQueryLexemeNode => ({ kind: 'lexeme', prefix, text });
const wordToken = (normalized: string) => ({ expandable: true, normalized });
const codeToken = (normalized: string) => ({ expandable: false, normalized });
const weighted = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text, weights: 'ABC' });
const noVector: LexemeVector = new Map();

it('a code or a number in a field matches its equality probe and every prefix that starts it', () => {
  const index = built({
    ...emptyStructured,
    fields: [{ role: 'title', text: 'Kabel TR-001 USB-C 120 W' }],
    members: [{ facets: [], fields: [{ role: 'variant-label', text: 'TR-002' }], key: 'code-only', metrics: [] }],
  });
  const word = built({
    ...emptyStructured,
    fields: [{ role: 'title', text: 'Triko' }],
    members: [{ facets: [], fields: [{ role: 'variant-label', text: 'Trikot' }], key: 'word', metrics: [] }],
  });
  const memberVector = index.members[0].lexemes ?? noVector;
  const documentVectors = [index.full, index.short];
  // The probes a compiler emits for the query tokens: equality in both surface namespaces.
  expect(structuredEqualityProbe('tr-001')).toEqual({
    items: [lexemeQuery('t:tr-001', false), lexemeQuery('x:tr-001', false)],
    kind: 'or',
  });
  expect(structuredPrefixProbes(wordToken('tr'))).toEqual([lexemeQuery('t:tr', true), lexemeQuery('x:tr', true)]);
  expect(structuredPrefixProbes(codeToken('tr-00'))).toEqual([lexemeQuery('x:tr-00', true)]);
  expect(structuredMemberProbe(structuredEqualityProbe('tr-002'))).toEqual({
    items: [lexemeQuery('u:tr-002', false), lexemeQuery('y:tr-002', false)],
    kind: 'or',
  });
  // "tr-001", "usb-c" and "120" each match by equality; a word matches by the same probe.
  expect(
    ['tr-001', 'usb-c', '120', 'kabel', 'w'].map((token) =>
      documentVectors.map((vector) => evaluateTsQuery(structuredEqualityProbe(token), vector)),
    ),
  ).toEqual([
    [true, true],
    [true, true],
    [true, true],
    [true, true],
    [true, true],
  ]);
  expect(evaluateTsQuery(structuredEqualityProbe('tr-002'), memberVector)).toBe(true);
  expect(
    documentVectors.map((vector) => evaluateTsQuery(structuredMemberProbe(structuredEqualityProbe('tr-002')), vector)),
  ).toEqual([true, true]);
  // Equality is equality: a part of the code is not the code.
  expect(evaluateTsQuery(structuredEqualityProbe('tr'), index.full)).toBe(false);
  expect(evaluateTsQuery(structuredEqualityProbe('001'), index.full)).toBe(false);
  // The word prefix "tr" reaches the code it starts, in every vector and as a member; "us" (`USB-C`), "kab" likewise.
  const prefix: TsQueryNode = { items: structuredPrefixProbes(wordToken('tr')), kind: 'or' };
  const memberPrefix = structuredMemberProbe(prefix);
  expect(memberPrefix).toEqual({ items: [lexemeQuery('u:tr', true), lexemeQuery('y:tr', true)], kind: 'or' });
  expect([...documentVectors, memberVector].map((vector) => evaluateTsQuery(prefix, vector))).toEqual([
    true,
    true,
    true,
  ]);
  expect(documentVectors.map((vector) => evaluateTsQuery(memberPrefix, vector))).toEqual([true, true]);
  const wordPrefix = (token: string): TsQueryNode => ({ items: structuredPrefixProbes(wordToken(token)), kind: 'or' });
  expect(evaluateTsQuery(wordPrefix('us'), index.full)).toBe(true);
  expect(evaluateTsQuery(wordPrefix('kab'), index.full)).toBe(true);
  // A code-like prefix reaches the codes and numbers it starts, in the document and as a member: "tr-00", "12".
  const codePrefix = (token: string): TsQueryNode => ({ items: structuredPrefixProbes(codeToken(token)), kind: 'or' });
  expect(
    ['tr-00', '12'].map((token) => documentVectors.map((vector) => evaluateTsQuery(codePrefix(token), vector))),
  ).toEqual([
    [true, true],
    [true, true],
  ]);
  expect(evaluateTsQuery(structuredMemberProbe(codePrefix('tr-00')), index.full)).toBe(true);
  expect(evaluateTsQuery(codePrefix('tr-01'), index.full)).toBe(false);
  expect([word.full, word.short].map((vector) => evaluateTsQuery(prefix, vector))).toEqual([true, true]);
  expect(evaluateTsQuery(prefix, word.members[0].lexemes ?? noVector)).toBe(true);
  expect([word.full, word.short].map((vector) => evaluateTsQuery(memberPrefix, vector))).toEqual([true, true]);
  // Stored form: positional in the document and member vectors, member-level in the document vectors.
  expect(at(index.full, 'x:tr-001')).toEqual(['2A']);
  expect(at(index.short, 'x:120')).toEqual(['4A']);
  expect(at(index.full, 't:tr-001')).toBeUndefined();
  expect(at(memberVector, 'x:tr-002')).toEqual(['1C']);
  expect(at(index.short, 'y:tr-002')).toEqual(['1C']);
  expect(at(index.full, 'y:tr-002')).toEqual([]);
  // A code is never typo vocabulary.
  expect(index.typoTerms).toEqual(['kabel']);
});

it('the member form of a phrase probe is the conjunction of its member-level tokens', () => {
  const phrase: TsQueryNode = {
    items: [structuredEqualityProbe('cervene'), weighted('t:m')],
    kind: 'phrase',
  };
  expect(structuredMemberProbe(phrase)).toEqual({
    items: [{ items: [lexemeQuery('u:cervene', false), lexemeQuery('y:cervene', false)], kind: 'or' }, weighted('u:m')],
    kind: 'and',
  });
  expect(structuredMemberProbe({ kind: 'true' })).toEqual({ kind: 'true' });
  expect(
    structuredMemberProbe({
      excluded: [lexemeQuery('t:stena', false), lexemeQuery('x:stena', false)],
      item: lexemeQuery('m:c', false),
      kind: 'except',
    }),
  ).toEqual(lexemeQuery('n:c', false));
  // The red M member holds the phrase; the document vectors hold its member form, not the phrase.
  const index = built(shirt);
  expect(evaluateTsQuery(phrase, index.members[0].lexemes ?? noVector)).toBe(true);
  expect([index.full, index.short].map((vector) => evaluateTsQuery(phrase, vector))).toEqual([false, false]);
  expect([index.full, index.short].map((vector) => evaluateTsQuery(structuredMemberProbe(phrase), vector))).toEqual([
    true,
    true,
  ]);
});

it('a morphology profile needs the lexicon of its identity; a plain profile ignores a lexicon', () => {
  const structured = { ...emptyStructured, fields: [{ role: 'title', text: 'Dětský stůl' }] };
  expect(failureCode(attempt(structured, { profile: morphologyProfile }))).toBe('core_search_projection_invalid');
  const other: MorphologyLexicon = {
    ...lexicon,
    identity: { ...identity, dictionaryVersion: identity.analyzerVersion },
  };
  expect(failureCode(attempt(structured, { lexicon: other, profile: morphologyProfile }))).toBe(
    'core_search_projection_invalid',
  );
  expect(keys(built(structured, { lexicon }).full)).toEqual(['t:detsky', 't:stul']);
});

it('member text stays in member vectors and reaches the document vectors only in member-level form', () => {
  const index = built(shirt);
  const [redPath, bluePath, limitedPath] = index.members;
  expect(index.members.map(({ key, ordinal }) => [key, ordinal])).toEqual([
    ['variant-red-m', 0],
    ['variant-blue-xl', 1],
    ['variant-limited', 2],
  ]);
  // Each member has its own position axis starting at 1.
  expect(at(redPath.lexemes, 't:cervene')).toEqual(['1C']);
  expect(at(redPath.lexemes, 't:m')).toEqual(['2C']);
  expect(keys(bluePath?.lexemes ?? null)).toEqual(['t:modre', 't:xl']);
  expect(at(limitedPath?.lexemes ?? null, 't:limitovane')).toEqual(['2A']);
  expect(redPath.roleSpans).toEqual([{ from: 1, role: 'variant-label', to: 2 }]);
  expect(index.hasMemberText).toBe(true);
  // Document text is not in a member vector, and member text is not a document surface lexeme.
  expect(at(redPath.lexemes, 't:triko')).toBeUndefined();
  expect(at(index.full, 't:cervene')).toBeUndefined();
  expect(at(index.short, 't:cervene')).toBeUndefined();
  // Short: one position per distinct member lexeme, with the best class it has in any member.
  expect(at(index.short, 'u:cervene')).toEqual(['1A']);
  expect(at(index.short, 'u:xl')).toEqual(['1C']);
  expect(at(index.short, 't:triko')).toEqual(['1A']);
  // Full: member lexemes are positionless; document text is positional.
  expect(at(index.full, 'u:cervene')).toEqual([]);
  expect(at(index.full, 'u:modre')).toEqual([]);
  expect(at(index.full, 't:acme')).toEqual(['4B']);
});

it('a member lexeme whose best class is D stays out of the short vector', () => {
  const index = built({
    ...emptyStructured,
    members: [
      { facets: [], fields: [{ role: 'description', text: 'bavlna pruhy' }], key: 'first', metrics: [] },
      { facets: [], fields: [{ role: 'variant-label', text: 'pruhy' }], key: 'second', metrics: [] },
    ],
  });
  expect(at(index.members[0].lexemes, 't:bavlna')).toEqual(['1D']);
  expect(at(index.full, 'u:bavlna')).toEqual([]);
  expect(at(index.short, 'u:bavlna')).toBeUndefined();
  // Class C in another member lifts the lexeme into the short vector.
  expect(at(index.short, 'u:pruhy')).toEqual(['1C']);
  expect(keys(index.short)).toEqual(['u:pruhy']);
});

const shirtKeyIds = new Map([
  [acme, 1],
  [clothing, 2],
  [shirts, 36],
  [red, 37],
  [blue, 1295],
]);

/** Prefilter of the query "triko" with a term filter on the value of the key id. */
const markerPrefilter = (keyId: number): TsQueryNode => ({
  items: [structuredEqualityProbe('triko'), lexemeQuery(structuredFacetMarkerLexeme(keyId), false)],
  kind: 'and',
});

it('the full vector carries the facet marker of every term value, made from the allocated key ids', () => {
  // Product values and the own values of every member, each once: what the scope allocates ids for.
  const valueKeys = structuredDocumentValueKeys(Schema.decodeSync(CoreSearchStructuredDocumentSchema)(shirt));
  expect(valueKeys).toEqual([acme, clothing, shirts, blue, red]);
  const index = built(shirt, { keyIds: shirtKeyIds });
  expect(keys(index.full).filter((lexeme) => lexeme.startsWith('f:'))).toEqual(['f:1', 'f:10', 'f:11', 'f:2', 'f:zz']);
  expect(at(index.full, structuredFacetMarkerLexeme(37))).toEqual([]);
  expect(at(index.full, 't:acme')).toEqual(['4B']);
  // Markers are in the full vector only, and no vector holds dictionary key text.
  const others = [index.short, ...index.members.map(({ lexemes }) => lexemes)];
  expect(others.flatMap(keys).filter((lexeme) => lexeme.startsWith('f:'))).toEqual([]);
  expect([index.full, ...others].flatMap(keys).filter((lexeme) => lexeme.includes('\u0000'))).toEqual([]);
  const rendered = renderTsVector(index.full, '7|');
  expect(rendered).toContain("'7|f:11'");
  expect(rendered).toContain("'7|t:acme':4B");
  expect(rendered.includes('\u0000')).toBe(false);
  // The prefilter of "triko" filtered to red or to brand acme accepts the published vector as it is.
  expect([37, 1, 38].map((keyId) => evaluateTsQuery(markerPrefilter(keyId), index.full))).toEqual([true, true, false]);
});

it('a document is not built without the allocated id of every term value', () => {
  const missing = new Map([...shirtKeyIds].filter(([valueKey]) => valueKey !== blue));
  expect(failureCode(attempt(shirt, { keyIds: missing }))).toBe('core_search_projection_invalid');
  expect(failureCode(attempt(shirt, { keyIds: new Map([...shirtKeyIds, [red, -1]]) }))).toBe(
    'core_search_projection_invalid',
  );
  expect(failureCode(attempt(shirt, { keyIds: new Map([...shirtKeyIds, [red, 1.5]]) }))).toBe(
    'core_search_projection_invalid',
  );
  // An id nothing in the document uses is ignored.
  expect(Result.isSuccess(attempt(emptyStructured, { keyIds: shirtKeyIds }))).toBe(true);
});

it('member morphology becomes a member-level lexeme in the document vectors', () => {
  const index = built(
    {
      ...emptyStructured,
      fields: [{ role: 'title', text: 'Polepy' }],
      members: [{ facets: [], fields: [{ role: 'variant-label', text: 'na stěnu' }], key: 'wall', metrics: [] }],
    },
    { lexicon, profile: morphologyProfile },
  );
  expect(at(index.members[0].lexemes, 'm:c')).toEqual(['2C']);
  expect(at(index.short, 'n:c')).toEqual(['1C']);
  expect(at(index.full, 'n:c')).toEqual([]);
  expect(at(index.full, 'm:c')).toBeUndefined();
});

it('members inherit product term values, numbers and unstated metrics', () => {
  const index = built(shirt);
  const [redPath, bluePath, limitedPath] = index.members;
  expect(index.productValueKeys).toEqual([acme, clothing, shirts]);
  expect(redPath.valueKeys).toEqual([acme, clothing, shirts, red]);
  expect(redPath.ownValueKeys).toEqual([red]);
  expect(bluePath?.valueKeys).toEqual([acme, clothing, shirts, blue]);
  expect(limitedPath?.valueKeys).toEqual([acme, clothing, shirts]);
  expect(limitedPath?.ownValueKeys).toEqual([]);
  // Numbers are canonical decimals; own and inherited values of one facet and unit are a union.
  expect(redPath.numbers).toEqual([
    { facetUnit: structuredFacetUnitKey('length', 'cm'), value: '68.5' },
    { facetUnit: weightInGrams, value: '250' },
    { facetUnit: weightInGrams, value: '300' },
  ]);
  expect(bluePath?.numbers).toEqual([{ facetUnit: weightInGrams, value: '250' }]);
  // Metrics are positional by the profile: price, rating. An own unknown is not replaced.
  expect(index.productMetrics).toEqual(['500', null]);
  expect(redPath.metrics).toEqual(['299', '4.5']);
  expect(bluePath?.metrics).toEqual([null, null]);
  expect(limitedPath?.metrics).toEqual(['500', null]);
});

it('a document without members is one virtual member with the product values', () => {
  const index = built({ ...shirt, codes: [], members: [] });
  expect(index.members).toEqual([
    {
      key: null,
      lexemes: null,
      metrics: ['500', null],
      numbers: [{ facetUnit: weightInGrams, value: '250' }],
      ordinal: 0,
      ownValueKeys: [],
      roleSpans: [],
      valueKeys: [acme, clothing, shirts],
    },
  ]);
  expect(index.hasMemberText).toBe(false);
  expect(keys(index.short)).toEqual(['t:acme', 't:basic', 't:triko']);
});

it('codes keep their consumer-normalized value and bind to the member ordinal', () => {
  expect(built(shirt).codes).toEqual([
    { kind: 'gtin', ordinal: 1, state: 'current', target: 'variant-blue-xl', value: '8590000000017' },
    { kind: 'sku', ordinal: null, state: 'historical', target: 'product', value: 'old-0042' },
    { kind: 'sku', ordinal: 0, state: 'current', target: 'variant-red-m', value: 'tr-001-r' },
    { kind: 'sku', ordinal: null, state: 'current', target: 'product', value: 'ČR-Ab12' },
  ]);
});

const lexemes = (index: StructuredIndexDocument) =>
  [index.full, index.short, ...index.members.map((member) => member.lexemes)].flatMap(keys);

it('a code is never text: its value reaches a vector only through a field that states it', () => {
  const codeOnly: CoreSearchStructuredDocumentInput = {
    ...emptyStructured,
    codes: [
      { kind: 'sku', member: 'variant-code', state: 'current', target: 'variant-code', value: 'tr-001-r' },
      { kind: 'sku', state: 'historical', target: 'product', value: 'zx-9' },
    ],
    fields: [{ role: 'title', text: 'Triko' }],
    members: [{ facets: [], fields: [{ role: 'variant-label', text: 'modré' }], key: 'variant-code', metrics: [] }],
  };
  const index = built(codeOnly);
  expect(index.codes.map(({ value }) => value)).toEqual(['tr-001-r', 'zx-9']);
  expect(lexemes(index).filter((lexeme) => lexeme.includes('tr-001') || lexeme.includes('zx-9'))).toEqual([]);
  // Positive control: the same text in a field is indexed, as an exact-only lexeme.
  const stated = built({ ...codeOnly, fields: [{ role: 'title', text: 'Triko TR-001-R' }] });
  expect(at(stated.full, 'x:tr-001-r')).toEqual(['2A']);
  expect(at(stated.short, 'x:tr-001-r')).toEqual(['2A']);
});

it('typo terms are the letter-only tokens of five to 32 code points in typo roles', () => {
  // Document: triko, basic (title) and acme (brand, four letters). The red and blue labels are in a
  // role without typo; the limited member uses the title role.
  expect(built(shirt).typoTerms).toEqual(['basic', 'cervene', 'limitovane', 'triko']);
  const index = built({
    ...emptyStructured,
    fields: [
      { role: 'title', text: `Stůl stoly tr-00001 ${'a'.repeat(32)} ${'b'.repeat(33)} stoly` },
      { role: 'description', text: 'popisek' },
    ],
  });
  expect(index.typoTerms).toEqual(['a'.repeat(32), 'stoly']);
});

it('the position axis is consumed in profile role order and never cut: every position of every lexeme is kept', () => {
  const index = built({
    ...emptyStructured,
    fields: [
      { role: 'description', text: 'a '.repeat(8000) },
      { role: 'description', text: `${'b '.repeat(3996)}k z` },
      { role: 'title', text: 'Triko' },
    ],
  });
  // The profile lists the title role first, so it is first on the axis whatever the field order.
  expect(at(index.full, 't:triko')).toEqual(['1A']);
  const a = index.full.get('t:a') ?? [];
  expect(a.length).toBe(8000);
  expect([a[0]?.position, a[7999]?.position]).toEqual([3, 8002]);
  const b = index.full.get('t:b') ?? [];
  expect([b.length, b[0]?.position]).toEqual([3996, 8004]);
  // The logical document has no position budget: storage segments the axis instead.
  expect(at(index.full, 't:k')).toEqual(['12000D']);
  expect(at(index.full, 't:z')).toEqual(['12001D']);
  expect(index.roleSpans).toEqual([
    { from: 1, role: 'title', to: 1 },
    { from: 3, role: 'description', to: 12_001 },
  ]);
  expect(structuredVectorFits(index.full)).toBe(false);
});

it('a short role listed before a long role of a better weight class keeps its positions, and so does every later role', () => {
  const materialBeforeBrand = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
    ...profileInput,
    roles: [
      { key: 'title', typo: true, weightClass: 'A' },
      { key: 'material', typo: false, weightClass: 'D' },
      { key: 'brand', typo: true, weightClass: 'B' },
      { key: 'description', typo: false, weightClass: 'C' },
    ],
  });
  const index = built(
    {
      ...emptyStructured,
      fields: [
        { role: 'description', text: 'popisek' },
        { role: 'brand', text: 'z '.repeat(7000) },
        { role: 'brand', text: `${'z '.repeat(4994)}posledni mimo` },
        { role: 'material', text: 'bavlna' },
        { role: 'title', text: 'Triko' },
      ],
    },
    { profile: materialBeforeBrand },
  );
  // Title 1, material 3, brand 5 to 7,004 and 7,006 to 12,001: weight classes do not reorder the axis.
  expect(at(index.full, 't:triko')).toEqual(['1A']);
  expect(at(index.full, 't:bavlna')).toEqual(['3D']);
  expect(evaluateTsQuery(structuredEqualityProbe('bavlna'), index.full)).toBe(true);
  expect(at(index.short, 't:bavlna')).toBeUndefined();
  expect(index.full.get('t:z')?.[0]).toEqual({ position: 5, weight: 'B' });
  // Nothing is cut: the long brand keeps every position and the role after it keeps its own.
  expect(at(index.full, 't:posledni')).toEqual(['12000B']);
  expect(at(index.full, 't:mimo')).toEqual(['12001B']);
  expect(at(index.full, 't:popisek')).toEqual(['12003C']);
  expect(index.roleSpans).toEqual([
    { from: 1, role: 'title', to: 1 },
    { from: 3, role: 'material', to: 3 },
    { from: 5, role: 'brand', to: 12_001 },
    { from: 12_003, role: 'description', to: 12_003 },
  ]);
  expect(index.typoTerms).toEqual(['posledni', 'triko']);
});

/** Distinct letter-only words of 127 CJK code points (three UTF-8 bytes each). */
const cjkDigits = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const cjkWord = (index: number): string =>
  `${'語'.repeat(123)}${String(index)
    .padStart(4, '0')
    .replaceAll(/\d/gu, (digit) => cjkDigits[Number(digit)] ?? '')}`;
const WORDS_PER_FIELD = 125;
const cjkFields = (words: number): CoreSearchStructuredDocumentInput['fields'] => {
  const all = Array.from({ length: words }, (_, index) => cjkWord(index));
  return Array.from({ length: Math.ceil(words / WORDS_PER_FIELD) }, (_, field) => ({
    role: 'description',
    text: all.slice(field * WORDS_PER_FIELD, (field + 1) * WORDS_PER_FIELD).join(' '),
  }));
};
type FacetValueInput = CoreSearchStructuredDocumentInput['facets'][number]['values'][number];
const brandValue = (index: number): FacetValueInput => ({ kind: 'term', value: `b${index}` });
const brandValues = (count: number): CoreSearchStructuredDocumentInput['facets'] => [
  {
    facet: 'brand',
    values: [brandValue(0), ...Array.from({ length: count - 1 }, (_, index) => brandValue(index + 1))],
  },
];

it('no document is refused for the size of its vectors; whether one vector holds it does not depend on ids', () => {
  const hasScopeId: 'scopeId' extends keyof Parameters<typeof buildStructuredIndexDocument>[0] ? true : false = false;
  expect(hasScopeId).toBe(false);
  // Each word needs 2 + 127 * 3 lexeme bytes, a 14-byte prefix and five position bytes: 2,608
  // words fit one PostgreSQL vector and 2,609 do not. Both are built whole; storage segments the second.
  const fits = built({ ...emptyStructured, fields: cjkFields(2608) });
  expect(fits.full.size).toBe(2608);
  expect(structuredVectorFits(fits.full)).toBe(true);
  const over = built({ ...emptyStructured, facets: brandValues(8), fields: cjkFields(2609) });
  expect(over.full.size).toBe(2617);
  expect(structuredVectorFits(over.full)).toBe(false);
});

/** Distinct 100-letter words; nine of them make one member label. */
const longWord = (index: number): string =>
  `${'q'.repeat(96)}${String(index)
    .padStart(4, '0')
    .replaceAll(/\d/gu, (digit) => 'abcdefghij'.charAt(Number(digit)))}`;
const WORDS_PER_LABEL = 9;
const labels = (first: number, count: number): CoreSearchStructuredDocumentInput['members'][number]['fields'] =>
  Array.from({ length: count * WORDS_PER_LABEL }, (_, index) => longWord(first * WORDS_PER_LABEL + index))
    .join(' ')
    .match(/(?:\S+ ?){1,9}/gu)
    ?.map((text) => ({ role: 'description', text: text.trim() })) ?? [];
/** 1,000 members with one label each; the first `extra` members have one more label. */
const labelledMembers = (extra: number): CoreSearchStructuredDocumentInput['members'] =>
  Array.from({ length: 1000 }, (_, member) => ({
    facets: [],
    fields: member < extra ? [...labels(member, 1), ...labels(1000 + member, 1)] : labels(member, 1),
    key: `member-${member}`,
    metrics: [],
  }));

it('member-level lexemes count towards whether the full vector fits one PostgreSQL vector', () => {
  // Each distinct member-level lexeme takes 116 bytes, including the reserved prefix.
  const fits = built({ ...emptyStructured, members: labelledMembers(4) });
  expect(fits.full.size).toBe(9036);
  expect(fits.short.size).toBe(0);
  expect(fits.members[0].lexemes?.size).toBe(18);
  expect(structuredVectorFits(fits.full)).toBe(true);
  const over = built({ ...emptyStructured, members: labelledMembers(5) });
  expect(over.full.size).toBe(9045);
  expect(structuredVectorFits(over.full)).toBe(false);
});

it('a token longer than 128 code points is not indexed but keeps its position', () => {
  const index = built({
    ...emptyStructured,
    fields: [{ role: 'title', text: `a ${'x'.repeat(129)} b ${'y'.repeat(128)}` }],
  });
  expect(keys(index.full)).toEqual(['t:a', 't:b', `t:${'y'.repeat(128)}`]);
  expect(at(index.full, 't:b')).toEqual(['3A']);
});

it('the title key is the folded token-joined title and the title sort is the displayed title', () => {
  const index = built(emptyStructured, { title: '  Dětský   STŮL, 120 cm ' });
  expect(index.titleKey).toBe('detsky stul 120 cm');
  expect(index.titleSort).toBe('  Dětský   STŮL, 120 cm ');
  expect(structuredTitleKey('detskeho STOLU')).toBe('detskeho stolu');
  expect(index.resourceId).toBe('product-1');
  expect(index.hit).toEqual({
    archived: false,
    facets: [],
    metadata: [],
    ref: { moduleId: 'test.catalog', resourceId: 'product-1', resourceType: 'test.catalog.product', tenantId },
    sourceRevision: 'rev-7',
    title: '  Dětský   STŮL, 120 cm ',
  });
});

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

it('keeps a long resource id, title key and title whole, whatever their UTF-8 length', () => {
  // 281 CJK characters: 843 bytes, past the former 840-byte order key bound.
  const resourceId = '\u754C'.repeat(281);
  const longId = built(emptyStructured, { document: { ref: { ...document(emptyStructured, {}).ref, resourceId } } });
  expect(utf8Length(resourceId)).toBeGreaterThan(840);
  expect(longId.resourceId).toBe(resourceId);
  // A title whose folding expands: 300 code points of one ligature fold to far more than 900 bytes.
  const title = '\uFDFA'.repeat(300);
  const index = built(emptyStructured, { title });
  expect(index.titleKey).toBe(structuredTitleKey(title));
  expect(utf8Length(index.titleKey)).toBeGreaterThan(900);
  expect(index.titleSort).toBe(title);
});

it('a NUL in the outer title makes the document invalid', () => {
  expect(attempt(emptyStructured, { title: 'Acme\u0000Basic' })).toMatchObject({
    failure: { _tag: 'CoreSearchProjectionInvalid' },
  });
  expect(Result.isSuccess(attempt(emptyStructured, { title: 'Acme Basic' }))).toBe(true);
});

it('the fingerprint is stable and changes with the content, the hit and the profile', () => {
  const { fingerprint } = built(shirt);
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  expect(built(shirt).fingerprint).toBe(fingerprint);
  expect(built({ ...shirt, metrics: [] }).fingerprint).not.toBe(fingerprint);
  expect(built(shirt, { title: 'Triko Premium' }).fingerprint).not.toBe(fingerprint);
  expect(built(shirt, { lexicon, profile: morphologyProfile }).fingerprint).not.toBe(fingerprint);
  // Everything a read returns is covered: a new source revision alone is different index content.
  const revised = built(shirt, { document: { sourceRevision: 'rev-8' } });
  expect(revised.hit.sourceRevision).toBe('rev-8');
  expect(revised.fingerprint).not.toBe(fingerprint);
  // Allocated key ids are not content.
  expect(built(shirt, { keyIds: shirtKeyIds }).fingerprint).toBe(fingerprint);
});

it('a document without structured content or outside its profile is invalid', () => {
  expect(failureCode(attempt(null))).toBe('core_search_projection_invalid');
  expect(failureCode(attempt({ ...emptyStructured, fields: [{ role: 'subtitle', text: 'x' }] }))).toBe(
    'core_search_projection_invalid',
  );
  expect(failureCode(attempt({ ...shirt, members: [redMember, redMember] }))).toBe('core_search_projection_invalid');
});

it('a document with a row-visibility fact the structured read cannot enforce is not indexed', () => {
  const assignee = { assignedPrincipalId: '20000000-0000-4000-8000-000000000002' };
  expect(failureCode(attempt(emptyStructured, { document: assignee }))).toBe('core_search_projection_invalid');
  expect(failureCode(attempt(shirt, { document: assignee }))).toBe('core_search_projection_invalid');
  expect(failureCode(attempt(emptyStructured, { document: { archived: true } }))).toBe(
    'core_search_projection_invalid',
  );
  // Positive control: the same content without the fact is an ordinary index document.
  expect(built(emptyStructured).hit.archived).toBe(false);
});
