import { Effect, Predicate, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import {
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnitSchema,
  CoreSearchQuerySchema,
  coreSearchRegistrationAllowsRead,
  coreSearchStructuredSliceReadable,
  createCoreSearchQueryRuntime,
  decodeCoreSearchProjectionMutationEffect,
  decodeCoreSearchProjectionReplacementEffect,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchStructuredDocument,
} from '../../src/search/projection.ts';
import type {
  CoreSearchGenerationProgress,
  CoreSearchProjectionDocument,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnit,
} from '../../src/search/projection.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchDecimalSchema,
  CoreSearchRankAdjustmentSchema,
  CoreSearchStructuredCursorSchema,
  CoreSearchStructuredDocumentSchema,
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredProfileSchema,
  canonicalCoreSearchDecimal,
  compareCoreSearchDecimal,
  compareCoreSearchText,
  coreSearchStableJson,
  coreSearchStructuredCursorAfter,
  coreSearchStructuredCursorKeyFits,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredProfile,
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import {
  STRUCTURED_KEY_SEPARATOR,
  STRUCTURED_MAX_FACET_MARKER_BYTES,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_UNPINNED_ORDER,
  structuredFacetUnitKey,
  structuredId36,
  structuredScopePrefix,
  structuredValueKey,
} from '../../src/search/structured/model.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const generationKey = '20000000-0000-4000-8000-000000000001';
const projection = {
  projectionKey: 'test.products',
  sliceKey: 'store-one/cs',
  writerModuleKey: 'test.discovery',
};
const unit = {
  moduleId: 'test.catalog',
  projection,
  resourceType: 'test.catalog.product',
  tenantId,
};
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-structured-contracts-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-structured-contracts-test',
};
const worker = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: projection.writerModuleKey,
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  legalEntityScope: 'forbidden',
  messageId: 'message-1',
  producerModuleKey: unit.moduleId,
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'test.catalog.changed.v1',
  workerKey: 'test.discovery.project-products',
});

type ProfileRole = CoreSearchStructuredProfileInput['roles'][number];
const titleRole: ProfileRole = { key: 'title', typo: true, weightClass: 'A' };
const brandRole: ProfileRole = { key: 'brand', typo: true, weightClass: 'B' };
const otherRoles: readonly ProfileRole[] = [
  { key: 'variant-label', typo: false, weightClass: 'C' },
  { key: 'description', typo: false, weightClass: 'D' },
];
const profileInput: CoreSearchStructuredProfileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 1,
  language: 'cs',
  metrics: ['price'],
  roles: [titleRole, brandRole, ...otherRoles],
};
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(profileInput);
const morphologyIdentityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const morphologyIdentity = Schema.decodeSync(MorphologyIdentitySchema)(morphologyIdentityInput);
const morphologyAnalyzer = { identity: morphologyIdentityInput, kind: 'morphology' } as const;

type StructuredCode = CoreSearchStructuredDocumentInput['codes'][number];
type StructuredFacet = CoreSearchStructuredDocumentInput['facets'][number];
type StructuredMember = CoreSearchStructuredDocumentInput['members'][number];
const variantCode: StructuredCode = {
  kind: 'sku',
  member: 'variant-red-m',
  state: 'current',
  target: 'variant-red-m',
  value: 'tr-001-r',
};
const historicalCode: StructuredCode = { kind: 'sku', state: 'historical', target: 'product', value: 'old-0042' };
const brandFacet: StructuredFacet = { facet: 'brand', values: [{ kind: 'term', value: 'acme' }] };
const redMember: StructuredMember = {
  facets: [
    { facet: 'color', values: [{ kind: 'term', value: 'red' }] },
    { facet: 'length', values: [{ kind: 'number', unit: 'cm', value: '68.5' }] },
  ],
  fields: [{ role: 'variant-label', text: 'červené M' }],
  key: 'variant-red-m',
  metrics: [{ key: 'price', value: { kind: 'known', value: '299.00' } }],
};
const blueMember: StructuredMember = {
  facets: [{ facet: 'color', values: [{ kind: 'term', value: 'blue' }] }],
  fields: [{ role: 'variant-label', text: 'modré XL' }],
  key: 'variant-blue-xl',
  metrics: [{ key: 'price', value: { kind: 'unknown' } }],
};
/** "Triko" with a red M variant and a blue XL variant; the brand and category are product-level. */
const shirt: CoreSearchStructuredDocumentInput = {
  codes: [variantCode, historicalCode],
  facets: [
    brandFacet,
    {
      facet: 'category',
      values: [
        { kind: 'term', value: 'obleceni' },
        { kind: 'term', value: 'obleceni/trika' },
      ],
    },
  ],
  fields: [
    { role: 'title', text: 'Triko Basic' },
    { role: 'brand', text: 'Acme' },
  ],
  members: [redMember, blueMember],
  metrics: [],
};
const decodeStructured = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema, {
  onExcessProperty: 'error',
});
const violation = (input: CoreSearchStructuredDocumentInput): string | undefined =>
  coreSearchStructuredDocumentViolation(Schema.decodeSync(CoreSearchStructuredDocumentSchema)(input), profile);

const plainRegistration: CoreSearchProjectionRegistration = {
  ...projection,
  sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
  validateCoverage: () => Effect.void,
  workers: [
    {
      producerModuleKey: unit.moduleId,
      topic: 'test.catalog.changed.v1',
      workerKey: 'test.discovery.project-products',
    },
  ],
};
const storefrontId = 'storefront-a';
const lexicalScope = Schema.decodeUnknownSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId,
  tenantId,
});
const structuredRegistration: CoreSearchProjectionRegistration = {
  ...plainRegistration,
  structured: { lexicalScope: () => lexicalScope, profile: () => profile },
};
const decodedUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(unit);
const englishUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)({
  ...unit,
  projection: { ...projection, sliceKey: 'store-one/en' },
});
const englishProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({ ...profileInput, language: 'en' });
/** Validates a document the way both stores do: against the profile resolved for its unit. */
const bound = (
  document: CoreSearchProjectionDocument,
  registration?: CoreSearchProjectionRegistration,
  target: CoreSearchProjectionUnit = decodedUnit,
) =>
  Result.flatMap(resolveCoreSearchStructuredProfile(registration, target), (binding) =>
    validateCoreSearchStructuredDocument(document, binding),
  );
const unitWithoutProjection = { moduleId: unit.moduleId, resourceType: unit.resourceType, tenantId };
const plainDocument = (id: string) => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion: '1',
  ref: { moduleId: unit.moduleId, resourceId: id, resourceType: unit.resourceType, tenantId },
  searchableText: ['triko'],
  title: 'Triko Basic',
});
const structuredDocument = (id: string, structured: CoreSearchStructuredDocumentInput) => ({
  ...plainDocument(id),
  structured,
});
const begin = {
  ...unit,
  expectedActiveRevision: '0',
  expectedInvalidationRevision: '0',
  generationKey,
  kind: 'begin',
  rebuildVersion: '10',
};
const stage = (documents: readonly (typeof CoreSearchProjectionDocumentSchema.Encoded)[]) => ({
  ...unit,
  documents,
  generationKey,
  kind: 'stage',
  page: 0,
});
const activate = (progress: CoreSearchGenerationProgress) => ({
  ...unit,
  coverage: { basis: 'owner-current' },
  expectedActiveRevision: '0',
  expectedDigest: progress.digest,
  expectedDocumentCount: progress.documentCount,
  expectedInvalidationRevision: '0',
  generationKey,
  kind: 'activate',
});

const relevance = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
} as const;
const browse: CoreSearchStructuredPageRequestInput = {
  binding: 'config-7/lexicon-3',
  counts: [{ facet: 'color', kind: 'terms', limit: 20 }],
  filters: [
    { facet: 'color', kind: 'terms', values: ['red', 'blue'] },
    { facet: 'length', kind: 'range', min: { inclusive: true, value: '60' }, unit: 'cm' },
  ],
  include: { matchedMembers: 5, total: true },
  order: { direction: 'asc', kind: 'name' },
  pageSize: 24,
  profileFingerprint: coreSearchStructuredProfileFingerprint(profileInput),
  unit,
};
const decodeRequest = Schema.decodeUnknownResult(CoreSearchStructuredPageRequestSchema, {
  onExcessProperty: 'error',
});
const codes = { compatibility: 'strict', probes: ['tr-001-r'] } as const;

