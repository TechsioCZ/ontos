import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { OperationalScope } from '@app/core-runtime';
import { findPostgresFailure, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { exactTenantCompanyScopePredicateSql } from '../../src/database/exact-scope-predicate.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { ExternalPriceSourcePolicyTerms } from '../../shared/domain/external-price-source-policy.ts';
import {
  ExternalPriceSourcePolicyConflict,
  applyManageExternalPriceSourcePolicy,
} from '../../src/actions/manage-external-price-source-policy.action.ts';
import type { ManageExternalPriceSourcePolicyPayload } from '../../src/actions/manage-external-price-source-policy.action.ts';
import {
  ExternalPriceSourceAuthorityPersistenceUnavailable,
  externalPriceSourceAuthorityForScope,
} from '../../src/persistence/external-price-source-authority-persistence.ts';
import type { ExternalPriceSourceAuthorityPersistence } from '../../src/persistence/external-price-source-authority-persistence.ts';
import { makeExternalPriceInputBoundary } from '../../src/services/external-price-input-boundary.service.ts';
import {
  erpAuthority,
  priceGroupRef,
  priceKey,
  priceListMapping,
  policyTerms,
  productMapping,
  sourceAssertionFor,
  unitRefFor,
} from '../support/standing-price-source-policy.fixture.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const tenantId = 'f2000000-0000-4000-8000-000000000001';
const legalEntityId = 'f2000000-0000-4000-8000-000000000002';
const otherLegalEntityId = 'f2000000-0000-4000-8000-000000000003';
const world = { legalEntityId, tenantId, unitId: 'f2000000-0000-4000-8000-000000000004' };
const otherWorld = { ...world, legalEntityId: otherLegalEntityId };
const groupId = 'f2000000-0000-4000-8000-000000000021';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];

const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));

const scopeFor = (selectedLegalEntityId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: tenantId,
    authContextRef: `session:external-price-source-policy:${selectedLegalEntityId}`,
    authMethod: 'session',
    legalEntityId: selectedLegalEntityId,
    principalId: 'f2000000-0000-4000-8000-000000000005',
    tenantId,
  }),
  correlationId: `external-price-source-policy:${selectedLegalEntityId}`,
});
const scope = scopeFor(legalEntityId);
const otherScope = scopeFor(otherLegalEntityId);

const setScope = (transaction: PricingTransaction, tenant: string, entity: string) =>
  transaction.execute(sql`select set_config('ontos.tenant_id', ${tenant}, true),
    set_config('ontos.legal_entity_id', ${entity}, true)`);

const withAuthority = <Value, Failure>(
  database: PricingTestDatabase,
  selectedScope: OperationalScope,
  operation: (authority: ExternalPriceSourceAuthorityPersistence) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* scopedAuthority() {
      const ownerTransaction = yield* installOperationalScope(
        transaction,
        selectedScope,
        FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      );
      const authority = yield* externalPriceSourceAuthorityForScope(ownerTransaction, selectedScope);
      return yield* operation(authority);
    }),
  );

/** The Action's own decision, run against the registered scoped persistence as the runtime role under RLS. */
const manage = (
  runtime: PricingTestDatabase,
  payload: ManageExternalPriceSourcePolicyPayload,
  trustedOperationAt: string,
  selectedScope: OperationalScope = scope,
) =>
  withAuthority(runtime, selectedScope, (authority) =>
    applyManageExternalPriceSourcePolicy(
      payload,
      {
        legalEntityId: selectedScope.legalEntityId,
        tenantId: selectedScope.tenantId,
        trustedOperationAt: instant(trustedOperationAt),
      },
      authority,
    ),
  );

const establish = (
  runtime: PricingTestDatabase,
  policy: ExternalPriceSourcePolicyTerms,
  verificationRef: string,
  selectedScope: OperationalScope = scope,
) =>
  manage(
    runtime,
    { intent: 'ESTABLISH', policy, reason: 'The ERP is the verified source of these Prices.', verificationRef },
    '2026-11-01T00:00:00.000Z',
    selectedScope,
  );

