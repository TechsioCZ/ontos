// @effect-diagnostics nodeBuiltinImport:off -- The B2C identity proof loads the superseded checked-in eligibility routine; expires: 2027-03-31.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { readVerifiedGatewayCompositionRevision } from '../../../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { EligibleMarketTuplesRequestSchema } from '../../shared/apis/eligible-market-tuples.ts';
import { ResolveCommerceMarketRequestSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { discoverEligibleMarketTuples, resolveCommerceMarket } from '../../src/domain/market-resolution.ts';
import {
  marketCatalogCompletenessGenerations,
  marketDefinitionRevisions,
  marketLifecyclePeriods,
  markets,
  storefrontAssociationRevisions,
  storefrontAssociations,
} from '../../src/database/schema.ts';
import {
  b2bProjectionMarketPersistenceForScope,
  guestProjectionMarketPersistenceForScope,
  marketResolutionPersistenceForScope,
} from '../../src/persistence/market-resolution-persistence.ts';
import { B2bProjectionMarketTupleRequestSchema } from '../../shared/apis/b2b-projection-market-tuple.ts';
import { resolveB2bProjectionMarketTuple } from '../../src/services/b2b-projection-market-tuple.ts';
import { resolveGuestProjectionMarketTuple } from '../../src/services/guest-projection-market-tuple.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const tenantId = randomUUID();
const otherTenantId = randomUUID();
const sellerId = randomUUID();
const otherSellerId = randomUUID();
const principalId = randomUUID();
/** Sells on B2C and B2B. */
const marketId = randomUUID();
/** Its definition lists only B2C, though a B2B association names it. */
const b2cOnlyMarketId = randomUUID();
const otherTenantMarketId = randomUUID();
const b2bShop = 'b2b-eligibility-shop';
const b2cShop = 'b2b-eligibility-b2c-only-shop';
const removedShop = 'b2b-eligibility-removed-shop';
const since = new Date('2000-01-01T00:00:00.000Z');

const scopeOf = (tenant: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:market-eligibility-b2b-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId: tenant,
  }),
  correlationId: 'market-eligibility-b2b-postgres',
});

const sellerRef = (tenant: string, seller: string) => ({
  moduleId: 'core.identity',
  resourceId: seller,
  resourceType: 'core.identity.legal-entity',
  tenantId: tenant,
});

const question = (channel: 'B2B' | 'B2C', effectiveAt: string, appId: string, tenant = tenantId, seller = sellerId) =>
  Schema.decodeUnknownSync(EligibleMarketTuplesRequestSchema)({
    channel,
    effectiveAt,
    sellingLegalEntityRestriction: sellerRef(tenant, seller),
    storefrontRef: { appId, tenantId: tenant },
  });

const selecting = (channel: 'B2B' | 'B2C', effectiveAt: string, appId: string, market: string) =>
  Schema.decodeUnknownSync(ResolveCommerceMarketRequestSchema)({
    channel,
    effectiveAt,
    explicitSelection: {
      marketRef: {
        moduleId: 'commerce.market-catalog',
        resourceId: market,
        resourceType: 'commerce.market-catalog.market',
        tenantId,
      },
      sellingLegalEntityRef: sellerRef(tenantId, sellerId),
    },
    sellingLegalEntityRestriction: sellerRef(tenantId, sellerId),
    storefrontRef: { appId, tenantId },
  });

type MarketCatalogTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const readSnapshot = (runtime: MarketCatalogTestDatabase, request: typeof EligibleMarketTuplesRequestSchema.Type) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* readEligibilitySnapshot() {
      const scope = scopeOf(request.storefrontRef.tenantId);
      const ownerTransaction = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const persistence = yield* marketResolutionPersistenceForScope(
        ownerTransaction,
        scope,
        readVerifiedGatewayCompositionRevision(scope),
      );
      return yield* persistence.load(request);
    }),
  );