const accepts = (value: string) => Result.isSuccess(Schema.decodeUnknownResult(CoreSearchDecimalSchema)(value));
const reason = (result: Result.Result<unknown, { readonly reason: string }>) =>
  Result.isFailure(result) ? result.failure.reason : null;
const pin = (resourceId: string, order: number) => ({ kind: 'pin', order, resourceId });
const boost = (amount: number) => ({ amount, kind: 'boost', selector: { kind: 'resources', resourceIds: ['p1'] } });

it('decimals are exact text: no exponent, no leading zeros, bounded digits', () => {
  expect(['0', '-0.5', '299.00', '123456789012345678.123456789012'].every(accepts)).toBe(true);
  expect(['', '01', '1.', '.5', '1e3', '+1', ' 1', '1234567890123456789', '1.1234567890123', 'NaN'].some(accepts)).toBe(
    false,
  );
});

it('decimals have one canonical spelling and an exact numeric order', () => {
  expect(
    ['299.00', '299', '-0', '-0.0', '0.50', '-12.3400', '123456789012345678.123456789012'].map(
      canonicalCoreSearchDecimal,
    ),
  ).toStrictEqual(['299', '299', '0', '0', '0.5', '-12.34', '123456789012345678.123456789012']);
  expect(compareCoreSearchDecimal('299.00', '299')).toBe(0);
  expect(compareCoreSearchDecimal('-0', '0')).toBe(0);
  // Text order would put 9 after 10 and -2 after -10.
  expect(compareCoreSearchDecimal('9', '10')).toBe(-1);
  expect(compareCoreSearchDecimal('-2', '-10')).toBe(1);
  expect(compareCoreSearchDecimal('0.000000000001', '0')).toBe(1);
  // Beyond float precision the comparison stays exact.
  expect(compareCoreSearchDecimal('123456789012345678.000000000001', '123456789012345678')).toBe(1);
});

it('the profile fingerprint is canonical and changes with every index-time choice', () => {
  const fingerprint = coreSearchStructuredProfileFingerprint(profileInput);
  expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  expect(coreSearchStructuredProfileFingerprint(profile)).toBe(fingerprint);
  const changed: readonly CoreSearchStructuredProfileInput[] = [
    { ...profileInput, exactTitle: false },
    { ...profileInput, language: 'en' },
    { ...profileInput, metrics: [] },
    // Role order is the position-budget order: the same roles with two of them swapped differ.
    { ...profileInput, roles: [brandRole, titleRole, ...otherRoles] },
    // One role's weight class or typo flag changed in place, nothing else.
    { ...profileInput, roles: [{ ...titleRole, weightClass: 'B' }, brandRole, ...otherRoles] },
    { ...profileInput, roles: [{ ...titleRole, typo: false }, brandRole, ...otherRoles] },
    {
      ...profileInput,
      analyzer: morphologyAnalyzer,
    },
  ];
  const fingerprints = changed.map(coreSearchStructuredProfileFingerprint);
  expect(new Set([fingerprint, ...fingerprints]).size).toBe(changed.length + 1);
  // Key order of the input never changes the canonical text.
  expect(
    coreSearchStableJson(
      Object.fromEntries([
        ['b', [1, { c: 'x' }]],
        ['a', null],
      ]),
    ),
  ).toBe('{"a":null,"b":[1,{"c":"x"}]}');
});

it('the profile rejects duplicate roles, duplicate metrics and unknown weight classes', () => {
  const decode = Schema.decodeUnknownResult(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' });
  expect(Result.isSuccess(decode(profileInput))).toBe(true);
  const rejected = [
    { ...profileInput, roles: [] },
    { ...profileInput, roles: [titleRole, titleRole] },
    { ...profileInput, roles: [{ key: 'title', typo: true, weightClass: 'E' }] },
    { ...profileInput, roles: [{ key: 'Title', typo: true, weightClass: 'A' }] },
    { ...profileInput, metrics: ['price', 'price'] },
    { ...profileInput, metrics: Array.from({ length: 17 }, (_, index) => `metric-${index}`) },
    { ...profileInput, formatVersion: 2 },
    { ...profileInput, language: 'de' },
    { ...profileInput, stemmer: 'suffix' },
    // English has no attested inflection lexicon.
    { ...profileInput, analyzer: morphologyAnalyzer, language: 'en' },
    { ...profileInput, roles: Array.from({ length: 33 }, (_, index) => ({ ...titleRole, key: `role-${index}` })) },
  ];
  expect(rejected.map((input) => Result.isFailure(decode(input)))).toStrictEqual(rejected.map(() => true));
  expect(Result.isSuccess(decode({ ...profileInput, analyzer: morphologyAnalyzer }))).toBe(true);
  expect(Schema.is(CoreSearchStructuredProfileSchema)(profile)).toBe(true);
});

it('a structured document decodes within its bounds and rejects out-of-bound content', () => {
  expect(Result.isSuccess(decodeStructured(shirt))).toBe(true);
  const rejected = [
    { ...shirt, codes: [{ kind: 'sku', state: 'retired', target: 'product', value: 'x' }] },
    { ...shirt, codes: [{ kind: 'sku', state: 'current', target: 'product', value: '' }] },
    { ...shirt, facets: [{ facet: 'brand', values: [] }] },
    { ...shirt, facets: [{ facet: 'brand', values: [{ kind: 'number', unit: 'cm', value: '1e2' }] }] },
    { ...shirt, facets: [{ facet: 'brand', values: [{ kind: 'term', value: `a${STRUCTURED_KEY_SEPARATOR}b` }] }] },
    { ...shirt, fields: [{ role: 'title', text: 'x'.repeat(16_001) }] },
    { ...shirt, members: [{ ...redMember, fields: [{ role: 'variant-label', text: 'x'.repeat(1001) }] }] },
    { ...shirt, members: Array.from({ length: 1001 }, (_, index) => ({ ...redMember, key: `variant-${index}` })) },
    { ...shirt, metrics: [{ key: 'price', value: { kind: 'known' } }] },
    { ...shirt, searchableText: ['legacy'] },
    { ...shirt, codes: Array.from({ length: 4001 }, (_, index) => ({ ...historicalCode, value: `old-${index}` })) },
    { ...shirt, facets: Array.from({ length: 65 }, (_, index) => ({ ...brandFacet, facet: `facet-${index}` })) },
    {
      ...shirt,
      facets: [
        { facet: 'tag', values: Array.from({ length: 65 }, (_, index) => ({ kind: 'term', value: `tag-${index}` })) },
      ],
    },
    {
      ...shirt,
      members: [{ ...redMember, fields: Array.from({ length: 9 }, () => ({ role: 'variant-label', text: 'x' })) }],
    },
    {
      ...shirt,
      metrics: Array.from({ length: 17 }, (_, index) => ({ key: `metric-${index}`, value: { kind: 'unknown' } })),
    },
  ];
  expect(rejected.map((input) => Result.isFailure(decodeStructured(input)))).toStrictEqual(rejected.map(() => true));
});

it('profile-bound validation names the first violation of a structured document', () => {
  expect(violation(shirt)).toBeUndefined();
  expect(violation({ ...shirt, members: [] })).toBe(
    'Core Search structured document binds a code to an unknown member',
  );
  expect(violation({ ...shirt, codes: [], members: [] })).toBeUndefined();
  expect(violation({ ...shirt, members: [redMember, redMember] })).toBe(
    'Core Search structured document repeats a member key',
  );
  expect(violation({ ...shirt, fields: [{ role: 'keywords', text: 'bavlna' }] })).toBe(
    'Core Search structured document uses a field role its profile does not declare',
  );
  expect(
    violation({
      ...shirt,
      members: [{ ...redMember, fields: [{ role: 'keywords', text: 'bavlna' }] }],
    }),
  ).toBe('Core Search structured document uses a field role its profile does not declare');
  const undeclaredMetric = 'Core Search structured document repeats a metric or uses one its profile does not declare';
  expect(violation({ ...shirt, metrics: [{ key: 'rating', value: { kind: 'unknown' } }] })).toBe(undeclaredMetric);
  expect(
    violation({
      ...shirt,
      members: [{ ...redMember, metrics: [...redMember.metrics, ...redMember.metrics] }],
    }),
  ).toBe(undeclaredMetric);
  const repeatedFacet = 'Core Search structured document repeats a facet or a facet value';
  expect(violation({ ...shirt, facets: [brandFacet, brandFacet] })).toBe(repeatedFacet);
  expect(
    violation({
      ...shirt,
      facets: [
        {
          facet: 'brand',
          values: [
            { kind: 'term', value: 'acme' },
            { kind: 'term', value: 'acme' },
          ],
        },
      ],
    }),
  ).toBe(repeatedFacet);
  // The same number in two units is two values; a term and a number never collide.
  expect(
    violation({
      ...shirt,
      facets: [
        {
          facet: 'length',
          values: [
            { kind: 'number', unit: 'cm', value: '68.5' },
            { kind: 'number', unit: 'in', value: '68.5' },
            { kind: 'term', value: '68.5' },
          ],
        },
      ],
    }),
  ).toBeUndefined();
  expect(violation({ ...shirt, codes: [historicalCode, historicalCode] })).toBe(
    'Core Search structured document repeats a code',
  );
  // The stored code row is keyed by (kind, value, state, target): a member does not make it distinct.
  expect(
    violation({
      ...shirt,
      codes: [
        { ...historicalCode, member: 'variant-red-m' },
        { ...historicalCode, member: 'variant-blue-xl' },
      ],
    }),
  ).toBe('Core Search structured document repeats a code');
  expect(violation({ ...shirt, codes: [historicalCode, { ...historicalCode, member: 'variant-red-m' }] })).toBe(
    'Core Search structured document repeats a code',
  );
  // One number in two spellings is one value.
  expect(
    violation({
      ...shirt,
      facets: [
        {
          facet: 'length',
          values: [
            { kind: 'number', unit: 'cm', value: '1.5' },
            { kind: 'number', unit: 'cm', value: '1.50' },
          ],
        },
      ],
    }),
  ).toBe(repeatedFacet);
  // One value may be current on one target and historical on another.
  expect(
    violation({
      ...shirt,
      codes: [historicalCode, { ...historicalCode, state: 'current', target: 'variant-red-m' }],
    }),
  ).toBeUndefined();
});

it('a projection document carries structured content only for a structured registration', () => {
  const decode = Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema, { onExcessProperty: 'error' });
  const plain = decode(plainDocument('p1'));
  const structured = decode(structuredDocument('p1', shirt));
  expect(structured.structured?.members.map(({ key }) => key)).toStrictEqual(['variant-red-m', 'variant-blue-xl']);
  expect(Result.isSuccess(bound(plain))).toBe(true);
  expect(Result.isSuccess(bound(plain, plainRegistration))).toBe(true);
  expect(Result.isSuccess(bound(structured, structuredRegistration))).toBe(true);
  expect(reason(bound(structured))).toBe(
    'Core Search structured content requires a registration with a structured profile',
  );
  expect(reason(bound(structured, plainRegistration))).toBe(
    'Core Search structured content requires a registration with a structured profile',
  );
  expect(reason(bound(plain, structuredRegistration))).toBe(
    'Core Search structured registration requires structured content on every document',
  );
  expect(
    reason(
      bound(
        decode(structuredDocument('p1', { ...shirt, fields: [{ role: 'keywords', text: 'bavlna' }] })),
        structuredRegistration,
      ),
    ),
  ).toBe('Core Search structured document uses a field role its profile does not declare');
});

