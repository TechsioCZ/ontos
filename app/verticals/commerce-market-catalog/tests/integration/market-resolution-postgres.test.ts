import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { readVerifiedGatewayCompositionRevision } from '../../../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { GuestProjectionMarketTupleRequestSchema } from '../../shared/apis/guest-projection-market-tuple.ts';
import type { GuestProjectionMarketTupleRequest } from '../../shared/apis/guest-projection-market-tuple.ts';
import { discoverEligibleMarketTuples, resolveCommerceMarket } from '../../src/domain/market-resolution.ts';
import { resolveGuestProjectionMarketTuple } from '../../src/services/guest-projection-market-tuple.ts';
import { EligibleMarketTuplesRequestSchema } from '../../shared/apis/eligible-market-tuples.ts';
import type { MarketSubjectRestrictionSnapshot } from '../../src/integrations/market-subject-restrictions.ts';
import {
  marketCatalogCompletenessGenerations,
  marketDefinitionRevisions,
  marketLifecyclePeriods,
  markets,
  storefrontAssociationRevisions,
  storefrontAssociations,
} from '../../src/database/schema.ts';
import {
  guestProjectionMarketPersistenceForScope,
  marketResolutionPersistenceForScope,
} from '../../src/persistence/market-resolution-persistence.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const tenantId = randomUUID();
const unrelatedTenantId = randomUUID();
const sellerId = randomUUID();
const unrelatedSellerId = randomUUID();
const principalId = randomUUID();
const marketId = randomUUID();
const unrelatedMarketId = randomUUID();
const definitionRevisionId = randomUUID();
const unrelatedDefinitionRevisionId = randomUUID();
const lifecyclePeriodId = randomUUID();
const unrelatedLifecyclePeriodId = randomUUID();
const associationId = randomUUID();
const unrelatedAssociationId = randomUUID();
const associationRevisionId = randomUUID();
const futureAssociationRevisionId = randomUUID();
const unrelatedAssociationRevisionId = randomUUID();
const initialActionInvocationId = randomUUID();
const associationActionInvocationId = randomUUID();
const futureAssociationActionInvocationId = randomUUID();
const unrelatedInitialActionInvocationId = randomUUID();
const unrelatedAssociationActionInvocationId = randomUUID();
const storefrontAppId = 'market-resolution-postgres';
const marketStartsAt = new Date('2035-01-01T00:00:00.000Z');
const associationStartsAt = new Date('2035-06-01T00:00:00.000Z');
const futureAssociationStartsAt = new Date('2036-01-01T00:00:00.000Z');

const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:market-resolution-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'market-resolution-postgres',
};
const capturedCompositionRevision = readVerifiedGatewayCompositionRevision(scope);

const requestAt = (effectiveAt: string) =>
  Schema.decodeUnknownSync(EligibleMarketTuplesRequestSchema)({
    channel: 'B2C',
    effectiveAt,
    sellingLegalEntityRestriction: {
      moduleId: 'core.identity',
      resourceId: sellerId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    storefrontRef: { appId: storefrontAppId, tenantId },
  });

type MarketCatalogTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const readSnapshot = (
  runtime: MarketCatalogTestDatabase,
  effectiveAt: string,
  subjectRestrictions?: MarketSubjectRestrictionSnapshot,
  appId = storefrontAppId,
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* readEligibilitySnapshot() {
      const ownerTransaction = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const persistence = yield* marketResolutionPersistenceForScope(
        ownerTransaction,
        scope,
        capturedCompositionRevision,
      );
      return yield* persistence.load(
        { ...requestAt(effectiveAt), storefrontRef: { appId, tenantId } },
        subjectRestrictions,
      );
    }),
  );

