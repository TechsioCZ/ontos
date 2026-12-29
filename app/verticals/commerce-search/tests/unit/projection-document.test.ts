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
  coreSearchStableJson,
  coreSearchStructuredDocumentViolation,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredDocument,
  CoreSearchStructuredOccurrence,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { discoveryFieldRole } from '../../src/configuration/policy/profile.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import {
  buildDiscoveryDocument,
  decodeDiscoveryDirectCategoryIds,
  discoveryDocumentDigest,
} from '../../src/projection/document/build.ts';
import {
  decodeDiscoveryCodeMatch,
  decodeDiscoveryOccurrence,
  discoveryCodeTarget,
} from '../../src/projection/document/evidence.ts';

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
  target: { kind: 'VARIANT' as const, variantRef },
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
  categories: { ancestors: [], direct: [] },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: 'cs-CZ',
  productRef,
  productValues: [],
  title: { locale: 'cs-CZ', revision: 1, text: 'Nářadí', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [member],
  vector: {
    attributes: family,
    brand: empty,
    classification: empty,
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
    formatVersion: 2,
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

type Field = CoreSearchStructuredDocument['fields'][number];
type Code = CoreSearchStructuredDocument['codes'][number];
const memberKey = `display/${catalogSearchRefKey(variantRef)}`;
const variantFact = (kind: string, definition = definitionRef) =>
  `${kind}/commerce.catalog.variant/${variantRef.resourceId}/${definition.resourceId}`;
const codeFact = (tag: string, reason: '0' | '1') =>
  `${tag}/commerce.catalog.variant/${variantRef.resourceId}/${reason}`;
const textOf = (fields: readonly Field[] | undefined) => fields?.map(({ role, text }) => ({ role, text }));

/** The occurrence Core keeps of a field value of the only member (or of the Product level). */
const fieldOccurrence = (field: Field, level: 'member' | 'product'): CoreSearchStructuredOccurrence | undefined =>
  field.source === undefined
    ? undefined
    : {
        ...field.source,
        members: { from: 0, to: 0 },
        target: { from: 0, kind: 'field', level, role: field.role, to: 0, value: 0 },
      };
const codeOccurrence = ({ kind, source, state, target, value }: Code): CoreSearchStructuredOccurrence | undefined =>
  source === undefined
    ? undefined
    : { ...source, members: { from: 0, to: 0 }, target: { code: { kind, state, target, value }, kind: 'code' } };
const decodeField = (field: Field | undefined, level: 'member' | 'product') => {
  const occurrence = field === undefined ? undefined : fieldOccurrence(field, level);
  return occurrence === undefined
    ? undefined
    : Option.getOrUndefined(decodeDiscoveryOccurrence(occurrence, productRef));
};
const decodeCode = (code: Code | undefined) => {
  const occurrence = code === undefined ? undefined : codeOccurrence(code);
  return occurrence === undefined
    ? undefined
    : Option.getOrUndefined(decodeDiscoveryOccurrence(occurrence, productRef));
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
    expect(structured?.members[0]?.fields).toEqual([
      {
        role: 'v',
        source: {
          fact: variantFact('VARIANT_AXIS_VALUE'),
          grants: { display: false, match: true },
          locus: memberKey,
          revision: '1',
        },
        text: 'blue',
      },
    ]);
    expect(decodeField(structured?.members[0]?.fields[0], 'member')).toStrictEqual({
      definitionRef,
      display: false,
      field: { kind: 'VARIANT_AXIS_VALUE' },
      kind: 'text',
      member: { display: true, key: memberKey, ref: variantRef },
      ownerRef: variantRef,
      revision: 1,
      role: 'v',
    });
    expect(structured?.codes.map(({ source }) => source)).toEqual([
      { fact: codeFact('CURRENT_SKU', '0'), grants: { display: false, match: true }, locus: memberKey, revision: '4' },
      {
        fact: codeFact('HISTORICAL_SKU', '0'),
        grants: { display: false, match: true },
        locus: memberKey,
        revision: '4',
      },
    ]);
    expect(decodeCode(structured?.codes[1])).toStrictEqual({
      attributedRef: variantRef,
      code: 'HISTORICAL_SKU',
      display: false,
      kind: 'code',
      member: { display: true, key: memberKey, ref: variantRef },
      reasonEligible: false,
      revision: 4,
      target: historicalAndCurrentSku.target,
      targetDisplay: true,
    });
    const target = discoveryCodeTarget(true, historicalAndCurrentSku.target);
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

it.effect('rejects oversize rows and keeps the longest member value whole', () =>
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
                    text: 'x'.repeat(4000),
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const document = yield* buildDiscoveryDocument({ ...input, row });
    expect(document?.structured?.members[0]?.fields.map(({ text }) => text.length)).toEqual([4000]);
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
        const target = discoveryCodeTarget(true, currentSku.target);
        const grants = { display: false, match: true };
        expect(document?.structured?.codes).toEqual(
          use === 'LOOKUP'
            ? [
                {
                  kind: 'sku',
                  member: memberKey,
                  source: { fact: codeFact('CURRENT_SKU', '0'), grants, locus: memberKey, revision: '4' },
                  state: 'current',
                  target,
                  value: currentSku.comparisonKey,
                },
                {
                  kind: 'gtin',
                  member: memberKey,
                  source: { fact: codeFact('CONFIRMED_GTIN', '0'), grants, locus: memberKey, revision: '3' },
                  state: 'current',
                  target,
                  value: gtin.digits,
                },
              ]
            : [],
        );
      }),
    );
  }),
);