it('structured documents obey the index row title and normalized body limits', () => {
  const decode = Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema);
  const base = structuredDocument('p1', shirt);
  const expandedText = 'ﬃ'.repeat(300);
  const oversized = Array.from({ length: 50 }, () => expandedText);
  const exactLimit = [...oversized.slice(0, 44), 'ﬃ'.repeat(118)];
  const valid = (input: typeof base) => bound(decode(input), structuredRegistration);

  const isInvalid = (input: typeof base) => {
    const result = valid(input);
    return Result.isFailure(result) && Schema.is(CoreSearchProjectionInvalid)(result.failure);
  };
  expect(isInvalid({ ...base, title: ' ' })).toBe(true);
  // Bypass outer decoding so the shared validator itself must enforce the title limit.
  const decoded = decode(base);
  expect(Result.isSuccess(bound({ ...decoded, title: 'A'.repeat(300) }, structuredRegistration))).toBe(true);
  const overlongTitle = bound({ ...decoded, title: 'A'.repeat(301) }, structuredRegistration);
  expect(Result.isFailure(overlongTitle) && Schema.is(CoreSearchProjectionInvalid)(overlongTitle.failure)).toBe(true);
  expect(isInvalid({ ...base, searchableText: oversized, title: 'A' })).toBe(true);
  // 44 × 900 + 354 + 45 newlines + 1 title code point, even though the title takes two UTF-16 units.
  expect(Result.isSuccess(valid({ ...base, searchableText: exactLimit, title: '😀' }))).toBe(true);
});

it('a structured document carries no row-visibility fact the structured read cannot enforce', () => {
  const decode = Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema, { onExcessProperty: 'error' });
  const base = structuredDocument('p1', shirt);
  const period = { validFrom: '2026-01-01T00:00:00.000Z' };
  const hidden = [
    { ...base, archived: true },
    { ...base, assignedPrincipalId: scope.principalId },
    { ...base, selectedLegalEntityId: '50000000-0000-4000-8000-000000000001' },
    { ...base, aliases: [{ kind: 'resource', ref: base.ref, searchableText: ['tricko'] }] },
    { ...base, temporalFacets: [{ ...period, key: 'status', value: 'active' }] },
    { ...base, temporalSearchableText: [{ ...period, value: 'triko' }] },
  ];
  expect(hidden.map((input) => reason(bound(decode(input), structuredRegistration)))).toStrictEqual(
    hidden.map(
      () => 'Core Search structured document carries a row-visibility fact the structured read cannot enforce',
    ),
  );
  // The same facts stay valid on a legacy registration.
  expect(Result.isSuccess(bound(decode({ ...plainDocument('p1'), archived: true }), plainRegistration))).toBe(true);
});

it('an invalid structured registration refuses every document', () => {
  const document = Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema)(structuredDocument('p1', shirt));
  // A registration literal is typed, not decoded: the schema filters are enforced on first use.
  const unchecked: readonly CoreSearchStructuredProfile[] = [
    { ...profile, metrics: ['price', 'price'] },
    { ...profile, roles: [profile.roles[0], profile.roles[0]] },
    { ...profile, analyzer: { identity: morphologyIdentity, kind: 'morphology' }, language: 'en' },
  ];
  expect(
    unchecked.map((invalidProfile) =>
      reason(
        bound(document, {
          ...plainRegistration,
          structured: { lexicalScope: () => lexicalScope, profile: () => invalidProfile },
        }),
      ),
    ),
  ).toStrictEqual(unchecked.map(() => 'Core Search structured registration declares an invalid profile'));
  const titleEvidence: CoreSearchProjectionRegistration = { ...structuredRegistration, requiresTitleEvidence: true };
  expect(reason(bound(document, titleEvidence))).toBe(
    'Core Search structured registration cannot require title evidence',
  );
  // The legacy gate refuses a structured projection even when title evidence is present.
  const query = Schema.decodeSync(CoreSearchQuerySchema)({ ...unit, includeArchived: false, query: 'triko' });
  expect(coreSearchRegistrationAllowsRead([titleEvidence], query, true)).toBe(false);
  expect(coreSearchRegistrationAllowsRead([structuredRegistration], query, true)).toBe(false);
  expect(coreSearchRegistrationAllowsRead([{ ...plainRegistration, requiresTitleEvidence: true }], query, true)).toBe(
    true,
  );
});