let assertionSequence = 0;
/** The same boundary Define Price, Revise Price and the bulk Price Action build from this persistence. */
const assessPrice = (
  runtime: PricingTestDatabase,
  key: PriceIdentityKey,
  effectiveAt: string,
  mapping: typeof priceListMapping | typeof productMapping = productMapping,
) => {
  assertionSequence += 1;
  const sourceAssertion = sourceAssertionFor(key, {
    effectiveAt,
    mapping,
    sourceAssertionId: `f2000000-0000-4000-8000-${String(assertionSequence).padStart(12, '0')}`,
  });
  return withAuthority(runtime, scope, (authority) =>
    makeExternalPriceInputBoundary(authority).assess({
      actingPrincipalId: scope.principalId,
      effectiveFrom: effectiveAt,
      identityKey: key,
      monetaryAmount: { amount: '199.90', currencyCode: key.currencyCode },
      sourceAssertion,
      tenantId,
      trustedOperationAt: instant('2026-11-20T10:00:00.000Z'),
    }),
  );
};

const neverSeenVariant = (suffix: number) => ({
  productId: `f2000000-0000-4000-8000-0000000001${String(suffix).padStart(2, '0')}`,
  variantId: `f2000000-0000-4000-8000-0000000002${String(suffix).padStart(2, '0')}`,
});

const cleanup = (admin: PricingTestDatabase) =>
  Effect.all([
    admin.execute(sql`delete from pricing.external_price_source_policy_ends where tenant_id = ${tenantId}::uuid`),
    admin.execute(sql`delete from pricing.external_price_source_policies where tenant_id = ${tenantId}::uuid`),
    admin.execute(sql`delete from pricing.external_price_source_authority_grants where tenant_id = ${tenantId}::uuid`),
  ]);

