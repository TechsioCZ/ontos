// The prepared DefinePrice against the migrated schema, as the runtime role under row-level security: what it reads before
// the company lock in a read-only savepoint, and what it confirms and writes under it in the same transaction.
import { TrustedPrincipalContextSchema, trustedNow } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { withTrustedClock } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Layer, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  isPreparedFactsChanged,
  readOnlySavepoint,
} from '../../../../packages/core-runtime/src/actions/prepared-facts-changed.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { DefinePricePayloadSchema } from '../../shared/actions/define-price.ts';
import { applyPriceDefinition, definePriceServicesOnOwners } from '../../src/actions/define-price.action.ts';
import { applyManageExternalPriceSourcePolicy } from '../../src/actions/manage-external-price-source-policy.action.ts';
import { externalPriceSourceAuthorityForScope } from '../../src/persistence/external-price-source-authority-persistence.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../../src/services/external-price-input-boundary.service.ts';
import { agreeingPriceOwners } from '../support/agreeing-price-owners.fixture.ts';
import { deletePriceSourceRows } from '../support/price-source-rows.ts';
import { policyTerms, priceKey, sourceAssertionFor } from '../support/standing-price-source-policy.fixture.ts';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const REVISION = 'a'.repeat(64);
const policyFrom = '2026-11-01T00:00:00.000Z';
const effectiveFrom = '2026-11-10T00:00:00.000Z';
const observedAt = '2026-11-20T00:00:00.000Z';
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const encodeCurrencies = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const cleanup = Effect.fn('DefinePriceTenantLockPostgres.cleanup')(function* cleanup(
  admin: PricingTestDatabase,
  tenantId: string,
) {
  yield* deletePriceSourceRows(admin, tenantId);
  for (const table of [
    'external_price_source_policies',
    'currency_support_proof_receipts',
    'currency_support_schedule_heads',
    'currency_support_schedule_entries',
    'currency_support_schedule_revisions',
    'currency_support_value_revisions',
    'currency_support_roots',
  ]) {
    yield* admin.execute(sql`delete from pricing.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`);
  }
});