it.effect('the shared decoders refuse structured content on the owner path', () =>
  Effect.gen(function* verifyOwnerPath() {
    const structured = structuredDocument('p1', shirt);
    const refusal = 'Core Search structured content requires a registration with a structured profile';
    const replacement = yield* Effect.flip(
      decodeCoreSearchProjectionReplacementEffect({
        ...unitWithoutProjection,
        documents: [structured],
        rebuildVersion: '10',
      }),
    );
    expect(replacement.reason).toBe(refusal);
    const mutation = yield* Effect.flip(
      decodeCoreSearchProjectionMutationEffect({ document: structured, kind: 'upsert' }),
    );
    expect(mutation.reason).toBe(refusal);
    // The same document is admitted for a registered projection and bound to its profile later.
    const registered = yield* decodeCoreSearchProjectionMutationEffect({
      document: structured,
      kind: 'upsert',
      projection,
    });
    expect(registered.kind).toBe('upsert');
    const plain = yield* decodeCoreSearchProjectionReplacementEffect({
      ...unitWithoutProjection,
      documents: [plainDocument('p1')],
      rebuildVersion: '10',
    });
    expect(plain.documents).toHaveLength(1);
  }),
);

it.effect('a structured registration stages only structured documents and refuses every legacy read', () =>
  Effect.gen(function* verifyStructuredRegistration() {
    const store = makeInMemoryCoreSearchProjectionStore([structuredRegistration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.rebuildGeneration(begin, worker);
    const missing = yield* Effect.flip(store.rebuildGeneration(stage([plainDocument('p1')]), worker));
    expect(missing.reason).toBe('Core Search structured registration requires structured content on every document');
    const unbound = yield* Effect.flip(
      store.rebuildGeneration(
        stage([structuredDocument('p1', { ...shirt, fields: [{ role: 'keywords', text: 'bavlna' }] })]),
        worker,
      ),
    );
    expect(unbound.reason).toBe('Core Search structured document uses a field role its profile does not declare');
    const staged = yield* store.rebuildGeneration(stage([structuredDocument('p1', shirt)]), worker);
    expect(staged.documentCount).toBe(1);
    const active = yield* store.rebuildGeneration(activate(staged), worker);
    expect(active.status).toBe('active');
    expect((yield* store.readGeneration(unit, scope)).coverageVerified).toBe(true);

    const query = { ...unit, includeArchived: false, query: 'triko' };
    expect(
      Predicate.isTagged(yield* Effect.flip(runtime.search(query, scope)), 'CoreSearchProjectionUnavailable'),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(runtime.searchPage({ pageSize: 10, query }, scope)),
        'CoreSearchProjectionUnavailable',
      ),
    ).toBe(true);
    expect(
      Predicate.isTagged(
        yield* Effect.flip(runtime.searchPage({ pageSize: 10, query: { ...query, mode: 'browse', query: '' } }, scope)),
        'CoreSearchProjectionUnavailable',
      ),
    ).toBe(true);

    const rejected = yield* Effect.flip(
      store.applyChange(
        {
          changeKey: 'change-plain',
          mutation: { document: { ...plainDocument('p1'), projectionVersion: '11' }, kind: 'upsert', projection },
        },
        worker,
      ),
    );
    expect(rejected.reason).toBe('Core Search structured registration requires structured content on every document');
    yield* store.applyChange(
      {
        changeKey: 'change-structured',
        mutation: {
          document: { ...structuredDocument('p1', { ...shirt, codes: [] }), projectionVersion: '11' },
          kind: 'upsert',
          projection,
        },
      },
      worker,
    );
    expect((yield* store.readGeneration(unit, scope)).latestProjectionVersion).toBe('11');
  }),
);

it.effect('an unstructured registration keeps its legacy read and refuses structured content', () =>
  Effect.gen(function* verifyUnstructuredRegistration() {
    const store = makeInMemoryCoreSearchProjectionStore([plainRegistration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.rebuildGeneration(begin, worker);
    const refused = yield* Effect.flip(store.rebuildGeneration(stage([structuredDocument('p1', shirt)]), worker));
    expect(refused.reason).toBe('Core Search structured content requires a registration with a structured profile');
    const staged = yield* store.rebuildGeneration(stage([plainDocument('p1')]), worker);
    yield* store.rebuildGeneration(activate(staged), worker);
    const hits = yield* runtime.search({ ...unit, includeArchived: false, query: 'triko' }, scope);
    expect(hits.map(({ ref }) => ref.resourceId)).toStrictEqual(['p1']);
  }),
);

it('a page request is browse, text or code, and relevance needs text or codes', () => {
  expect(Result.isSuccess(decodeRequest(browse))).toBe(true);
  expect(Result.isFailure(decodeRequest({ ...browse, order: relevance }))).toBe(true);
  expect(Result.isSuccess(decodeRequest({ ...browse, codes, order: relevance }))).toBe(true);
  const lexical = {
    query: '  triko červené  ',
    request: {
      policy: {
        morphology: { kind: 'disabled' },
        prefix: true,
        synonyms: false,
        typo: { kind: 'disabled' },
      },
      rules: [],
      scope: { actualLanguage: 'cs', consumer: 'commerce-search', storefrontId: 'storefront-a', tenantId },
      slots: [
        { alternatives: [{ kind: 'token', text: 'triko' }], id: 's0' },
        { alternatives: [{ kind: 'token', text: 'červené' }], id: 's1' },
      ],
    },
  };
  const text = decodeRequest({ ...browse, lexical, order: relevance });
  expect(Result.isSuccess(text) ? text.success.lexical?.query : undefined).toBe('triko červené');
  expect(
    Result.isSuccess(
      decodeRequest({
        ...browse,
        order: { direction: 'desc', kind: 'metric', members: 'matching', metric: 'price' },
      }),
    ),
  ).toBe(true);
  const rejected = [
    { ...browse, pageSize: 0 },
    { ...browse, pageSize: 201 },
    { ...browse, include: { matchedMembers: 51, total: true } },
    { ...browse, profileFingerprint: 'abc' },
    { ...browse, binding: 'x'.repeat(301) },
    { ...browse, codes: { compatibility: 'strict', probes: [] } },
    { ...browse, codes: { compatibility: 'loose', probes: ['tr-001-r'] } },
    { ...browse, codes: { compatibility: 'broad', probes: Array.from({ length: 9 }, (_, index) => `code-${index}`) } },
    { ...browse, lexical: { ...lexical, query: 'x'.repeat(201) }, order: relevance },
    // One filter and one count request per facet, per (facet, unit) and per metric.
    { ...browse, filters: [browse.filters[0], browse.filters[0]] },
    { ...browse, counts: [browse.counts[0], browse.counts[0]] },
    { ...browse, filters: [{ facet: 'color', kind: 'terms', values: [] }] },
    { ...browse, filters: [{ facet: 'length', kind: 'range', min: { inclusive: true, value: '6e1' }, unit: 'cm' }] },
    { ...browse, counts: [{ facet: 'color', kind: 'terms', limit: 501 }] },
    { ...browse, order: { direction: 'up', kind: 'metric', members: 'matching', metric: 'price' } },
    { ...browse, query: 'triko' },
    { ...browse, order: { direction: 'up', kind: 'name' } },
    // A metric range and a metric count always say which members the metric is computed over.
    { ...browse, filters: [{ kind: 'metric-range', max: { inclusive: true, value: '200' }, metric: 'price' }] },
    { ...browse, counts: [{ kind: 'metric-range', metric: 'price' }] },
    { ...browse, filters: [{ facet: 'color', kind: 'terms', values: ['red', 'red'] }] },
    { ...browse, counts: [{ facet: 'color', kind: 'terms', limit: 20, values: ['red', 'red'] }] },
    { ...browse, codes: { compatibility: 'strict', probes: ['tr-001-r', 'tr-001-r'] } },
    // Bucket boundaries ascend strictly by number, not by text.
    { ...browse, counts: [{ buckets: ['70', '60'], facet: 'length', kind: 'range', unit: 'cm' }] },
    { ...browse, counts: [{ buckets: ['60', '60.0'], kind: 'metric-range', members: 'matching', metric: 'price' }] },
    { ...browse, counts: [{ buckets: ['10', '9'], kind: 'metric-range', members: 'matching', metric: 'price' }] },
  ];
  expect(rejected.map((input) => Result.isFailure(decodeRequest(input)))).toStrictEqual(rejected.map(() => true));
  expect(
    Result.isSuccess(
      decodeRequest({
        ...browse,
        counts: [{ buckets: ['-5', '0', '9', '10', '100.5'], kind: 'metric-range', members: 'all', metric: 'price' }],
        order: { direction: 'desc', kind: 'name' },
      }),
    ),
  ).toBe(true);
  // The same facet in two units is two independent ranges.
  expect(
    Result.isSuccess(
      decodeRequest({
        ...browse,
        filters: [
          { facet: 'length', kind: 'range', max: { inclusive: false, value: '70' }, unit: 'cm' },
          { facet: 'length', kind: 'range', max: { inclusive: false, value: '30' }, unit: 'in' },
        ],
      }),
    ),
  ).toBe(true);
});

it('relevance order needs all six ordinary tiers once, bounded weights and distinct pins', () => {
  expect(CORE_SEARCH_TIER_MECHANISMS).toStrictEqual([
    'exact_title',
    'historical_code',
    'direct',
    'morphology',
    'synonym',
    'typo',
  ]);
  expect(
    Result.isFailure(
      decodeRequest({ ...browse, codes, order: { ...relevance, priorities: [...relevance.priorities].toReversed() } }),
    ),
  ).toBe(false);
  expect(
    Result.isFailure(
      decodeRequest({
        ...browse,
        codes,
        order: {
          ...relevance,
          adjustments: [
            pin('p1', 0),
            pin('p2', 1),
            { amount: 250_000, kind: 'boost', selector: { facet: 'brand', kind: 'term', value: 'acme' } },
            { amount: 1, kind: 'bury', selector: { kind: 'resources', resourceIds: ['p3'] } },
          ],
        },
      }),
    ),
  ).toBe(false);
  const rejected = [
    { ...relevance, priorities: relevance.priorities.slice(0, 5) },
    { ...relevance, priorities: [...relevance.priorities.slice(0, 5), 'direct'] },
    { ...relevance, priorities: [...relevance.priorities.slice(0, 5), 'current_code'] },
    { ...relevance, priorities: [...relevance.priorities, 'typo'] },
    { ...relevance, classWeights: { ...relevance.classWeights, A: 1001 } },
    { ...relevance, classWeights: { ...relevance.classWeights, D: -1 } },
    { ...relevance, classWeights: { A: 1, B: 1, C: 1 } },
    { ...relevance, adjustments: [pin('p1', 0), pin('p1', 1)] },
    { ...relevance, adjustments: [pin('p1', 0), pin('p2', 0)] },
    { ...relevance, adjustments: [pin('p1', 20)] },
  ];
  expect(rejected.map((order) => Result.isFailure(decodeRequest({ ...browse, codes, order })))).toStrictEqual(
    rejected.map(() => true),
  );
  const adjustment = Schema.decodeUnknownResult(CoreSearchRankAdjustmentSchema);
  expect([boost(1), boost(1_000_000)].map((input) => Result.isSuccess(adjustment(input)))).toStrictEqual([true, true]);
  expect([boost(0), boost(1_000_001), boost(1.5)].map((input) => Result.isSuccess(adjustment(input)))).toStrictEqual([
    false,
    false,
    false,
  ]);
});

it('a cursor round-trips unchanged and rejects a malformed position', () => {
  const cursor = {
    activeRevision: '4',
    fingerprint: 'c'.repeat(64),
    invalidationRevision: '2',
    key: { k1: 1, k2: 32_767, k3: '-300410', k4: 'Triko Basic', k5: 'p1' },
    scopeId: '17',
    version: 1,
  };
  const decoded = Schema.decodeUnknownSync(CoreSearchStructuredCursorSchema, { onExcessProperty: 'error' })(cursor);
  expect(Schema.encodeSync(CoreSearchStructuredCursorSchema)(decoded)).toStrictEqual(cursor);
  expect(Result.isSuccess(decodeRequest({ ...browse, after: cursor, codes, order: relevance }))).toBe(true);
  expect(Result.isFailure(decodeRequest({ ...browse, after: cursor }))).toBe(true);
  const rejected = [
    { ...cursor, version: 2 },
    { ...cursor, scopeId: '017' },
    { ...cursor, activeRevision: '-1' },
    { ...cursor, fingerprint: 'C'.repeat(64) },
    { ...cursor, key: { ...cursor.key, k1: 0.5 } },
    { ...cursor, key: { ...cursor.key, k5: '' } },
    { ...cursor, query: 'triko' },
    { ...cursor, key: { ...cursor.key, k1: 2 } },
    { ...cursor, key: { ...cursor.key, k2: 2 ** 40 } },
    { ...cursor, key: { ...cursor.key, k2: -1 } },
    { ...cursor, key: { ...cursor.key, k3: 'x'.repeat(6001) } },
    { ...cursor, key: { ...cursor.key, k4: 'x'.repeat(301) } },
  ];
  expect(
    rejected.map((after) => Result.isFailure(decodeRequest({ ...browse, after, codes, order: relevance }))),
  ).toStrictEqual(rejected.map(() => true));
});

it('page requests require canonical numeric cursor spellings', () => {
  const cursor = {
    activeRevision: '4',
    fingerprint: 'c'.repeat(64),
    invalidationRevision: '2',
    key: { k1: 0, k2: 0, k3: '1', k4: 'Triko Basic', k5: 'p1' },
    scopeId: '17',
    version: 1,
  };
  const metric = { direction: 'asc', kind: 'metric', members: 'matching', metric: 'price' } as const;
  const metricKey = (k3: string, k4 = '') =>
    decodeRequest({ ...browse, after: { ...cursor, key: { ...cursor.key, k3, k4 } }, order: metric });
  const relevanceKey = (k3: string) =>
    decodeRequest({
      ...browse,
      after: { ...cursor, key: { ...cursor.key, k2: STRUCTURED_UNPINNED_ORDER, k3 } },
      codes,
      order: relevance,
    });

  expect(Result.isFailure(metricKey('1.00'))).toBe(true);
  expect(Result.isSuccess(metricKey('1'))).toBe(true);
  expect(Result.isFailure(metricKey('1', cursor.key.k4))).toBe(true);
  expect(Result.isFailure(relevanceKey('-0'))).toBe(true);
  expect(Result.isSuccess(relevanceKey('0'))).toBe(true);
});

it('a cursor key must have the shape its order produces', () => {
  const key = { k1: 1, k2: STRUCTURED_UNPINNED_ORDER, k3: '-300410', k4: 'Triko Basic' };
  const fits = coreSearchStructuredCursorKeyFits;
  expect(fits(relevance, key)).toBe(true);
  // A protected row is never pinned; an ordinary row is unpinned or holds a pin position 0 to 19.
  expect(fits(relevance, { ...key, k1: 0, k3: '0' })).toBe(true);
  expect(fits(relevance, { ...key, k2: 0 })).toBe(true);
  expect(fits(relevance, { ...key, k2: 19 })).toBe(true);
  expect(
    [
      { ...key, k3: 'abc' },
      { ...key, k3: '' },
      { ...key, k3: '-1.5' },
      { ...key, k3: '123456789' },
      { ...key, k1: 0, k2: 3, k3: '0' },
      { ...key, k1: 0, k2: 0 },
      { ...key, k2: 20 },
      { ...key, k2: STRUCTURED_UNPINNED_ORDER - 1 },
    ].map((bad) => fits(relevance, bad)),
  ).toStrictEqual([false, false, false, false, false, false, false, false]);
  const metric = { kind: 'metric' } as const;
  expect(fits(metric, { k1: 0, k2: 0, k3: '299.5', k4: '' })).toBe(true);
  expect(fits(metric, { k1: 1, k2: 0, k3: '', k4: '' })).toBe(true);
  expect(
    [
      { k1: 0, k2: 0, k3: '', k4: '' },
      { k1: 0, k2: 0, k3: 'abc', k4: '' },
      { k1: 1, k2: 0, k3: '299.5', k4: '' },
      { k1: 0, k2: 7, k3: '299.5', k4: '' },
    ].map((bad) => fits(metric, bad)),
  ).toStrictEqual([false, false, false, false]);
  expect(fits(metric, { k1: 0, k2: 0, k3: '299.5', k4: key.k4 })).toBe(false);
  expect(fits(metric, { k1: 1, k2: 0, k3: '', k4: 'x' })).toBe(false);
  const name = { kind: 'name' } as const;
  expect(fits(name, { k1: 0, k2: 0, k3: 'triko basic', k4: key.k4 })).toBe(true);
  expect(fits(name, { k1: 0, k2: 0, k3: '', k4: key.k4 })).toBe(true);
  expect(fits(name, { k1: 1, k2: 0, k3: 'triko basic', k4: key.k4 })).toBe(false);
  expect(fits(name, { k1: 0, k2: STRUCTURED_UNPINNED_ORDER, k3: 'triko basic', k4: key.k4 })).toBe(false);
});

it('a consumer continues after any returned hit', () => {
  const basis = { activeRevision: '4', fingerprint: 'c'.repeat(64), invalidationRevision: '2', scopeId: '17' };
  const key = { k1: 0, k2: 0, k3: 'triko basic', k4: 'Triko Basic', k5: 'p2' };
  const after = coreSearchStructuredCursorAfter(basis, key);
  expect(after).toStrictEqual({ ...basis, key, version: 1 });
  expect(Result.isSuccess(decodeRequest({ ...browse, after }))).toBe(true);
});

it('text orders by code point, as UTF-8 bytes and PostgreSQL "C" do', () => {
  const highBmp = '\u{FB00}la';
  const supplementary = '\u{1D400}la';
  // JavaScript compares UTF-16 code units and puts the supplementary character first.
  expect(supplementary < highBmp).toBe(true);
  expect(compareCoreSearchText(highBmp, supplementary)).toBe(-1);
  expect(compareCoreSearchText(supplementary, highBmp)).toBe(1);
  expect(compareCoreSearchText('\u{E000}', '\u{10000}')).toBe(-1);
  expect([supplementary, 'b', highBmp, 'a', 'ab', 'Z', 'č'].toSorted(compareCoreSearchText)).toStrictEqual([
    'Z',
    'a',
    'ab',
    'b',
    'č',
    highBmp,
    supplementary,
  ]);
  expect(compareCoreSearchText('triko', 'triko')).toBe(0);
  expect(compareCoreSearchText('', 'a')).toBe(-1);
  expect(compareCoreSearchText('ab', 'a')).toBe(1);
});

const decodeOrder = (order: CoreSearchStructuredPageRequestInput['order']) =>
  Schema.decodeUnknownSync(CoreSearchStructuredPageRequestSchema, { onExcessProperty: 'error' })({
    ...browse,
    order,
  });

it('a name order without a direction is the ascending order', () => {
  const implicit = decodeOrder({ kind: 'name' });
  expect(implicit.order).toStrictEqual({ direction: 'asc', kind: 'name' });
  expect(implicit).toStrictEqual(decodeOrder({ direction: 'asc', kind: 'name' }));
  // One decoded value, so one canonical text and one cursor fingerprint for both spellings.
  expect(coreSearchStableJson(implicit)).toBe(coreSearchStableJson(decodeOrder({ direction: 'asc', kind: 'name' })));
  expect(decodeOrder({ direction: 'desc', kind: 'name' }).order).toStrictEqual({ direction: 'desc', kind: 'name' });
});

/** Blue selected, at most 200, sorted by name: the two policies are two different requests. */
const blueUnder200 = (members: 'all' | 'matching'): CoreSearchStructuredPageRequestInput => ({
  ...browse,
  counts: [{ kind: 'metric-range', members, metric: 'price' }],
  filters: [
    { facet: 'color', kind: 'terms', values: ['blue'] },
    { kind: 'metric-range', max: { inclusive: true, value: '200' }, members, metric: 'price' },
  ],
  order: { kind: 'name' },
});

it('a metric range names its member policy under any order, and one metric has one policy', () => {
  const decode = Schema.decodeUnknownSync(CoreSearchStructuredPageRequestSchema, { onExcessProperty: 'error' });
  const productLevel = decode(blueUnder200('all'));
  const matchingSelections = decode(blueUnder200('matching'));
  expect(productLevel.filters[1]).toMatchObject({ kind: 'metric-range', members: 'all' });
  expect(matchingSelections.filters[1]).toMatchObject({ kind: 'metric-range', members: 'matching' });
  expect(productLevel.counts[0]).toMatchObject({ members: 'all' });
  expect(coreSearchStableJson(productLevel)).not.toBe(coreSearchStableJson(matchingSelections));
  const mixed = [
    { ...blueUnder200('all'), counts: [{ kind: 'metric-range', members: 'matching', metric: 'price' }] },
    { ...blueUnder200('all'), order: { direction: 'asc', kind: 'metric', members: 'matching', metric: 'price' } },
    { ...blueUnder200('matching'), order: { direction: 'asc', kind: 'metric', members: 'all', metric: 'price' } },
  ];
  expect(mixed.map((input) => Result.isFailure(decodeRequest(input)))).toStrictEqual([true, true, true]);
  // Two metrics keep independent policies.
  expect(
    Result.isSuccess(
      decodeRequest({
        ...blueUnder200('all'),
        order: { direction: 'asc', kind: 'metric', members: 'matching', metric: 'rating' },
      }),
    ),
  ).toBe(true);
});

it('structured text never carries U+0000, which PostgreSQL cannot store', () => {
  const nul = STRUCTURED_KEY_SEPARATOR;
  const rejected = [
    { ...shirt, codes: [{ ...historicalCode, target: `pro${nul}duct` }] },
    { ...shirt, codes: [{ ...historicalCode, value: `old${nul}0042` }] },
    { ...shirt, fields: [{ role: 'title', text: `Triko${nul}Basic` }] },
    { ...shirt, members: [{ ...redMember, fields: [{ role: 'variant-label', text: `červené${nul}M` }] }] },
    { ...shirt, members: [{ ...redMember, key: `variant${nul}red` }] },
  ];
  expect(rejected.map((input) => Result.isFailure(decodeStructured(input)))).toStrictEqual(rejected.map(() => true));
});

it.effect('a code target with U+0000 is a typed invalid document before anything is staged', () =>
  Effect.gen(function* verifyNulRefusal() {
    const store = makeInMemoryCoreSearchProjectionStore([structuredRegistration]);
    yield* store.rebuildGeneration(begin, worker);
    const poisoned = structuredDocument('p1', {
      ...shirt,
      codes: [{ ...historicalCode, target: `pro${STRUCTURED_KEY_SEPARATOR}duct` }],
    });
    const refused = yield* Effect.flip(store.rebuildGeneration(stage([poisoned]), worker));
    expect(Predicate.isTagged(refused, 'CoreSearchProjectionInvalid')).toBe(true);
    const change = yield* Effect.flip(
      decodeCoreSearchProjectionMutationEffect({ document: poisoned, kind: 'upsert', projection }),
    );
    expect(Predicate.isTagged(change, 'CoreSearchProjectionInvalid')).toBe(true);
    // Nothing was staged: the same page number still accepts the clean document.
    const staged = yield* store.rebuildGeneration(stage([structuredDocument('p1', shirt)]), worker);
    expect(staged.documentCount).toBe(1);
  }),
);

const unknownSlice = Schema.decodeSync(CoreSearchProjectionUnitSchema)({
  ...unit,
  projection: { ...projection, sliceKey: 'store-one/de' },
});
const keywordsProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  ...profileInput,
  roles: [...profileInput.roles, { key: 'keywords', typo: false, weightClass: 'D' }],
});
const sliceStage = (target: typeof unit, key: string, document: ReturnType<typeof plainDocument>) => ({
  ...target,
  documents: [document],
  generationKey: key,
  kind: 'stage',
  page: 0,
});

it.effect('slices of one writer and source keep their own profile, pinned to their generation', () =>
  Effect.gen(function* verifySliceProfiles() {
    const english = { ...unit, projection: englishUnit.projection };
    const englishKey = '20000000-0000-4000-8000-000000000002';
    const profiles = new Map([
      [decodedUnit.projection.sliceKey, profile],
      [englishUnit.projection.sliceKey, englishProfile],
    ]);
    const registration: CoreSearchProjectionRegistration = {
      ...plainRegistration,
      structured: {
        lexicalScope: ({ projection: identity }) =>
          identity.sliceKey === englishUnit.projection.sliceKey
            ? { ...lexicalScope, actualLanguage: 'en' }
            : lexicalScope,
        profile: ({ projection: identity }) => profiles.get(identity.sliceKey),
      },
    };
    // One registration answers both slices with different profiles.
    const czechBinding = Result.getOrThrow(resolveCoreSearchStructuredProfile(registration, decodedUnit));
    const englishBinding = Result.getOrThrow(resolveCoreSearchStructuredProfile(registration, englishUnit));
    expect(czechBinding?.profile.language).toBe('cs');
    expect(englishBinding?.profile.language).toBe('en');
    expect(czechBinding?.fingerprint).toBe(coreSearchStructuredProfileFingerprint(profileInput));
    expect(englishBinding?.fingerprint).not.toBe(czechBinding?.fingerprint);
    expect(reason(resolveCoreSearchStructuredProfile(registration, unknownSlice))).toBe(
      'Core Search structured registration has no profile for this projection unit',
    );

    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    yield* store.rebuildGeneration(begin, worker);
    yield* store.rebuildGeneration({ ...begin, ...english, generationKey: englishKey }, worker);
    const czechStaged = yield* store.rebuildGeneration(stage([structuredDocument('p1', shirt)]), worker);
    const englishStaged = yield* store.rebuildGeneration(
      sliceStage(english, englishKey, structuredDocument('p1', shirt)),
      worker,
    );
    yield* store.rebuildGeneration(activate(czechStaged), worker);
    yield* store.rebuildGeneration({ ...activate(englishStaged), ...english, generationKey: englishKey }, worker);

    // The Czech profile gains a role: only the Czech slice is stale.
    profiles.set(decodedUnit.projection.sliceKey, keywordsProfile);
    const change = (target: typeof projection, changeKey: string) => ({
      changeKey,
      mutation: {
        document: { ...structuredDocument('p1', { ...shirt, codes: [] }), projectionVersion: '11' },
        kind: 'upsert',
        projection: target,
      },
    });
    const stale = yield* Effect.flip(store.applyChange(change(projection, 'change-cs'), worker));
    expect(stale.reason).toBe(
      'Core Search structured profile differs from the one pinned to this generation; rebuild the slice',
    );
    yield* store.applyChange(change(english.projection, 'change-en'), worker);
    expect((yield* store.readGeneration(english, scope)).latestProjectionVersion).toBe('11');
    expect((yield* store.readGeneration(unit, scope)).latestProjectionVersion).toBe('10');

    const rebuildKey = '20000000-0000-4000-8000-000000000003';
    const current = yield* store.readGeneration(unit, scope);
    const rebegin = {
      ...begin,
      expectedActiveRevision: current.activeRevision,
      expectedInvalidationRevision: current.invalidationRevision,
      generationKey: rebuildKey,
      rebuildVersion: '20',
    };
    yield* store.rebuildGeneration(rebegin, worker);
    // A generation that begins under the new profile stages documents that use the new role,
    // and cannot be activated once the resolved profile moves away from the pinned one.
    const restaged = yield* store.rebuildGeneration(
      sliceStage(
        unit,
        rebuildKey,
        structuredDocument('p1', { ...shirt, fields: [...shirt.fields, { role: 'keywords', text: 'bavlna' }] }),
      ),
      worker,
    );
    expect(restaged.documentCount).toBe(1);
    profiles.set(decodedUnit.projection.sliceKey, profile);
    const repinned = yield* Effect.flip(
      store.rebuildGeneration(
        {
          ...activate(restaged),
          expectedActiveRevision: rebegin.expectedActiveRevision,
          expectedInvalidationRevision: rebegin.expectedInvalidationRevision,
          generationKey: rebuildKey,
        },
        worker,
      ),
    );
    expect(repinned.reason).toBe(
      'Core Search structured profile differs from the one pinned to this generation; rebuild the slice',
    );
  }),
);

it('dictionary keys and scope prefixes are unambiguous', () => {
  expect(structuredValueKey('color', 'red')).toBe('color\u0000red');
  expect(structuredFacetUnitKey('length', 'cm')).toBe('length\u0000cm');
  expect(structuredValueKey('a', 'b.c')).not.toBe(structuredValueKey('a.b', 'c'));
  expect(structuredId36(35)).toBe('z');
  expect(structuredId36('36')).toBe('10');
  expect(structuredId36(9_007_199_254_740_993n)).toBe('2gosa7pa2gx');
  expect(structuredScopePrefix('17')).toBe('h|');
  expect(new TextEncoder().encode(structuredScopePrefix('9223372036854775807')).byteLength).toBe(
    STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  );
  expect(structuredId36(2_147_483_647).length + 2).toBe(STRUCTURED_MAX_FACET_MARKER_BYTES);
  expect(structuredScopePrefix('1').startsWith(structuredScopePrefix('17'))).toBe(false);
  expect(structuredScopePrefix('17').startsWith(structuredScopePrefix('1'))).toBe(false);
});

it('pins only a strictly decoded profile and lexical scope for the unit', () => {
  const binding = Result.getOrThrow(resolveCoreSearchStructuredProfile(structuredRegistration, decodedUnit));
  expect(binding?.fingerprint).toBe(coreSearchStructuredProfileFingerprint(profile));
  expect(binding?.slicePin).toBe(coreSearchStableJson(lexicalScope));
  const excessProfile = { lexicalScope: () => lexicalScope, profile: () => ({ ...profile, configRevision: '1' }) };
  const invalid = [
    excessProfile,
    ...[
      undefined,
      {
        ...lexicalScope,
        tenantId: Schema.decodeUnknownSync(LexicalScopeSchema)({ ...lexicalScope, tenantId: 'other' }).tenantId,
      },
      { ...lexicalScope, actualLanguage: 'en' as const },
      { ...lexicalScope, extra: true },
    ].map((candidate) => ({ lexicalScope: () => candidate, profile: () => profile })),
  ];
  expect(
    invalid.map((structured) => {
      const result = resolveCoreSearchStructuredProfile({ structured }, decodedUnit);
      return Result.isFailure(result) && Schema.is(CoreSearchProjectionInvalid)(result.failure);
    }),
  ).toStrictEqual(invalid.map(() => true));
  expect(reason(resolveCoreSearchStructuredProfile({ structured: excessProfile }, decodedUnit))).toBe(
    'Core Search structured registration declares an invalid profile',
  );
});

it('restricts slice readability by tenant, storefront, or legal entity', () => {
  const legalEntityId = '50000000-0000-4000-8000-000000000001';
  const otherEntityId = '50000000-0000-4000-8000-000000000002';
  const principal = (entity: string, storefront?: string): OperationalScope => {
    const fields = {
      ...scope,
      authenticationNamespaceId: '50000000-0000-4000-8000-000000000003',
      authMethod: 'oauth_client',
      legalEntityId: entity,
    };
    const input =
      storefront === undefined
        ? fields
        : { ...fields, trustedStorefrontChannel: 'B2C', trustedStorefrontId: storefront };
    return { ...scope, ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(input) };
  };
  const ontos = { actualLanguage: 'cs', consumer: 'ontos-search', consumerScope: 'catalog', tenantId };
  const decode = Schema.decodeUnknownSync(LexicalScopeSchema);
  expect(coreSearchStructuredSliceReadable(lexicalScope, scope)).toBe(true);
  expect(coreSearchStructuredSliceReadable(lexicalScope, principal(legalEntityId, storefrontId))).toBe(true);
  expect(coreSearchStructuredSliceReadable(lexicalScope, principal(legalEntityId, 'storefront-b'))).toBe(false);
  expect(coreSearchStructuredSliceReadable(decode({ ...lexicalScope, tenantId: 'other' }), scope)).toBe(false);
  expect(coreSearchStructuredSliceReadable(decode(ontos), scope)).toBe(true);
  const restricted = decode({ ...ontos, legalEntityId });
  expect(coreSearchStructuredSliceReadable(restricted, scope)).toBe(false);
  expect(coreSearchStructuredSliceReadable(restricted, principal(legalEntityId))).toBe(true);
  expect(coreSearchStructuredSliceReadable(restricted, principal(otherEntityId))).toBe(false);
});

it('rejects PostgreSQL-incompatible text without rejecting a literal replacement character', () => {
  const cursor = {
    activeRevision: '4',
    fingerprint: 'c'.repeat(64),
    invalidationRevision: '2',
    key: { k1: 0, k2: 0, k3: 'basic', k4: 'Basic', k5: 'p1' },
    scopeId: '17',
    version: 1,
  };
  const checks = (text: string) =>
    [
      decodeRequest({ ...browse, filters: [{ facet: 'length', kind: 'range', unit: text }] }),
      decodeRequest({ ...browse, counts: [{ facet: 'length', kind: 'range', unit: text }] }),
      decodeRequest({ ...browse, filters: [{ facet: 'color', kind: 'terms', values: [text] }] }),
      decodeRequest({ ...browse, codes: { ...codes, probes: [text] } }),
      Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema)({
        ...shirt,
        members: shirt.members.map((member, index) => (index === 0 ? { ...member, key: text } : member)),
      }),
      ...(['k3', 'k4', 'k5'] as const).map((part) =>
        decodeRequest({ ...browse, after: { ...cursor, key: { ...cursor.key, [part]: text } } }),
      ),
      decodeRequest({ ...browse, codes, order: { ...relevance, adjustments: [pin(text, 0)] } }),
      decodeRequest({
        ...browse,
        codes,
        order: { ...relevance, adjustments: [{ ...boost(1), selector: { kind: 'resources', resourceIds: [text] } }] },
      }),
      decodeRequest({
        ...browse,
        lexical: {
          query: text,
          request: {
            policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
            rules: [],
            scope: lexicalScope,
            slots: [{ alternatives: [{ kind: 'token', text: 'triko' }], id: 's0' }],
          },
        },
      }),
    ].map((result) => Result.isSuccess<unknown, Schema.SchemaError>(result));
  expect(checks('�')).toStrictEqual(Array.from({ length: 11 }, () => true));
  expect(checks('\uD800')).toStrictEqual(Array.from({ length: 11 }, () => false));
  expect(checks(STRUCTURED_KEY_SEPARATOR)).toStrictEqual(Array.from({ length: 11 }, () => false));
});