/** The exact projection tuple of `market` on `appId`, as the seller-scoped Customer Context build reads it. */
const projectionRequest = (appId: string, market: string) =>
  Schema.decodeUnknownSync(B2bProjectionMarketTupleRequestSchema)({
    languageTag: 'cs-CZ',
    marketRef: {
      moduleId: 'commerce.market-catalog',
      resourceId: market,
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    },
    sellingLegalEntityRef: sellerRef(tenantId, sellerId),
    storefrontRef: { appId, tenantId },
  });

const readProjection = (
  runtime: MarketCatalogTestDatabase,
  channel: 'B2B' | 'B2C',
  request: ReturnType<typeof projectionRequest>,
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* readProjectionTuple() {
      const scope = { ...scopeOf(tenantId), legalEntityId: sellerId };
      const ownerTransaction = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const persistence = yield* (
        channel === 'B2B' ? b2bProjectionMarketPersistenceForScope : guestProjectionMarketPersistenceForScope
      )(ownerTransaction, scope, readVerifiedGatewayCompositionRevision(scope));
      const snapshot = yield* persistence.load(request);
      return channel === 'B2B'
        ? resolveB2bProjectionMarketTuple(request, snapshot)
        : resolveGuestProjectionMarketTuple(request, snapshot);
    }),
  );

/** The routine as it stood before B2B was certified, installed for this session only under another name. */
const previousRoutine = readFileSync(
  new URL('../../drizzle/20261210210716_merge-market-eligibility-facts/migration.sql', import.meta.url),
  'utf-8',
).replace(
  'create or replace function commerce_market_catalog.read_market_eligibility_snapshot(',
  'create function pg_temp.previous_market_eligibility_snapshot(',
);

const seedMarket = (
  database: MarketCatalogTestDatabase,
  {
    channels,
    code,
    market,
    seller,
    tenant,
  }: Readonly<{
    channels: readonly ('B2B' | 'B2C')[];
    code: string;
    market: string;
    seller: string;
    tenant: string;
  }>,
) =>
  // The Market's current-definition foreign key is deferred: the Market and its first definition commit together.
  database.transaction((transaction) =>
    Effect.gen(function* seedEligibilityMarket() {
      const definitionRevisionId = randomUUID();
      const actionInvocationId = randomUUID();
      yield* transaction.insert(markets).values({
        aggregateRevision: 1,
        businessCode: code,
        createdAt: since,
        createdByActionInvocationId: actionInvocationId,
        createdByPrincipalId: principalId,
        currentDefinitionRevision: 1,
        currentDefinitionRevisionId: definitionRevisionId,
        marketId: market,
        sellingLegalEntityId: seller,
        tenantId: tenant,
      });
      yield* transaction.insert(marketDefinitionRevisions).values({
        actingPrincipalId: principalId,
        actionInvocationId,
        changeReason: 'Create the B2B eligibility fixture.',
        channels,
        effectiveFrom: since,
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        marketDefinitionRevisionId: definitionRevisionId,
        marketId: market,
        purpose: 'Prove Market eligibility on the B2B Channel.',
        recordedAt: since,
        revisionNumber: 1,
        sellingLegalEntityId: seller,
        supportedLocales: ['cs-CZ'],
        tenantId: tenant,
      });
      yield* transaction.insert(marketLifecyclePeriods).values({
        actingPrincipalId: principalId,
        actionInvocationId,
        effectiveFrom: since,
        lifecycle: 'ACTIVE',
        marketId: market,
        marketLifecyclePeriodId: randomUUID(),
        reason: 'Activate the B2B eligibility fixture.',
        recordedAt: since,
        revisionNumber: 1,
        sellingLegalEntityId: seller,
        tenantId: tenant,
      });
      return definitionRevisionId;
    }),
  );

