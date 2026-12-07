import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchAttributeDefinitionRefSchema,
  catalogSearchRefKey,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CoreSearchProjectionHit } from '@app/core-runtime';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  compareCoreSearchText,
  coreSearchStableJson,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { discoveryFieldRole } from '../../src/configuration/policy/profile.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import {
  buildDiscoveryDocument,
  decodeDiscoveryDirectCategoryIds,
  decodeDiscoveryMatchSources,
  discoveryDocumentDigest,
} from '../../src/projection/document/build.ts';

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
    const sources = document === null ? undefined : decodeDiscoveryMatchSources(document);
    expect(sources?.fields.find(({ role }) => role === 'v')).toMatchObject({
      definition: { ref: definitionRef, revision: 1 },
      member: { identityUses: ['DISPLAY'], ref: variantRef },
      ownerRef: variantRef,
      revision: 1,
      sourceUses: ['MATCH'],
      text: 'blue',
    });
    expect(sources?.codes.map(({ code }) => code.uses)).toEqual([['LOOKUP'], ['LOOKUP']]);
    expect(sources?.codes.map(({ code }) => ('comparisonKey' in code ? code.comparisonKey : undefined))).toEqual(
      expect.arrayContaining(['AB-0012', 'OLD-0012']),
    );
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
  readonly revision?: number;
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
          const sources = document === null ? undefined : decodeDiscoveryMatchSources(document);
          expect(
            sources?.codes.find(({ code }) => code.target.kind === 'PACKAGE_OPTION' && 'displayCode' in code),
          ).toMatchObject({
            code: { displayCode: 'pack-12', target: optionTarget, uses: ['LOOKUP', 'DISPLAY'] },
            member: { identityUses, ref: variantRef },
            package: { ...option, uses: roleDisplay ? ['DISPLAY'] : ['MATCH'] },
          });
          expect(sources?.codes.find(({ code }) => 'digits' in code)).toMatchObject({
            code: { sourceRevision: gtin.sourceRevision, target: levelTarget, uses: ['LOOKUP'] },
            package: level,
          });
          const witness = yield* buildDiscoveryDocument({ ...input, row: withMember({ codes: [], identityUses }) });
          expect(witness?.structured?.members.map((entry) => entry.key)).toEqual([key]);
          expect(witness?.structured?.codes).toEqual([]);
        }),
      ),
    );
  }),
);

const label = (text: string, use = 'MATCH') => ({ locale: candidate.locale, revision: 1, text, uses: [use] });

const matchSourcePrefix = 'commerce.match-sources.v1.';
type StoredSources = NonNullable<ReturnType<typeof decodeDiscoveryMatchSources>>;
const sortedSources = (entries: readonly unknown[]) =>
  entries.toSorted((a, b) => compareCoreSearchText(coreSearchStableJson(a), coreSearchStableJson(b)));
