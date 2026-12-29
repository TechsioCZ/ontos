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
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  SELECTION_STOCK_MEANING_ITEMS_MAXIMUM,
  SelectionStockMeaningItemSchema,
  SelectionStockMeaningRequestSchema,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { SelectionStockMeaningItem } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { readSelectionStockMeanings } from '../../src/api/selection-stock-meaning.read.ts';
import type { CatalogQuantityPreparation } from '../../src/persistence/catalog-quantity-preparation.ts';
import type { CatalogSelectionEvidenceServiceResult } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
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
const request = Schema.decodeUnknownSync(SelectionStockMeaningItemSchema)({ amount: '2', selection, unitRef });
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
  assessMany: (requests) => Effect.succeed(requests.map(() => ({ evidence, missingRoles: [] }))),
  observeQuantities: () => Effect.succeed(() => Effect.succeed(preparation)),
});

const askAll = (source: SelectionStockMeaningSource, items: readonly SelectionStockMeaningItem[]) =>
  readSelectionStockMeanings({ items }, tenantId, source).pipe(Effect.map(({ answers }) => answers));
/** What Catalog answers about one item asked on its own. */
const ask = (source: SelectionStockMeaningSource, item: SelectionStockMeaningItem = request) =>
  askAll(source, [item]).pipe(Effect.map(([only]) => only));

