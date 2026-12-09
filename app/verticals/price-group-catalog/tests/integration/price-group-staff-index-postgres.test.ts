import { randomUUID } from 'node:crypto';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStaffAuthorization } from '@app/core-runtime/search/foundation/contracts';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations, searchStructuredScopes, tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { PriceGroupCodeConflict, PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';
import { priceGroupCatalogRelations, priceGroups } from '../../src/database/schema.ts';
import type { CreatePriceGroupInput } from '../../src/persistence/price-group-catalog-persistence.ts';
import {
  priceGroupCatalogWriteServiceFactory,
  rebuildPriceGroupStaffIndex,
} from '../../src/persistence/price-group-staff-index.ts';
import { priceGroupStaffIndexUnit } from '../../src/search/price-group.staff-index.ts';
import { priceGroupStaffWritersLive, provisionPriceGroupStaffCorpus } from '../support/price-group-staff-corpus.ts';

/*
 * The Price Group unit of the OntOS Search staff corpus over PostgreSQL: the owner routines run as
 * the runtime role under forced row security, every staff write goes through the Core definer
 * routines of the writer bound to the owner's own transaction, and the corpus is read back through
 * the Core staff read path. A Tenant whose corpus Core never provisioned cannot change a Price Group:
 * the refused staff write rolls the owner's change back in the same commit.
 */

const tenantId = randomUUID();
const unprovisionedTenantId = randomUUID();
const principalId = randomUUID();
const DEALER = 'Dealer';
const DEALER_CODE = 'DEALER';
const WHOLESALE = 'Wholesale dealer';
const PURPOSE = 'Classify dealer pricing eligibility.';

type CoreTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const scopeOf = (scopeTenantId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: randomUUID(),
    authContextRef: 'better-auth-session:price-group-staff-index-postgres',
    authMethod: 'session',
    principalId,
    tenantId: scopeTenantId,
  }),
  correlationId: 'price-group-staff-index-postgres',
});
const tenantScope = scopeOf(tenantId);

/** One owner transaction of the runtime role with the operational scope installed. */
const inOwnerTransaction =
  (runtime: CoreTestDatabase) =>
  <Value, Failure, Requirements>(
    scope: OperationalScope,
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    runtime.transaction((transaction) => installOperationalScope(transaction, scope).pipe(Effect.flatMap(work)));

const tenantWideReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      tenantWide: true,
      unit: priceGroupStaffIndexUnit,
    },
  ],
};