const withStoredSources = (document: Parameters<typeof decodeDiscoveryMatchSources>[0], sources: StoredSources) => {
  const json = coreSearchStableJson({
    ...sources,
    codes: sortedSources(sources.codes),
    fields: sortedSources(sources.fields),
  });
  const parts = json.match(/[\s\S]{1,300}/gu) ?? [];
  return {
    ...document,
    metadata: [
      ...document.metadata.filter(({ key }) => !key.startsWith(matchSourcePrefix)),
      ...Arr.chunksOf(parts, 50).map((value, index) => ({
        key: `${matchSourcePrefix}${index}`,
        kind: 'strings' as const,
        value,
      })),
    ],
  };
};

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
    const productSource = product === null ? undefined : decodeDiscoveryMatchSources(product)?.fields[0];
    const inherited = recorded === null ? undefined : decodeDiscoveryMatchSources(recorded)?.fields[0];
    expect(productSource).toMatchObject({ ownerRef: productRef, revision: 6, sourceUses: ['MATCH'] });
    expect(inherited).toMatchObject({ ...productSource, member: { identityUses: ['DISPLAY'], ref: variantRef } });

    const uses = ['MATCH', 'DISPLAY'];
    const value = {
      kind: 'CONTROLLED',
      label: { ...label('Azurová'), revision: 14 },
      revision: 13,
      valueRef: ref('controlled-attribute-value', '8'),
    };
    const controlled = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({
        ...options,
        row: withMember({
          axes: [{ definitionRef, definitionRevision: 12, values: [{ uses, value }] }],
          effectiveValues: [
            { ...values[0], definitionRevision: 11, sourceLevel: 'VARIANT', sourceRevision: 10, uses, value },
          ],
          revision: 9,
        }),
      }),
    );
    const locus = {
      identityUses: ['DISPLAY'],
      key: `display/${catalogSearchRefKey(variantRef)}`,
      ref: variantRef,
      revision: 9,
    };
    expect(controlled.structured?.fields).toEqual([]);
    expect(controlled.structured?.members[0]).toMatchObject({
      fields: [
        { role: 'v', text: value.label.text },
        { role, text: value.label.text },
      ],
      key: locus.key,
    });
    const source = {
      labelUses: ['MATCH'],
      locale: candidate.locale,
      member: locus,
      ownerRef: variantRef,
      sourceUses: uses,
      text: value.label.text,
      value,
    };
    expect(decodeDiscoveryMatchSources(controlled)?.fields).toEqual([
      {
        ...source,
        definition: { ref: definitionRef, revision: 11 },
        field: { definitionRef, kind: 'ATTRIBUTE' },
        revision: 10,
        role,
      },
      {
        ...source,
        definition: { ref: definitionRef, revision: 12 },
        field: { kind: 'VARIANT_AXIS_VALUE' },
        revision: 9,
        role: 'v',
      },
    ]);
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