const readProjectionTuple = (
  runtime: MarketCatalogTestDatabase,
  request: GuestProjectionMarketTupleRequest,
  expectedFactCount: number,
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* readProjection() {
      const sellerScope = { ...scope, legalEntityId: sellerId };
      const ownerTransaction = yield* installOperationalScope(
        transaction,
        sellerScope,
        FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      );
      // Compare at PostgreSQL precision in the statement invoking the build routine.
      const rows = yield* transaction.execute<{
        readonly fact_count: number;
        readonly observed_at_statement: boolean;
      }>(
        sql`
        select jsonb_array_length(payload->'facts') as fact_count,
          (payload->>'observedAt')::timestamptz = statement_timestamp() as observed_at_statement
        from commerce_market_catalog.read_guest_projection_market_snapshot(
          ${tenantId}::uuid, ${sellerId}::uuid, ${request.storefrontRef.appId}
        )
      `,
        'objects',
      );
      expect(rows).toEqual([{ fact_count: expectedFactCount, observed_at_statement: true }]);
      const persistence = yield* guestProjectionMarketPersistenceForScope(
        ownerTransaction,
        sellerScope,
        capturedCompositionRevision,
      );
      const snapshot = yield* persistence.load(request);
      return resolveGuestProjectionMarketTuple(request, snapshot);
    }),
  );

const formatBoundary = (boundary: DateTime.Utc | undefined) =>
  boundary === undefined ? undefined : DateTime.formatIso(boundary);