it.live('writes, rebuilds and rolls back the Price Group staff entries through the Core staff routines', () =>
  Effect.scoped(
    Effect.gen(function* priceGroupStaffIndexPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const coreAdmin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const ownerAdmin = yield* makeTestDatabaseFromClient(adminClient, priceGroupCatalogRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const transact = inOwnerTransaction(runtime);

      const cleanup = () =>
        coreAdmin.transaction((transaction) =>
          Effect.gen(function* cleanupTenants() {
            yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
            for (const table of [
              'price_group_containment_projection_intents',
              'price_group_compatibility_support',
              'price_group_definition_effective_intervals',
              'price_group_definition_revisions',
              'price_group_source_operation_receipts',
              'price_group_source_correlations',
              'price_groups',
              'price_group_catalog_ledger',
            ]) {
              yield* transaction.execute(
                sql`delete from ${sql.identifier('price_group_catalog')}.${sql.identifier(table)} where tenant_id in (${tenantId}::uuid, ${unprovisionedTenantId}::uuid)`,
              );
            }
            yield* transaction.delete(searchStructuredScopes).where(eq(searchStructuredScopes.tenantId, tenantId));
            yield* transaction.delete(tenants).where(eq(tenants.tenantId, tenantId));
            yield* transaction.delete(tenants).where(eq(tenants.tenantId, unprovisionedTenantId));
          }),
        );
      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
      for (const id of [tenantId, unprovisionedTenantId]) {
        yield* coreAdmin.insert(tenants).values({
          defaultLocale: 'en',
          name: 'Price Group staff index',
          slug: `price-group-staff-${id}`,
          status: 'active',
          tenantId: id,
        });
      }
      // Module activation provisions the corpus; only the first Tenant is activated.
      yield* coreAdmin.transaction((transaction) => provisionPriceGroupStaffCorpus(transaction, tenantId));

      const [clock] = yield* runtime.execute<{ readonly now: Date }>(sql`select clock_timestamp() as "now"`, 'objects');
      const now = DateTime.fromDateUnsafe((yield* Effect.fromNullishOr(clock).pipe(Effect.orDie)).now);
      const trustedEffectiveAt = DateTime.toDateUtc(now);
      const createInput = (businessCode: string, purpose: string): CreatePriceGroupInput => ({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        businessCode,
        classificationPurpose: purpose,
        compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }],
        description: 'Price Group of dealers for staff search.',
        displayName: DEALER,
        effectiveFrom: DateTime.toDateUtc(DateTime.add(now, { minutes: 1 })),
        expectedCatalogRevision: 0,
        reason: 'Create the dealer classification.',
        trustedEffectiveAt,
      });
      const create = (scope: OperationalScope, input: CreatePriceGroupInput) =>
        transact(scope, (transaction) =>
          priceGroupCatalogWriteServiceFactory(transaction, scope).pipe(
            Effect.flatMap((services) => services.createPriceGroup(input)),
          ),
        );

      const { binding, corpus, generationKey } = yield* ontosSearchCorpusDeployment(tenantId);
      const staffCorpus = makePostgresCoreSearchStaffCorpus(
        { executor: coreAdmin },
        { binding, corpus, generationKey },
      );
      const request = (
        overrides: Partial<CoreSearchStructuredPageRequestInput>,
      ): CoreSearchStructuredPageRequestInput => ({
        binding: 'price-group-staff-index-postgres',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: true },
        order: { kind: 'name' },
        pageSize: 10,
        profileFingerprint: binding.fingerprint,
        unit: corpus,
        ...overrides,
      });
      const hits = (overrides: Partial<CoreSearchStructuredPageRequestInput>) =>
        staffCorpus
          .queryPage(request(overrides), tenantWideReader, tenantScope)
          .pipe(Effect.map(({ hits: page }) => page.map(({ document }) => [document.ref.resourceId, document.title])));

      // The first rebuild serves the unit; a live write then reaches its serving epoch.
      yield* rebuildPriceGroupStaffIndex({ scope: tenantScope, transact });
      const created = yield* create(tenantScope, createInput(DEALER_CODE, PURPOSE));
      const { priceGroupRef } = created.businessResult.identity;
      expect(yield* hits({})).toEqual([[priceGroupRef.resourceId, DEALER]]);
      expect(yield* hits({ codes: { compatibility: 'strict', probes: [DEALER_CODE] } })).toEqual([
        [priceGroupRef.resourceId, DEALER],
      ]);

      // An accepted revision rewrites the entry in its own transaction.
      const { acceptance } = created.businessResult;
      yield* transact(tenantScope, (transaction) =>
        priceGroupCatalogWriteServiceFactory(transaction, tenantScope).pipe(
          Effect.flatMap((services) =>
            services.createDefinitionRevision({
              actingPrincipalId: principalId,
              actionInvocationId: randomUUID(),
              classificationPurpose: PURPOSE,
              compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment', version: 1 }],
              description: 'Price Group of wholesale dealers for staff search.',
              displayName: WHOLESALE,
              effectiveFrom: DateTime.toDateUtc(DateTime.add(now, { hours: 1 })),
              expectedCurrent: {
                catalogRevision: acceptance.acceptedCatalogRevision,
                definitionRevisionId: acceptance.definitionRevisionId,
                definitionRevisionNumber: acceptance.definitionRevisionNumber,
                meaningFingerprint: acceptance.meaningFingerprint,
                priceGroupRef,
              },
              reason: 'Clarify the dealer classification name.',
              semanticDecision: {
                comparedDefinitionRevisionId: acceptance.definitionRevisionId,
                decision: 'SAME_MEANING',
              },
              trustedEffectiveAt,
            }),
          ),
        ),
      );
      expect(yield* hits({})).toEqual([[priceGroupRef.resourceId, WHOLESALE]]);

      // A refused owner change writes nothing.
      const conflict = yield* Effect.flip(create(tenantScope, createInput(DEALER_CODE, 'Classify other dealers.')));
      expect(Schema.is(PriceGroupCodeConflict)(conflict)).toBe(true);

      // Without a provisioned corpus the change fails and the owner's rows roll back with it.
      const unprovisionedScope = scopeOf(unprovisionedTenantId);
      const refused = yield* Effect.flip(create(unprovisionedScope, createInput(DEALER_CODE, PURPOSE)));
      expect(Schema.is(PriceGroupPersistenceUnavailable)(refused)).toBe(true);
      expect(
        yield* ownerAdmin.select().from(priceGroups).where(eq(priceGroups.tenantId, unprovisionedTenantId)),
      ).toEqual([]);

      // A rebuild reads every Price Group back from the owner into a new epoch and serves it.
      const rebuilt = yield* rebuildPriceGroupStaffIndex({ pageSize: 1, scope: tenantScope, transact });
      expect(rebuilt.buildingEpoch).toBeUndefined();
      expect(yield* hits({})).toEqual([[priceGroupRef.resourceId, WHOLESALE]]);
    }),
  ).pipe(Effect.provide(priceGroupStaffWritersLive)),
);