it.live('a standing source policy accepts never-seen variants, denies keys outside its scope, and ends', () =>
  Effect.scoped(
    Effect.gen(function* standingSourcePolicyPostgres() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const baseVariant = neverSeenVariant(1);
      const baseKey = priceKey(world, baseVariant);
      // Before any policy a never-seen variant is held, exactly like any ungranted key.
      const ungranted = yield* assessPrice(runtime, baseKey, '2026-11-10T00:00:00.000Z');
      expect(ungranted).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'SOURCE_AUTHORITY_UNRESOLVED',
      });

      // One base-Price policy and one policy for every Price Group the source creates, set once.
      const basePolicy = yield* establish(runtime, policyTerms(world), 'akros-erp-base-prices');
      expect(basePolicy).toMatchObject({ intent: 'ESTABLISH', outcome: 'STORED' });
      // The same terms again store nothing and answer with the policy already there.
      expect(yield* establish(runtime, policyTerms(world), 'akros-erp-base-prices')).toEqual({
        ...basePolicy,
        outcome: 'REUSED',
      });
      const groupPolicy = yield* establish(
        runtime,
        policyTerms(world, { mapping: priceListMapping, priceGroupCoverage: { kind: 'ANY_PRICE_GROUP' } }),
        'akros-erp-price-list-prices',
      );
      expect(groupPolicy).toMatchObject({ intent: 'ESTABLISH', outcome: 'STORED' });

      // A never-seen variant is accepted with no per-item step, for its base Price and its price-list Price.
      const accepted = yield* assessPrice(runtime, baseKey, '2026-11-10T00:00:00.000Z');
      expect(accepted.outcome).toBe('READY_FOR_CANONICAL_WRITE');
      const otherVariantKey = priceKey(world, neverSeenVariant(2), {
        unitBasis: { quantity: '1.000000000', unitRef: unitRefFor(world) },
      });
      expect((yield* assessPrice(runtime, otherVariantKey, '2026-11-10T00:00:00.000Z')).outcome).toBe(
        'READY_FOR_CANONICAL_WRITE',
      );
      const groupKey = priceKey(world, neverSeenVariant(3), {
        priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: priceGroupRef(tenantId, groupId) },
      });
      expect((yield* assessPrice(runtime, groupKey, '2026-11-10T00:00:00.000Z', priceListMapping)).outcome).toBe(
        'READY_FOR_CANONICAL_WRITE',
      );
      // The incoming row cannot pick the policy: a group Price claiming the base mapping is not covered.
      expect(yield* assessPrice(runtime, groupKey, '2026-11-10T00:00:00.000Z')).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'SOURCE_AUTHORITY_UNRESOLVED',
      });

      // Outside the scope (market, channel, currency, unit, unit quantity) is denied exactly as an ungranted key.
      const outside = [
        priceKey(world, baseVariant, { commercialScope: { ...baseKey.commercialScope, marketId: 'akros-sk' } }),
        priceKey(world, baseVariant, { commercialScope: { ...baseKey.commercialScope, channelId: 'B2B' } }),
        priceKey(world, baseVariant, { currencyCode: 'EUR' }),
        priceKey(world, baseVariant, {
          unitBasis: { quantity: '1', unitRef: unitRefFor(world, 'f2000000-0000-4000-8000-000000000006') },
        }),
        priceKey(world, baseVariant, { unitBasis: { quantity: '10', unitRef: unitRefFor(world) } }),
      ];
      for (const key of outside) {
        expect(yield* assessPrice(runtime, key, '2026-11-10T00:00:00.000Z')).toMatchObject({
          outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
          reason: 'SOURCE_AUTHORITY_UNRESOLVED',
        });
      }
      // Another company's key is refused in this company's context, as it is for any ungranted key.
      expect(yield* assessPrice(runtime, priceKey(otherWorld, baseVariant), '2026-11-10T00:00:00.000Z')).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
        reason: 'MAPPING_REJECTED',
      });
      // Before the policy starts nothing is covered.
      expect(yield* assessPrice(runtime, baseKey, '2026-10-31T23:59:59.999Z')).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
      });

      // Overlapping coverage is refused, whatever authority or mapping the second policy names.
      for (const overlapping of [
        policyTerms(world, {
          authority: { ...erpAuthority, sourceAuthorityVersion: 'v2' },
          effectivePeriod: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
        }),
        policyTerms(world, {
          mapping: priceListMapping,
          priceGroupCoverage: { kind: 'PRICE_GROUP', priceGroupRef: priceGroupRef(tenantId, groupId) },
        }),
      ]) {
        const refused = yield* establish(runtime, overlapping, 'overlapping-policy').pipe(Effect.flip);
        expect(refused).toBeInstanceOf(ExternalPriceSourcePolicyConflict);
        expect(refused).toMatchObject({ code: 'external_price_source_policy_overlap' });
      }
      // Another company is its own scope and stores its own policy.
      expect(yield* establish(runtime, policyTerms(otherWorld), 'other-company', otherScope)).toMatchObject({
        outcome: 'STORED',
      });

      // Schedule a future cutoff; even a later retry of the exact historical decision is idempotent.
      const basePolicyId =
        basePolicy.intent === 'ESTABLISH' ? basePolicy.policyId : yield* Effect.die('expected an established policy');
      const end = (
        effectiveTo: string,
        operationAt = '2026-11-20T10:00:00.000Z',
        verificationRef = 'akros-erp-base-prices-end',
      ) =>
        manage(
          runtime,
          {
            effectiveTo,
            intent: 'END',
            policyId: basePolicyId,
            reason: 'The ERP stops being the base Price source.',
            verificationRef,
          },
          operationAt,
        );
      expect(yield* end('2026-11-19T00:00:00.000Z').pipe(Effect.flip)).toMatchObject({
        code: 'external_price_source_policy_end_outside_period',
      });
      expect(yield* end('2099-11-25T00:00:00.000Z')).toEqual({
        effectiveTo: '2099-11-25T00:00:00.000Z',
        intent: 'END',
        outcome: 'ENDED',
        policyId: basePolicyId,
      });
      expect((yield* end('2099-11-25T00:00:00.000Z', '2099-11-26T00:00:00.000Z')).outcome).toBe('REUSED');
      expect(
        yield* end('2099-11-25T00:00:00.000Z', '2099-11-26T00:00:00.000Z', 'different-ref').pipe(Effect.flip),
      ).toMatchObject({
        code: 'external_price_source_policy_already_ended',
      });
      expect(yield* end('2099-11-26T00:00:00.000Z').pipe(Effect.flip)).toMatchObject({
        code: 'external_price_source_policy_already_ended',
      });

      // The ended policy denies from its end; before it the same key stays accepted.
      expect(yield* assessPrice(runtime, baseKey, '2099-11-25T00:00:00.000Z')).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'SOURCE_AUTHORITY_UNRESOLVED',
      });
      expect((yield* assessPrice(runtime, baseKey, '2099-11-24T23:59:59.999Z')).outcome).toBe(
        'READY_FOR_CANONICAL_WRITE',
      );
      // A successor may start where the ended policy stops.
      expect(
        yield* establish(
          runtime,
          policyTerms(world, {
            authority: { ...erpAuthority, sourceAuthorityVersion: 'v2' },
            effectivePeriod: { effectiveFrom: '2099-11-25T00:00:00.000Z' },
          }),
          'akros-erp-base-prices-v2',
        ),
      ).toMatchObject({ outcome: 'STORED' });

      // Rows are scoped: each company sees only its own policies.
      const counts = yield* Effect.forEach([scope, otherScope], (selectedScope) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedCount() {
            yield* setScope(transaction, selectedScope.tenantId, selectedScope.legalEntityId ?? '');
            return yield* transaction.execute<{ readonly count: number }>(
              sql`select count(*)::integer as count from pricing.external_price_source_policies`,
              'objects',
            );
          }),
        ),
      );
      expect(counts).toEqual([[{ count: 3 }], [{ count: 1 }]]);
    }),
  ),
);