it.effect('refuses unstorable outer text and leaves the stage page available for retry', () =>
  Effect.gen(function* verifyRetry() {
    const valid = structuredDocument('p1', shirt);
    yield* Effect.forEach(
      [
        { ...valid, title: `Acme${STRUCTURED_KEY_SEPARATOR}Basic` },
        structuredDocument('r\uD800', shirt),
        ...[STRUCTURED_KEY_SEPARATOR, '\uD800'].flatMap((text) => [
          { ...valid, searchableText: [text] },
          { ...valid, facets: [{ key: 'test.facet', values: [text] }] },
          { ...valid, metadata: [{ key: 'test.metadata', kind: 'string' as const, value: text }] },
        ]),
      ],
      (document) =>
        Effect.gen(function* verifyStage() {
          const store = makeInMemoryCoreSearchProjectionStore([structuredRegistration]);
          yield* store.rebuildGeneration(begin, worker);
          const error = yield* Effect.flip(store.rebuildGeneration(stage([document]), worker));
          expect(Schema.is(CoreSearchProjectionInvalid)(error)).toBe(true);
          expect(error.reason).toBe('Core Search structured document holds text PostgreSQL cannot store');
          const staged = yield* store.rebuildGeneration(stage([valid]), worker);
          expect(staged.documentCount).toBe(1);
        }),
      { discard: true },
    );
  }),
);