it.effect('indexes exact-locale direct and ancestor category labels only with both MATCH grants and role c', () =>
  Effect.gen(function* verifyCategories() {
    const direct = ref('product-category', '4');
    const display = ref('product-category', '9');
    const dual = ref('product-category', '7');
    const dualUses = ['MATCH', 'DISPLAY'] as const;
    const extraUses = [...dualUses, 'FACET'] as const;
    const ancestorRef = ref('product-category', '5');
    const revision = { assignments: 1, hierarchy: 1 };
    const row = {
      ...candidate,
      categories: {
        ancestors: [
          {
            ancestorRef,
            label: label('Ancestor'),
            uses: dualUses,
            viaDirectCategories: [direct, dual],
          },
        ],
        direct: [
          { categoryRef: direct, label: label('Direct'), uses: extraUses },
          { categoryRef: dual, label: { ...label('Dual'), uses: dualUses }, uses: dualUses },
          { categoryRef: ref('product-category', '6'), label: label('Match only'), uses: ['MATCH'] },
          { categoryRef: ref('product-category', '8'), label: label('Facet path', 'FACET'), uses: ['FACET'] },
          { categoryRef: display, label: label('Display assignment', 'DISPLAY'), uses: ['DISPLAY'] },
        ],
        revision,
      },
      vector: { ...candidate.vector, classification: revision },
    };
    const enabled = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({ ...input, binding: bindingFor(makeProfile(['c', 't', 'v'])), row }),
    );
    expect(enabled.structured?.fields.filter(({ role }) => role === 'c')).toEqual([
      { role: 'c', text: 'Direct' },
      { role: 'c', text: 'Dual' },
      { role: 'c', text: 'Match only' },
      { role: 'c', text: 'Ancestor' },
    ]);
    expect(decodeDiscoveryMatchSources(enabled)?.fields.filter(({ role }) => role === 'c')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          categoryPath: { ...revision, via: [] },
          labelUses: ['MATCH'],
          locale: candidate.locale,
          ownerRef: direct,
          revision: 1,
          sourceUses: extraUses,
        }),
        expect.objectContaining({ labelUses: dualUses, ownerRef: dual, sourceUses: dualUses }),
        expect.objectContaining({
          categoryPath: {
            ...revision,
            via: [
              { ref: direct, uses: extraUses },
              { ref: dual, uses: dualUses },
            ],
          },
          labelUses: ['MATCH'],
          ownerRef: ancestorRef,
          sourceUses: dualUses,
          text: 'Ancestor',
        }),
      ]),
    );
    const disabled = yield* buildDiscoveryDocument({ ...input, row });
    expect(disabled?.structured?.fields).toEqual([{ role: 't', text: candidate.title.text }]);
    const basis = 'assignments:1;hierarchy:1';
    const hit: CoreSearchProjectionHit = {
      archived: enabled.archived,
      facets: enabled.facets,
      metadata: enabled.metadata,
      ref: enabled.ref,
      title: enabled.title,
    };
    expect(decodeDiscoveryDirectCategoryIds(hit, basis)).toEqual([
      direct.resourceId,
      dual.resourceId,
      display.resourceId,
    ]);
    const sources = yield* Effect.fromNullishOr(decodeDiscoveryMatchSources(enabled));
    expect(decodeDiscoveryMatchSources(withStoredSources(enabled, sources))).toEqual(sources);
    const ancestorSource = yield* Effect.fromNullishOr(sources.fields.find(({ text }) => text === 'Ancestor'));
    const path = yield* Effect.fromNullishOr(ancestorSource.categoryPath);
    const ancestor = yield* Effect.fromNullishOr(row.categories.ancestors[0]);
    const directSource = yield* Effect.fromNullishOr(sources.fields.find(({ text }) => text === 'Direct'));
    const storedFields = (fields: StoredSources['fields']) =>
      decodeDiscoveryMatchSources(withStoredSources(enabled, { ...sources, fields }));
    expect(storedFields([directSource, { ...directSource, text: 'Different label' }])).toBeUndefined();
    expect(storedFields([ancestorSource, ancestorSource])).toBeUndefined();
    const unstamped = {
      ...enabled,
      metadata: enabled.metadata.filter(({ key }) => key !== 'commerce.classification.v2.basis'),
    };
    expect(decodeDiscoveryMatchSources(unstamped)).toEqual(sources);
    const rejectMixedBasis = (categoryPath: typeof path) => {
      const fields = sources.fields.map((source) => (source === ancestorSource ? { ...source, categoryPath } : source));
      expect(storedFields(fields)).toBeUndefined();
      expect(decodeDiscoveryMatchSources(withStoredSources(unstamped, { ...sources, fields }))).toBeUndefined();
    };
    rejectMixedBasis({ ...path, hierarchy: 2 });
    rejectMixedBasis({ ...path, assignments: 2 });
    expect(
      storedFields(
        sources.fields.map((source) =>
          source.categoryPath === undefined
            ? source
            : { ...source, categoryPath: { ...source.categoryPath, hierarchy: 2 } },
        ),
      ),
    ).toBeUndefined();
    const conflictingDirect = { ...directSource, sourceUses: ['MATCH'] } as const;
    expect(
      decodeDiscoveryMatchSources(withStoredSources(enabled, { ...sources, fields: [conflictingDirect] })),
    ).toBeDefined();
    expect(
      decodeDiscoveryMatchSources(withStoredSources(enabled, { ...sources, fields: [ancestorSource] })),
    ).toBeDefined();
    expect(
      decodeDiscoveryMatchSources(
        withStoredSources(enabled, { ...sources, fields: [conflictingDirect, ancestorSource] }),
      ),
    ).toBeUndefined();
    const directAncestorRow = {
      ...row,
      categories: {
        ...row.categories,
        ancestors: [{ ...ancestor, ancestorRef: display, label: { ...label('Display assignment'), uses: dualUses } }],
      },
    };
    const directAncestor = yield* buildDiscoveryDocument({
      ...input,
      binding: bindingFor(makeProfile(['c', 't', 'v'])),
      row: directAncestorRow,
    }).pipe(Effect.flip);
    expect(directAncestor.reason).toBe('UNREPRESENTABLE');
    const labelAncestor = {
      ...ancestorSource,
      categoryPath: { ...path, via: [{ ref: dual, uses: dualUses }] },
      labelUses: dualUses,
      ownerRef: direct,
      text: directSource.text,
    };
    expect(
      decodeDiscoveryMatchSources(withStoredSources(enabled, { ...sources, fields: [directSource, labelAncestor] })),
    ).toBeUndefined();
    expect(storedFields([directSource, { ...labelAncestor, labelUses: ['MATCH'] }])).toBeDefined();
    const directLabel = { ...label('Direct'), uses: dualUses };
    const conflictingLabelRow = {
      ...row,
      categories: {
        ...row.categories,
        ancestors: [{ ancestorRef: direct, label: directLabel, uses: dualUses, viaDirectCategories: [dual] }],
        direct: row.categories.direct.map((entry) =>
          entry.categoryRef === direct ? { ...entry, label: { ...directLabel, uses: ['DISPLAY'] } } : entry,
        ),
      },
    };
    const conflictingLabel = yield* buildDiscoveryDocument({
      ...input,
      binding: bindingFor(makeProfile(['c', 't', 'v'])),
      row: conflictingLabelRow,
    }).pipe(Effect.flip);
    expect(conflictingLabel.reason).toBe('UNREPRESENTABLE');
    const cycle = [
      labelAncestor,
      {
        ...ancestorSource,
        categoryPath: { ...path, via: [{ ref: direct, uses: dualUses }] },
        ownerRef: dual,
      },
    ];
    expect(decodeDiscoveryMatchSources(withStoredSources(enabled, { ...sources, fields: cycle }))).toBeUndefined();
    const badPaths = [
      [{ ref: display, uses: ['DISPLAY'] }],
      [
        { ref: direct, uses: ['MATCH'] },
        { ref: display, uses: ['DISPLAY'] },
      ],
      [
        { ref: direct, uses: extraUses },
        { ref: direct, uses: extraUses },
      ],
      [{ ref: ancestorRef, uses: dualUses }],
    ] as const;
    yield* Effect.all(
      badPaths.map((via) =>
        Effect.gen(function* rejectBadPath() {
          expect(
            decodeDiscoveryMatchSources(
              withStoredSources(enabled, {
                ...sources,
                fields: [{ ...ancestorSource, categoryPath: { ...path, via } }],
              }),
            ),
          ).toBeUndefined();
          const uses = new Map(via.map((edge) => [catalogSearchRefKey(edge.ref), edge.uses]));
          const badRow = {
            ...row,
            categories: {
              ...row.categories,
              ancestors: [{ ...ancestor, viaDirectCategories: via.map((edge) => edge.ref) }],
              direct: row.categories.direct.map((entry) => {
                const grant = uses.get(catalogSearchRefKey(entry.categoryRef));
                return grant === undefined ? entry : { ...entry, uses: grant };
              }),
            },
          };
          expect(yield* buildDiscoveryDocument({ ...input, row: badRow }).pipe(Effect.flip)).toBeDefined();
        }),
      ),
    );
    expect(
      decodeDiscoveryMatchSources(
        withStoredSources(enabled, {
          ...sources,
          fields: [{ ...ancestorSource, labelUses: ['MATCH', 'FACET'] }],
        }),
      ),
    ).toBeUndefined();
    const badLabelRow = {
      ...row,
      categories: {
        ...row.categories,
        ancestors: [{ ...ancestor, label: { ...label('Ancestor'), uses: ['MATCH', 'FACET'] } }],
      },
    };
    const badLabel = yield* buildDiscoveryDocument({ ...input, row: badLabelRow }).pipe(Effect.flip);
    expect(badLabel.reason).toBe('UNREPRESENTABLE');
    expect(decodeDiscoveryDirectCategoryIds(enabled, 'assignments:1;hierarchy:2')).toBeUndefined();
    expect(enabled.sourceRevision).toBe(candidate.docDigest);
    expect(enabled.searchableText).toEqual([]);
    const oldDocument = { ...enabled, metadata: [] };
    expect(decodeDiscoveryDirectCategoryIds(oldDocument, basis)).toBeUndefined();
    expect(discoveryDocumentDigest(enabled)).not.toBe(discoveryDocumentDigest(oldDocument));
    const malformed = {
      ...enabled,
      metadata: enabled.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, value: ['not-a-category-id'] } : field,
      ),
    };
    expect(decodeDiscoveryDirectCategoryIds(malformed, basis)).toBeUndefined();
    const gap = {
      ...enabled,
      metadata: enabled.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, key: 'commerce.classification.v2.direct.1' } : field,
      ),
    };
    expect(decodeDiscoveryDirectCategoryIds(gap, basis)).toBeUndefined();
  }),
);