it.live('an exact-key grant takes precedence over a standing policy for the same source authority and mapping', () =>
  Effect.scoped(
    Effect.gen(function* exactGrantFirst() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));

      const key = priceKey(world, neverSeenVariant(9));
      yield* establish(runtime, policyTerms(world), 'akros-erp-base-prices');
      const grant = {
        authority: erpAuthority,
        effectivePeriod: { effectiveFrom: '2026-11-10T00:00:00.000Z', effectiveTo: '2026-11-15T00:00:00.000Z' },
        exactIdentityKey: key,
        family: 'PRICE' as const,
        mapping: policyTerms(world).mapping,
        ownerModuleId: 'commerce.pricing' as const,
        schemaVersion: '1' as const,
        verificationRef: 'exact-grant',
        verifiedAt: '2026-11-01T00:00:00.000Z',
      };
      const badGrants = [
        { ...grant, authority: { ...grant.authority, sourceAuthorityRef: '*' } },
        { ...grant, authority: { ...grant.authority, sourceAuthorityVersion: '*' } },
        { ...grant, mapping: { ...grant.mapping, mappingContractRef: '*' } },
        { ...grant, mapping: { ...grant.mapping, mappingContractVersion: '*' } },
      ];
      for (const invalid of badGrants) {
        const directStore = runtime.transaction((tx) =>
          Effect.andThen(
            setScope(tx, tenantId, legalEntityId),
            tx.execute(
              sql`select payload from pricing.store_external_price_source_authority_grant_v1(${tenantId}::uuid, ${legalEntityId}::uuid, ${sql.param(JSON.stringify(invalid))}::jsonb)`,
              'objects',
            ),
          ),
        );
        expect((yield* Effect.flip(directStore)).pipe(findPostgresFailure, Option.getOrThrow).code).toBe('23514');
      }
      yield* withAuthority(runtime, scope, (authority) =>
        Effect.gen(function* grantAdmission() {
          for (const invalid of badGrants) {
            expect(yield* Effect.flip(authority.store(invalid))).toBeInstanceOf(
              ExternalPriceSourceAuthorityPersistenceUnavailable,
            );
          }
          expect(yield* authority.store(grant)).toEqual({ outcome: 'STORED' });
        }),
      );
      const assessment = (
        selectedKey: PriceIdentityKey,
        effectiveAt = grant.effectivePeriod.effectiveFrom,
        mapping: typeof productMapping | typeof priceListMapping = productMapping,
      ) =>
        withAuthority(runtime, scope, (authority) =>
          authority.assess({
            exactIdentityKey: selectedKey,
            sourceAssertion: sourceAssertionFor(selectedKey, {
              effectiveAt,
              mapping,
              sourceAssertionId: 'f2000000-0000-4000-8000-000000000999',
            }),
            tenantId,
            trustedOperationAt: instant('2026-11-20T10:00:00.000Z'),
          }),
        );
      const equivalentKey = priceKey(world, neverSeenVariant(9), {
        unitBasis: { ...key.unitBasis, quantity: '1.000000000' },
      });
      const spellings = [
        key,
        equivalentKey,
        priceKey(world, neverSeenVariant(9), { unitBasis: { ...key.unitBasis, quantity: '1.0' } }),
      ];
      for (const identity of spellings) {
        expect(yield* assessment(identity)).toEqual({ grant, outcome: 'AUTHORITY_GRANTED' });
        expect(yield* assessment(identity, '2026-11-14T23:59:59.999Z')).toEqual({
          grant,
          outcome: 'AUTHORITY_GRANTED',
        });
        for (const outside of ['2026-11-09T23:59:59.999Z', grant.effectivePeriod.effectiveTo]) {
          expect(yield* assessment(identity, outside)).toEqual({
            outcome: 'AUTHORITY_UNRESOLVED',
            reason: 'AUTHORITY',
          });
        }
      }
      expect(
        yield* withAuthority(runtime, scope, (authority) =>
          authority.store({ ...grant, exactIdentityKey: equivalentKey }),
        ),
      ).toEqual({ outcome: 'REUSED' });
      for (const identity of spellings) {
        expect(yield* assessment(identity)).toEqual({ grant, outcome: 'AUTHORITY_GRANTED' });
      }
      const otherMappingKey = priceKey(world, neverSeenVariant(7));
      const otherMappingGrant = { ...grant, exactIdentityKey: otherMappingKey, mapping: priceListMapping };
      expect(yield* withAuthority(runtime, scope, (authority) => authority.store(otherMappingGrant))).toEqual({
        outcome: 'STORED',
      });
      // A grant for another mapping neither grants this assertion nor blocks its separately verified policy.
      expect(yield* assessment(otherMappingKey)).toMatchObject({
        outcome: 'AUTHORITY_COVERED_BY_POLICY',
        policy: { mapping: productMapping, verificationRef: 'akros-erp-base-prices' },
      });
      expect(yield* assessment(otherMappingKey, grant.effectivePeriod.effectiveFrom, priceListMapping)).toEqual({
        grant: otherMappingGrant,
        outcome: 'AUTHORITY_GRANTED',
      });
      expect(yield* assessment(otherMappingKey, grant.effectivePeriod.effectiveTo, priceListMapping)).toEqual({
        outcome: 'AUTHORITY_UNRESOLVED',
        reason: 'AUTHORITY',
      });
      const unverifiedKey = priceKey(world, neverSeenVariant(6));
      yield* withAuthority(runtime, scope, (authority) =>
        authority.store({
          ...grant,
          exactIdentityKey: unverifiedKey,
          verifiedAt: '2026-11-20T10:00:00.001Z',
        }),
      );
      expect(yield* assessment(unverifiedKey)).toEqual({ outcome: 'AUTHORITY_UNRESOLVED', reason: 'AUTHORITY' });
      expect(yield* assessment(priceKey(world, neverSeenVariant(8)))).toMatchObject({
        outcome: 'AUTHORITY_COVERED_BY_POLICY',
        policy: { unitBasis: { quantity: '1.000000000' }, verificationRef: 'akros-erp-base-prices' },
      });
    }),
  ),
);