const resolve = (field: keyof typeof morphologyIdentityInput, text: string) =>
  resolveCoreSearchStructuredProfile(
    {
      ...structuredRegistration,
      structured: {
        lexicalScope: () => lexicalScope,
        profile: () => ({
          ...profile,
          analyzer: { identity: { ...morphologyIdentity, [field]: text }, kind: 'morphology' },
        }),
      },
    },
    decodedUnit,
  );

it('checks every morphology identity string when resolving a structured registration', () => {
  const fields = ['analyzerId', 'analyzerVersion', 'dictionaryId', 'dictionaryVersion'] as const;
  expect(fields.map((field) => Result.isSuccess(resolve(field, 'v�1')))).toStrictEqual([true, true, true, true]);
  for (const text of ['v\u00001', 'v\uD800']) {
    expect(fields.map((field) => reason(resolve(field, text)))).toStrictEqual(
      fields.map(() => 'Core Search structured registration declares an invalid profile'),
    );
  }
});

const remove = (resourceId: string) => ({
  kind: 'delete',
  projection,
  projectionVersion: '11',
  ref: plainDocument(resourceId).ref,
});

it.effect('rejects invalid change keys before the fence and invalid delete IDs after it', () =>
  Effect.gen(function* verifyFences() {
    const store = makeInMemoryCoreSearchProjectionStore([structuredRegistration]);
    yield* store.rebuildGeneration(begin, worker);
    const staged = yield* store.rebuildGeneration(stage([structuredDocument('r�x', shirt)]), worker);
    yield* store.rebuildGeneration(activate(staged), worker);
    const before = yield* store.readGeneration(unit, scope);
    yield* Effect.forEach(
      ['event\u00001', 'event\uD800'],
      (changeKey) =>
        Effect.gen(function* verifyKey() {
          const invalidation = yield* Effect.flip(store.invalidate({ ...unit, changeKey }, worker));
          expect(Schema.is(CoreSearchProjectionInvalid)(invalidation)).toBe(true);
          const change = yield* Effect.flip(store.applyChange({ changeKey, mutation: remove('r�x') }, worker));
          expect(Schema.is(CoreSearchProjectionInvalid)(change)).toBe(true);
          expect(yield* store.readGeneration(unit, scope)).toStrictEqual(before);
        }),
      { discard: true },
    );
    const changeKey = 'event�1';
    const rejected = yield* Effect.flip(store.applyChange({ changeKey, mutation: remove('r\u0000x') }, worker));
    expect(Schema.is(CoreSearchProjectionInvalid)(rejected)).toBe(true);
    const after = yield* store.readGeneration(unit, scope);
    expect(after.activeRevision).toBe(before.activeRevision);
    expect(after.invalidationRevision).not.toBe(before.invalidationRevision);
    yield* store.applyChange({ changeKey, mutation: remove('r�x') }, worker);
    const accepted = yield* store.readGeneration(unit, scope);
    expect(accepted.activeRevision).not.toBe(before.activeRevision);
    expect(accepted.latestProjectionVersion).toBe('11');
  }),
);

