import { randomUUID } from 'node:crypto';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import type {
  AssortmentClassificationBatchV1OperationRequest,
  AssortmentProductClassificationBatchV1Response,
} from '../../shared/apis/assortment-product-classification-batch-v1.ts';
import { catalogRelations, productCategories, products } from '../../src/database/schema.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import {
  assortmentProductClassificationBatchV1SourceForScope,
  observeOrVerifyAssortmentProductClassificationBatchV1,
} from '../../src/persistence/assortment-product-classification-batch-v1.ts';

const tenantId = randomUUID();
const principalId = randomUUID();
const scope = {
  authContextRef: `job:catalog-classification-batch-test:${randomUUID()}`,
  authMethod: 'system',
  correlationId: randomUUID(),
  principalId,
  tenantId,
} satisfies OperationalScope;
const effectiveAt = DateTime.fromDateUnsafe(new Date('2030-01-01T00:00:00.000Z'));
const productId = () => Schema.decodeSync(ProductRefSchema.fields.resourceId)(randomUUID());
const categorised = productId();
const uncategorised = productId();
const underRetired = productId();
const absent = productId();
const root = randomUUID();
const child = randomUUID();
const grandchild = randomUUID();
const retired = randomUUID();

const observation = (response: AssortmentProductClassificationBatchV1Response) => {
  if (response.operation !== 'OBSERVE') {
    throw new Error('Expected a classification observation');
  }
  return response.observation;
};

const byProduct = (response: AssortmentProductClassificationBatchV1Response) =>
  new Map<string, ReturnType<typeof observation>['products'][number]>(
    observation(response).products.map((product) => [product.productRef.resourceId, product]),
  );

it.live('proves per-Product category chains under one Tenant fence and detects later change', () =>
  Effect.scoped(
    Effect.gen(function* classificationBatchPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const runScoped = <Value, Failure>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedCatalogOperation() {
            const scoped = yield* installOperationalScope(transaction, scope);
            return yield* operation(scoped);
          }),
        );
      const run = (request: AssortmentClassificationBatchV1OperationRequest) =>
        runScoped((transaction) =>
          observeOrVerifyAssortmentProductClassificationBatchV1(
            request,
            tenantId,
            assortmentProductClassificationBatchV1SourceForScope(transaction, scope),
          ),
        );
      const observe = (...productIds: (typeof categorised)[]) => run({ effectiveAt, operation: 'OBSERVE', productIds });
      const verify = (response: AssortmentProductClassificationBatchV1Response) =>
        run({ observation: observation(response), operation: 'VERIFY_CURRENT' });

      yield* admin.insert(products).values(
        [categorised, uncategorised, underRetired].map((id) => ({
          createdByActionInvocationId: randomUUID(),
          createdByPrincipalId: principalId,
          productId: id,
          tenantId,
        })),
      );

      // No Category was ever written: existence is known, but no classification set can be proved.
      const unfenced = yield* observe(categorised, absent);
      expect(observation(unfenced).classification).toEqual({ state: 'UNPROVEN' });
      expect(observation(unfenced).products.map(({ status }) => status)).toEqual(['UNAVAILABLE', 'NOT_FOUND']);
      expect(yield* verify(unfenced)).toEqual({ operation: 'VERIFY_CURRENT', status: 'CURRENT' });

      const createCategory = (categoryId: string, name: string, parentCategoryId?: string) =>
        runScoped((transaction) =>
          Effect.flatMap(categoryPersistenceForScope(transaction, scope), (categories) => {
            const input = {
              actionInvocationId: randomUUID(),
              categoryId,
              name,
              principalId,
              reason: 'Classification batch fixture',
              tenantId,
            };
            return categories.createCategory(parentCategoryId === undefined ? input : { ...input, parentCategoryId });
          }),
        );
      const assign = (categoryId: string, id: string) =>
        runScoped((transaction) =>
          Effect.flatMap(categoryPersistenceForScope(transaction, scope), (categories) =>
            categories.addAssignment({
              actionInvocationId: randomUUID(),
              categoryId,
              principalId,
              productId: id,
              reason: 'Classification batch fixture',
              tenantId,
            }),
          ),
        );
      yield* createCategory(root, 'Root');
      yield* createCategory(child, 'Child', root);
      yield* createCategory(grandchild, 'Grandchild', child);
      yield* createCategory(retired, 'Retired later');
      yield* assign(grandchild, categorised);
      yield* assign(retired, underRetired);
      expect(yield* verify(unfenced)).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });

      const proven = yield* observe(categorised, uncategorised, underRetired, absent);
      expect(observation(proven).classification.state).toBe('PROVEN');
      const classified = byProduct(proven).get(categorised);
      if (classified?.status !== 'CLASSIFIED') {
        throw new Error('Expected a classified Product');
      }
      expect(classified.directCategories.map(({ resourceId }) => resourceId)).toEqual([grandchild]);
      // Every referenced category states its own chain, so a consumer can order two ancestors.
      expect(
        new Map(
          classified.ancestries.map(({ ancestors, categoryRef }) => [
            categoryRef.resourceId,
            ancestors.map(({ resourceId }) => resourceId),
          ]),
        ),
      ).toEqual(
        new Map([
          [root, []],
          [child, [root]],
          [grandchild, [child, root]],
        ]),
      );
      expect(byProduct(proven).get(uncategorised)).toMatchObject({ directCategories: [], status: 'CLASSIFIED' });
      expect(byProduct(proven).get(absent)?.status).toBe('NOT_FOUND');
      expect(yield* verify(proven)).toEqual({ operation: 'VERIFY_CURRENT', status: 'CURRENT' });

      // A retired category makes only the Products that depend on it unavailable.
      yield* admin
        .update(productCategories)
        .set({ lifecycleState: 'RETIRED' })
        .where(eq(productCategories.categoryId, retired));
      expect(yield* verify(proven)).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
      const afterRetirement = yield* observe(categorised, underRetired);
      expect(observation(afterRetirement).classification.state).toBe('PROVEN');
      expect(observation(afterRetirement).products.map(({ status }) => status)).toEqual(['CLASSIFIED', 'UNAVAILABLE']);

      yield* assign(root, uncategorised);
      expect(yield* verify(afterRetirement)).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
    }),
  ),
);
