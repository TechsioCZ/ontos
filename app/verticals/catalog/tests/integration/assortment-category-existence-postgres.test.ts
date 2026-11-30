import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { AssortmentCategoryExistenceV1RequestSchema } from '../../shared/apis/assortment-category-existence-v1.ts';
import { catalogRelations, productCategories } from '../../src/database/schema.ts';
import { assortmentCategoryExistenceV1SourceForScope } from '../../src/persistence/assortment-category-existence-v1.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';

const scopeOf = (tenantId: string) =>
  ({
    authContextRef: `job:catalog-category-existence-test:${randomUUID()}`,
    authMethod: 'system',
    correlationId: randomUUID(),
    principalId: randomUUID(),
    tenantId,
  }) satisfies OperationalScope;

const categoryIdOf = (value: string) =>
  Schema.decodeSync(AssortmentCategoryExistenceV1RequestSchema)({ categoryId: value }).categoryId;

it.live('states whether the Tenant has one Category, retired or not, and never another Tenant’s', () =>
  Effect.scoped(
    Effect.gen(function* categoryExistence() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const owner = scopeOf(randomUUID());
      const stranger = scopeOf(randomUUID());
      const category = categoryIdOf(randomUUID());
      yield* runtime.transaction((transaction) =>
        installOperationalScope(transaction, owner).pipe(
          Effect.flatMap((scoped) => categoryPersistenceForScope(scoped, owner)),
          Effect.flatMap((categories) =>
            categories.createCategory({
              actionInvocationId: randomUUID(),
              categoryId: category,
              name: 'Existence',
              principalId: owner.principalId,
              reason: 'Category existence fixture',
              tenantId: owner.tenantId,
            }),
          ),
        ),
      );
      const exists = (scope: OperationalScope, categoryId: string) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope).pipe(
            Effect.flatMap((scoped) =>
              assortmentCategoryExistenceV1SourceForScope(scoped, scope).exists(categoryIdOf(categoryId)),
            ),
          ),
        );

      expect(yield* exists(owner, category)).toBe(true);
      expect(yield* exists(owner, randomUUID())).toBe(false);
      expect(yield* exists(stranger, category)).toBe(false);

      yield* admin
        .update(productCategories)
        .set({ lifecycleState: 'RETIRED' })
        .where(eq(productCategories.categoryId, category));
      expect(yield* exists(owner, category)).toBe(true);
    }),
  ),
);
