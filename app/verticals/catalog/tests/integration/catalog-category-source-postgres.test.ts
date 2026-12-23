import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { CatalogCategorySourceRequestSchema } from '../../shared/apis/catalog-category-source.ts';
import { CatalogSourceCorrelationSchema } from '../../shared/domain/catalog-source-correlation.ts';
import { catalogRelations, productCategories, productCategoryEvents, products } from '../../src/database/schema.ts';
import { catalogCategorySourceReadsForScope } from '../../src/persistence/catalog-category-source-reads.ts';
import { readCatalogPublicationSource } from '../../src/persistence/catalog-publication-source.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import type { CategoryPersistence } from '../../src/persistence/category-persistence.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';

const source = (recordId: string) =>
  Schema.decodeUnknownSync(CatalogSourceCorrelationSchema)({
    issuerId: 'abra',
    mappingRevision: '1',
    recordId,
    recordNamespace: 'categories',
    routeScope: 'symmy',
  });

/*
 * A source category tree against the real Catalog tables under the runtime role: created once per source record,
 * revised and moved on the returned revisions, read back by record id, assigned to a Product and hidden from
 * customers with everything below it.
 */
it.live('keeps a source category tree under its record ids and hides a hidden subtree from customers', () =>
  Effect.scoped(
    Effect.gen(function* categorySource() {
      const tenantId = randomUUID();
      const principalId = randomUUID();
      const productId = randomUUID();
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const scope = {
        ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authContextRef: 'job:catalog-category-source-test:run:1',
          authMethod: 'system',
          principalId,
          tenantId,
        }),
        correlationId: 'catalog-category-source-test',
      };
      const inTenant = <Value, Failure, Requirements>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap(operation),
          ),
        );
      const write = <Value, Failure, Requirements>(
        operation: (service: CategoryPersistence) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        inTenant((transaction) =>
          categoryPersistenceForScope(transaction, scope).pipe(Effect.flatMap(operation), withUnrecordedStaffWrites),
        );
      const mutation = () => ({ actionInvocationId: randomUUID(), principalId, reason: 'ERP import', tenantId });
      const create = (recordId: string, name: string, parentCategoryId?: string) =>
        write((service) =>
          service.createCategory({
            ...mutation(),
            categoryId: randomUUID(),
            name,
            parentCategoryId,
            source: source(recordId),
          }),
        );
      const createdId = (outcome: Effect.Success<ReturnType<typeof create>>) =>
        'category' in outcome ? outcome.category.categoryRef.resourceId : '';

      const root = createdId(yield* create('1', 'Furniture'));
      const chairs = createdId(yield* create('2', 'Chairs', root));
      const office = createdId(yield* create('3', 'Office chairs', chairs));
      const again = yield* create('1', 'Furniture renamed in between');
      expect(again).toMatchObject({ category: { name: 'Furniture' }, changed: false });
      expect(createdId(again)).toBe(root);
      expect(
        yield* admin.select().from(productCategories).where(eq(productCategories.tenantId, tenantId)),
      ).toHaveLength(3);

      // A retired Category keeps its parent ACTIVE, so an import can always reactivate it where it is, then move it.
      const lifecycle = (operation: 'reactivateCategory' | 'retireCategory', categoryId: string, revision: number) =>
        write((service) => service[operation]({ ...mutation(), categoryId, expectedRevision: revision }));
      expect(yield* lifecycle('retireCategory', office, 1)).toMatchObject({ category: { lifecycle: 'RETIRED' } });
      expect(yield* lifecycle('retireCategory', chairs, 1)).toHaveProperty('reason', 'Category has children');
      expect(yield* lifecycle('reactivateCategory', office, 2)).toMatchObject({ category: { lifecycle: 'ACTIVE' } });

      const revise = (expectedRevision: number, position: number, hidden: boolean) =>
        write((service) =>
          service.renameCategory({
            ...mutation(),
            categoryId: chairs,
            expectedRevision,
            hidden,
            name: 'Chairs',
            position,
          }),
        );
      expect(yield* revise(1, 2, false)).toMatchObject({
        category: { hidden: false, position: 2, revision: 2 },
        changed: true,
      });
      expect(yield* revise(2, 2, false)).toMatchObject({ category: { revision: 2 }, changed: false });
      expect(yield* revise(1, 3, false)).toHaveProperty('actualRevision', 2);
      expect(
        yield* write((service) => service.moveCategory({ ...mutation(), categoryId: chairs, expectedRevision: 2 })),
      ).toMatchObject({ category: { revision: 3 }, changed: true });
      expect(
        yield* write((service) =>
          service.moveCategory({ ...mutation(), categoryId: chairs, expectedRevision: 3, parentCategoryId: root }),
        ),
      ).toMatchObject({ category: { parentRef: { resourceId: root }, revision: 4 }, changed: true });
      expect(yield* revise(4, 2, true)).toMatchObject({ category: { hidden: true, revision: 5 }, changed: true });
      expect(
        (yield* admin
          .select({ changeKind: productCategoryEvents.changeKind })
          .from(productCategoryEvents)
          .where(eq(productCategoryEvents.categoryId, chairs))
          .orderBy(productCategoryEvents.categoryRevision)).map(({ changeKind }) => changeKind),
      ).toEqual(['CREATED', 'REVISED', 'MOVED', 'MOVED', 'REVISED']);

      const read = (request: typeof CatalogCategorySourceRequestSchema.Encoded) =>
        inTenant((transaction) =>
          Schema.decodeUnknownEffect(CatalogCategorySourceRequestSchema)(request).pipe(
            Effect.flatMap((input) => catalogCategorySourceReadsForScope(transaction, scope).read(input)),
          ),
        );
      const qualifier = {
        issuerId: 'abra',
        operation: 'LIST' as const,
        recordNamespace: 'categories',
        routeScope: 'symmy',
      };
      const firstPage = yield* read({ ...qualifier, limit: 2 });
      expect(firstPage).toMatchObject({
        categories: [
          { name: 'Furniture', recordId: '1', revision: 1 },
          {
            hidden: true,
            name: 'Chairs',
            parentRef: { resourceId: root },
            position: 2,
            recordId: '2',
            revision: 5,
          },
        ],
        nextAfterRecordId: '2',
      });
      expect(yield* read({ ...qualifier, afterRecordId: '2' })).toMatchObject({
        categories: [{ categoryRef: { resourceId: office }, recordId: '3' }],
      });

      yield* admin
        .insert(products)
        .values({ createdByActionInvocationId: randomUUID(), createdByPrincipalId: principalId, productId, tenantId });
      const productRef = {
        moduleId: 'commerce.catalog' as const,
        resourceId: productId,
        resourceType: 'commerce.catalog.product' as const,
        tenantId,
      };
      const readAssignments = read({ operation: 'ASSIGNMENTS', productRefs: [productRef] });
      yield* write((service) => service.addAssignment({ ...mutation(), categoryId: office, productId }));
      expect(yield* readAssignments).toMatchObject({
        assignmentRevision: 1,
        products: [{ categoryRefs: [{ resourceId: office }], productRef }],
      });
      yield* write((service) => service.removeAssignment({ ...mutation(), categoryId: office, productId }));
      expect(yield* readAssignments).toMatchObject({ assignmentRevision: 2, products: [{ categoryRefs: [] }] });

      // The hidden Category and the visible one below it are unknown to a publication; the root stays known.
      const published = (categoryId: string) =>
        inTenant((transaction) =>
          readCatalogPublicationSource(transaction, scope, { categoryId, kind: 'category' }).pipe(
            Effect.provide(NodeCrypto.layer),
          ),
        ).pipe(Effect.map(({ kind }) => kind));
      expect(yield* published(root)).toBe('category_known');
      expect(yield* published(chairs)).toBe('not_found');
      expect(yield* published(office)).toBe('not_found');
    }),
  ),
);