const seedCompleteness = (database: MarketCatalogTestDatabase, tenant: string) =>
  database.insert(marketCatalogCompletenessGenerations).values({
    generation: 1,
    lastActionInvocationId: randomUUID(),
    tenantId: tenant,
    updatedAt: since,
  });

const seedAssociation = (
  database: MarketCatalogTestDatabase,
  {
    appId,
    channel,
    definitionRevisionId,
    market,
    removedAt = null,
    seller,
    tenant,
  }: Readonly<{
    appId: string;
    channel: 'B2B' | 'B2C';
    definitionRevisionId: string;
    market: string;
    removedAt?: Date | null;
    seller: string;
    tenant: string;
  }>,
) =>
  Effect.gen(function* seedEligibilityAssociation() {
    const associationId = randomUUID();
    const actionInvocationId = randomUUID();
    yield* database.insert(storefrontAssociations).values({
      createdAt: since,
      createdByActionInvocationId: actionInvocationId,
      createdByPrincipalId: principalId,
      currentRevision: 1,
      sellingLegalEntityId: seller,
      storefrontAssociationId: associationId,
      tenantId: tenant,
    });
    yield* database.insert(storefrontAssociationRevisions).values({
      actingPrincipalId: principalId,
      actionInvocationId,
      channel,
      effectiveFrom: since,
      marketDefinitionRevisionId: definitionRevisionId,
      marketId: market,
      provenanceKind: 'MANUAL',
      provenanceReference: 'market-eligibility-b2b-postgres',
      reason: 'Associate the Storefront Channel with the Market.',
      recordedAt: since,
      removedAt,
      revisionNumber: 1,
      sellingLegalEntityId: seller,
      storefrontAppId: appId,
      storefrontAssociationId: associationId,
      storefrontAssociationRevisionId: randomUUID(),
      tenantId: tenant,
    });
    return associationId;
  });

/** The routine's JSON input for a seller-restricted question, as the persistence adapter writes it. */
const sellerQuestion = (channel: 'B2B' | 'B2C', appId: string, at: string) =>
  sql`jsonb_build_object(
    'channel', ${channel}::text,
    'effectiveAt', ${at}::text,
    'sellingLegalEntityId', ${sellerId}::text,
    'storefrontAppId', ${appId}::text
  )`;

/** The Customer Context restrictions of one purchasing subject, as the persistence adapter adds them. */
const subjectRestrictions = (kind: 'COUNTERPARTY' | 'RETAIL_PROFILE', decision: 'ALLOWED' | 'DENIED') =>
  sql`jsonb_build_object(
    'allowedChannels', jsonb_build_array('B2C', 'B2B'),
    'allowedMarketIds', jsonb_build_array(${marketId}::text),
    'allowedSellerIds', jsonb_build_array(${sellerId}::text),
    'subjectDecision', ${decision}::text,
    'subjectIdentityRef', 'subject-profile',
    'subjectKind', ${kind}::text,
    'subjectOwnerRevision', 'subject-revision',
    'subjectProfileState', 'ACTIVE'
  )`;

type ComparedAnswer = Readonly<{
  after_change: string;
  after_without_coverage: string;
  before_change: string;
  coverage: string | null;
}>;