const foreignTenant = 'f2000000-0000-4000-8000-000000000010';

it.live('ANY_PRICE_GROUP covers only selectors naming the scoped tenant at the native assessor', () =>
  Effect.scoped(
    Effect.gen(function* assessGroupTenant() {
      const clients = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(clients.admin, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(clients.runtime, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));
      yield* establish(runtime, policyTerms(world, { priceGroupCoverage: { kind: 'ANY_PRICE_GROUP' } }), 'all-groups');
      const localKey = priceKey(world, neverSeenVariant(4), {
        priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: priceGroupRef(tenantId, groupId) },
      });
      const request = {
        exactIdentityKey: localKey,
        sourceAssertion: sourceAssertionFor(localKey, {
          effectiveAt: '2026-11-10T00:00:00.000Z',
          sourceAssertionId: 'f2000000-0000-4000-8000-000000000777',
        }),
        tenantId,
        trustedOperationAt: instant('2026-11-20T10:00:00.000Z'),
      };
      const foreignRequest = {
        ...request,
        exactIdentityKey: {
          ...localKey,
          priceGroupSelector: { kind: 'PRICE_GROUP' as const, priceGroupRef: priceGroupRef(foreignTenant, groupId) },
        },
      };
      const rejectedRequests = [
        foreignRequest,
        {
          ...request,
          exactIdentityKey: priceKey({ ...world, unitId: world.unitId.toUpperCase() }, neverSeenVariant(4), {
            priceGroupSelector: localKey.priceGroupSelector,
          }),
        },
        {
          ...request,
          exactIdentityKey: priceKey(world, neverSeenVariant(4), {
            priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: priceGroupRef(tenantId, groupId.toUpperCase()) },
          }),
        },
      ];
      expect(yield* withAuthority(runtime, scope, (authority) => authority.assess(request))).toMatchObject({
        outcome: 'AUTHORITY_COVERED_BY_POLICY',
      });
      yield* withAuthority(runtime, scope, (authority) =>
        Effect.gen(function* rejectForeignWithoutAbortingTransaction() {
          for (const invalid of rejectedRequests) {
            expect(yield* authority.assess(invalid)).toEqual({ outcome: 'AUTHORITY_REJECTED', reason: 'MAPPING' });
          }
          expect(yield* authority.assess(request)).toMatchObject({
            outcome: 'AUTHORITY_COVERED_BY_POLICY',
          });
        }),
      );

      // The persistence boundary rejects invalid scope before SQL; direct callers still meet the storage guard.
      const nativeAssess = (input: SQL) =>
        runtime.transaction((tx) =>
          Effect.andThen(
            setScope(tx, tenantId, legalEntityId),
            tx.execute(
              sql`select payload from pricing.assess_external_price_source_authority_v1(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${input})`,
              'objects',
            ),
          ),
        );
      const serializedRequest = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(request);
      const valid = sql`${sql.param(serializedRequest)}::jsonb`;
      expect(yield* nativeAssess(valid)).toMatchObject([{ payload: { outcome: 'AUTHORITY_COVERED_BY_POLICY' } }]);
      for (const invalid of [
        ...rejectedRequests.map((input) => sql`${sql.param(JSON.stringify(input))}::jsonb`),
        sql`${valid} #- '{exactIdentityKey,priceGroupSelector,priceGroupRef,tenantId}'`,
      ]) {
        const failure = yield* Effect.flip(nativeAssess(invalid));
        expect(failure.pipe(findPostgresFailure, Option.getOrThrow).code).toBe('22023');
      }
    }),
  ),
);

