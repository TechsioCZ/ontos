import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema, withTrustedClock } from '@app/core-runtime';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceSourceAssertionInput } from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceRef } from '@app/pricing-contracts/resources/price';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { currentPricesByIdentityPersistenceForScope } from '../../src/persistence/current-prices-by-identity-persistence.ts';
import { priceGroupSourcePricesPersistenceForScope } from '../../src/persistence/price-group-source-prices-persistence.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import type { PricePersistence } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { deletePriceSourceRows } from '../support/price-source-rows.ts';

const tenantId = 'e7610000-0000-4000-8000-000000000001';
const legalEntityId = 'e7610000-0000-4000-8000-000000000002';
const principalId = 'e7610000-0000-4000-8000-000000000003';
const priceId = 'e7610000-0000-4000-8000-000000000004';
const groupPriceId = 'e7610000-0000-4000-8000-000000000005';
const definedFrom = '2026-09-27T10:00:00.000Z';
const revisedFrom = '2026-10-01T09:00:00.000Z';
const futureFrom = '2099-01-01T00:00:00.000Z';

type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];

const id = (suffix: number) => `e7610000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));
const unitRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: id(6),
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
};
const identityKey: PriceIdentityKey = {
  catalogSelection: {
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: id(7),
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: id(8),
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  },
  commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId: legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' },
  unitBasis: { quantity: '1.000000000', unitRef },
};
const groupRef = {
  moduleId: 'pricing.price-group-catalog' as const,
  resourceId: id(9),
  resourceType: 'pricing.price-group-catalog.price-group' as const,
  tenantId,
};
const groupKey: PriceIdentityKey = {
  ...identityKey,
  priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: groupRef },
};
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id(10),
    authContextRef: 'session:price-source-master-postgres',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'price-source-master-postgres',
};

const priceRef = (resourceId: string): PriceRef => ({
  moduleId: 'commerce.pricing',
  resourceId,
  resourceType: 'commerce.pricing.price',
  tenantId,
});

/** A gross source amount with the net amount the same source states for it. */
const taxInclusiveEvidence = (input: {
  readonly assertedKey?: PriceIdentityKey;
  readonly effectiveFrom: string;
  readonly gross: string;
  readonly lineage: PriceSourceAssertionInput['lineage'];
  readonly net: string;
  readonly recordedAt: string;
  readonly sourceAssertionId: string;
  readonly sourceSystemRef: string;
}) => {
  const authority = { sourceAuthorityRef: 'pricing-owner', sourceAuthorityVersion: '1' };
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: principalId,
    effectiveFrom: input.effectiveFrom,
    identityKey: input.assertedKey ?? identityKey,
    monetaryAmount: { amount: input.net, currencyCode: 'CZK' },
    sourceAssertion: Schema.decodeSync(PriceSourceAssertionInputSchema)({
      lineage: input.lineage,
      mapping: { mappingContractRef: 'erp-price', mappingContractVersion: '1' },
      originalAssertion: {
        monetaryAmount: { amount: input.gross, currencyCode: 'CZK' },
        monetaryBoundary: 'TAX_INCLUSIVE',
        unitBasis: { quantity: '1.000000000', unitRef },
      },
      preTaxNormalization: { authority, normalizedMonetaryAmount: { amount: input.net, currencyCode: 'CZK' } },
      sourceAssertionId: input.sourceAssertionId,
      sourceAuthority: authority,
      sourceRecord: {
        sourceChangeCorrelation: input.sourceAssertionId,
        sourceRecordRef: 'price-row-42',
        sourceRecordVersion: input.sourceAssertionId,
        sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: input.sourceSystemRef },
      },
      timing: {
        importedAt: input.recordedAt,
        ownerBusinessEffectiveAt: input.effectiveFrom,
        sourceEffectiveAt: input.effectiveFrom,
      },
    }),
    tenantId,
    trustedOperationAt: instant(input.recordedAt),
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    throw new Error(`Expected ready source evidence, received ${prepared.outcome}`);
  }
  return prepared.evidence;
};

const scoped = <Value, Failure>(
  database: PricingTestDatabase,
  operation: (transaction: Effect.Success<ReturnType<typeof installOperationalScope>>) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* scopedPricing() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      );
      return yield* operation(yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])));
    }).pipe(withTrustedClock(transaction)),
  );

const withPersistence = <Value, Failure>(
  database: PricingTestDatabase,
  operation: (persistence: PricePersistence) => Effect.Effect<Value, Failure>,
) => scoped(database, (transaction) => pricePersistenceForScope(transaction, scope).pipe(Effect.flatMap(operation)));

const readByIdentity = (database: PricingTestDatabase, keys: readonly PriceIdentityKey[]) =>
  scoped(database, (transaction) =>
    currentPricesByIdentityPersistenceForScope(transaction, scope).pipe(
      Effect.flatMap((service) => service.read({ keys })),
    ),
  );

const onlyResult = (database: PricingTestDatabase) =>
  readByIdentity(database, [identityKey]).pipe(
    Effect.flatMap(({ results }) => {
      const [result] = results;
      return result?.outcome === 'CURRENT' ? Effect.succeed(result) : Effect.die('Expected a Current Price');
    }),
  );

const define = (
  database: PricingTestDatabase,
  input: { readonly assertedKey: PriceIdentityKey; readonly assertionId: string; readonly priceId: string },
) =>
  withPersistence(database, (persistence) =>
    persistence.define({
      actingPrincipalId: principalId,
      actionInvocationId: input.priceId,
      effectiveFrom: definedFrom,
      identityKey: input.assertedKey,
      monetaryAmount: { amount: '100.000000000', currencyCode: 'CZK' },
      priceRef: priceRef(input.priceId),
      reason: 'Record the source Price.',
      requestCorrelationId: `define:${input.priceId}`,
      sourceEvidence: taxInclusiveEvidence({
        assertedKey: input.assertedKey,
        effectiveFrom: definedFrom,
        gross: '121.000000000',
        lineage: { kind: 'INITIAL' },
        net: '100.000000000',
        recordedAt: '2026-09-27T10:02:00.000Z',
        sourceAssertionId: input.assertionId,
        sourceSystemRef: 'manual-ontos',
      }),
      trustedOperationAt: instant('2026-09-27T10:02:00.000Z'),
    }),
  );

const reviseCurrent = (
  database: PricingTestDatabase,
  input: {
    readonly invocation: number;
    readonly lineage: PriceSourceAssertionInput['lineage'];
  },
) =>
  Effect.gen(function* reviseCurrentValue() {
    const { current, priceRef: target, scheduleRevision } = yield* onlyResult(database);
    return yield* withPersistence(database, (persistence) =>
      persistence.revise({
        actingPrincipalId: principalId,
        actionInvocationId: id(input.invocation),
        effectiveFrom: revisedFrom,
        expectedCurrent: {
          effectivePeriod: current.effectivePeriod,
          priceRef: target,
          revision: current.definition.revision.revision,
          revisionId: current.definition.revision.revisionId,
          scheduleRevision,
        },
        intent: 'VALUE_ONLY_CURRENT',
        monetaryAmount: { amount: '200.000000000', currencyCode: 'CZK' },
        priceRef: target,
        reason: 'The ERP is the master of this Price.',
        requestCorrelationId: `revise:${input.invocation}`,
        sourceEvidence: taxInclusiveEvidence({
          effectiveFrom: revisedFrom,
          gross: '242.000000000',
          lineage: input.lineage,
          net: '200.000000000',
          recordedAt: '2026-10-01T10:00:00.000Z',
          sourceAssertionId: id(input.invocation),
          sourceSystemRef: 'abra',
        }),
        trustedOperationAt: instant('2026-10-01T10:00:00.000Z'),
      }),
    );
  });

const withTenant = Effect.gen(function* cleanTenant() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const cleanup = deletePriceSourceRows(admin, tenantId);
  yield* cleanup;
  yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));
  return { admin, runtime };
});

it.live('lets another source supersede a Current value and then schedule and correct a future amount', () =>
  Effect.scoped(
    Effect.gen(function* supersedeAndSchedule() {
      const { runtime } = yield* withTenant;
      expect(yield* define(runtime, { assertedKey: identityKey, assertionId: id(11), priceId })).toMatchObject({
        outcome: 'CREATED',
      });
      const unknownKey: PriceIdentityKey = {
        ...identityKey,
        commercialScope: { ...identityKey.commercialScope, marketId: 'elsewhere' },
      };
      expect((yield* readByIdentity(runtime, [unknownKey, identityKey])).results).toMatchObject([
        { identityKey: unknownKey, outcome: 'ABSENT' },
        {
          current: {
            provenance: {
              kind: 'SOURCE_ASSERTION',
              sourceAssertionId: id(11),
              sourceRecordRef: 'price-row-42',
              sourceSystem: { sourceSystemRef: 'manual-ontos' },
            },
          },
          future: [],
          outcome: 'CURRENT',
          priceRef: priceRef(priceId),
        },
      ]);

      expect(
        yield* reviseCurrent(runtime, {
          invocation: 12,
          lineage: { kind: 'SUPERSESSION', reason: 'ERP master data', supersededSourceAssertionId: id(11) },
        }),
      ).toMatchObject({ outcome: 'REVISED' });
      const revised = yield* onlyResult(runtime);
      expect(revised.current).toMatchObject({
        definition: { revision: { monetaryAmount: { amount: '200.000000000' } } },
        provenance: { sourceAssertionId: id(12), sourceSystem: { sourceSystemRef: 'abra' } },
      });

      const schedule = withPersistence(runtime, (persistence) =>
        persistence.revise({
          actingPrincipalId: principalId,
          actionInvocationId: id(13),
          effectivePeriod: { effectiveFrom: futureFrom, effectiveTo: null },
          expectedScheduleRevision: revised.scheduleRevision,
          intent: 'SCHEDULE_REVISION',
          monetaryAmount: { amount: '300.000000000', currencyCode: 'CZK' },
          priceRef: revised.priceRef,
          reason: 'The ERP announces a future amount.',
          requestCorrelationId: 'schedule',
          sourceEvidence: taxInclusiveEvidence({
            effectiveFrom: futureFrom,
            gross: '363.000000000',
            lineage: { kind: 'SUPERSESSION', reason: 'ERP master data', supersededSourceAssertionId: id(12) },
            net: '300.000000000',
            recordedAt: '2026-10-02T10:00:00.000Z',
            sourceAssertionId: id(13),
            sourceSystemRef: 'abra',
          }),
          trustedOperationAt: instant('2026-10-02T10:00:00.000Z'),
        }),
      );
      expect(yield* schedule).toMatchObject({ outcome: 'REVISED' });
      // A re-sent future amount is recognisable from the read alone, so nothing has to be written.
      const scheduled = yield* onlyResult(runtime);
      expect(scheduled.future).toMatchObject([
        {
          definition: { revision: { monetaryAmount: { amount: '300.000000000' } } },
          effectivePeriod: { effectiveFrom: futureFrom },
          provenance: { sourceAssertionId: id(13) },
        },
      ]);

      const [future] = scheduled.future;
      if (future === undefined) {
        return yield* Effect.die('Expected the future Revision');
      }
      const corrected = yield* withPersistence(runtime, (persistence) =>
        persistence.revise({
          actingPrincipalId: principalId,
          actionInvocationId: id(14),
          expectedScheduleRevision: scheduled.scheduleRevision,
          intent: 'CORRECT_REVISION',
          monetaryAmount: { amount: '310.000000000', currencyCode: 'CZK' },
          priceRef: scheduled.priceRef,
          reason: 'The ERP changed the announced amount.',
          requestCorrelationId: 'correct',
          sourceEvidence: taxInclusiveEvidence({
            effectiveFrom: futureFrom,
            gross: '375.100000000',
            lineage: { correctedSourceAssertionId: id(13), kind: 'CORRECTION', reason: 'ERP master data' },
            net: '310.000000000',
            recordedAt: '2026-10-03T10:00:00.000Z',
            sourceAssertionId: id(14),
            sourceSystemRef: 'abra',
          }),
          targetRevisionId: future.definition.revision.revisionId,
          trustedOperationAt: instant('2026-10-03T10:00:00.000Z'),
        }),
      );
      expect(corrected).toMatchObject({ outcome: 'REVISED' });
      expect((yield* onlyResult(runtime)).future).toMatchObject([
        {
          definition: { revision: { monetaryAmount: { amount: '310.000000000' } } },
          provenance: { sourceAssertionId: id(14) },
        },
      ]);
      return null;
    }),
  ),
);

it.live('reports and revises a Current value that no source ever asserted', () =>
  Effect.scoped(
    Effect.gen(function* unassertedCurrent() {
      const { admin, runtime } = yield* withTenant;
      yield* define(runtime, { assertedKey: identityKey, assertionId: id(21), priceId });
      yield* define(runtime, { assertedKey: groupKey, assertionId: id(22), priceId: groupPriceId });
      // With its assertion in place, a new source may not claim to be the first one.
      expect(yield* reviseCurrent(runtime, { invocation: 23, lineage: { kind: 'INITIAL' } })).toEqual({
        outcome: 'CONFLICT',
        reason: 'SOURCE_LINEAGE_INVALID',
      });
      for (const table of ['price_source_assertion_deliveries', 'price_source_assertions']) {
        yield* admin.execute(sql`delete from pricing.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`);
      }

      expect((yield* onlyResult(runtime)).current.provenance).toEqual({ kind: 'NO_SOURCE_ASSERTION' });
      const groupPage = yield* scoped(runtime, (transaction) =>
        priceGroupSourcePricesPersistenceForScope(transaction, scope).pipe(
          Effect.flatMap((service) =>
            service.list({
              limit: 10,
              offset: 0,
              priceGroupRef: groupRef,
              sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'abra' },
            }),
          ),
        ),
      );
      expect(groupPage).toMatchObject({
        count: 1,
        prices: [{ price: { definition: { priceRef: priceRef(groupPriceId) } } }],
      });
      expect(groupPage.prices[0]).not.toHaveProperty('provenance');

      expect(yield* reviseCurrent(runtime, { invocation: 24, lineage: { kind: 'INITIAL' } })).toMatchObject({
        outcome: 'REVISED',
      });
      expect((yield* onlyResult(runtime)).current.provenance).toMatchObject({ sourceAssertionId: id(24) });
      return null;
    }),
  ),
);

const erpAmount = (net: string, gross: string) => ({
  monetaryAmount: { amount: net, currencyCode: 'CZK' },
  source: { gross, net },
});

/** The write a source states for an instant at which the Price holds nothing. */
const openPeriod = (
  database: PricingTestDatabase,
  input: {
    readonly effectiveFrom: string;
    readonly invocation: number;
    readonly recordedAt: string;
    readonly scheduleRevision: number;
    readonly supersededSourceAssertionId: string;
  },
) => {
  const { monetaryAmount, source } = erpAmount('200.000000000', '242.000000000');
  return withPersistence(database, (persistence) =>
    persistence.revise({
      actingPrincipalId: principalId,
      actionInvocationId: id(input.invocation),
      effectiveFrom: input.effectiveFrom,
      expectedScheduleRevision: input.scheduleRevision,
      intent: 'OPEN_PERIOD',
      monetaryAmount,
      priceRef: priceRef(priceId),
      reason: 'The ERP sells this Price again.',
      requestCorrelationId: `open:${input.invocation}`,
      sourceEvidence: taxInclusiveEvidence({
        effectiveFrom: input.effectiveFrom,
        lineage: {
          kind: 'SUPERSESSION',
          reason: 'ERP master data',
          supersededSourceAssertionId: input.supersededSourceAssertionId,
        },
        recordedAt: input.recordedAt,
        sourceAssertionId: id(input.invocation),
        sourceSystemRef: 'abra',
        ...source,
      }),
      trustedOperationAt: instant(input.recordedAt),
    }),
  );
};

const noCurrentResult = (database: PricingTestDatabase) =>
  readByIdentity(database, [identityKey]).pipe(
    Effect.flatMap(({ results }) => {
      const [result] = results;
      return result?.outcome === 'NO_CURRENT' ? Effect.succeed(result) : Effect.die('Expected nothing in force');
    }),
  );

it.live('lets a source state a current amount for a retired Price', () =>
  Effect.scoped(
    Effect.gen(function* reopenRetired() {
      const { runtime } = yield* withTenant;
      yield* define(runtime, { assertedKey: identityKey, assertionId: id(31), priceId });
      const held = yield* onlyResult(runtime);
      const retiredAt = '2026-10-04T10:00:00.000Z';
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.revise({
            actingPrincipalId: principalId,
            actionInvocationId: id(32),
            expectedCurrent: {
              effectivePeriod: held.current.effectivePeriod,
              priceRef: held.priceRef,
              revision: held.current.definition.revision.revision,
              revisionId: held.current.definition.revision.revisionId,
              scheduleRevision: held.scheduleRevision,
            },
            intent: 'RETIRE_CURRENT',
            priceRef: held.priceRef,
            reason: 'Staff retire the Price.',
            requestCorrelationId: 'retire',
            trustedOperationAt: instant(retiredAt),
          }),
        ),
      ).toMatchObject({ outcome: 'REVISED' });
      const retired = yield* noCurrentResult(runtime);
      const assertionOfRetirement =
        retired.previous?.provenance.kind === 'SOURCE_ASSERTION'
          ? retired.previous.provenance.sourceAssertionId
          : undefined;
      if (assertionOfRetirement === undefined) {
        return yield* Effect.die('Expected the retirement assertion');
      }
      const open = {
        recordedAt: '2026-10-05T10:00:00.000Z',
        scheduleRevision: retired.scheduleRevision,
        supersededSourceAssertionId: assertionOfRetirement,
      };
      // An amount may not be written into the period the Price still held its retired value.
      expect(
        yield* openPeriod(runtime, { ...open, effectiveFrom: '2026-10-03T00:00:00.000Z', invocation: 33 }),
      ).toEqual({ outcome: 'CONFLICT', reason: 'OVERLAPPING_SCHEDULE' });
      expect(
        yield* openPeriod(runtime, { ...open, effectiveFrom: '2026-10-05T09:00:00.000Z', invocation: 34 }),
      ).toMatchObject({
        outcome: 'REVISED',
        provenance: { evidence: { lineage: { kind: 'SUPERSESSION' } } },
        revision: {
          effectivePeriod: { effectiveFrom: '2026-10-05T09:00:00.000Z', effectiveTo: null },
          lineage: { kind: 'SCHEDULED' },
        },
      });
      const reopened = yield* onlyResult(runtime);
      expect(reopened.current).toMatchObject({
        definition: { revision: { monetaryAmount: { amount: '200.000000000' } } },
        provenance: { sourceAssertionId: id(34) },
      });
      // A Price holding an amount is not opened again.
      expect(
        yield* openPeriod(runtime, {
          ...open,
          effectiveFrom: '2026-10-06T00:00:00.000Z',
          invocation: 35,
          recordedAt: '2026-10-06T10:00:00.000Z',
          scheduleRevision: reopened.scheduleRevision,
          supersededSourceAssertionId: id(34),
        }),
      ).toEqual({ outcome: 'CONFLICT', reason: 'OVERLAPPING_SCHEDULE' });
      return null;
    }),
  ),
);

it.live('opens a retired Price until its scheduled start, which stays as it is', () =>
  Effect.scoped(
    Effect.gen(function* openBeforeScheduledStart() {
      const { runtime } = yield* withTenant;
      yield* define(runtime, { assertedKey: identityKey, assertionId: id(41), priceId });
      const defined = yield* onlyResult(runtime);
      yield* withPersistence(runtime, (persistence) =>
        persistence.revise({
          actingPrincipalId: principalId,
          actionInvocationId: id(42),
          effectivePeriod: { effectiveFrom: futureFrom, effectiveTo: null },
          expectedScheduleRevision: defined.scheduleRevision,
          intent: 'SCHEDULE_REVISION',
          monetaryAmount: { amount: '300.000000000', currencyCode: 'CZK' },
          priceRef: defined.priceRef,
          reason: 'Announce a future amount.',
          requestCorrelationId: 'schedule-before-retirement',
          sourceEvidence: taxInclusiveEvidence({
            effectiveFrom: futureFrom,
            gross: '363.000000000',
            lineage: { kind: 'SUPERSESSION', reason: 'ERP master data', supersededSourceAssertionId: id(41) },
            net: '300.000000000',
            recordedAt: '2026-10-02T10:00:00.000Z',
            sourceAssertionId: id(42),
            sourceSystemRef: 'abra',
          }),
          trustedOperationAt: instant('2026-10-02T10:00:00.000Z'),
        }),
      );
      const scheduled = yield* onlyResult(runtime);
      const retire = {
        actingPrincipalId: principalId,
        actionInvocationId: id(43),
        expectedCurrent: {
          effectivePeriod: scheduled.current.effectivePeriod,
          priceRef: scheduled.priceRef,
          revision: scheduled.current.definition.revision.revision,
          revisionId: scheduled.current.definition.revision.revisionId,
          scheduleRevision: scheduled.scheduleRevision,
        },
        intent: 'RETIRE_CURRENT' as const,
        priceRef: scheduled.priceRef,
        reason: 'Staff retire the Price.',
        requestCorrelationId: 'retire-before-start',
        trustedOperationAt: instant('2026-10-04T10:00:00.000Z'),
      };
      const warned = yield* withPersistence(runtime, (persistence) => persistence.revise(retire));
      if (warned.outcome !== 'ACKNOWLEDGEMENT_REQUIRED') {
        return yield* Effect.die('Expected the scheduled amount to be acknowledged');
      }
      yield* withPersistence(runtime, (persistence) =>
        persistence.revise({ ...retire, acknowledgement: warned.acknowledgement }),
      );
      const retired = yield* noCurrentResult(runtime);
      if (retired.previous?.provenance.kind !== 'SOURCE_ASSERTION') {
        return yield* Effect.die('Expected the retirement assertion');
      }
      expect(
        yield* openPeriod(runtime, {
          effectiveFrom: '2026-10-05T09:00:00.000Z',
          invocation: 44,
          recordedAt: '2026-10-05T10:00:00.000Z',
          scheduleRevision: retired.scheduleRevision,
          supersededSourceAssertionId: retired.previous.provenance.sourceAssertionId,
        }),
      ).toMatchObject({
        outcome: 'REVISED',
        revision: { effectivePeriod: { effectiveFrom: '2026-10-05T09:00:00.000Z', effectiveTo: futureFrom } },
      });
      const opened = yield* onlyResult(runtime);
      expect(opened.current).toMatchObject({
        definition: { revision: { monetaryAmount: { amount: '200.000000000' } } },
      });
      expect(opened.future).toMatchObject([
        {
          definition: { revision: { monetaryAmount: { amount: '300.000000000' } } },
          effectivePeriod: { effectiveFrom: futureFrom, effectiveTo: null },
        },
      ]);
      return null;
    }),
  ),
);

const encodeReadInput = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The identity read as it answers at a chosen instant: the routine takes the instant, so no clock has to move. */
const readAt = (database: PricingTestDatabase, key: PriceIdentityKey, observedAt: string) =>
  database.transaction((transaction: PricingTransaction) =>
    Effect.gen(function* readPricingAt() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                   set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
        'objects',
      );
      const input = encodeReadInput({ keys: [key], trustedOperationAt: observedAt });
      const [row] = yield* transaction.execute(
        sql`select payload from pricing.read_current_prices_by_identity_v1(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${input}::jsonb)`,
        'objects',
      );
      return row;
    }),
  );

it.live('defines a Price that only starts later, then corrects it and states an amount before it starts', () =>
  Effect.scoped(
    Effect.gen(function* defineFuture() {
      const { runtime } = yield* withTenant;
      const futureDefinition = (assertedKey: PriceIdentityKey, assertionId: string, target: string) =>
        withPersistence(runtime, (persistence) =>
          persistence.define({
            actingPrincipalId: principalId,
            actionInvocationId: target,
            effectiveFrom: futureFrom,
            identityKey: assertedKey,
            monetaryAmount: { amount: '100.000000000', currencyCode: 'CZK' },
            priceRef: priceRef(target),
            reason: 'The ERP announces a Price.',
            requestCorrelationId: `define:${target}`,
            sourceEvidence: taxInclusiveEvidence({
              assertedKey,
              effectiveFrom: futureFrom,
              gross: '121.000000000',
              lineage: { kind: 'INITIAL' },
              net: '100.000000000',
              recordedAt: '2026-09-27T10:02:00.000Z',
              sourceAssertionId: assertionId,
              sourceSystemRef: 'abra',
            }),
            trustedOperationAt: instant('2026-09-27T10:02:00.000Z'),
          }),
        );
      expect(yield* futureDefinition(identityKey, id(51), priceId)).toMatchObject({
        definition: { revision: { effectiveFrom: futureFrom } },
        outcome: 'CREATED',
      });
      const announced = yield* noCurrentResult(runtime);
      expect(announced.previous).toBeUndefined();
      expect(announced.future).toMatchObject([
        {
          definition: { revision: { monetaryAmount: { amount: '100.000000000' } } },
          effectivePeriod: { effectiveFrom: futureFrom, effectiveTo: null },
          provenance: { sourceAssertionId: id(51) },
        },
      ]);
      expect(yield* readAt(runtime, identityKey, futureFrom)).toMatchObject({
        payload: {
          results: [
            {
              current: { definition: { revision: { monetaryAmount: { amount: '100.000000000' } } } },
              future: [],
              outcome: 'CURRENT',
            },
          ],
        },
      });

      // The group source listing keeps working for a group Price that has not started.
      expect(yield* futureDefinition(groupKey, id(52), groupPriceId)).toMatchObject({ outcome: 'CREATED' });
      expect(
        yield* scoped(runtime, (transaction) =>
          priceGroupSourcePricesPersistenceForScope(transaction, scope).pipe(
            Effect.flatMap((service) =>
              service.list({
                limit: 10,
                offset: 0,
                priceGroupRef: groupRef,
                sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'abra' },
              }),
            ),
          ),
        ),
      ).toMatchObject({ count: 1 });

      const [announcedRevision] = announced.future;
      if (announcedRevision === undefined) {
        return yield* Effect.die('Expected the announced Revision');
      }
      expect(
        yield* withPersistence(runtime, (persistence) =>
          persistence.revise({
            actingPrincipalId: principalId,
            actionInvocationId: id(53),
            expectedScheduleRevision: announced.scheduleRevision,
            intent: 'CORRECT_REVISION',
            monetaryAmount: { amount: '110.000000000', currencyCode: 'CZK' },
            priceRef: announced.priceRef,
            reason: 'The ERP changed the announced amount.',
            requestCorrelationId: 'correct-announced',
            sourceEvidence: taxInclusiveEvidence({
              effectiveFrom: futureFrom,
              gross: '133.100000000',
              lineage: { correctedSourceAssertionId: id(51), kind: 'CORRECTION', reason: 'ERP master data' },
              net: '110.000000000',
              recordedAt: '2026-10-02T10:00:00.000Z',
              sourceAssertionId: id(53),
              sourceSystemRef: 'abra',
            }),
            targetRevisionId: announcedRevision.definition.revision.revisionId,
            trustedOperationAt: instant('2026-10-02T10:00:00.000Z'),
          }),
        ),
      ).toMatchObject({ outcome: 'REVISED' });
      const corrected = yield* noCurrentResult(runtime);
      expect(corrected.future).toMatchObject([
        { definition: { revision: { monetaryAmount: { amount: '110.000000000' } } } },
      ]);

      expect(
        yield* openPeriod(runtime, {
          effectiveFrom: '2026-10-05T09:00:00.000Z',
          invocation: 54,
          recordedAt: '2026-10-05T10:00:00.000Z',
          scheduleRevision: corrected.scheduleRevision,
          supersededSourceAssertionId: id(53),
        }),
      ).toMatchObject({
        outcome: 'REVISED',
        revision: { effectivePeriod: { effectiveFrom: '2026-10-05T09:00:00.000Z', effectiveTo: futureFrom } },
      });
      const opened = yield* onlyResult(runtime);
      expect(opened.current).toMatchObject({
        definition: { revision: { monetaryAmount: { amount: '200.000000000' } } },
      });
      expect(opened.future).toMatchObject([
        { definition: { revision: { monetaryAmount: { amount: '110.000000000' } } } },
      ]);
      return null;
    }),
  ),
);
