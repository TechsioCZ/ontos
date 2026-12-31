import { randomUUID } from 'node:crypto';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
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
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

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
            const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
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
            return categories
              .createCategory(parentCategoryId === undefined ? input : { ...input, parentCategoryId })
              .pipe(withUnrecordedStaffWrites);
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

      // A retired category makes only the Products that depend on it unavailable. No Category command retires an
      // assigned Category, so the row is written directly and restored, as the schema verifier compares it with events.
      const writeLifecycle = (lifecycleState: 'ACTIVE' | 'RETIRED') =>
        admin.update(productCategories).set({ lifecycleState }).where(eq(productCategories.categoryId, retired));
      yield* Effect.acquireRelease(writeLifecycle('RETIRED'), () => writeLifecycle('ACTIVE').pipe(Effect.orDie));
      expect(yield* verify(proven)).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
      const afterRetirement = yield* observe(categorised, underRetired);
      expect(observation(afterRetirement).classification.state).toBe('PROVEN');
      expect(observation(afterRetirement).products.map(({ status }) => status)).toEqual(['CLASSIFIED', 'UNAVAILABLE']);

      yield* assign(root, uncategorised);
      expect(yield* verify(afterRetirement)).toEqual({ operation: 'VERIFY_CURRENT', status: 'STALE' });
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('never blocks a Category write and discards a read that a write cut across', () =>
  Effect.scoped(
    Effect.gen(function* classificationBatchConcurrency() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const tenant = { ...scope, tenantId: randomUUID() };
      const runScoped = <Value, Failure>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
      ) =>
        runtime.transaction((transaction) =>
          // A write a reader held back fails here instead of hanging the test that expects it to proceed.
          transaction
            .execute(sql`set local lock_timeout = '10s'`)
            .pipe(
              Effect.andThen(installOperationalScope(transaction, tenant, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
              Effect.flatMap(operation),
            ),
        );
      const observe = (transaction: ScopedTransactionExecutor, id: typeof categorised) =>
        observeOrVerifyAssortmentProductClassificationBatchV1(
          { effectiveAt, operation: 'OBSERVE', productIds: [id] },
          tenant.tenantId,
          assortmentProductClassificationBatchV1SourceForScope(transaction, tenant),
        );
      const createCategory = (name: string) => {
        const categoryId = randomUUID();
        return runScoped((transaction) =>
          Effect.flatMap(categoryPersistenceForScope(transaction, tenant), (categories) =>
            categories
              .createCategory({
                actionInvocationId: randomUUID(),
                categoryId,
                name,
                principalId,
                reason: 'Classification batch fixture',
                tenantId: tenant.tenantId,
              })
              .pipe(withUnrecordedStaffWrites),
          ),
        ).pipe(Effect.as(categoryId));
      };
      const id = productId();
      yield* admin.insert(products).values({
        createdByActionInvocationId: randomUUID(),
        createdByPrincipalId: principalId,
        productId: id,
        tenantId: tenant.tenantId,
      });
      const first = yield* createCategory('First');

      // A write commits while a reading transaction is still open.
      const read = yield* Deferred.make<boolean>();
      const written = yield* Deferred.make<boolean>();
      const openReader = yield* runScoped((transaction) =>
        Effect.gen(function* readTwiceAroundAWrite() {
          const before = observation(yield* observe(transaction, id));
          yield* Deferred.succeed(read, true);
          yield* Deferred.await(written);
          return [before, observation(yield* observe(transaction, id))];
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(read);
      yield* createCategory('Second');
      yield* Deferred.succeed(written, true);
      const [before, after] = yield* Fiber.join(openReader);
      expect(before?.classification).toMatchObject({ revision: { hierarchy: 1 } });
      expect(after?.classification).toMatchObject({ revision: { hierarchy: 2 } });

      // A write that commits between the fence read and the facts is seen: the read is taken again. The write is one
      // real assignment, holding the facts until the reader waits for them.
      const locked = yield* Deferred.make<boolean>();
      const writer = yield* runtime
        .transaction((transaction) =>
          Effect.gen(function* holdFactsThenAssign() {
            yield* transaction.execute(sql`set local statement_timeout = '10s'`);
            const scoped = yield* installOperationalScope(transaction, tenant, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
            yield* transaction.execute(sql`lock table catalog.product_category_assignments in access exclusive mode`);
            yield* Deferred.succeed(locked, true);
            // Commit only once the reader, past its first fence read, waits for the facts.
            yield* transaction.execute(sql`do $$ begin
              while not exists (select from pg_catalog.pg_locks
                where relation = 'catalog.product_category_assignments'::regclass and not granted)
              loop perform pg_catalog.pg_sleep(0.02); end loop;
            end $$`);
            const categories = yield* categoryPersistenceForScope(scoped, tenant);
            yield* categories.addAssignment({
              actionInvocationId: randomUUID(),
              categoryId: first,
              principalId,
              productId: id,
              reason: 'Classification batch fixture',
              tenantId: tenant.tenantId,
            });
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const cutAcross = yield* runScoped((transaction) => observe(transaction, id)).pipe(Effect.forkChild);
      yield* Fiber.join(writer);
      expect(observation(yield* Fiber.join(cutAcross)).classification).toMatchObject({
        revision: { assignments: 1, hierarchy: 2 },
      });
    }),
  ).pipe(withStandInDatabaseClock),
);