it.effect('enforces the PostgreSQL positive bigint bound on projection and rebuild versions', () =>
  Effect.gen(function* verifyVersions() {
    const store = makeInMemoryCoreSearchProjectionStore([structuredRegistration]);
    const max = '9223372036854775807';
    const overflow = '9223372036854775808';
    const rejectedBegin = yield* Effect.flip(store.rebuildGeneration({ ...begin, rebuildVersion: overflow }, worker));
    expect(Schema.is(CoreSearchProjectionInvalid)(rejectedBegin)).toBe(true);
    yield* store.rebuildGeneration({ ...begin, rebuildVersion: max }, worker);
    const document = structuredDocument('p1', shirt);
    const rejectedStage = yield* Effect.flip(
      store.rebuildGeneration(stage([{ ...document, projectionVersion: overflow }]), worker),
    );
    expect(Schema.is(CoreSearchProjectionInvalid)(rejectedStage)).toBe(true);
    const staged = yield* store.rebuildGeneration(stage([{ ...document, projectionVersion: max }]), worker);
    yield* store.rebuildGeneration(activate(staged), worker);
    const state = yield* store.readGeneration(unit, scope);
    expect(state.latestProjectionVersion).toBe(max);
    expect(state.rebuildVersion).toBe(max);
  }),
);
