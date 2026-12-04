import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchAttributeDefinitionRefSchema,
  catalogSearchRefKey,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { discoveryFieldRole } from '../../src/configuration/policy/profile.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { buildDiscoveryDocument, discoveryDocumentDigest } from '../../src/projection/document/build.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '2');
const variantRef = ref('variant', '3');
const definitionRef = ref('attribute-definition', '7');
const historicalAndCurrentSku = {
  comparisonKey: 'AB-0012',
  sourceRevision: 4,
  target: { kind: 'VARIANT', variantRef },
  uses: ['LOOKUP'],
};
const member = {
  axes: [
    {
      definitionRef,
      definitionRevision: 1,
      values: [
        { uses: ['FACET'], value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'red' } },
        { uses: ['MATCH'], value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'blue' } },
      ],
    },
  ],
  codes: [
    { ...historicalAndCurrentSku, _tag: 'CURRENT_SKU' },
    { ...historicalAndCurrentSku, _tag: 'HISTORICAL_SKU', comparisonKey: 'OLD-0012' },
  ],
  effectiveValues: [],
  identityUses: ['DISPLAY'],
  lifecycle: 'ACTIVE',
  packages: [],
  productRef,
  revision: 1,
  variantRef,
};
const family = { digest: 'a'.repeat(64), state: 'PRESENT' };
const empty = { ...family, state: 'ESTABLISHED_EMPTY' };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [], revision: { assignments: 0, hierarchy: 0 } },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: 'cs-CZ',
  productRef,
  productValues: [],
  title: { locale: 'cs-CZ', revision: 1, text: 'Nářadí' },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [member],
  vector: {
    attributes: family,
    brand: empty,
    classification: { assignments: 0, hierarchy: 0 },
    codes: family,
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: empty,
    members: family,
    packages: empty,
    product: 1,
    publicFields: family,
  },
};
const makeProfile = (keys: readonly string[], language = 'cs') =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' })({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 1,
    language,
    metrics: ['price'],
    roles: keys.map((key) => ({ key, typo: false, weightClass: 'A' })),
  });
const lexicalScope = Schema.decodeUnknownSync(LexicalScopeSchema, { onExcessProperty: 'error' })({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId,
});
const coverageId = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema);
const buildId = coverageId('99999999-9999-4999-8999-999999999999');
const seal = {
  catalogBasis: 'catalog-1',
  classificationBasis: 'classification-1',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: buildId,
  sliceBasisKey: 'slice-1',
  validFrom: '2026-01-01T00:00:00.000Z',
  validUntil: '2026-02-01T00:00:00.000Z',
};
const decodeReceipt = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema, { onExcessProperty: 'error' });
const stagedPage = { buildId, includedProductRefs: [productRef], outcome: 'STAGED', pageOrdinal: 0, step: 'PAGE' };
const page = (overrides = {}) => {
  const receipt = decodeReceipt({ ...stagedPage, ...overrides });
  expect(receipt.step).toBe('PAGE');
  return { buildId, pageOrdinal: 0, receipt, step: 'PAGE' } as const;
};
const profile = makeProfile(['t', 'v']);
const bindingFor = (selectedProfile = profile, scope = lexicalScope) => ({
  fingerprint: coreSearchStructuredProfileFingerprint(selectedProfile),
  lexicalScope: scope,
  profile: selectedProfile,
  slicePin: coreSearchStableJson(scope),
});
const input = {
  binding: bindingFor(),
  coverage: page(),
  facetOptions: { attributes: [], axes: [], brand: true, categories: true, variantAxes: true },
  languageTag: 'cs-CZ',
  lexicalAttributeRefs: [],
  projectionVersion: '1',
  row: candidate,
};