const maximalRevision = 2_147_483_647;

interface PackageRevisions {
  readonly level: number;
  readonly option: number;
  readonly role: number;
}

const verifyDisclosureAt = (
  revisions: PackageRevisions,
  { identityDisplay, roleDisplay }: { readonly identityDisplay: boolean; readonly roleDisplay: boolean },
) =>
  Effect.gen(function* verifyDisclosure() {
    const packageRef = ref('package-definition', '5');
    const option = {
      contentRevision: revisions.option,
      definitionRef: packageRef,
      role: 'SELECTABLE_OPTION',
      roleRevision: revisions.role,
    };
    const optionTarget = {
      contentRevision: revisions.option,
      definitionRef: packageRef,
      kind: 'PACKAGE_OPTION' as const,
      roleRevision: revisions.role,
    };
    const levelRef = ref('package-definition', '6');
    const level = {
      contentRevision: revisions.level,
      definitionRef: levelRef,
      role: 'PACKAGE_LEVEL',
      uses: ['DISPLAY'],
    };
    const levelTarget = { contentRevision: revisions.level, definitionRef: levelRef, kind: 'PACKAGE_LEVEL' as const };
    const identityUses = identityDisplay ? ['DISPLAY'] : ['MATCH'];
    const target = discoveryCodeTarget(identityDisplay, currentSku.target);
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
    const packagePayload = discoveryCodeTarget(optionDisplay, optionTarget);
    const codes = document?.structured?.codes ?? [];
    // Every target Catalog can state fits Core's bounded target with room to spare.
    expect(Math.max(...codes.map((code) => code.target.length))).toBeLessThanOrEqual(64);
    expect(document?.structured?.members.map((entry) => entry.key)).toEqual([key]);
    expect(codes.map(({ source: _source, ...code }) => code)).toEqual([
      { kind: 'sku', member: key, state: 'current', target, value: 'AB-0012' },
      { kind: 'sku', member: key, state: 'current', target: packagePayload, value: 'PACK-12' },
      {
        kind: 'gtin',
        member: key,
        state: 'current',
        target: discoveryCodeTarget(identityDisplay, levelTarget),
        value: gtin.digits,
      },
      ...(optionDisplay
        ? [{ kind: 'sku', member: key, state: 'historical', target: packagePayload, value: 'OLD-PACK' }]
        : []),
    ]);
    const codeMember = { display: identityDisplay, key, ref: variantRef };
    const [variantSku, optionSku, levelGtin] = codes;
    expect(decodeCode(optionSku)).toStrictEqual({
      attributedRef: packageRef,
      code: 'CURRENT_SKU',
      display: true,
      kind: 'code',
      member: codeMember,
      reasonEligible: false,
      revision: 4,
      target: optionTarget,
      targetDisplay: optionDisplay,
    });
    expect(decodeCode(levelGtin)).toMatchObject({
      attributedRef: levelRef,
      code: 'CONFIRMED_GTIN',
      display: false,
      reasonEligible: false,
      target: levelTarget,
      targetDisplay: identityDisplay,
    });
    expect(decodeCode(variantSku)).toMatchObject({ member: codeMember, targetDisplay: identityDisplay });
    expect(codes.map((code) => Option.getOrUndefined(decodeDiscoveryCodeMatch(code, productRef))?.target)).toEqual([
      currentSku.target,
      optionTarget,
      levelTarget,
      ...(optionDisplay ? [optionTarget] : []),
    ]);
    const witness = yield* buildDiscoveryDocument({ ...input, row: withMember({ codes: [], identityUses }) });
    expect(witness?.structured?.members.map((entry) => entry.key)).toEqual([key]);
    expect(witness?.structured?.codes).toEqual([]);
  });