/** Both routines answer each input in one statement, so both observe the same instant. */
const compareWithPreviousRoutine = (database: MarketCatalogTestDatabase, inputs: readonly SQL[]) =>
  database.transaction((transaction) =>
    Effect.gen(function* compareWithPrevious() {
      yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`);
      yield* transaction.execute(sql.raw(previousRoutine));
      const answers: ComparedAnswer[] = [];
      for (const payload of inputs) {
        const rows = yield* transaction.execute<ComparedAnswer>(
          sql`
            select
              before_change.payload::text as before_change,
              after_change.payload::text as after_change,
              (after_change.payload - 'guestPredicateCoveredToObservation')::text as after_without_coverage,
              after_change.payload->>'guestPredicateCoveredToObservation' as coverage
            from pg_temp.previous_market_eligibility_snapshot(${tenantId}::uuid, ${payload}) before_change
            cross join commerce_market_catalog.read_market_eligibility_snapshot(${tenantId}::uuid, ${payload})
              after_change
          `,
          'objects',
        );
        answers.push(...rows);
      }
      yield* transaction.execute(sql`drop function pg_temp.previous_market_eligibility_snapshot(uuid, jsonb)`);
      return answers;
    }),
  );

it.live('certifies B2B Market eligibility exactly as B2C and leaves every B2C answer unchanged', () =>
  Effect.scoped(
    Effect.gen(function* marketEligibilityB2bPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);

      const cleanup = () =>
        admin.transaction((transaction) =>
          Effect.gen(function* cleanEligibilityFixtures() {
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
                  `delete from commerce_market_catalog.${table} where tenant_id in ('${tenantId}'::uuid, '${otherTenantId}'::uuid)`,
                ),
              );
            }
          }),
        );
      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

      const now = yield* DateTime.now;
      const effectiveAt = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
      const removedAt = new Date(DateTime.toEpochMillis(DateTime.subtract(now, { seconds: 30 })));
      const owned = { seller: sellerId, tenant: tenantId };

      yield* seedCompleteness(admin, tenantId);
      const definition = yield* seedMarket(admin, {
        channels: ['B2C', 'B2B'],
        code: 'B2B_MAIN',
        market: marketId,
        ...owned,
      });
      const b2cOnlyDefinition = yield* seedMarket(admin, {
        channels: ['B2C'],
        code: 'B2B_NOT_LISTED',
        market: b2cOnlyMarketId,
        ...owned,
      });
      const marketAssociation = (appId: string, channel: 'B2B' | 'B2C', removal: Date | null = null) =>
        seedAssociation(admin, {
          appId,
          channel,
          definitionRevisionId: definition,
          market: marketId,
          removedAt: removal,
          ...owned,
        });
      yield* marketAssociation(b2bShop, 'B2C');
      const b2bAssociationId = yield* marketAssociation(b2bShop, 'B2B');
      yield* marketAssociation(b2cShop, 'B2C');
      yield* marketAssociation(removedShop, 'B2B', removedAt);
      yield* seedAssociation(admin, {
        appId: b2bShop,
        channel: 'B2B',
        definitionRevisionId: b2cOnlyDefinition,
        market: b2cOnlyMarketId,
        ...owned,
      });

      // A Storefront whose B2B Channel is recorded for the Market gets a certified B2B answer: the one B2B tuple,
      // never the B2C association of the same Market nor a Market whose definition does not list B2B.
      const b2bQuestion = question('B2B', effectiveAt, b2bShop);
      const b2b = yield* readSnapshot(runtime, b2bQuestion);
      expect(
        b2b.facts.map(({ tuple }) => [tuple.associationRef.resourceId, tuple.marketRef.resourceId, tuple.channel]),
      ).toEqual([[b2bAssociationId, marketId, 'B2B']]);
      expect(b2b.guestPredicateCoveredToObservation).toBe(true);
      expect(b2b.completenessEvidence.scope).toEqual({
        kind: 'EXACT_PREDICATE',
        predicateRef: `market-eligibility:v1:${tenantId}:${b2bShop}:B2B:${effectiveAt}:${sellerId}:guest-or-unrestricted:none:none`,
      });
      expect(discoverEligibleMarketTuples(b2bQuestion, b2b)).toMatchObject({
        guestPredicateCoveredToObservation: true,
        outcome: 'ELIGIBLE_MARKET_TUPLES',
        tuples: [{ channel: 'B2B', marketRef: { resourceId: marketId, tenantId } }],
      });
      expect(
        resolveCommerceMarket({ request: selecting('B2B', effectiveAt, b2bShop, marketId), snapshot: b2b }),
      ).toMatchObject({
        guestPredicateCoveredToObservation: true,
        outcome: 'MARKET_RESOLVED',
        selectedTuple: { associationRef: { resourceId: b2bAssociationId }, channel: 'B2B' },
      });
      expect(
        resolveCommerceMarket({ request: selecting('B2B', effectiveAt, b2bShop, b2cOnlyMarketId), snapshot: b2b }),
      ).toMatchObject({ outcome: 'MARKET_NOT_ALLOWED_FOR_STOREFRONT' });

      // A Storefront without a B2B association is refused on B2B, though the same Market sells to it on B2C.
      const b2cShopQuestion = question('B2B', effectiveAt, b2cShop);
      const b2cShopOnB2b = yield* readSnapshot(runtime, b2cShopQuestion);
      expect(b2cShopOnB2b.facts).toEqual([]);
      expect(discoverEligibleMarketTuples(b2cShopQuestion, b2cShopOnB2b).tuples).toEqual([]);
      expect(
        resolveCommerceMarket({ request: selecting('B2B', effectiveAt, b2cShop, marketId), snapshot: b2cShopOnB2b }),
      ).toMatchObject({ outcome: 'MARKET_NOT_ALLOWED_FOR_STOREFRONT' });

      // A B2B association removed between the asked instant and the observation cannot be certified: the fact still
      // held then, but the predicate is not covered, so a consumer answers unavailable rather than eligible.
      const removedQuestion = question('B2B', effectiveAt, removedShop);
      const removed = yield* readSnapshot(runtime, removedQuestion);
      expect(removed.facts).toHaveLength(1);
      expect(removed.guestPredicateCoveredToObservation).toBe(false);
      expect(discoverEligibleMarketTuples(removedQuestion, removed)).toMatchObject({
        guestPredicateCoveredToObservation: false,
      });

      // Another Tenant's B2B association on the same Storefront identifier neither appears nor moves the evidence.
      yield* seedCompleteness(admin, otherTenantId);
      const otherDefinition = yield* seedMarket(admin, {
        channels: ['B2C', 'B2B'],
        code: 'B2B_MAIN',
        market: otherTenantMarketId,
        seller: otherSellerId,
        tenant: otherTenantId,
      });
      yield* seedAssociation(admin, {
        appId: b2bShop,
        channel: 'B2B',
        definitionRevisionId: otherDefinition,
        market: otherTenantMarketId,
        seller: otherSellerId,
        tenant: otherTenantId,
      });
      const afterOtherTenant = yield* readSnapshot(runtime, b2bQuestion);
      expect(afterOtherTenant.facts).toEqual(b2b.facts);
      expect(afterOtherTenant.completenessEvidence.ownerRevision).toBe(b2b.completenessEvidence.ownerRevision);
      const otherTenant = yield* readSnapshot(
        runtime,
        question('B2B', effectiveAt, b2bShop, otherTenantId, otherSellerId),
      );
      expect(otherTenant.facts.map(({ tuple }) => tuple.marketRef)).toEqual([
        expect.objectContaining({ resourceId: otherTenantMarketId, tenantId: otherTenantId }),
      ]);
      expect(otherTenant.completenessEvidence.ownerRevision).not.toBe(b2b.completenessEvidence.ownerRevision);

      // Every answer except the subject-free, seller-restricted B2B one is byte-identical to the previous routine,
      // compared in one statement so both observe the same instant.
      const unrestricted = (channel: 'B2B' | 'B2C') =>
        sql`jsonb_build_object('channel', ${channel}::text, 'effectiveAt', ${effectiveAt}::text, 'storefrontAppId', ${b2bShop}::text)`;
      const ofSubject = (
        channel: 'B2B' | 'B2C',
        kind: 'COUNTERPARTY' | 'RETAIL_PROFILE',
        decision: 'ALLOWED' | 'DENIED',
      ) => sql`(${sellerQuestion(channel, b2bShop, effectiveAt)} || ${subjectRestrictions(kind, decision)})`;
      const unchanged = [
        ...[b2bShop, b2cShop, removedShop, 'b2b-eligibility-unknown-shop'].map((appId) =>
          sellerQuestion('B2C', appId, effectiveAt),
        ),
        sellerQuestion('B2C', b2bShop, DateTime.formatIso(DateTime.add(now, { minutes: 1 }))),
        unrestricted('B2C'),
        unrestricted('B2B'),
        ofSubject('B2C', 'RETAIL_PROFILE', 'ALLOWED'),
        ofSubject('B2B', 'COUNTERPARTY', 'ALLOWED'),
        ofSubject('B2B', 'COUNTERPARTY', 'DENIED'),
      ];
      const certified = [b2bShop, b2cShop, removedShop].map((appId) => sellerQuestion('B2B', appId, effectiveAt));
      expect(previousRoutine).toContain('create function pg_temp.previous_market_eligibility_snapshot(');
      const compared = yield* compareWithPreviousRoutine(admin, [...unchanged, ...certified]);
      expect(compared).toHaveLength(unchanged.length + certified.length);
      const unchangedAnswers = compared.slice(0, unchanged.length);
      const certifiedAnswers = compared.slice(unchanged.length);
      for (const answer of unchangedAnswers) {
        expect(answer.after_change).toBe(answer.before_change);
      }
      // The B2C seller-restricted answers carried their coverage before and still do.
      expect(unchangedAnswers.slice(0, 4).map((answer) => answer.coverage)).toEqual(['true', 'true', 'true', 'true']);
      expect(certifiedAnswers.map((answer) => answer.coverage)).toEqual(['true', 'true', 'false']);
      for (const answer of certifiedAnswers) {
        expect(answer.before_change).not.toContain('guestPredicateCoveredToObservation');
        expect(answer.after_without_coverage).toBe(answer.before_change);
      }

      // The B2B projection routine gives the discovery build the recorded B2B tuple at the statement instant, and the
      // Guest routine keeps answering with the B2C association of the same Market only.
      const b2bProjection = yield* readProjection(runtime, 'B2B', projectionRequest(b2bShop, marketId));
      expect(b2bProjection).toMatchObject({
        outcome: 'B2B_PROJECTION_MARKET_TUPLE_CURRENT',
        tuple: {
          associationRef: { resourceId: b2bAssociationId },
          channel: 'B2B',
          marketRef: { resourceId: marketId },
        },
      });
      const guestProjection = yield* readProjection(runtime, 'B2C', projectionRequest(b2bShop, marketId));
      expect(guestProjection).toMatchObject({
        outcome: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
        tuple: { channel: 'B2C' },
      });
      expect(guestProjection).not.toMatchObject({ tuple: { associationRef: { resourceId: b2bAssociationId } } });
      for (const [appId, market] of [
        [b2cShop, marketId],
        [removedShop, marketId],
        [b2bShop, b2cOnlyMarketId],
      ] as const) {
        expect(yield* readProjection(runtime, 'B2B', projectionRequest(appId, market))).toMatchObject({
          cause: 'ASSOCIATION_MISSING',
          outcome: 'B2B_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
        });
      }
      // The routine answers only the seller the operation is scoped to.
      const foreignSeller = yield* runtime
        .transaction((transaction) =>
          Effect.gen(function* readForeignSeller() {
            yield* installOperationalScope(
              transaction,
              { ...scopeOf(tenantId), legalEntityId: sellerId },
              FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
            );
            return yield* transaction.execute(
              sql`select payload from commerce_market_catalog.read_b2b_projection_market_snapshot(
                ${tenantId}::uuid, ${otherSellerId}::uuid, ${b2bShop}
              )`,
            );
          }),
        )
        .pipe(Effect.flip);
      expect(foreignSeller).toBeDefined();
    }),
  ),
);
