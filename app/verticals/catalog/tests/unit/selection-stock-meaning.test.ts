import {
  CatalogSelectionSchema,
  PackageDefinitionSelectionRevisionSchema,
  ProductSelectionRevisionSchema,
  VariantSelectionRevisionSchema,
} from '@app/catalog-selection-contracts/catalog-selection';
import {
  CatalogSelectionEvidenceSchema,
  CatalogSelectionValidEvidenceSchema,
} from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SelectionStockMeaningRequestSchema } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { SelectionStockMeaningRequest } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { readSelectionStockMeaning } from '../../src/api/selection-stock-meaning.read.ts';
import type { CatalogQuantityPreparation } from '../../src/persistence/catalog-quantity-preparation.ts';
import type { CatalogSelectionEvidenceServiceResult } from '../../src/persistence/catalog-selection-evidence-service.ts';
import type { SelectionStockMeaningSource } from '../../src/persistence/selection-stock-meaning.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const productRef = catalogRef('product', '22222222-2222-4222-8222-222222222222');
const variantRef = catalogRef('variant', '33333333-3333-4333-8333-333333333333');
const unitRef = catalogRef('product-unit', '44444444-4444-4444-8444-444444444444');
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({ productRef, variantRef });
const request = Schema.decodeUnknownSync(SelectionStockMeaningRequestSchema)({ amount: '2', selection, unitRef });
const at = '2026-12-01T08:00:00.000Z';

const valid = Schema.decodeUnknownSync(CatalogSelectionValidEvidenceSchema)({
  assessedAt: at,
  basis: [
    { role: 'PRODUCT', source: { resourceRef: productRef, revision: 3 } },
    { role: 'VARIANT', source: { resourceRef: variantRef, revision: 5 } },
    {
      role: 'PRODUCT_TYPE',
      source: { resourceRef: catalogRef('product-type', '99999999-9999-4999-8999-999999999990'), revision: 1 },
    },
  ],
  membership: {
    attestationId: 'membership-1',
    observedAt: at,
    productRef,
    source: 'CATALOG_OWNER_CURRENT_READ',
    variant: { resourceRef: variantRef, revision: 5 },
  },
  purpose: 'AVAILABILITY_ELIGIBILITY',
  selection,
  status: 'VALID',
});
const refused = (status: 'INDETERMINATE' | 'INVALID') =>
  Schema.decodeUnknownSync(CatalogSelectionEvidenceSchema)({
    assessedAt: at,
    basis: [],
    purpose: 'AVAILABILITY_ELIGIBILITY',
    reason: 'controlled',
    selection,
    status,
  });

type PreparedSources = Extract<CatalogQuantityPreparation, { readonly status: 'PREPARED' }>['sources'];
const noPackageDefinition = Option.getOrUndefined(Option.none<NonNullable<PreparedSources['packageDefinition']>>());

const prepared = (
  overrides: { changed?: boolean; unitId?: string } = {},
): Extract<CatalogQuantityPreparation, { status: 'PREPARED' }> => ({
  divisible: false,
  quantity: {
    changed: overrides.changed ?? false,
    notice: overrides.changed === true ? 'ROUNDED' : null,
    requested: '2',
    resulting: overrides.changed === true ? '3' : '2',
    rounding: 'UP',
    status: 'VALID',
    step: '1',
    targetId: variantRef.resourceId,
    tenantId,
    unitId: overrides.unitId ?? unitRef.resourceId,
    unitRuleRevision: 2,
  },
  selection,
  sources: {
    packageDefinition: noPackageDefinition,
    product: Schema.decodeUnknownSync(ProductSelectionRevisionSchema)({ resourceRef: productRef, revision: 3 }),
    targetDivisibilityRevision: 4,
    unitRuleRevision: 2,
    variant: { resourceRef: request.selection.variantRef, revision: valid.membership.variant.revision },
  },
  status: 'PREPARED',
  unitRef: {
    ...request.unitRef,
    resourceId: Schema.decodeUnknownSync(ProductUnitRefSchema.fields.resourceId)(
      overrides.unitId ?? unitRef.resourceId,
    ),
  },
});

