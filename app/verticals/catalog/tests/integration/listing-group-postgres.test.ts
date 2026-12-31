import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  findPostgresFailure,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { ManageListingGroupPayload } from '../../shared/domain/listing-group-contract.ts';
import type { ListingGroupsRequest } from '../../shared/apis/listing-groups.ts';
import {
  catalogRelations,
  listingGroupMembers,
  listingGroups,
  products,
  productVariantAxisEvents,
  productVariants,
} from '../../src/database/schema.ts';
import { listingPersistenceForScope } from '../../src/persistence/listing-group-persistence.ts';
import { listingReadsForScope } from '../../src/persistence/listing-group-reads.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

it.live('protects exact selections with RLS and unique ownership, omits drafts and releases retired memberships', () =>
  Effect.scoped(
    Effect.gen(function* listingGroupPostgres() {
      const tenantId = randomUUID();
      const principalId = randomUUID();
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const context = (tenant: string) => ({
        ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authContextRef: 'job:catalog-listing-test:run:1',
          authMethod: 'system',
          principalId,
          tenantId: tenant,
        }),
        correlationId: 'catalog-listing-test',
      });
      const scope = context(tenantId);
      const scoped = <A, E, R>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
        tenant = scope,
      ) =>
        runtime.transaction((transaction) =>
          installOperationalScope(transaction, tenant, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap(operation),
          ),
        );
      const save = (input: ManageListingGroupPayload) =>
        scoped((transaction) => listingPersistenceForScope(transaction, scope).save(input, randomUUID()));
      const read = (query: ListingGroupsRequest) =>
        scoped((transaction) => listingReadsForScope(transaction, scope)(query));
      const reason = 'Curated group';
      const seed = (memberId: string, lifecycleState: 'ACTIVE' | 'DRAFT') =>
        Effect.gen(function* seedSelection() {
          const productId = randomUUID();
          const variantId = randomUUID();
          const basis = {
            createdByActionInvocationId: randomUUID(),
            createdByPrincipalId: principalId,
            productId,
            tenantId,
          };
          yield* admin.insert(products).values({ ...basis, lifecycleState, name: memberId });
          yield* admin.insert(productVariantAxisEvents).values({
            actingPrincipalId: principalId,
            actionInvocationId: randomUUID(),
            attributeDefinitionIds: [],
            axisRevision: 1,
            evidenceRefs: [],
            productId,
            reason,
            tenantId,
          });
          yield* admin.insert(productVariants).values({
            ...basis,
            combinationAxisRevision: 1,
            combinationKey: 'a'.repeat(64),
            lifecycleState: 'ACTIVE',
            variantId,
          });
          return { imageAssignmentIds: [], memberId, productId, variantId };
        });
      const draft = yield* seed('draft', 'DRAFT');
      const active = yield* seed('active', 'ACTIVE');
      const groupId = 'screws';
      const create = {
        categoryIds: [],
        expectedRevision: 0,
        groupId,
        localized: [{ locale: 'cs', name: 'Šrouby', slug: 'srouby' }],
        members: [draft],
        operation: 'CREATE',
        reason,
      } as const;
      expect(yield* save(create)).toMatchObject({ changed: true, revision: 1 });
      expect(yield* save({ ...create, expectedRevision: 1, operation: 'CHANGE' })).toMatchObject({
        changed: false,
        revision: 1,
      });
      const byId = { groupIds: [groupId], locale: 'cs', operation: 'IDS' } as const;
      expect((yield* read(byId)).groups).toEqual([]);
      const replace = {
        expectedRevision: 1,
        groupId,
        members: [draft, active],
        operation: 'SET_MEMBERS',
        reason,
      } as const;
      const bad = yield* save({ ...replace, members: [{ ...draft, productId: active.productId }] }).pipe(Effect.flip);
      expect(bad).toMatchObject({ code: 'listing_group_reference_conflict' });
      expect(yield* save(replace)).toMatchObject({ changed: true, revision: 2 });
      const visible = yield* read({ locale: 'cs', operation: 'SLUGS', slugs: ['srouby'] });
      expect(visible.groups).toMatchObject([{ groupId, members: [{ memberId: active.memberId }], revision: 2 }]);
      expect((yield* read({ locale: 'cs', operation: 'MEMBERS', selections: [draft] })).groups).toEqual([]);
      expect((yield* read({ locale: 'cs', operation: 'MEMBERS', selections: [active] })).groups).toEqual(
        visible.groups,
      );
      const foreign = context(randomUUID());
      expect(
        yield* scoped((tx) => tx.select().from(listingGroups).where(eq(listingGroups.groupId, groupId)), foreign),
      ).toEqual([]);
      const denied = yield* scoped(
        (tx) =>
          tx
            .insert(listingGroups)
            .values({ actionInvocationId: randomUUID(), groupId: 'alien', retired: false, revision: 1, tenantId }),
        foreign,
      ).pipe(Effect.flip);
      expect(Option.getOrNull(findPostgresFailure(denied))?.code).toBe('42501');
      const other = 'parts';
      yield* save({
        ...create,
        groupId: other,
        localized: [{ locale: 'cs', name: 'Díly', slug: 'dily' }],
        members: [],
      });
      const second = yield* seed('second', 'ACTIVE');
      const collision = yield* save({ ...replace, groupId: other, members: [second, active] }).pipe(Effect.flip);
      expect(collision).toMatchObject({ code: 'listing_group_conflict' });
      expect((yield* read({ ...byId, groupIds: [other] })).groups).toEqual([]);
      const rejected = yield* scoped((tx) =>
        tx.insert(listingGroupMembers).values({
          groupId: other,
          memberId: 'claimed',
          position: 0,
          productId: active.productId,
          tenantId,
          variantId: active.variantId,
        }),
      ).pipe(Effect.flip);
      expect(Option.getOrNull(findPostgresFailure(rejected))?.code).toBe('23505');
      yield* save({ ...replace, groupId: other, members: [second] });
      const page = { limit: 1, locale: 'cs', operation: 'PAGE' } as const;
      expect(yield* read(page)).toMatchObject({ groups: [{ groupId: other }], nextGroupId: other });
      expect(yield* read({ ...page, afterGroupId: other })).toEqual(visible);
      yield* save({ expectedRevision: 2, groupId, operation: 'RETIRE', reason });
      expect(yield* save({ ...replace, expectedRevision: 2, groupId: other })).toMatchObject({
        changed: true,
        revision: 3,
      });
      expect((yield* read(byId)).groups).toEqual([]);
    }),
  ).pipe(withStandInDatabaseClock),
);