const packageRef = catalogRef('package-definition', '66666666-6666-4666-8666-666666666666');
const packageCase = (revision: number) => {
  const content = Schema.decodeUnknownSync(PackageDefinitionSelectionRevisionSchema)({
    resourceRef: packageRef,
    revision,
  });
  const input = Schema.decodeUnknownSync(SelectionStockMeaningItemSchema)({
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

/* Several items in one request. */

const persistenceUnavailable = new CatalogPersistenceUnavailable({
  code: 'catalog_persistence_unavailable',
  reason: 'controlled',
});
const variantId = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const itemOf = (n: number, tenant = tenantId) => {
  const ofTenant = (reference: ReturnType<typeof catalogRef>) => ({ ...reference, tenantId: tenant });
  return Schema.decodeUnknownSync(SelectionStockMeaningItemSchema)({
    amount: '2',
    selection: { productRef: ofTenant(productRef), variantRef: ofTenant(catalogRef('variant', variantId(n))) },
    unitRef: ofTenant(unitRef),
  });
};
const evidenceOf = ({ selection: { variantRef: asked }, selection: own }: SelectionStockMeaningItem) =>
  Schema.decodeUnknownSync(CatalogSelectionValidEvidenceSchema)({
    ...valid,
    basis: valid.basis.map((entry) =>
      entry.role === 'VARIANT' ? { ...entry, source: { resourceRef: asked, revision: 5 } } : entry,
    ),
    membership: { ...valid.membership, variant: { resourceRef: asked, revision: 5 } },
    selection: own,
  });
type Assessment = CatalogSelectionEvidenceServiceResult;
const assessmentOf = (n: number): Assessment => {
  const evidence = evidenceOf(itemOf(n));
  switch (n) {
    case 2: {
      return { evidence: refused('INVALID'), missingRoles: [] };
    }
    case 3: {
      return { evidence: refused('INDETERMINATE'), missingRoles: [], sourceChanged: true };
    }
    case 4: {
      return { evidence: { kind: 'UNAVAILABLE', reason: 'controlled' }, missingRoles: [] };
    }
    default: {
      return { evidence, missingRoles: [] };
    }
  }
};
const numberOf = (resourceId: string) => Number(resourceId.slice(-12));
/** Every Variant its own facts: 2 has ended, 3 changed while it was assessed, 4 and 5 cannot be read, 6 is rounded. */
const mixedSource = () => {
  const reads: (readonly [string, readonly number[]])[] = [];
  const source: SelectionStockMeaningSource = {
    assessMany: (requests) =>
      Effect.sync(() => {
        const asked = requests.map(({ selection: { variantRef: own } }) => numberOf(own.resourceId));
        reads.push(['assess', asked]);
        return asked.map(assessmentOf);
      }),
    observeQuantities: (selections) =>
      Effect.sync(() => {
        reads.push(['quantities', selections.map(({ variantRef: own }) => numberOf(own.resourceId))]);
        return ({ selection: own }) => {
          const n = numberOf(own.variantRef.resourceId);
          if (n === 5) {
            return Effect.fail(persistenceUnavailable);
          }
          const base = prepared({ changed: n === 6 });
          return Effect.succeed({
            ...base,
            quantity: { ...base.quantity, targetId: own.variantRef.resourceId },
            selection: own,
            sources: {
              ...base.sources,
              variant: Schema.decodeUnknownSync(VariantSelectionRevisionSchema)({
                resourceRef: own.variantRef,
                revision: 5,
              }),
            },
          });
        };
      }),
  };
  return { reads, source };
};

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('states the meaning of a plain Variant with the revisions it rests on', () =>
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

  suite.effect('states no meaning for a selection that is not Current or cannot be verified', () =>
    Effect.gen(function* notCurrent() {
      expect(yield* ask(sourceWith(refused('INVALID')))).toEqual({ outcome: 'SELECTION_NOT_CURRENT' });
      expect(yield* ask(sourceWith(refused('INDETERMINATE')))).toEqual({ outcome: 'UNVERIFIABLE' });
    }),
  );

  suite.effect('publishes neither package nor loose Variant stock for exact or stale package evidence', () =>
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

  suite.effect('does not state Variant stock from evidence or quantity prepared for another selection', () =>
    Effect.gen(function* otherSelection() {
      const other = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
        productRef,
        variantRef: catalogRef('variant', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
      });
      const variant = { ...valid.membership.variant, resourceRef: other.variantRef };
      const evidence = yield* Schema.decodeUnknownEffect(CatalogSelectionValidEvidenceSchema)({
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
        expect(yield* ask(source)).not.toMatchObject({ outcome: 'STATED' });
      }
    }),
  );

  suite.effect('does not state Variant stock when prepared revisions, Unit target, rule or amount disagree', () =>
    Effect.gen(function* inconsistentPreparation() {
      const base = prepared();
      const { quantity, sources } = base;
      const product = yield* Schema.decodeUnknownEffect(ProductSelectionRevisionSchema)({
        resourceRef: productRef,
        revision: 4,
      });
      const variant = yield* Schema.decodeUnknownEffect(VariantSelectionRevisionSchema)({
        resourceRef: variantRef,
        revision: 6,
      });
      for (const preparation of [
        { ...base, sources: { ...sources, product } },
        { ...base, sources: { ...sources, variant } },
        { ...base, quantity: { ...quantity, targetId: productRef.resourceId } },
        { ...base, quantity: { ...quantity, unitRuleRevision: 3 } },
        { ...base, quantity: { ...quantity, requested: '4' } },
        { ...base, quantity: { ...quantity, resulting: '4' } },
      ]) {
        expect(yield* ask(sourceWith(valid, preparation))).not.toMatchObject({ outcome: 'STATED' });
      }
    }),
  );

  suite.effect('derives no meaning for a Set or configured selection', () =>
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
        const composed = yield* Schema.decodeUnknownEffect(SelectionStockMeaningItemSchema)({
          amount: '2',
          selection: { productRef, variantRef, ...extra },
          unitRef,
        });
        expect(yield* ask(sourceWith(valid), composed)).toEqual({ outcome: 'MEANING_NOT_PUBLISHED' });
      }
    }),
  );

  suite.effect('refuses another Unit and a quantity the Unit rule would change or reject', () =>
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

  suite.effect('is unavailable rather than negative when Catalog cannot read, and hides another Tenant', () =>
    Effect.gen(function* failures() {
      const unavailable = yield* ask(sourceWith({ kind: 'UNAVAILABLE', reason: 'controlled' })).pipe(Effect.flip);
      expect(Schema.is(ReadHandlerUnavailable)(unavailable)).toBe(true);
      // Nothing of a foreign Selection is read, not even when it is all that is asked.
      const foreign = yield* readSelectionStockMeanings({ items: [request] }, '99999999-9999-4999-8999-999999999999', {
        assessMany: () => Effect.die('A foreign Selection is not assessed'),
        observeQuantities: () => Effect.die('A foreign quantity is not observed'),
      });
      expect(foreign).toEqual({ answers: [{ outcome: 'NOT_FOUND' }] });
      expect(() =>
        Schema.decodeUnknownSync(SelectionStockMeaningItemSchema)({
          amount: '2',
          selection,
          unitRef: { ...unitRef, tenantId: '99999999-9999-4999-8999-999999999999' },
        }),
      ).toThrow(Schema.SchemaError);
    }),
  );

  suite.effect('answers a mixed set in the order asked, each item exactly as it is answered alone', () =>
    Effect.gen(function* mixedSet() {
      const foreign = itemOf(8, '99999999-9999-4999-8999-999999999999');
      const items = [itemOf(7), itemOf(6), itemOf(5), foreign, itemOf(4), itemOf(3), itemOf(2), itemOf(1)];
      const { reads, source } = mixedSource();
      const together = yield* askAll(source, items);
      expect(together.map(({ outcome }) => outcome)).toEqual([
        'STATED',
        'QUANTITY_NOT_SUPPORTED',
        'UNAVAILABLE',
        'NOT_FOUND',
        'UNAVAILABLE',
        'UNAVAILABLE',
        'SELECTION_NOT_CURRENT',
        'STATED',
      ]);
      // One assessment and one later observation for the whole set, and nothing observed for an item that has its answer.
      expect(reads).toEqual([
        ['assess', [7, 6, 5, 4, 3, 2, 1]],
        ['quantities', [7, 6, 5, 1]],
      ]);
      for (const [index, item] of items.entries()) {
        // Alone, an item whose rows cannot be read fails the Read, which its caller takes for the same outage.
        const alone = yield* ask(mixedSource().source, item).pipe(
          Effect.catchTag('ReadHandlerUnavailable', () => Effect.succeed({ outcome: 'UNAVAILABLE' as const })),
        );
        expect(alone).toEqual(together[index]);
      }
    }),
  );

  suite.effect(
    'fails the whole Read, so that each item can be asked alone, when rows all items share cannot be read',
    () =>
      Effect.gen(function* sharedOutage() {
        const { source } = mixedSource();
        for (const broken of [
          sourceWith({ kind: 'UNAVAILABLE', reason: 'controlled' }),
          { ...source, observeQuantities: () => Effect.fail(persistenceUnavailable) },
        ]) {
          const failure = yield* askAll(broken, [itemOf(1), itemOf(2)]).pipe(Effect.flip);
          expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
        }
      }),
  );

  it('takes one item to as many as its callers put in one step', () => {
    const accepts = Schema.is(SelectionStockMeaningRequestSchema);
    const itemsOf = (length: number) => ({ items: Array.from({ length }, (_, index) => itemOf(index + 1)) });
    expect(
      [0, 1, SELECTION_STOCK_MEANING_ITEMS_MAXIMUM, SELECTION_STOCK_MEANING_ITEMS_MAXIMUM + 1].map((length) =>
        accepts(itemsOf(length)),
      ),
    ).toEqual([false, true, true, false]);
    expect(SELECTION_STOCK_MEANING_ITEMS_MAXIMUM).toBe(12);
    // The form that asked about one Selection is gone.
    expect(accepts(itemOf(1))).toBe(false);
  });
});