const packageRevisions: readonly PackageRevisions[] = [
  { level: 3, option: 5, role: 2 },
  { level: maximalRevision, option: maximalRevision, role: maximalRevision },
];
const disclosures = [
  { identityDisplay: true, roleDisplay: true },
  { identityDisplay: false, roleDisplay: true },
  { identityDisplay: true, roleDisplay: false },
];

it.effect('carries identity and package disclosure independently of matching and spelling at every revision', () =>
  Effect.forEach(
    packageRevisions.flatMap((revisions) => disclosures.map((disclosure) => [revisions, disclosure] as const)),
    ([revisions, disclosure]) => verifyDisclosureAt(revisions, disclosure),
    { discard: true },
  ),
);

const label = (text: string, use = 'MATCH') => ({ locale: candidate.locale, revision: 1, text, uses: [use] });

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
        yield* Schema.decodeUnknownEffect(CatalogSearchAttributeDefinitionRefSchema, { onExcessProperty: 'error' })(
          definitionRef,
        ),
      ],
    };
    const product = yield* buildDiscoveryDocument({
      ...options,
      row: { ...candidate, productValues: values, variants: [], vector: { ...candidate.vector, members: empty } },
    });
    const productFact = `ATTRIBUTE/commerce.catalog.product/${productRef.resourceId}/${definitionRef.resourceId}`;
    const productLevelSource = { fact: productFact, grants: { display: false, match: true }, revision: '6' };
    expect(product?.structured?.fields).toEqual([{ role, source: productLevelSource, text: 'alpha' }]);
    const recorded = yield* buildDiscoveryDocument({
      ...options,
      row: withMember({ axes: [], effectiveValues: values }),
    });
    expect(recorded?.structured?.members[0]?.fields).toEqual([
      { role, source: { ...productLevelSource, locus: memberKey }, text: 'alpha' },
    ]);
    const productSource = decodeField(product?.structured?.fields[0], 'product');
    expect(productSource).toStrictEqual({
      definitionRef,
      display: false,
      field: { definitionRef, kind: 'ATTRIBUTE' },
      kind: 'text',
      ownerRef: productRef,
      revision: 6,
      role,
    });
    expect(decodeField(recorded?.structured?.members[0]?.fields[0], 'member')).toStrictEqual({
      ...productSource,
      member: { display: true, key: memberKey, ref: variantRef },
    });
    // The Product-level fact read on a member is not the Product-level occurrence.
    expect(decodeField(recorded?.structured?.members[0]?.fields[0], 'product')).toBeUndefined();

    const uses = ['MATCH', 'DISPLAY'];
    const valueRef = ref('controlled-attribute-value', '8');
    const value = { kind: 'CONTROLLED', label: { ...label('Azurová'), revision: 14 }, revision: 13, valueRef };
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
    expect(controlled.structured?.fields).toEqual([]);
    const controlledFact = (kind: string) => `${variantFact(kind)}/${valueRef.resourceId}/13/14`;
    const labelGrants = { display: false, match: true };
    expect(controlled.structured?.members[0]).toMatchObject({
      fields: [
        {
          role: 'v',
          source: {
            fact: controlledFact('VARIANT_AXIS_VALUE'),
            grants: labelGrants,
            locale: candidate.locale,
            locus: memberKey,
            revision: '9',
          },
          text: value.label.text,
        },
        {
          role,
          source: {
            fact: controlledFact('ATTRIBUTE'),
            grants: labelGrants,
            locale: candidate.locale,
            locus: memberKey,
            revision: '10',
          },
          text: value.label.text,
        },
      ],
      key: memberKey,
    });
    const [axisField, attributeField] = controlled.structured?.members[0]?.fields ?? [];
    const decodedControlled = { labelRevision: 14, valueRef, valueRevision: 13 };
    expect(decodeField(axisField, 'member')).toStrictEqual({
      controlled: decodedControlled,
      definitionRef,
      display: false,
      field: { kind: 'VARIANT_AXIS_VALUE' },
      kind: 'text',
      locale: candidate.locale,
      member: { display: true, key: memberKey, ref: variantRef },
      ownerRef: variantRef,
      revision: 9,
      role: 'v',
    });
    expect(decodeField(attributeField, 'member')).toMatchObject({
      controlled: decodedControlled,
      field: { definitionRef, kind: 'ATTRIBUTE' },
      revision: 10,
    });
    // A controlled fact is decoded whole or not at all: a missing, extra or malformed part is no source.
    const withFact = (fact: string) =>
      axisField?.source === undefined ? undefined : { ...axisField, source: { ...axisField.source, fact } };
    const malformedFacts = [
      `${variantFact('VARIANT_AXIS_VALUE')}/${valueRef.resourceId}/13`,
      `${controlledFact('VARIANT_AXIS_VALUE')}/1`,
      `${variantFact('VARIANT_AXIS_VALUE')}/${valueRef.resourceId}/13/014`,
      `${variantFact('VARIANT_AXIS_VALUE')}/not-a-value/13/14`,
      `PRODUCT_TITLE/commerce.catalog.product/${productRef.resourceId}/${valueRef.resourceId}/13/14`,
    ];
    expect(malformedFacts.filter((fact) => decodeField(withFact(fact), 'member') !== undefined)).toEqual([]);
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
    const classification = { digest: 'd'.repeat(64), state: 'PRESENT' } as const;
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
      },
      vector: { ...candidate.vector, classification },
    };
    const enabled = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({ ...input, binding: bindingFor(makeProfile(['c', 't', 'v'])), row }),
    );
    const categoryFields = enabled.structured?.fields.filter(({ role }) => role === 'c');
    expect(textOf(categoryFields)).toEqual([
      { role: 'c', text: 'Direct' },
      { role: 'c', text: 'Dual' },
      { role: 'c', text: 'Match only' },
      { role: 'c', text: 'Ancestor' },
    ]);
    // DISPLAY needs every grant a label is read through: its path, every direct edge and the label.
    const categorySource = (category: typeof direct, shown: boolean) => ({
      fact: `CATEGORY_TITLE/commerce.catalog.product-category/${category.resourceId}`,
      grants: { display: shown, match: true },
      locale: candidate.locale,
      revision: '1',
    });
    expect(categoryFields?.map(({ source }) => source)).toEqual([
      categorySource(direct, false),
      categorySource(dual, true),
      categorySource(ref('product-category', '6'), false),
      categorySource(ancestorRef, false),
    ]);
    expect(decodeField(categoryFields?.[1], 'product')).toStrictEqual({
      display: true,
      field: { kind: 'CATEGORY_TITLE' },
      kind: 'text',
      locale: candidate.locale,
      ownerRef: dual,
      revision: 1,
      role: 'c',
    });
    expect(decodeField(categoryFields?.[3], 'product')).toMatchObject({ display: false, ownerRef: ancestorRef });
    expect(decodeField(categoryFields?.[3], 'member')).toBeUndefined();
    const disabled = yield* buildDiscoveryDocument({ ...input, row });
    expect(textOf(disabled?.structured?.fields)).toEqual([{ role: 't', text: candidate.title.text }]);
    const hit: CoreSearchProjectionHit = {
      archived: enabled.archived,
      facets: enabled.facets,
      metadata: enabled.metadata,
      ref: enabled.ref,
      title: enabled.title,
    };
    expect(decodeDiscoveryDirectCategoryIds(hit)).toEqual([direct.resourceId, dual.resourceId, display.resourceId]);
    const ancestor = yield* Effect.fromNullishOr(row.categories.ancestors[0]);
    const rejected = (categories: { readonly ancestors?: readonly unknown[]; readonly direct?: readonly unknown[] }) =>
      buildDiscoveryDocument({
        ...input,
        binding: bindingFor(makeProfile(['c', 't', 'v'])),
        row: { ...row, categories: { ...row.categories, ...categories } },
      }).pipe(Effect.flip);
    // An ancestor view of a direct category that widens its grants contradicts the classification.
    const directAncestor = yield* rejected({
      ancestors: [{ ...ancestor, ancestorRef: display, label: { ...label('Display assignment'), uses: dualUses } }],
    });
    expect(directAncestor.reason).toBe('UNREPRESENTABLE');
    const directLabel = { ...label('Direct'), uses: dualUses };
    const conflictingLabel = yield* rejected({
      ancestors: [{ ancestorRef: direct, label: directLabel, uses: dualUses, viaDirectCategories: [dual] }],
      direct: row.categories.direct.map((entry) =>
        entry.categoryRef === direct ? { ...entry, label: { ...directLabel, uses: ['DISPLAY'] } } : entry,
      ),
    });
    expect(conflictingLabel.reason).toBe('UNREPRESENTABLE');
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
    const badLabel = yield* rejected({
      ancestors: [{ ...ancestor, label: { ...label('Ancestor'), uses: ['MATCH', 'FACET'] } }],
    });
    expect(badLabel.reason).toBe('UNREPRESENTABLE');
    // The document states the digest of the Product's own classification, never a tenant-wide revision.
    const stampKey = 'commerce.classification.v3.digest';
    const stamp = enabled.metadata.find(({ key }) => key === stampKey);
    expect(stamp).toEqual({ key: stampKey, kind: 'string', value: `PRESENT:${'d'.repeat(64)}` });
    const restamped = (value: string) => ({
      ...enabled,
      metadata: enabled.metadata.map((field) =>
        field.kind === 'string' && field.key === stampKey ? { ...field, value } : field,
      ),
    });
    expect(decodeDiscoveryDirectCategoryIds(restamped('assignments:1;hierarchy:1'))).toBeUndefined();
    expect(decodeDiscoveryDirectCategoryIds(restamped(`PRESENT:${'D'.repeat(64)}`))).toBeUndefined();
    expect(decodeDiscoveryDirectCategoryIds(restamped(`ESTABLISHED_EMPTY:${'d'.repeat(64)}`))).toBeUndefined();
    expect(
      decodeDiscoveryDirectCategoryIds({ ...enabled, metadata: [...enabled.metadata, ...(stamp ? [stamp] : [])] }),
    ).toBeUndefined();
    expect(enabled.sourceRevision).toBe(candidate.docDigest);
    expect(enabled.searchableText).toEqual([]);
    const oldDocument = { ...enabled, metadata: [] };
    expect(decodeDiscoveryDirectCategoryIds(oldDocument)).toBeUndefined();
    expect(discoveryDocumentDigest(enabled)).not.toBe(discoveryDocumentDigest(oldDocument));
    const malformed = {
      ...enabled,
      metadata: enabled.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, value: ['not-a-category-id'] } : field,
      ),
    };
    expect(decodeDiscoveryDirectCategoryIds(malformed)).toBeUndefined();
    const gap = {
      ...enabled,
      metadata: enabled.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, key: 'commerce.classification.v3.direct.1' } : field,
      ),
    };
    expect(decodeDiscoveryDirectCategoryIds(gap)).toBeUndefined();
  }),
);

