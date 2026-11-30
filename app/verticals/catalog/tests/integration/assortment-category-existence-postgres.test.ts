import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { AssortmentCategoryExistenceV1RequestSchema } from '../../shared/apis/assortment-category-existence-v1.ts';
import { assortmentCategoryExistenceV1SourceForScope } from '../../src/persistence/assortment-category-existence-v1.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import type { CategoryPersistence } from '../../src/persistence/category-persistence.ts';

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
      const { runtime: runtimeClient } = yield* testDatabaseClients;
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const owner = scopeOf(randomUUID());
      const stranger = scopeOf(randomUUID());
      const category = categoryIdOf(randomUUID());
      /** One real Category command of the owning Tenant, so the owner's events stay complete. */
      const command = <Value, Failure>(write: (categories: CategoryPersistence) => Effect.Effect<Value, Failure>) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, owner).pipe(
            Effect.flatMap((scoped) => categoryPersistenceForScope(scoped, owner)),
            Effect.flatMap(write),
          ),
        );
      const attribution = () => ({
        actionInvocationId: randomUUID(),
        principalId: owner.principalId,
        reason: 'Category existence fixture',
        tenantId: owner.tenantId,
      });
      yield* command((categories) =>
        categories.createCategory({ ...attribution(), categoryId: category, name: 'Existence' }),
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

      const retired = yield* command((categories) =>
        categories.retireCategory({ ...attribution(), categoryId: category, expectedRevision: 1 }),
      );
      expect(retired).toMatchObject({ category: { lifecycle: 'RETIRED' } });
      expect(yield* exists(owner, category)).toBe(true);
    }),
  ),
);