const world = Effect.gen(function* priceWorld() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const tenantId = yield* nextId;
  const legalEntityId = yield* nextId;
  const ids = { legalEntityId, tenantId, unitId: yield* nextId };
  yield* Effect.addFinalizer(() => cleanup(admin, tenantId).pipe(Effect.orDie));
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* nextId,
      authContextRef: 'session:define-price-tenant-lock-postgres',
      authMethod: 'session',
      legalEntityId,
      principalId: yield* nextId,
      tenantId,
    })),
    correlationId: 'define-price-tenant-lock-postgres',
  };
  const scoped = (transaction: Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0]) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));

  const supportId = yield* nextId;
  yield* admin.execute(sql`
    insert into pricing.currency_support_roots (
      currency_support_id, tenant_id, created_by_action_invocation_id, created_by_principal_id
    ) values (${supportId}::uuid, ${tenantId}::uuid, ${yield* nextId}::uuid, ${scope.principalId}::uuid)`);
  /** Commits the next revision of the company's currency schedule, in force since before the Price. */
  const supportCurrencies = Effect.fn('DefinePriceTenantLockPostgres.supportCurrencies')(function* supportCurrencies(
    generation: number,
    currencies: readonly string[],
  ) {
    const scheduleId = yield* nextId;
    const valueId = yield* nextId;
    const reason = 'Seed the currencies of a prepared Price.';
    const encoded = yield* encodeCurrencies(currencies);
    const scheduleInvocation = yield* nextId;
    const valueInvocation = yield* nextId;
    yield* admin.transaction((transaction) =>
      Effect.gen(function* commitSchedule() {
        yield* transaction.execute(sql`
          insert into pricing.currency_support_schedule_revisions (
            currency_support_schedule_revision_id, tenant_id, currency_support_id, schedule_revision,
            action_invocation_id, acting_principal_id, reason
          ) values (${scheduleId}::uuid, ${tenantId}::uuid, ${supportId}::uuid, ${generation},
            ${scheduleInvocation}::uuid, ${scope.principalId}::uuid, ${reason})`);
        yield* transaction.execute(sql`
          insert into pricing.currency_support_value_revisions (
            currency_support_revision_id, tenant_id, currency_support_id, generation, pricing_revision,
            supported_currencies, action_invocation_id, acting_principal_id, reason
          ) values (${valueId}::uuid, ${tenantId}::uuid, ${supportId}::uuid, ${generation},
            ${`pricing-currency-support:${generation}`}, ${encoded}::jsonb, ${valueInvocation}::uuid,
            ${scope.principalId}::uuid, ${reason})`);
        yield* transaction.execute(sql`
          insert into pricing.currency_support_schedule_entries (
            tenant_id, currency_support_id, currency_support_revision_id, currency_support_schedule_revision_id,
            schedule_revision, effective_from
          ) values (${tenantId}::uuid, ${supportId}::uuid, ${valueId}::uuid, ${scheduleId}::uuid, ${generation},
            ${policyFrom}::timestamptz)`);
        yield* transaction.execute(sql`
          insert into pricing.currency_support_schedule_heads (
            tenant_id, currency_support_id, currency_support_schedule_revision_id, schedule_revision
          ) values (${tenantId}::uuid, ${supportId}::uuid, ${scheduleId}::uuid, ${generation})
          on conflict (tenant_id) do update set
            currency_support_schedule_revision_id = excluded.currency_support_schedule_revision_id,
            schedule_revision = excluded.schedule_revision`);
      }),
    );
  });
  yield* supportCurrencies(1, ['CZK']);
  yield* runtime.transaction((transaction) =>
    scoped(transaction).pipe(
      Effect.flatMap((owner) => externalPriceSourceAuthorityForScope(owner, scope)),
      Effect.flatMap((authority) =>
        applyManageExternalPriceSourcePolicy(
          {
            intent: 'ESTABLISH',
            policy: policyTerms(ids),
            reason: 'The ERP is the verified source of these Prices.',
            verificationRef: 'erp-base-prices',
          },
          { legalEntityId, tenantId, trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(policyFrom)) },
          authority,
        ),
      ),
    ),
  );

  /** One Action transaction: the preparation, `meanwhile` in other transactions, then the work under the lock. */
  const define = Effect.fn('DefinePriceTenantLockPostgres.define')(function* define<Failure>(
    meanwhile: Effect.Effect<void, Failure, SecureRandom.SecureRandom>,
  ) {
    const key = priceKey(ids, { productId: yield* nextId, variantId: yield* nextId });
    const payload = yield* Schema.decodeUnknownEffect(DefinePricePayloadSchema)({
      effectiveFrom,
      identityKey: key,
      monetaryAmount: { amount: '199.90', currencyCode: 'CZK' },
      priceRef: {
        moduleId: 'commerce.pricing',
        resourceId: yield* nextId,
        resourceType: 'commerce.pricing.price',
        tenantId,
      },
      reason: 'Import the ERP Price.',
      sourceAssertion: sourceAssertionFor(key, { effectiveAt: effectiveFrom, sourceAssertionId: yield* nextId }),
    });
    const actionInvocationId = yield* nextId;
    const factory = definePriceServicesOnOwners(
      { context: { compositionRevision: REVISION, scope }, payload },
      agreeingPriceOwners(key, observedAt),
    );
    return yield* runtime.transaction((transaction) =>
      Effect.gen(function* actionTransaction() {
        const owner = yield* scoped(transaction);
        const [role] = yield* transaction.execute<{ readonly name: string }>(
          sql`select current_user as name`,
          'objects',
        );
        const confirmed = yield* readOnlySavepoint(
          transaction,
          factory.beforeTenantLock({ scope: owner.scope, select: owner.select }, scope, REVISION),
        );
        yield* meanwhile.pipe(Effect.orDie);
        const prepared = yield* confirmed(owner, scope, REVISION).pipe(Effect.result);
        const moved = Result.isFailure(prepared) && isPreparedFactsChanged(prepared.failure);
        const services = moved ? yield* factory(owner, scope, REVISION) : yield* Effect.fromResult(prepared);
        const outcome = yield* applyPriceDefinition(
          payload,
          {
            actingPrincipalId: scope.principalId,
            actionInvocationId,
            legalEntityId,
            requestCorrelationId: scope.correlationId,
            tenantId,
            trustedOperationAt: DateTime.toDateUtc(yield* trustedNow),
          },
          services,
        );
        return { moved, outcome, role: role?.name };
      }).pipe(withTrustedClock(transaction)),
    );
  });
  const storedPrices = admin
    .execute<{ readonly count: number }>(
      sql`select count(*)::integer as count from pricing.prices where tenant_id = ${tenantId}::uuid`,
      'objects',
    )
    .pipe(Effect.map(([row]) => row?.count));
  /** Ends the source's policy as its owner would, from before the Price on. */
  const withdrawPolicy = admin
    .execute(sql`delete from pricing.external_price_source_policies where tenant_id = ${tenantId}::uuid`)
    .pipe(Effect.asVoid);
  return { define, storedPrices, supportCurrencies, withdrawPolicy };
});

it.layer(Layer.merge(NodeCrypto.layer, ExternalPriceInputBoundaryFactoryLive), { excludeTestServices: true })(
  (suite) => {
    suite.effect('the runtime role writes a Price on the currencies it read before the lock', () =>
      Effect.scoped(
        Effect.gen(function* preparedPrice() {
          const { define, storedPrices } = yield* world;
          const defined = yield* define(Effect.void);
          expect(defined).toMatchObject({
            moved: false,
            outcome: { change: 'CREATED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' },
            role: 'ontos_runtime',
          });
          expect(yield* storedPrices).toBe(1);
        }),
      ),
    );

    suite.effect('a schedule committed meanwhile is met in the same transaction, whichever way it decides', () =>
      Effect.scoped(
        Effect.gen(function* movedSchedule() {
          const { define, storedPrices, supportCurrencies } = yield* world;
          expect(yield* define(supportCurrencies(2, ['CZK', 'EUR']))).toMatchObject({
            moved: true,
            outcome: { change: 'CREATED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' },
          });
          expect(yield* storedPrices).toBe(1);
          // The company no longer supports the currency: the plan said yes, the lock says no.
          const refused = yield* define(supportCurrencies(3, ['EUR']));
          expect(refused.moved).toBe(true);
          expect(refused.outcome.outcome).not.toBe('PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED');
          expect(yield* storedPrices).toBe(1);
        }),
      ),
    );

    suite.effect('an authority withdrawn meanwhile admits no Price', () =>
      Effect.scoped(
        Effect.gen(function* withdrawnAuthority() {
          const { define, storedPrices, withdrawPolicy } = yield* world;
          expect(yield* define(withdrawPolicy)).toMatchObject({
            moved: false,
            outcome: { outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD', reason: 'SOURCE_AUTHORITY_UNRESOLVED' },
          });
          expect(yield* storedPrices).toBe(0);
        }),
      ),
    );
  },
);