it.effect('rejects a stored category source at assignment revision zero', () =>
  Effect.gen(function* verifyCategoryRevision() {
    const categoryRef = ref('product-category', '4');
    const revision = { assignments: 1, hierarchy: 0 };
    const uses = ['MATCH', 'DISPLAY'];
    const document = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({
        ...input,
        binding: bindingFor(makeProfile(['c', 't', 'v'])),
        row: {
          ...candidate,
          categories: { ancestors: [], direct: [{ categoryRef, label: { ...label('Direct'), uses }, uses }], revision },
          vector: { ...candidate.vector, classification: revision },
        },
      }),
    );
    expect(decodeDiscoveryMatchSources(document)?.fields.find(({ role }) => role === 'c')).toMatchObject({
      categoryPath: { ...revision, via: [] },
      ownerRef: categoryRef,
    });
    const metadata = document.metadata.map((field) =>
      field.kind === 'strings' && field.key.startsWith(matchSourcePrefix)
        ? { ...field, value: field.value.map((part) => part.replace('"assignments":1', '"assignments":0')) }
        : field,
    );
    expect(metadata).not.toEqual(document.metadata);
    expect(decodeDiscoveryMatchSources({ ...document, metadata })).toBeUndefined();
  }),
);

it.effect('attests empty direct assignments and rejects evidence that exceeds the Core metadata bound', () =>
  Effect.gen(function* verifyCategoryEvidenceBounds() {
    const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument(input));
    const emptyBasis = 'assignments:0;hierarchy:0';
    expect(decodeDiscoveryDirectCategoryIds(document, emptyBasis)).toEqual([]);
    const impossibleAssignment = {
      ...document,
      metadata: document.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, value: [ref('product-category', '4').resourceId] } : field,
      ),
    };
    expect(decodeDiscoveryDirectCategoryIds(impossibleAssignment, emptyBasis)).toBeUndefined();
    expect(
      decodeDiscoveryDirectCategoryIds(
        { ...document, metadata: document.metadata.filter(({ kind }) => kind !== 'strings') },
        'assignments:0;hierarchy:0',
      ),
    ).toBeUndefined();

    const revision = { assignments: 2, hierarchy: 3 };
    const direct = Array.from({ length: 2451 }, (_, index) => ({
      categoryRef: {
        ...ref('product-category', '4'),
        resourceId: `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
      },
      uses: ['DISPLAY'],
    }));
    const row = (count: number) => ({
      ...candidate,
      categories: { ancestors: [], direct: direct.slice(0, count), revision },
      vector: { ...candidate.vector, classification: revision },
    });
    const chunked = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, row: row(51) }));
    expect(
      chunked.metadata.flatMap((field) =>
        field.kind === 'strings' && field.key.startsWith('commerce.classification.v2.direct.')
          ? [field.value.length]
          : [],
      ),
    ).toEqual([50, 1]);
    expect(decodeDiscoveryDirectCategoryIds(chunked, 'assignments:2;hierarchy:3')).toEqual(
      direct.slice(0, 51).map(({ categoryRef }) => categoryRef.resourceId),
    );
    const overflow = yield* buildDiscoveryDocument({ ...input, row: row(direct.length) }).pipe(Effect.flip);
    expect(overflow.reason).toBe('UNREPRESENTABLE');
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
          const source =
            document === null
              ? undefined
              : decodeDiscoveryMatchSources(document)?.fields.find(({ role }) => role === 'b');
          if (assignment === 'MATCH' && text === 'MATCH') {
            expect(source).toMatchObject({
              assignment: { revision: 1, uses: [assignment] },
              locale: candidate.locale,
              ownerRef: brand.brandRef,
              revision: 1,
              sourceUses: [text],
            });
          } else {
            expect(source).toBeUndefined();
          }
        }),
      ),
    );
  }),
);

it.effect('validates canonical localized metadata without granting legacy Product text', () =>
  Effect.gen(function* verifyLocalizedText() {
    const uses = ['MATCH', 'DISPLAY'];
    const title = { ...candidate.title, text: 't'.repeat(240) };
    const description = { ...candidate.title, text: 'd'.repeat(241) };
    const row = {
      ...candidate,
      brand: { brandRef: ref('brand', '5'), kind: 'ASSIGNED', label: { ...label('Brand'), uses }, revision: 1, uses },
      description,
      title,
      vector: { ...candidate.vector, brand: family },
    };
    const binding = bindingFor(makeProfile(['b', discoveryFieldRole({ kind: 'PRODUCT_DESCRIPTION' }), 't', 'v']));
    const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, binding, row }));
    const sources = yield* Effect.fromNullishOr(decodeDiscoveryMatchSources(document));
    expect(decodeDiscoveryMatchSources(withStoredSources(document, sources))).toEqual(sources);
    const titleSource = yield* Effect.fromNullishOr(sources.fields.find(({ role }) => role === 't'));
    const brandSource = yield* Effect.fromNullishOr(sources.fields.find(({ role }) => role === 'b'));
    expect(titleSource.text).toBe(title.text);
    expect(titleSource.sourceUses).toBeUndefined();
    expect(sources.fields.some(({ text }) => text === description.text)).toBe(true);
    expect(brandSource.sourceUses).toEqual(uses);
    const invalidTitle = { ...titleSource, text: 't'.repeat(241) };
    const invalidBrand = { ...brandSource, text: '' };
    expect(
      decodeDiscoveryMatchSources(withStoredSources(document, { ...sources, fields: [invalidTitle] })),
    ).toBeUndefined();
    expect(
      decodeDiscoveryMatchSources(withStoredSources(document, { ...sources, fields: [invalidBrand] })),
    ).toBeUndefined();
    const error = yield* buildDiscoveryDocument({
      ...input,
      binding,
      row: { ...row, title: { ...title, text: 't'.repeat(241) } },
    }).pipe(Effect.flip);
    expect(error.reason).toBe('INVALID_CATALOG_ROW');
  }),
);

it.effect('binds match evidence to the exact Product revision and rejects malformed or old chunks', () =>
  Effect.gen(function* verifyStoredMatchSources() {
    const row = { ...candidate, description: { ...candidate.title, text: 'Popis' } };
    const binding = bindingFor(makeProfile([discoveryFieldRole({ kind: 'PRODUCT_DESCRIPTION' }), 't', 'v']));
    const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, binding, row }));
    const sources = decodeDiscoveryMatchSources(document);
    expect(sources).toMatchObject({ productRef, sourceRevision: candidate.docDigest });
    expect(sources?.fields).toEqual(
      expect.arrayContaining(
        ['PRODUCT_TITLE', 'PRODUCT_DESCRIPTION'].map((kind) =>
          expect.objectContaining({ field: { kind }, locale: candidate.locale, ownerRef: productRef, revision: 1 }),
        ),
      ),
    );
    // The currently installed Catalog wire has no use vector on these localized facts.
    expect(sources?.fields.find(({ role }) => role === 't')?.sourceUses).toBeUndefined();
    const prefix = matchSourcePrefix;
    const old = { ...document, metadata: document.metadata.filter(({ key }) => !key.startsWith(prefix)) };
    const chunk = yield* Effect.fromNullishOr(document.metadata.find(({ key }) => key.startsWith(prefix)));
    expect(decodeDiscoveryMatchSources(old)).toBeUndefined();
    expect(decodeDiscoveryMatchSources({ ...document, sourceRevision: '0'.repeat(64) })).toBeUndefined();
    expect(decodeDiscoveryMatchSources({ ...old, metadata: [...old.metadata, chunk, chunk] })).toBeUndefined();
    expect(
      decodeDiscoveryMatchSources({ ...old, metadata: [...old.metadata, { ...chunk, key: `${prefix}1` }] }),
    ).toBeUndefined();
    expect(
      decodeDiscoveryMatchSources({
        ...old,
        metadata: [...old.metadata, { key: chunk.key, kind: 'strings', value: ['{}'] }],
      }),
    ).toBeUndefined();
    expect(discoveryDocumentDigest(document)).not.toBe(discoveryDocumentDigest(old));
  }),
);

it.effect('rejects match evidence that cannot fit even though the exact codes fit Core', () =>
  Effect.gen(function* verifyMatchSourceBounds() {
    const codes = Array.from({ length: 2000 }, (_, index) => ({
      ...currentSku,
      _tag: 'HISTORICAL_SKU',
      comparisonKey: `${'A'.repeat(220)}-${index}`,
    }));
    const failure = yield* buildDiscoveryDocument({ ...input, row: withMember({ codes }) }).pipe(Effect.flip);
    expect(failure.reason).toBe('UNREPRESENTABLE');
  }),
);