// 300 UTF-16 code units; whitespace inside a verification reference is significant, not padding.
const directVerificationRef = `a\t${'🔖'.repeat(149)}`;

const directPolicyInsert = (
  tenant = tenantId,
  entity = legalEntityId,
  {
    effectiveFrom = '2099-01-01T00:00:00Z',
    effectiveTo = '2100-01-01T00:00:00Z',
    mappingContractRef = 'erp-products-price',
    mappingContractVersion = 'v1',
    sourceAuthorityRef = 'erp-prices',
    sourceAuthorityVersion = 'v1',
    verificationRef = directVerificationRef,
  }: {
    readonly effectiveFrom?: string;
    readonly effectiveTo?: string | null;
    readonly mappingContractRef?: string;
    readonly mappingContractVersion?: string;
    readonly sourceAuthorityRef?: string;
    readonly sourceAuthorityVersion?: string;
    readonly verificationRef?: string;
  } = {},
) => sql`
  insert into pricing.external_price_source_policies (
    tenant_id, legal_entity_id, source_authority_ref, source_authority_version, mapping_contract_ref,
    mapping_contract_version, channel_id, market_id, currency_code, unit_id, unit_quantity, price_group_coverage,
    effective_from, effective_to, verification_ref, verified_at
  ) values (${tenant}, ${entity}, ${sourceAuthorityRef}, ${sourceAuthorityVersion}, ${mappingContractRef},
    ${mappingContractVersion}, 'B2C', 'akros-cz', 'CZK', ${world.unitId}, 1, 'NO_GROUP',
    ${effectiveFrom}::timestamptz, ${effectiveTo}::timestamptz, ${verificationRef}, now()) returning policy_id`;

