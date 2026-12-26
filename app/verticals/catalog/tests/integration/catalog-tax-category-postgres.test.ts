import { defineDatabaseIdentityEnrollment, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  attributeValueSets,
  catalogRelations,
  packageContentRevisions,
  packageDefinitions,
  productUnits,
} from '../../src/database/schema.ts';
import { packageOptionTaxCategoryPersistenceForScope } from '../../src/persistence/package-option-tax-category-persistence.ts';
import { SetProductSupplementaryFactsPayloadSchema } from '../../shared/actions/set-product-supplementary-facts.ts';
import { productSupplementaryFactsPersistenceForScope } from '../../src/persistence/product-supplementary-facts-persistence.ts';
import { readVariantItemCondition } from '../../src/persistence/variant-text-attribute.ts';
import { readCatalogTaxCategory } from '../../src/persistence/catalog-tax-category-read.ts';
import { declareTaxCategory, seedTaxedProduct, setTaxCategory } from '../support/tax-category.fixture.ts';

const SubjectSchema = Schema.Struct({ productRef: ProductRefSchema, variantRef: VariantRefSchema });

/*
 * The tax category D27 and the Storefront edge read (#1722, #1730), against the real Catalog tables under the runtime
 * role: the value the Attribute Definition of meaning `TAX_CATEGORY` holds for a Variant, and what the Catalog states
 * when it holds none or more than one.
 */