it.effect('attests empty direct assignments and rejects evidence that exceeds the Core metadata bound', () =>
  Effect.gen(function* verifyCategoryEvidenceBounds() {
    const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument(input));
    expect(decodeDiscoveryDirectCategoryIds(document)).toEqual([]);
    const impossibleAssignment = {
      ...document,
      metadata: document.metadata.map((field) =>
        field.kind === 'strings' ? { ...field, value: [ref('product-category', '4').resourceId] } : field,
      ),
    };
    // Ids under the digest of an established-empty classification are a contradiction, never a proof.
    expect(decodeDiscoveryDirectCategoryIds(impossibleAssignment)).toBeUndefined();
    expect(
      decodeDiscoveryDirectCategoryIds({
        ...document,
        metadata: document.metadata.filter(({ kind }) => kind !== 'strings'),
      }),
    ).toBeUndefined();

    const classification = { digest: 'e'.repeat(64), state: 'PRESENT' } as const;
    // Catalog states every direct assignment; only the Core metadata layout (49 fields of 400 ids beside the
    // digest) bounds what a document can carry, and a Product beyond it is withheld whole, never cut.
    const metadataCapacity = 49 * 400;
    const direct = Array.from({ length: metadataCapacity + 1 }, (_, index) => ({
      categoryRef: {
        ...ref('product-category', '4'),
        resourceId: `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
      },
      uses: ['DISPLAY'],
    }));
    const row = (count: number) => ({
      ...candidate,
      categories: { ancestors: [], direct: direct.slice(0, count) },
      vector: { ...candidate.vector, classification },
    });
    const chunked = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, row: row(401) }));
    expect(
      chunked.metadata.flatMap((field) =>
        field.kind === 'strings' && field.key.startsWith('commerce.classification.v3.direct.')
          ? [field.value.length]
          : [],
      ),
    ).toEqual([50, 1]);
    expect(decodeDiscoveryDirectCategoryIds(chunked)).toEqual(
      direct.slice(0, 401).map(({ categoryRef }) => categoryRef.resourceId),
    );
    const manyDirectCategories = 4097;
    const large = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({ ...input, row: row(manyDirectCategories) }),
    );
    expect(decodeDiscoveryDirectCategoryIds(large)).toEqual(
      direct.slice(0, manyDirectCategories).map(({ categoryRef }) => categoryRef.resourceId),
    );
    const full = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, row: row(metadataCapacity) }));
    expect(decodeDiscoveryDirectCategoryIds(full)).toHaveLength(metadataCapacity);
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
    const brandRef = ref('brand', '5');
    yield* Effect.all(
      grants.map(({ assignment, text }) =>
        Effect.gen(function* verifyGrants() {
          const brand = { brandRef, kind: 'ASSIGNED', label: label('Brand', text), revision: 1, uses: [assignment] };
          const row = { ...candidate, brand, vector: { ...candidate.vector, brand: family } };
          const document = yield* buildDiscoveryDocument({
            ...input,
            binding: bindingFor(makeProfile(['b', 't', 'v'])),
            row,
          });
          const fields = document?.structured?.fields.filter(({ role }) => role === 'b');
          const indexed = assignment === 'MATCH' && text === 'MATCH';
          expect(fields).toEqual(
            indexed
              ? [
                  {
                    role: 'b',
                    source: {
                      fact: `BRAND_NAME/commerce.catalog.brand/${brandRef.resourceId}`,
                      grants: { display: false, match: true },
                      locale: candidate.locale,
                      revision: '1',
                    },
                    text: 'Brand',
                  },
                ]
              : [],
          );
          expect(decodeField(fields?.[0], 'product')).toStrictEqual(
            indexed
              ? {
                  display: false,
                  field: { kind: 'BRAND_NAME' },
                  kind: 'text',
                  locale: candidate.locale,
                  ownerRef: brandRef,
                  revision: 1,
                  role: 'b',
                }
              : undefined,
          );
        }),
      ),
    );
  }),
);

it.effect('keeps whole localized texts with Product sources that carry their own text grants', () =>
  Effect.gen(function* verifyLocalizedText() {
    const uses = ['MATCH', 'DISPLAY'];
    // The title is granted MATCH only; the description is granted MATCH and DISPLAY separately.
    const title = { ...candidate.title, text: 't'.repeat(240), uses: ['MATCH'] };
    const description = { ...candidate.title, text: 'd'.repeat(241), uses };
    const row = {
      ...candidate,
      brand: { brandRef: ref('brand', '5'), kind: 'ASSIGNED', label: { ...label('Brand'), uses }, revision: 1, uses },
      description,
      title,
      vector: { ...candidate.vector, brand: family },
    };
    const descriptionRole = discoveryFieldRole({ kind: 'PRODUCT_DESCRIPTION' });
    const binding = bindingFor(makeProfile(['b', descriptionRole, 't', 'v']));
    const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument({ ...input, binding, row }));
    const fields = document.structured?.fields ?? [];
    const productSource = (kind: string, display: boolean) => ({
      fact: `${kind}/commerce.catalog.product/${productRef.resourceId}`,
      grants: { display, match: true },
      locale: candidate.locale,
      revision: '1',
    });
    expect(fields.find(({ role }) => role === 't')).toEqual({
      role: 't',
      source: productSource('PRODUCT_TITLE', false),
      text: title.text,
    });
    expect(fields.find(({ role }) => role === descriptionRole)).toEqual({
      role: descriptionRole,
      source: productSource('PRODUCT_DESCRIPTION', true),
      text: description.text,
    });
    // A text the gate admitted for DISPLAY only is shown, never indexed as a match.
    const shownOnly = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({ ...input, binding, row: { ...row, title: { ...title, uses: ['DISPLAY'] } } }),
    );
    expect(shownOnly.structured?.fields.some(({ role }) => role === 't')).toBe(false);
    expect(fields.find(({ role }) => role === 'b')?.source?.grants).toEqual({ display: true, match: true });
    expect(
      decodeField(
        fields.find(({ role }) => role === 't'),
        'product',
      ),
    ).toStrictEqual({
      display: false,
      field: { kind: 'PRODUCT_TITLE' },
      kind: 'text',
      locale: candidate.locale,
      ownerRef: productRef,
      revision: 1,
      role: 't',
    });
    // A Product text is the occurrence of its own Product, never of another one.
    const titleOccurrence = yield* Effect.fromNullishOr(
      fieldOccurrence(yield* Effect.fromNullishOr(fields[0]), 'product'),
    );
    const otherProduct = { ...productRef, resourceId: variantRef.resourceId };
    expect(Option.isNone(decodeDiscoveryOccurrence(titleOccurrence, otherProduct))).toBe(true);
    expect(document.metadata.some(({ key }) => key.includes('match-sources'))).toBe(false);
    const error = yield* buildDiscoveryDocument({
      ...input,
      binding,
      row: { ...row, title: { ...title, text: 't'.repeat(241) } },
    }).pipe(Effect.flip);
    expect(error.reason).toBe('INVALID_CATALOG_ROW');
  }),
);

it.effect('projects thousands of long exact codes, each with its own occurrence source', () =>
  Effect.gen(function* verifyCodeSources() {
    const codes = Array.from({ length: 2000 }, (_, index) => ({
      ...currentSku,
      _tag: 'HISTORICAL_SKU',
      comparisonKey: `${'A'.repeat(190)}-${index}`,
    }));
    const document = yield* Effect.fromNullishOr(
      yield* buildDiscoveryDocument({ ...input, row: withMember({ codes }) }),
    );
    const projected = document.structured?.codes ?? [];
    expect(projected.map(({ value }) => value)).toEqual(codes.map(({ comparisonKey }) => comparisonKey));
    expect(projected.every(({ source }) => source?.fact === codeFact('HISTORICAL_SKU', '0'))).toBe(true);
    expect(decodeCode(projected.at(-1))).toMatchObject({ code: 'HISTORICAL_SKU', reasonEligible: false });
  }),
);

it.effect(
  'G7 #1703: a projected Product stores no price or stock, so a restored copy cannot revive a changed price context',
  () =>
    Effect.gen(function* priceNeverStored() {
      const document = yield* Effect.fromNullishOr(yield* buildDiscoveryDocument(input));
      // The profile asks for the price metric, yet the document carries no Catalog price value to restore: it is
      // unknown. Restoring an old generation therefore cannot bring back a private price of another context.
      expect(document.structured?.members.map(({ metrics }) => metrics)).toEqual([
        [{ key: 'price', value: { kind: 'unknown' } }],
      ]);
      expect(document.structured?.metrics).toEqual([]);
      expect(document.metadata.some(({ key }) => key.toLowerCase().includes('price'))).toBe(false);
      expect(
        document.structured?.members.some(({ metrics }) => metrics.some(({ key }) => key === 'availability')),
      ).toBe(false);
    }),
);