const sourceWith = (
  evidence: CatalogSelectionEvidenceServiceResult['evidence'],
  preparation: CatalogQuantityPreparation = prepared(),
): SelectionStockMeaningSource => ({
  assess: () => Effect.succeed({ evidence, missingRoles: [] }),
  prepareQuantity: () => Effect.succeed(preparation),
});

const ask = (source: SelectionStockMeaningSource, input: SelectionStockMeaningRequest = request) =>
  readSelectionStockMeaning(input, tenantId, source).pipe(Effect.provide(NodeCrypto.layer));

it.effect('states the meaning of a plain Variant with the revisions it rests on', () =>
  Effect.gen(function* stated() {
    const statedMeaning = yield* ask(sourceWith(valid));
    expect(statedMeaning).toEqual({
      assessedAt: at,
      exactSelectionMeaning: { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' },
      outcome: 'STATED',
      sourceRevisionRefs: [
        `commerce.catalog.product-unit:${unitRef.resourceId}@rule:2`,
        `commerce.catalog.variant:${variantRef.resourceId}@unit-target:4`,
        `commerce.catalog.product:${productRef.resourceId}@3`,
        `commerce.catalog.variant:${variantRef.resourceId}@5`,
        'commerce.catalog.product-type:99999999-9999-4999-8999-999999999990@1',
      ],
    });
    expect(yield* ask(sourceWith(valid), { ...request, amount: '2.00' })).toEqual(statedMeaning);
  }),
);

it.effect('states no meaning for a selection that is not Current or cannot be verified', () =>
  Effect.gen(function* notCurrent() {
    expect(yield* ask(sourceWith(refused('INVALID')))).toEqual({ outcome: 'SELECTION_NOT_CURRENT' });
    expect(yield* ask(sourceWith(refused('INDETERMINATE')))).toEqual({ outcome: 'UNVERIFIABLE' });
  }),
);

const packageRef = catalogRef('package-definition', '66666666-6666-4666-8666-666666666666');
const packageCase = (revision: number) => {
  const content = Schema.decodeUnknownSync(PackageDefinitionSelectionRevisionSchema)({
    resourceRef: packageRef,
    revision,
  });
  const input = Schema.decodeUnknownSync(SelectionStockMeaningRequestSchema)({
    ...request,
    selection: { ...selection, packageOption: { contentRevision: content, optionRef: packageRef } },
  });
  const evidence = Schema.decodeUnknownSync(CatalogSelectionValidEvidenceSchema)({
    ...valid,
    basis: [...valid.basis, { role: 'PACKAGE_CONTENT', source: content }],
    selection: input.selection,
  });
  const base = prepared();
  const preparation = {
    ...base,
    quantity: { ...base.quantity, targetId: packageRef.resourceId },
    selection: input.selection,
    sources: { ...base.sources, packageDefinition: content },
  };
  return { evidence, input, preparation };
};

it.effect('publishes neither package nor loose Variant stock for exact or stale package evidence', () =>
  Effect.gen(function* unpublishedPackage() {
    const { evidence, input, preparation } = packageCase(7);
    for (const source of [
      sourceWith(evidence, preparation),
      sourceWith(packageCase(5).evidence, preparation),
      sourceWith(valid),
    ]) {
      expect(yield* ask(source, input)).toEqual({ outcome: 'MEANING_NOT_PUBLISHED' });
    }
  }),
);

it.effect('does not state Variant stock from evidence or quantity prepared for another selection', () =>
  Effect.gen(function* otherSelection() {
    const other = Schema.decodeUnknownSync(CatalogSelectionSchema)({
      productRef,
      variantRef: catalogRef('variant', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
    });
    const variant = { ...valid.membership.variant, resourceRef: other.variantRef };
    const evidence = Schema.decodeUnknownSync(CatalogSelectionValidEvidenceSchema)({
      ...valid,
      basis: valid.basis.map((entry) => (entry.role === 'VARIANT' ? { ...entry, source: variant } : entry)),
      membership: { ...valid.membership, variant },
      selection: other,
    });
    const base = prepared();
    const preparation = {
      ...base,
      quantity: { ...base.quantity, targetId: other.variantRef.resourceId },
      selection: other,
      sources: { ...base.sources, variant },
    };
    for (const source of [sourceWith(evidence), sourceWith(valid, preparation), sourceWith(evidence, preparation)]) {
      expect((yield* ask(source)).outcome).not.toBe('STATED');
    }
  }),
);

it.effect('does not state Variant stock when prepared revisions, Unit target, rule or amount disagree', () =>
  Effect.gen(function* inconsistentPreparation() {
    const base = prepared();
    const { quantity, sources } = base;
    const product = Schema.decodeUnknownSync(ProductSelectionRevisionSchema)({ resourceRef: productRef, revision: 4 });
    const variant = Schema.decodeUnknownSync(VariantSelectionRevisionSchema)({ resourceRef: variantRef, revision: 6 });
    for (const preparation of [
      { ...base, sources: { ...sources, product } },
      { ...base, sources: { ...sources, variant } },
      { ...base, quantity: { ...quantity, targetId: productRef.resourceId } },
      { ...base, quantity: { ...quantity, unitRuleRevision: 3 } },
      { ...base, quantity: { ...quantity, requested: '4' } },
      { ...base, quantity: { ...quantity, resulting: '4' } },
    ]) {
      expect((yield* ask(sourceWith(valid, preparation))).outcome).not.toBe('STATED');
    }
  }),
);

it.effect('derives no meaning for a Set or configured selection', () =>
  Effect.gen(function* composite() {
    const definition = {
      resourceRef: catalogRef('configuration-definition', '55555555-5555-4555-8555-555555555555'),
      revision: 1,
    };
    for (const extra of [
      { configuration: { choices: [], definition, productRef, variantRef } },
      {
        setComposition: {
          resourceRef: catalogRef('set-composition', '77777777-7777-4777-8777-777777777777'),
          revision: 1,
        },
      },
    ]) {
      const composed = Schema.decodeUnknownSync(SelectionStockMeaningRequestSchema)({
        amount: '2',
        selection: { productRef, variantRef, ...extra },
        unitRef,
      });
      expect(yield* ask(sourceWith(valid), composed)).toEqual({ outcome: 'MEANING_NOT_PUBLISHED' });
    }
  }),
);

it.effect('refuses another Unit and a quantity the Unit rule would change or reject', () =>
  Effect.gen(function* unsupported() {
    const other = prepared({ unitId: '88888888-8888-4888-8888-888888888888' });
    expect(yield* ask(sourceWith(valid, other))).toEqual({ outcome: 'UNIT_NOT_SUPPORTED' });
    expect(yield* ask(sourceWith(valid, prepared({ changed: true })))).toEqual({
      outcome: 'QUANTITY_NOT_SUPPORTED',
    });
    expect(yield* ask(sourceWith(valid, { reason: 'off step', status: 'INVALID' }))).toEqual({
      outcome: 'QUANTITY_NOT_SUPPORTED',
    });
    expect(yield* ask(sourceWith(valid, { reason: 'no unit', status: 'INDETERMINATE' }))).toEqual({
      outcome: 'UNVERIFIABLE',
    });
  }),
);

it.effect('is unavailable rather than negative when Catalog cannot read, and hides another Tenant', () =>
  Effect.gen(function* failures() {
    const unavailable = yield* ask(sourceWith({ kind: 'UNAVAILABLE', reason: 'controlled' })).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(unavailable)).toBe(true);
    const foreign = yield* readSelectionStockMeaning(
      request,
      '99999999-9999-4999-8999-999999999999',
      sourceWith(valid),
    ).pipe(Effect.provide(NodeCrypto.layer), Effect.flip);
    expect(Schema.is(ReadHandlerNotFound)(foreign)).toBe(true);
    expect(() =>
      Schema.decodeUnknownSync(SelectionStockMeaningRequestSchema)({
        amount: '2',
        selection,
        unitRef: { ...unitRef, tenantId: '99999999-9999-4999-8999-999999999999' },
      }),
    ).toThrow('Unit and Selection must share one Tenant');
  }),
);