it.live('returns complete exact-predicate Market eligibility snapshots from PostgreSQL', () =>
  Effect.scoped(
    Effect.gen(function* marketResolutionPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);

      const cleanup = () =>
        admin.transaction((transaction) =>
          Effect.gen(function* cleanMarketResolutionFixtures() {
            yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
            for (const table of [
              'storefront_association_revisions',
              'storefront_associations',
              'market_lifecycle_periods',
              'market_definition_revisions',
              'markets',
              'market_catalog_completeness_generations',
            ] as const) {
              yield* transaction.execute(
                sql.raw(
                  `delete from commerce_market_catalog.${table} where tenant_id in ('${tenantId}'::uuid, '${unrelatedTenantId}'::uuid)`,
                ),
              );
            }
          }),
        );

      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

      yield* admin.transaction((transaction) =>
        Effect.gen(function* seedMarketResolutionFixtures() {
          yield* transaction.insert(markets).values([
            {
              aggregateRevision: 1,
              businessCode: 'RESOLUTION_MAIN',
              createdAt: marketStartsAt,
              createdByActionInvocationId: initialActionInvocationId,
              createdByPrincipalId: principalId,
              currentDefinitionRevision: 1,
              currentDefinitionRevisionId: definitionRevisionId,
              marketId,
              sellingLegalEntityId: sellerId,
              tenantId,
            },
            {
              aggregateRevision: 1,
              businessCode: 'RESOLUTION_OTHER',
              createdAt: marketStartsAt,
              createdByActionInvocationId: unrelatedInitialActionInvocationId,
              createdByPrincipalId: principalId,
              currentDefinitionRevision: 1,
              currentDefinitionRevisionId: unrelatedDefinitionRevisionId,
              marketId: unrelatedMarketId,
              sellingLegalEntityId: unrelatedSellerId,
              tenantId: unrelatedTenantId,
            },
          ]);
          yield* transaction.insert(marketDefinitionRevisions).values([
            {
              actingPrincipalId: principalId,
              actionInvocationId: initialActionInvocationId,
              changeReason: 'Create the PostgreSQL Market resolution fixture.',
              channels: ['B2C'],
              effectiveFrom: marketStartsAt,
              jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
              marketDefinitionRevisionId: definitionRevisionId,
              marketId,
              purpose: 'Prove authoritative Market resolution.',
              recordedAt: marketStartsAt,
              revisionNumber: 1,
              sellingLegalEntityId: sellerId,
              supportedLocales: ['cs-CZ'],
              tenantId,
            },
            {
              actingPrincipalId: principalId,
              actionInvocationId: unrelatedInitialActionInvocationId,
              changeReason: 'Create an unrelated Tenant fixture.',
              channels: ['B2C'],
              effectiveFrom: marketStartsAt,
              jurisdictions: [{ code: 'SK', kind: 'COUNTRY' }],
              marketDefinitionRevisionId: unrelatedDefinitionRevisionId,
              marketId: unrelatedMarketId,
              purpose: 'Prove Tenant-isolated Market revision evidence.',
              recordedAt: marketStartsAt,
              revisionNumber: 1,
              sellingLegalEntityId: unrelatedSellerId,
              supportedLocales: ['sk-SK'],
              tenantId: unrelatedTenantId,
            },
          ]);
          yield* transaction.insert(marketLifecyclePeriods).values([
            {
              actingPrincipalId: principalId,
              actionInvocationId: initialActionInvocationId,
              effectiveFrom: marketStartsAt,
              lifecycle: 'ACTIVE',
              marketId,
              marketLifecyclePeriodId: lifecyclePeriodId,
              reason: 'Activate the PostgreSQL Market resolution fixture.',
              recordedAt: marketStartsAt,
              revisionNumber: 1,
              sellingLegalEntityId: sellerId,
              tenantId,
            },
            {
              actingPrincipalId: principalId,
              actionInvocationId: unrelatedInitialActionInvocationId,
              effectiveFrom: marketStartsAt,
              lifecycle: 'ACTIVE',
              marketId: unrelatedMarketId,
              marketLifecyclePeriodId: unrelatedLifecyclePeriodId,
              reason: 'Activate the unrelated Tenant fixture.',
              recordedAt: marketStartsAt,
              revisionNumber: 1,
              sellingLegalEntityId: unrelatedSellerId,
              tenantId: unrelatedTenantId,
            },
          ]);
          yield* transaction.insert(storefrontAssociations).values([
            {
              createdAt: marketStartsAt,
              createdByActionInvocationId: associationActionInvocationId,
              createdByPrincipalId: principalId,
              currentRevision: 1,
              sellingLegalEntityId: sellerId,
              storefrontAssociationId: associationId,
              tenantId,
            },
            {
              createdAt: marketStartsAt,
              createdByActionInvocationId: unrelatedAssociationActionInvocationId,
              createdByPrincipalId: principalId,
              currentRevision: 1,
              sellingLegalEntityId: unrelatedSellerId,
              storefrontAssociationId: unrelatedAssociationId,
              tenantId: unrelatedTenantId,
            },
          ]);
          yield* transaction.insert(storefrontAssociationRevisions).values({
            actingPrincipalId: principalId,
            actionInvocationId: associationActionInvocationId,
            channel: 'B2C',
            effectiveFrom: associationStartsAt,
            effectiveTo: futureAssociationStartsAt,
            marketDefinitionRevisionId: definitionRevisionId,
            marketId,
            provenanceKind: 'MANUAL',
            provenanceReference: 'market-resolution-postgres',
            reason: 'Schedule the Storefront association.',
            recordedAt: marketStartsAt,
            revisionNumber: 1,
            sellingLegalEntityId: sellerId,
            storefrontAppId,
            storefrontAssociationId: associationId,
            storefrontAssociationRevisionId: associationRevisionId,
            tenantId,
          });
          yield* transaction.insert(marketCatalogCompletenessGenerations).values({
            generation: 1,
            lastActionInvocationId: associationActionInvocationId,
            tenantId,
            updatedAt: marketStartsAt,
          });
        }),
      );

      const beforeApplicability = yield* readSnapshot(runtime, '2035-05-01T00:00:00.000Z');
      expect(beforeApplicability.facts).toEqual([]);
      expect(beforeApplicability.generation).toBe(1);
      expect(beforeApplicability.completenessEvidence.scope.kind).toBe('EXACT_PREDICATE');
      expect(formatBoundary(beforeApplicability.nextApplicabilityBoundary)).toBe('2035-06-01T00:00:00.000Z');

      const afterApplicability = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z');
      expect(afterApplicability.facts).toHaveLength(1);
      expect(afterApplicability.facts[0]).toMatchObject({
        lifecycle: 'ACTIVE',
        tuple: {
          associationRef: { resourceId: associationId, tenantId },
          associationRevision: 1,
          marketDefinitionRevisionRef: { resourceId: definitionRevisionId, tenantId },
          marketRef: { resourceId: marketId, tenantId },
          sellingLegalEntityRef: { resourceId: sellerId, tenantId },
          supportedLocales: ['cs-CZ'],
        },
      });
      // The fact states its Market as the definition revision does, valid while association, definition and
      // lifecycle all hold: from the association's start to its scheduled end.
      const [market] = afterApplicability.facts.flatMap((fact) => (fact.market === undefined ? [] : [fact.market]));
      expect(market).toMatchObject({
        lifecycle: 'ACTIVE',
        marketCode: 'RESOLUTION_MAIN',
        marketRef: { resourceId: marketId, tenantId },
        supportedLocales: ['cs-CZ'],
      });
      expect([formatBoundary(market?.validity.from), formatBoundary(market?.validity.until)]).toStrictEqual([
        '2035-06-01T00:00:00.000Z',
        '2036-01-01T00:00:00.000Z',
      ]);
      expect(formatBoundary(afterApplicability.nextApplicabilityBoundary)).toBe('2036-01-01T00:00:00.000Z');

      yield* admin.transaction((transaction) =>
        Effect.gen(function* insertMaterialAssociationRevision() {
          yield* transaction.insert(storefrontAssociationRevisions).values({
            actingPrincipalId: principalId,
            actionInvocationId: futureAssociationActionInvocationId,
            channel: 'B2C',
            effectiveFrom: futureAssociationStartsAt,
            marketDefinitionRevisionId: definitionRevisionId,
            marketId,
            provenanceKind: 'MANUAL',
            provenanceReference: 'market-resolution-postgres-future-revision',
            reason: 'Append the next material association revision.',
            recordedAt: marketStartsAt,
            revisionNumber: 2,
            sellingLegalEntityId: sellerId,
            storefrontAppId,
            storefrontAssociationId: associationId,
            storefrontAssociationRevisionId: futureAssociationRevisionId,
            tenantId,
          });
          yield* transaction
            .update(storefrontAssociations)
            .set({ currentRevision: 2 })
            .where(sql`${storefrontAssociations.storefrontAssociationId} = ${associationId}::uuid`);
        }),
      );

      const afterMaterialInsert = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z');
      expect(afterMaterialInsert.facts).toEqual(afterApplicability.facts);
      expect(afterMaterialInsert.generation).toBe(afterApplicability.generation);
      expect(afterMaterialInsert.completenessEvidence.ownerRevision).not.toBe(
        afterApplicability.completenessEvidence.ownerRevision,
      );

      const restrictionBase: MarketSubjectRestrictionSnapshot = {
        allowedChannels: ['B2C'],
        allowedMarketIds: [marketId],
        allowedSellerIds: [sellerId],
        decision: 'ALLOWED',
        evidenceRefs: ['ccc:market-restrictions:fixture'],
        observedAt: DateTime.makeUnsafe('2035-07-01T00:00:00.000Z'),
        ownerRevision: 'same-subject-owner-revision',
        profileState: 'ACTIVE',
        subjectIdentityRef: 'subject-profile-one',
        subjectKind: 'COUNTERPARTY',
      };
      const baselineSubject = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z', restrictionBase);
      for (const changedRestriction of [
        { ...restrictionBase, allowedChannels: ['B2B'] as const },
        { ...restrictionBase, allowedMarketIds: [unrelatedMarketId] },
        { ...restrictionBase, allowedSellerIds: [unrelatedSellerId] },
        { ...restrictionBase, decision: 'DENIED' as const },
        { ...restrictionBase, subjectIdentityRef: 'subject-profile-two' },
        { ...restrictionBase, subjectKind: 'RETAIL_PROFILE' as const },
      ]) {
        const changedSubjectSnapshot = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z', changedRestriction);
        expect(changedSubjectSnapshot.completenessEvidence.ownerRevision).not.toBe(
          baselineSubject.completenessEvidence.ownerRevision,
        );
      }

      yield* admin.insert(storefrontAssociationRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId: unrelatedAssociationActionInvocationId,
        channel: 'B2C',
        effectiveFrom: associationStartsAt,
        marketDefinitionRevisionId: unrelatedDefinitionRevisionId,
        marketId: unrelatedMarketId,
        provenanceKind: 'MANUAL',
        provenanceReference: 'unrelated-tenant-market-resolution-postgres',
        reason: 'Insert an unrelated Tenant association.',
        recordedAt: marketStartsAt,
        revisionNumber: 1,
        sellingLegalEntityId: unrelatedSellerId,
        storefrontAppId,
        storefrontAssociationId: unrelatedAssociationId,
        storefrontAssociationRevisionId: unrelatedAssociationRevisionId,
        tenantId: unrelatedTenantId,
      });

      const afterUnrelatedTenantInsert = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z');
      expect(afterUnrelatedTenantInsert.facts).toEqual(afterMaterialInsert.facts);
      expect(afterUnrelatedTenantInsert.completenessEvidence.scope).toEqual(
        afterMaterialInsert.completenessEvidence.scope,
      );
      expect(afterUnrelatedTenantInsert.completenessEvidence.ownerRevision).toBe(
        afterMaterialInsert.completenessEvidence.ownerRevision,
      );

      // A later definition revision supersedes the current one when it takes effect, before the association ends: the
      // fact holds only until then, though the current revision records no end of its own.
      const supersedingDefinitionId = randomUUID();
      yield* admin.insert(marketDefinitionRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        changeReason: 'Schedule the next Market definition.',
        channels: ['B2C'],
        effectiveFrom: new Date('2035-09-01T00:00:00.000Z'),
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        marketDefinitionRevisionId: supersedingDefinitionId,
        marketId,
        purpose: 'Prove that a superseding definition bounds the fact.',
        recordedAt: marketStartsAt,
        revisionNumber: 2,
        sellingLegalEntityId: sellerId,
        supportedLocales: ['cs-CZ', 'en-GB'],
        tenantId,
      });
      const superseded = yield* readSnapshot(runtime, '2035-07-01T00:00:00.000Z');
      const [boundedMarket] = superseded.facts.flatMap((fact) => (fact.market === undefined ? [] : [fact.market]));
      expect([
        formatBoundary(boundedMarket?.validity.from),
        formatBoundary(boundedMarket?.validity.until),
      ]).toStrictEqual(['2035-06-01T00:00:00.000Z', '2035-09-01T00:00:00.000Z']);

      const unchangedStorefront = `${storefrontAppId}-unchanged`;
      const unchangedAssociationId = randomUUID();
      const requestFor = (appId: string) =>
        Schema.decodeUnknownSync(GuestProjectionMarketTupleRequestSchema)({
          languageTag: 'cs-CZ',
          marketRef: {
            moduleId: 'commerce.market-catalog',
            resourceId: marketId,
            resourceType: 'commerce.market-catalog.market',
            tenantId,
          },
          sellingLegalEntityRef: requestAt('2035-07-01T00:00:00.000Z').sellingLegalEntityRestriction,
          storefrontRef: { appId, tenantId },
        });
      const scheduledRemoval = yield* DateTime.now.pipe(Effect.map(DateTime.add({ seconds: 3 })));
      const laterBoundary = DateTime.add(scheduledRemoval, { days: 1 });
      const removalIso = DateTime.formatIso(scheduledRemoval);
      const laterIso = DateTime.formatIso(laterBoundary);
      yield* admin.transaction((transaction) =>
        Effect.gen(function* scheduleProjectionFixtures() {
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          yield* transaction.execute(sql`
            delete from commerce_market_catalog.market_definition_revisions
            where market_definition_revision_id = ${supersedingDefinitionId}::uuid
          `);
          yield* transaction.execute(sql`
          update commerce_market_catalog.market_definition_revisions
          set effective_from = '2000-01-01T00:00:00Z'::timestamptz
          where market_definition_revision_id = ${definitionRevisionId}::uuid
        `);
          yield* transaction.execute(sql`
          update commerce_market_catalog.market_lifecycle_periods
          set effective_from = '2000-01-01T00:00:00Z'::timestamptz
          where market_lifecycle_period_id = ${lifecyclePeriodId}::uuid
        `);
          yield* transaction.insert(storefrontAssociations).values({
            createdAt: marketStartsAt,
            createdByActionInvocationId: futureAssociationActionInvocationId,
            createdByPrincipalId: principalId,
            currentRevision: 2,
            sellingLegalEntityId: sellerId,
            storefrontAssociationId: unchangedAssociationId,
            tenantId,
          });
          yield* transaction.execute(sql`
          update commerce_market_catalog.storefront_association_revisions
          set effective_from = '2000-01-01T00:00:00Z'::timestamptz,
              effective_to = null,
              removed_at = ${removalIso}::timestamptz
          where storefront_association_revision_id = ${associationRevisionId}::uuid
        `);
          yield* transaction.execute(sql`
          update commerce_market_catalog.storefront_association_revisions
          set storefront_association_id = ${unchangedAssociationId}::uuid,
              storefront_app_id = ${unchangedStorefront},
              effective_from = '2000-01-01T00:00:00Z'::timestamptz,
              effective_to = ${laterIso}::timestamptz
          where storefront_association_revision_id = ${futureAssociationRevisionId}::uuid
        `);
        }),
      );
      const removedRequest = requestFor(storefrontAppId);
      const unchangedRequest = requestFor(unchangedStorefront);
      const beforeRemoval = yield* readProjectionTuple(runtime, removedRequest, 1);
      const unchangedBefore = yield* readProjectionTuple(runtime, unchangedRequest, 1);
      expect(beforeRemoval).toMatchObject({
        nextApplicabilityBoundary: scheduledRemoval,
        outcome: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
      });
      expect(unchangedBefore).toMatchObject({
        nextApplicabilityBoundary: laterBoundary,
        outcome: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
      });
      yield* admin.execute(sql`
        select pg_sleep(greatest(0, extract(epoch from (${removalIso}::timestamptz - clock_timestamp()))))
      `);
      const historicalInstant = DateTime.formatIso(DateTime.subtract(scheduledRemoval, { milliseconds: 1 }));
      const historical = yield* readSnapshot(runtime, historicalInstant);
      const stillCurrent = yield* readSnapshot(runtime, historicalInstant, undefined, unchangedStorefront);
      for (const [appId, snapshot, covered] of [
        [storefrontAppId, historical, false],
        [unchangedStorefront, stillCurrent, true],
      ] as const) {
        const request = { ...requestAt(historicalInstant), storefrontRef: { appId, tenantId } };
        expect(discoverEligibleMarketTuples(request, snapshot)).toMatchObject({
          guestPredicateCoveredToObservation: covered,
          outcome: 'ELIGIBLE_MARKET_TUPLES',
          tuples: [expect.objectContaining({ marketRef: expect.objectContaining({ resourceId: marketId }) })],
        });
        expect(resolveCommerceMarket({ request, snapshot })).toMatchObject({
          guestPredicateCoveredToObservation: covered,
          outcome: 'MARKET_RESOLVED',
        });
      }
      expect(historical.nextApplicabilityBoundary).toBeUndefined();
      expect(stillCurrent.nextApplicabilityBoundary).toEqual(laterBoundary);
      expect((yield* readSnapshot(runtime, laterIso)).guestPredicateCoveredToObservation).toBe(false);
      const removed = yield* readProjectionTuple(runtime, removedRequest, 0);
      const unchanged = yield* readProjectionTuple(runtime, unchangedRequest, 1);
      expect('effectiveAt' in removed && DateTime.toEpochMillis(removed.effectiveAt)).toBeGreaterThanOrEqual(
        DateTime.toEpochMillis(scheduledRemoval),
      );
      expect(removed).toMatchObject({
        cause: 'ASSOCIATION_MISSING',
        outcome: 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
      });
      expect(unchanged).toMatchObject({
        nextApplicabilityBoundary: laterBoundary,
        outcome: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
        tuple: { associationRef: { resourceId: unchangedAssociationId } },
      });
      yield* Effect.forEach([beforeRemoval, unchangedBefore, removed, unchanged], (outcome) =>
        Effect.sync(() => {
          expect(outcome).toHaveProperty('effectiveAt');
          if ('effectiveAt' in outcome) {
            expect(outcome.evaluatedAt).toEqual(outcome.effectiveAt);
            expect(outcome.completenessEvidence.observedAt).toEqual(outcome.effectiveAt);
            const boundary = outcome.nextApplicabilityBoundary;
            expect(outcome.completenessEvidence.nextApplicabilityBoundary).toEqual(boundary);
            if (boundary !== undefined) {
              expect(DateTime.toEpochMillis(boundary)).toBeGreaterThan(DateTime.toEpochMillis(outcome.effectiveAt));
            }
          }
        }),
      );
      // A single protocol statement fixes observation exactly at the removal, independent of scheduler time.
      yield* admin.transaction((transaction) =>
        Effect.gen(function* verifyDatabasePrecision() {
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          yield* transaction.execute(sql`
            select set_config('ontos.tenant_id', ${tenantId}, true),
              set_config('ontos.test_association_revision', ${associationRevisionId}, true)
          `);
          yield* transaction.execute(sql`
            do $assert_coverage$
            declare
              edge timestamptz := statement_timestamp();
              fixture record;
              answer jsonb;
            begin
              update commerce_market_catalog.storefront_association_revisions
              set removed_at = edge
              where storefront_association_revision_id = current_setting('ontos.test_association_revision')::uuid
              returning tenant_id, selling_legal_entity_id, storefront_app_id into strict fixture;
              select payload into strict answer
              from commerce_market_catalog.read_market_eligibility_snapshot(fixture.tenant_id, jsonb_build_object(
                'channel', 'B2C',
                'effectiveAt', edge - interval '1 microsecond',
                'sellingLegalEntityId', fixture.selling_legal_entity_id,
                'storefrontAppId', fixture.storefront_app_id
              ));
              if (answer->>'observedAt')::timestamptz is distinct from edge
                 or answer->'guestPredicateCoveredToObservation' is distinct from 'false'::jsonb
                 or jsonb_array_length(answer->'facts') is distinct from 1
                 or answer->'nextApplicabilityBoundary' is distinct from 'null'::jsonb then
                raise exception 'Observation-inclusive coverage lost an edge one microsecond after applicability';
              end if;
            end;
            $assert_coverage$
          `);
        }),
      );

      // A retirement scheduled for a later instant, as transition_market_lifecycle records it: the Active period
      // ends there and the Retired one begins. Until then the Market is eligible, and every answer names that instant
      // as its next applicability boundary, which ends a Guest admission made on it exactly there; from then on the
      // Market is not eligible.
      const retiredAt = yield* DateTime.now.pipe(Effect.map(DateTime.add({ hours: 1 })));
      const retiredIso = DateTime.formatIso(retiredAt);
      yield* admin.transaction((transaction) =>
        Effect.gen(function* scheduleRetirement() {
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          yield* transaction.execute(sql`
            update commerce_market_catalog.market_lifecycle_periods
            set effective_to = ${retiredIso}::timestamptz
            where market_lifecycle_period_id = ${lifecyclePeriodId}::uuid
          `);
          yield* transaction.insert(marketLifecyclePeriods).values({
            actingPrincipalId: principalId,
            actionInvocationId: randomUUID(),
            effectiveFrom: new Date(retiredIso),
            lifecycle: 'RETIRED',
            marketId,
            marketLifecyclePeriodId: randomUUID(),
            reason: 'Retire the Market at the end of the hour.',
            recordedAt: marketStartsAt,
            revisionNumber: 2,
            sellingLegalEntityId: sellerId,
            tenantId,
          });
        }),
      );
      const beforeRetirementIso = DateTime.formatIso(yield* DateTime.now);
      const beforeRetirement = {
        ...requestAt(beforeRetirementIso),
        storefrontRef: { appId: unchangedStorefront, tenantId },
      };
      const stillActive = yield* readSnapshot(runtime, beforeRetirementIso, undefined, unchangedStorefront);
      expect(stillActive.nextApplicabilityBoundary).toEqual(retiredAt);
      expect(discoverEligibleMarketTuples(beforeRetirement, stillActive)).toMatchObject({
        nextApplicabilityBoundary: retiredAt,
        tuples: [expect.objectContaining({ marketRef: expect.objectContaining({ resourceId: marketId }) })],
      });
      expect(resolveCommerceMarket({ request: beforeRetirement, snapshot: stillActive })).toMatchObject({
        nextApplicabilityBoundary: retiredAt,
        outcome: 'MARKET_RESOLVED',
      });
      const atRetirement = { ...requestAt(retiredIso), storefrontRef: { appId: unchangedStorefront, tenantId } };
      const retired = yield* readSnapshot(runtime, retiredIso, undefined, unchangedStorefront);
      expect(discoverEligibleMarketTuples(atRetirement, retired)).toMatchObject({ tuples: [] });
      expect(resolveCommerceMarket({ request: atRetirement, snapshot: retired }).outcome).not.toBe('MARKET_RESOLVED');
    }),
  ),
);