it.live('states the one tax category of a Variant and never chooses between two', () =>
  Effect.scoped(
    Effect.gen(function* taxCategory() {
      const tenantId = randomUUID();
      const principalId = randomUUID();
      const productId = randomUUID();
      const variantId = randomUUID();
      const typeId = randomUUID();
      const [definitionId, secondDefinitionId] = [randomUUID(), randomUUID()];
      const [conditionId, otherConditionId, productOnlyId] = [randomUUID(), randomUUID(), randomUUID()];
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const scope = {
        ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authContextRef: 'job:catalog-tax-category-test:run:1',
          authMethod: 'system',
          principalId,
          tenantId,
        }),
        correlationId: 'catalog-tax-category-test',
      };
      const inTenant = <Value, Failure, Requirements>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap(operation),
          ),
        );
      const read = inTenant((transaction) =>
        readCatalogTaxCategory(transaction, scope, { items: [{ productId, variantId }] })
          .pipe(Effect.map(({ items }) => items[0]))
          .pipe(Effect.provide(NodeCrypto.layer)),
      );
      const product = { principalId, productId, tenantId, typeId, variantId };
      const setCategory = (attributeDefinitionId: string, category: string) =>
        inTenant((transaction) =>
          setTaxCategory(transaction, scope, product, { attributeDefinitionId, category }).pipe(
            Effect.provide(NodeCrypto.layer),
          ),
        );

      yield* seedTaxedProduct(admin, product);

      expect(yield* read).toEqual({ outcome: 'NOT_STATED' });
      yield* declareTaxCategory(admin, product, definitionId);
      expect(yield* read).toEqual({ outcome: 'NOT_STATED' });

      yield* setCategory(definitionId, 'STANDARD');
      expect(yield* read).toMatchObject({
        category: 'STANDARD',
        factRevisionRef: `commerce.catalog.attribute-value:${definitionId}:${productId}@1`,
        outcome: 'STATED',
        // since when it holds, which dates how far back an earlier price can be computed with it (#1731)
        statedSince: expect.any(String),
      });

      // A pack never takes its Variant's category: it has only what the operator stated for it (#1745).
      const packageDefinitionId = randomUUID();
      yield* admin.insert(packageDefinitions).values({
        createdByActionInvocationId: randomUUID(),
        createdByPrincipalId: principalId,
        packageDefinitionId,
        productId,
        tenantId,
        variantId,
      });
      const unitId = randomUUID();
      yield* admin.insert(productUnits).values({
        code: `piece-${unitId}`,
        currentRuleRevision: 1,
        label: 'piece',
        lifecycleState: 'ACTIVE',
        tenantId,
        unitId,
      });
      yield* admin.insert(packageContentRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        amount: '5',
        changeKind: 'physical_change',
        effectiveAt: DateTime.toDateUtc(yield* DateTime.now),
        evidenceRefs: ['catalog-record:pack'],
        lifecycleState: 'DRAFT',
        packageDefinitionId,
        productId,
        reason: 'A pack of five',
        revision: 1,
        tenantId,
        unitResourceId: unitId,
        unitResourceType: 'commerce.catalog.product-unit',
        variantId,
      });
      const readPack = (pack: string) =>
        inTenant((transaction) =>
          readCatalogTaxCategory(transaction, scope, {
            items: [
              {
                packageDefinitionId: pack,
                productId,
                variantId,
              },
            ],
          })
            .pipe(Effect.map(({ items }) => items[0]))
            .pipe(Effect.provide(NodeCrypto.layer)),
        );
      const statePack = (category: string, expectedCurrentRevision?: number, pack = packageDefinitionId) =>
        inTenant((transaction) =>
          packageOptionTaxCategoryPersistenceForScope(transaction, scope).state({
            actionInvocationId: randomUUID(),
            category,
            evidenceRefs: [],
            expectedContentRevision: 1,
            expectedCurrentRevision,
            packageDefinitionId: pack,
            reason: 'Tax category of the pack',
          }),
        ).pipe(
          Effect.map((outcome) =>
            Match.value(outcome).pipe(
              Match.tag('stated', ({ revision }) => `stated@${revision}`),
              Match.tag('stale', () => 'stale'),
              Match.tag('not_found', () => 'not_found'),
              Match.exhaustive,
            ),
          ),
        );
      expect(yield* readPack(packageDefinitionId)).toEqual({ outcome: 'NOT_STATED' });
      expect(yield* statePack('REDUCED', undefined, randomUUID())).toBe('not_found');
      expect(yield* statePack('REDUCED')).toBe('stated@1');
      expect(yield* statePack('STANDARD')).toBe('stale');
      expect(yield* statePack('ZERO', 1)).toBe('stated@2');
      expect(yield* readPack(packageDefinitionId)).toMatchObject({
        category: 'ZERO',
        factRevisionRef: `commerce.catalog.package-option-tax-category:${packageDefinitionId}@2`,
        outcome: 'STATED',
        packageDefinitionId,
        // since when it holds, which dates how far back an earlier price can be computed with it (#1731)
        statedSince: expect.any(String),
      });
      // A repeated loose Variant, an absent one and a pack retain the same evidence as independent reads.
      const loose = { productId, variantId };
      const missing = { productId, variantId: randomUUID() };
      const pack = { ...loose, packageDefinitionId };
      const ask = (items: readonly (typeof loose | typeof pack)[]) =>
        inTenant((transaction) =>
          readCatalogTaxCategory(transaction, scope, { items }).pipe(Effect.provide(NodeCrypto.layer)),
        );
      const mixed = yield* ask([loose, missing, pack, loose]);
      const independent = yield* Effect.forEach([loose, missing, pack, loose], (item) => ask([item]));
      expect(mixed.items).toEqual(
        independent.flatMap(({ items }) =>
          items.map((item) => (item.outcome === 'STATED' ? { ...item, observedAt: expect.any(String) } : item)),
        ),
      );

      expect(yield* readPack(randomUUID())).toEqual({ outcome: 'NOT_STATED' });
      expect(yield* read).toMatchObject({ category: 'STANDARD' });

      yield* declareTaxCategory(admin, product, secondDefinitionId);
      yield* setCategory(secondDefinitionId, 'REDUCED');
      expect(yield* read).toEqual({ outcome: 'AMBIGUOUS' });

      // The item condition is read the same way; a statement that is no condition is never left out (#1732).
      const variant = yield* Schema.decodeUnknownEffect(SubjectSchema)({
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        variantRef: {
          moduleId: 'commerce.catalog',
          resourceId: variantId,
          resourceType: 'commerce.catalog.variant',
          tenantId,
        },
      });
      const condition = inTenant((transaction) =>
        readVariantItemCondition(transaction, scope, variant).pipe(Effect.provide(NodeCrypto.layer)),
      );
      expect(yield* condition).toEqual({});
      // A value recorded for the Product alone cannot be read for the Variant, and is not the same as none (#1732).
      yield* declareTaxCategory(admin, product, productOnlyId, 'ITEM_CONDITION', ['PRODUCT']);
      expect(yield* condition).toEqual({});
      yield* setCategory(productOnlyId, 'USED');
      expect(yield* condition).toEqual({ condition: 'UNDETERMINED' });
      yield* admin
        .update(attributeValueSets)
        .set({ currentState: 'REMOVED' })
        .where(eq(attributeValueSets.attributeDefinitionId, productOnlyId));
      expect(yield* condition).toEqual({});
      yield* declareTaxCategory(admin, product, conditionId, 'ITEM_CONDITION');
      yield* setCategory(conditionId, 'USED');
      expect(yield* condition).toEqual({ condition: 'USED' });
      yield* declareTaxCategory(admin, product, otherConditionId, 'ITEM_CONDITION');
      yield* setCategory(otherConditionId, 'USED');
      expect(yield* condition).toEqual({ condition: 'UNDETERMINED' });

      // The category the Product's source states comes before the ambiguous Attribute values, and a change of
      // another supplementary fact does not restate it.
      const supplement = (expectedRevision: number, values: Readonly<Record<string, number | string>>) =>
        inTenant((transaction) =>
          productSupplementaryFactsPersistenceForScope(transaction, scope).change({
            actionInvocationId: randomUUID(),
            payload: Schema.decodeUnknownSync(SetProductSupplementaryFactsPayloadSchema)({
              ...values,
              evidenceRefs: ['fixture:erp'],
              expectedRevision,
              productRef: variant.productRef,
              reason: 'ERP product import',
            }),
            principalId,
          }),
        );
      yield* supplement(0, { taxCategory: 'cz.vat.standard' });
      yield* supplement(1, { taxCategory: 'cz.vat.standard', warrantyMonths: 12 });
      expect(yield* read).toMatchObject({
        category: 'cz.vat.standard',
        factRevisionRef: `commerce.catalog.product-tax-category:${productId}@1`,
        outcome: 'STATED',
        statedSince: expect.any(String),
      });
      // The statement speaks for the Product's own Variants: a Variant it does not have gets none of it.
      expect(
        yield* inTenant((transaction) =>
          readCatalogTaxCategory(transaction, scope, { items: [{ productId, variantId: randomUUID() }] })
            .pipe(Effect.map(({ items }) => items[0]))
            .pipe(Effect.provide(NodeCrypto.layer)),
        ),
      ).not.toHaveProperty('category');
      yield* supplement(2, { taxCategory: 'cz.vat.reduced' });
      expect(yield* read).toMatchObject({
        category: 'cz.vat.reduced',
        factRevisionRef: `commerce.catalog.product-tax-category:${productId}@3`,
      });
      yield* supplement(3, {});
      expect(yield* read).toEqual({ outcome: 'AMBIGUOUS' });
    }),
  ),
);