const insertEnd = (policyId: string, effectiveTo: SQL, tenant = tenantId, entity = legalEntityId) => sql`
  insert into pricing.external_price_source_policy_ends
    (tenant_id, legal_entity_id, policy_id, effective_to, verification_ref, ended_at, recorded_at)
  values (${tenant}, ${entity}, ${policyId}, ${effectiveTo}, 'direct-end', '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z')`;

it.live('scoped SQL cannot rewrite policy history or store a second overlapping policy', () =>
  Effect.scoped(
    Effect.gen(function* storageGuards() {
      const clients = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(clients.admin, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(clients.runtime, coreRelations);
      yield* cleanup(admin);
      yield* Effect.addFinalizer(() => cleanup(admin).pipe(Effect.orDie));
      const scopedSql = (statement: SQL, tenant = tenantId, entity = legalEntityId) =>
        runtime.transaction((tx) => Effect.andThen(setScope(tx, tenant, entity), tx.execute(statement, 'objects')));
      const failsWith = (statement: SQL, code: string) =>
        Effect.gen(function* checkDenial() {
          const failure = yield* Effect.flip(scopedSql(statement));
          expect(Option.getOrThrow(findPostgresFailure(failure))).toMatchObject({ code });
        });

      const scopePredicate =
        "tenant_id = nullif(current_setting('ontos.tenant_id'::text, true), ''::text)::uuid and legal_entity_id = nullif(current_setting('ontos.legal_entity_id'::text, true), ''::text)::uuid";
      const predicates = yield* scopedSql(sql`select
        ${sql.raw(exactTenantCompanyScopePredicateSql('candidate.expression'))} as valid
        from (values (1, ${scopePredicate}), (2, ${scopePredicate.replace(' and ', '\nAND   ')}),
          (3, ${scopePredicate.replace('ontos.tenant_id', 'ontos.tenant_ id')}),
          (4, ${scopePredicate.replace('ontos.tenant_id', 'Ontos.tenant_id')}),
          (5, ${scopePredicate.replace('ontos.legal_entity_id', 'ontos.legal_ entity_id')}))
          as candidate(position, expression) order by candidate.position`);
      expect(predicates).toEqual([
        { valid: true },
        { valid: true },
        { valid: false },
        { valid: false },
        { valid: false },
      ]);

      for (const invalid of [
        { effectiveFrom: '-infinity', effectiveTo: null },
        { effectiveFrom: 'infinity', effectiveTo: null },
        { effectiveTo: 'infinity' },
        { verificationRef: 'trailing\t' },
        { verificationRef: '\u00A0leading' },
        { verificationRef: 'trailing\uFEFF' },
        { verificationRef: '🔖'.repeat(151) },
        { sourceAuthorityRef: '*' },
        { sourceAuthorityVersion: '*' },
        { mappingContractRef: '*' },
        { mappingContractVersion: '*' },
      ]) {
        yield* failsWith(directPolicyInsert(tenantId, legalEntityId, invalid), '23514');
      }

      const staleSnapshotWrite = runtime.transaction(
        (tx) => Effect.andThen(setScope(tx, tenantId, legalEntityId), tx.execute(directPolicyInsert())),
        { isolationLevel: 'repeatable read' },
      );
      expect(Option.getOrThrow(findPostgresFailure(yield* Effect.flip(staleSnapshotWrite)))).toMatchObject({
        code: '25000',
      });

      // Independent runtime transactions contend on the same scope. Exactly one can append a row.
      const attempt = scopedSql(directPolicyInsert()).pipe(
        Effect.match({
          onFailure: (error) => error.pipe(findPostgresFailure, Option.getOrThrow).code,
          onSuccess: () => 'STORED',
        }),
      );
      expect((yield* Effect.all([attempt, attempt], { concurrency: 2 })).toSorted()).toEqual(['23P01', 'STORED']);
      const parent = yield* establish(
        runtime,
        policyTerms(world, {
          effectivePeriod: { effectiveFrom: '2099-01-01T00:00:00.000Z', effectiveTo: '2100-01-01T00:00:00.000Z' },
        }),
        directVerificationRef,
      );
      expect(parent.outcome).toBe('REUSED');

      for (const boundary of [sql`'2099-01-01T00:00:00Z'`, sql`'2100-01-01T00:00:00Z'`, sql`'2100-01-02T00:00:00Z'`]) {
        yield* failsWith(insertEnd(parent.policyId, boundary), 'P1001');
      }
      // A forged past clock inside the parent period is independently invalid.
      const storeActive = establish(
        runtime,
        policyTerms(world, {
          effectivePeriod: { effectiveFrom: '2000-01-01T00:00:00.000Z', effectiveTo: '2099-01-01T00:00:00.000Z' },
        }),
        'active',
      );
      const [active, retry] = yield* Effect.all([storeActive, storeActive], { concurrency: 2 });
      expect([active.outcome, retry.outcome].toSorted()).toEqual(['REUSED', 'STORED']);
      expect(retry.policyId).toBe(active.policyId);
      yield* failsWith(insertEnd(active.policyId, sql`clock_timestamp() - interval '1 second'`), 'P1001');
      const validEnd = sql`'2099-06-01T00:00:00Z'`;
      yield* scopedSql(insertEnd(parent.policyId, validEnd));
      expect(
        yield* scopedSql(sql`select ended_at = recorded_at and ended_at > '2000-01-01T00:00:00Z' as trusted
        from pricing.external_price_source_policy_ends`),
      ).toEqual([{ trusted: true }]);
      const historyTables = [
        sql`pricing.external_price_source_policies`,
        sql`pricing.external_price_source_policy_ends`,
      ];
      for (const [tenant, entity] of [
        [foreignTenant, legalEntityId],
        [tenantId, otherLegalEntityId],
      ] as const) {
        yield* failsWith(directPolicyInsert(tenant, entity), '42501');
        yield* failsWith(insertEnd(parent.policyId, validEnd, tenant, entity), '42501');
        for (const table of historyTables) {
          expect(yield* scopedSql(sql`select policy_id from ${table}`, tenant, entity)).toEqual([]);
        }
      }
      for (const table of historyTables) {
        yield* failsWith(
          sql`update ${table} set verification_ref = 'rewrite' where policy_id = ${parent.policyId}`,
          '42501',
        );
        yield* failsWith(sql`delete from ${table} where policy_id = ${parent.policyId}`, '42501');
      }
      expect(yield* scopedSql(sql`select count(*)::int as count from pricing.external_price_source_policies`)).toEqual([
        { count: 2 },
      ]);
    }),
  ),
);