it.effect('indexes only positively covered candidates from matching PAGE and PATCH receipts', () =>
  Effect.gen(function* verifyDocument() {
    expect(yield* buildDiscoveryDocument({ ...input, coverage: null })).toBeNull();
    expect(
      yield* buildDiscoveryDocument({
        ...input,
        coverage: page({ includedProductRefs: [{ ...productRef, tenantId: ref('product', '9').resourceId }] }),
      }),
    ).toBeNull();
    expect(yield* buildDiscoveryDocument({ ...input, row: { _tag: 'NOT_FOUND', productRef } })).toBeNull();
    expect(
      yield* buildDiscoveryDocument({ ...input, coverage: page({ buildId: ref('product', '8').resourceId }) }),
    ).toBeNull();
    expect(yield* buildDiscoveryDocument({ ...input, coverage: page({ pageOrdinal: 1 }) })).toBeNull();
    const patch = {
      includedProductRefs: [productRef],
      outcome: 'STAGED',
      partOrdinal: 0,
      patchId: buildId,
      step: 'PATCH',
    };
    const patchInput = {
      ...input,
      coverage: { partOrdinal: 0, patchId: buildId, receipt: decodeReceipt(patch), step: 'PATCH' } as const,
    };
    expect((yield* buildDiscoveryDocument(patchInput))?.sourceRevision).toBe(candidate.docDigest);
    expect(
      yield* buildDiscoveryDocument({ ...patchInput, coverage: { ...patchInput.coverage, partOrdinal: 1 } }),
    ).toBeNull();
    expect(
      yield* buildDiscoveryDocument({
        ...patchInput,
        coverage: { ...patchInput.coverage, patchId: coverageId(ref('product', '8').resourceId) },
      }),
    ).toBeNull();
    const terminal = decodeReceipt({ includedProductRefs: [productRef], outcome: 'SEALED', seal, step: 'PATCH' });
    expect(
      (yield* buildDiscoveryDocument({ ...patchInput, coverage: { ...patchInput.coverage, receipt: terminal } }))
        ?.sourceRevision,
    ).toBe(candidate.docDigest);
    const document = yield* buildDiscoveryDocument(input);
    expect(document?.sourceRevision).toBe(candidate.docDigest);
  }),
);

it.effect('keeps match and facet uses independent and retains exact code attribution', () =>
  Effect.gen(function* verifyDocument() {
    const document = yield* buildDiscoveryDocument(input);
    const structured = document?.structured;
    expect(structured?.members).toMatchObject([
      {
        fields: [{ role: 'v', text: 'blue' }],
        metrics: [{ key: 'price', value: { kind: 'unknown' } }],
      },
    ]);
    expect(structured?.members[0]?.facets).toEqual([
      {
        facet: facetKeyOf({ definitionRef, kind: 'axis' }),
        values: [{ kind: 'term', value: facetTermOf({ kind: 'text', text: 'red' }) }],
      },
    ]);
    expect(structured?.members[0]?.fields).toEqual([{ role: 'v', text: 'blue' }]);
    const target = coreSearchStableJson({ display: true, target: historicalAndCurrentSku.target });
    expect(structured?.codes).toMatchObject([
      { kind: 'sku', member: `display/${catalogSearchRefKey(variantRef)}`, state: 'current', target, value: 'AB-0012' },
      {
        kind: 'sku',
        member: `display/${catalogSearchRefKey(variantRef)}`,
        state: 'historical',
        target,
        value: 'OLD-0012',
      },
    ]);
    if (structured !== undefined && document !== null) {
      expect(coreSearchStructuredDocumentViolation(structured, profile)).toBeUndefined();
      expect(discoveryDocumentDigest(document)).toMatch(/^[a-f0-9]{64}$/u);
    }
  }),
);

it.effect('rejects oversize rows and Core member field bounds without truncating', () =>
  Effect.gen(function* verifyDocument() {
    const oversize = yield* buildDiscoveryDocument({ ...input, row: { _tag: 'OVERSIZE', productRef } }).pipe(
      Effect.flip,
    );
    expect(oversize.reason).toBe('OVERSIZE');
    const row = {
      ...candidate,
      variants: [
        {
          ...member,
          axes: [
            {
              definitionRef,
              definitionRevision: 1,
              values: [
                {
                  uses: ['MATCH'],
                  value: {
                    kind: 'TEXT',
                    language: { kind: 'NONLINGUISTIC' },
                    text: 'x'.repeat(1001),
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const violation = yield* buildDiscoveryDocument({ ...input, row }).pipe(Effect.flip);
    expect(violation.reason).toBe('UNREPRESENTABLE');
  }),
);

const withMember = (overrides: {
  readonly axes?: readonly unknown[];
  readonly codes?: readonly unknown[];
  readonly effectiveValues?: readonly unknown[];
  readonly identityUses?: readonly string[];
}) => ({
  ...candidate,
  variants: [{ ...member, ...overrides }],
  vector: { ...candidate.vector, packages: family },
});
const currentSku = { ...historicalAndCurrentSku, _tag: 'CURRENT_SKU' };
const gtin = {
  _tag: 'CONFIRMED_GTIN',
  digits: '4006381333931',
  sourceRevision: 3,
  target: currentSku.target,
  uses: ['LOOKUP'],
};

it.effect('admits only LOOKUP for exact SKU and confirmed GTIN', () =>
  Effect.gen(function* verifyCodeUses() {
    yield* Effect.forEach(['MATCH', 'DISPLAY', 'LOOKUP'], (use) =>
      Effect.gen(function* verifyUse() {
        const granted = { ...currentSku, uses: [use] };
        const sku = use === 'DISPLAY' ? { ...granted, displayCode: 'ab-0012' } : granted;
        const document = yield* buildDiscoveryDocument({
          ...input,
          row: withMember({ codes: [sku, { ...gtin, uses: [use] }] }),
        });
        const key = `display/${catalogSearchRefKey(variantRef)}`;
        const target = coreSearchStableJson({ display: true, target: currentSku.target });
        expect(document?.structured?.codes).toEqual(
          use === 'LOOKUP'
            ? [
                { kind: 'sku', member: key, state: 'current', target, value: currentSku.comparisonKey },
                { kind: 'gtin', member: key, state: 'current', target, value: gtin.digits },
              ]
            : [],
        );
      }),
    );
  }),
);

it.effect('carries identity and package disclosure independently of matching and spelling', () =>
  Effect.gen(function* verifyDisclosure() {
    const packageRef = ref('package-definition', '5');
    const option = { contentRevision: 5, definitionRef: packageRef, role: 'SELECTABLE_OPTION', roleRevision: 2 };
    const optionTarget = { contentRevision: 5, definitionRef: packageRef, kind: 'PACKAGE_OPTION', roleRevision: 2 };
    const levelRef = ref('package-definition', '6');
    const level = { contentRevision: 3, definitionRef: levelRef, role: 'PACKAGE_LEVEL', uses: ['DISPLAY'] };
    const levelTarget = { contentRevision: 3, definitionRef: levelRef, kind: 'PACKAGE_LEVEL' };
    const disclosures = [
      { identityDisplay: true, roleDisplay: true },
      { identityDisplay: false, roleDisplay: true },
      { identityDisplay: true, roleDisplay: false },
    ];
    yield* Effect.all(
      disclosures.map((disclosure) =>
        Effect.gen(function* verifyGrants() {
          const { identityDisplay, roleDisplay } = disclosure;
          const identityUses = identityDisplay ? ['DISPLAY'] : ['MATCH'];
          const target = coreSearchStableJson({ display: identityDisplay, target: currentSku.target });
          const variants = {
            ...member,
            identityUses,
            packages: [{ ...option, uses: roleDisplay ? ['DISPLAY'] : ['MATCH'] }, level],
          };
          const row = {
            ...candidate,
            variants: [
              {
                ...variants,
                codes: [
                  currentSku,
                  {
                    ...currentSku,
                    comparisonKey: 'PACK-12',
                    displayCode: 'pack-12',
                    target: optionTarget,
                    uses: ['LOOKUP', 'DISPLAY'],
                  },
                  { ...gtin, target: levelTarget },
                  { ...currentSku, _tag: 'HISTORICAL_SKU', comparisonKey: 'OLD-PACK', target: optionTarget },
                ],
              },
            ],
            vector: { ...candidate.vector, packages: family },
          };
          const document = yield* buildDiscoveryDocument({ ...input, row });
          const key = `${identityDisplay ? 'display' : 'internal'}/${catalogSearchRefKey(variantRef)}`;
          const optionDisplay = identityDisplay && roleDisplay;
          const packagePayload = coreSearchStableJson({ display: optionDisplay, target: optionTarget });
          expect(document?.structured?.members.map((entry) => entry.key)).toEqual([key]);
          expect(document?.structured?.codes).toEqual([
            { kind: 'sku', member: key, state: 'current', target, value: 'AB-0012' },
            { kind: 'sku', member: key, state: 'current', target: packagePayload, value: 'PACK-12' },
            {
              kind: 'gtin',
              member: key,
              state: 'current',
              target: coreSearchStableJson({ display: identityDisplay, target: levelTarget }),
              value: gtin.digits,
            },
            ...(optionDisplay
              ? [{ kind: 'sku', member: key, state: 'historical', target: packagePayload, value: 'OLD-PACK' }]
              : []),
          ]);
          const witness = yield* buildDiscoveryDocument({ ...input, row: withMember({ codes: [], identityUses }) });
          expect(witness?.structured?.members.map((entry) => entry.key)).toEqual([key]);
          expect(witness?.structured?.codes).toEqual([]);
        }),
      ),
    );
  }),
);

it.effect('keeps lexical ATTRIBUTE opt-in exact even when short roles collide', () =>
  Effect.gen(function* verifyAttributes() {
    const other = { ...definitionRef, resourceId: '77777777-7777-4888-8888-888888888888' };
    const role = discoveryFieldRole({ definitionRef, kind: 'ATTRIBUTE' });
    expect(discoveryFieldRole({ definitionRef: other, kind: 'ATTRIBUTE' })).toBe(role);
    const values = [definitionRef, other].map((definition, index) => ({
      definitionRef: definition,
      definitionRevision: 1,
      scope: 'B2C_GUEST_DISCOVERY',
      sourceLevel: 'PRODUCT',
      sourceRevision: 6,
      uses: ['MATCH'],
      value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: index === 0 ? 'alpha' : 'beta' },
    }));
    const options = {
      ...input,
      binding: bindingFor(makeProfile([role, 'v'])),
      lexicalAttributeRefs: [
        Schema.decodeUnknownSync(CatalogSearchAttributeDefinitionRefSchema, { onExcessProperty: 'error' })(
          definitionRef,
        ),
      ],
    };
    const product = yield* buildDiscoveryDocument({
      ...options,
      row: { ...candidate, productValues: values, variants: [], vector: { ...candidate.vector, members: empty } },
    });
    expect(product?.structured?.fields).toEqual([{ role, text: 'alpha' }]);
    const recorded = yield* buildDiscoveryDocument({
      ...options,
      row: withMember({ axes: [], effectiveValues: values }),
    });
    expect(recorded?.structured?.members[0]?.fields).toEqual([{ role, text: 'alpha' }]);
  }),
);

it.effect('binds covered rows to the destination tenant, full tag and analyzer language', () =>
  Effect.gen(function* verifySlice() {
    const enBinding = bindingFor(makeProfile(['t', 'v'], 'en'), { ...lexicalScope, actualLanguage: 'en' });
    const localized = (locale: string) => ({ ...candidate, locale, title: { ...candidate.title, locale } });
    const foreign = { ...productRef, tenantId: ref('product', '8').resourceId };
    const foreignRow = {
      ...candidate,
      productRef: foreign,
      variants: [],
      vector: { ...candidate.vector, members: empty },
    };
    yield* Effect.forEach(
      [
        { ...input, coverage: page({ includedProductRefs: [foreign] }), row: foreignRow },
        { ...input, row: localized('en-US') },
        { ...input, binding: enBinding, languageTag: 'en-US', row: localized('en-GB') },
        { ...input, languageTag: 'en-US', row: localized('en-US') },
      ],
      (fixture) =>
        Effect.gen(function* rejectMismatch() {
          expect((yield* buildDiscoveryDocument(fixture).pipe(Effect.flip)).reason).toBe('SLICE_MISMATCH');
        }),
    );
    expect(
      (yield* buildDiscoveryDocument({ ...input, binding: enBinding, languageTag: 'en-US', row: localized('en-US') }))
        ?.sourceRevision,
    ).toBe(candidate.docDigest);
  }),
);

const label = (text: string, use = 'MATCH') => ({ locale: candidate.locale, revision: 1, text, uses: [use] });

it.effect('indexes exact-locale direct and ancestor category labels only with both MATCH grants and role c', () =>
  Effect.gen(function* verifyCategories() {
    const direct = ref('product-category', '4');
    const revision = { assignments: 1, hierarchy: 1 };
    const row = {
      ...candidate,
      categories: {
        ancestors: [
          {
            ancestorRef: ref('product-category', '5'),
            label: label('Ancestor'),
            uses: ['MATCH'],
            viaDirectCategories: [direct],
          },
        ],
        direct: [
          { categoryRef: direct, label: label('Direct'), uses: ['MATCH'] },
          { categoryRef: ref('product-category', '6'), label: label('Display only', 'DISPLAY'), uses: ['MATCH'] },
          { categoryRef: ref('product-category', '8'), label: label('Facet path'), uses: ['FACET'] },
        ],
        revision,
      },
      vector: { ...candidate.vector, classification: revision },
    };
    const enabled = yield* buildDiscoveryDocument({ ...input, binding: bindingFor(makeProfile(['c', 't', 'v'])), row });
    expect(enabled?.structured?.fields.filter(({ role }) => role === 'c')).toEqual([
      { role: 'c', text: 'Direct' },
      { role: 'c', text: 'Ancestor' },
    ]);
    const disabled = yield* buildDiscoveryDocument({ ...input, row });
    expect(disabled?.structured?.fields).toEqual([{ role: 't', text: candidate.title.text }]);
  }),
);

it.effect('requires MATCH separately on the brand assignment and localized label', () =>
  Effect.gen(function* verifyBrand() {
    const grants = [
      { assignment: 'FACET', text: 'MATCH' },
      { assignment: 'MATCH', text: 'DISPLAY' },
      { assignment: 'MATCH', text: 'MATCH' },
    ];
    yield* Effect.all(
      grants.map((grant) =>
        Effect.gen(function* verifyGrants() {
          const { assignment, text } = grant;
          const brand = {
            brandRef: ref('brand', '5'),
            kind: 'ASSIGNED',
            label: label('Brand', text),
            revision: 1,
            uses: [assignment],
          };
          const row = { ...candidate, brand, vector: { ...candidate.vector, brand: family } };
          const document = yield* buildDiscoveryDocument({
            ...input,
            binding: bindingFor(makeProfile(['b', 't', 'v'])),
            row,
          });
          expect(document?.structured?.fields.filter(({ role }) => role === 'b')).toEqual(
            assignment === 'MATCH' && text === 'MATCH' ? [{ role: 'b', text: 'Brand' }] : [],
          );
        }),
      ),
    );
  }),
);
