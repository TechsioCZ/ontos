/**
 * The real Pricing producer shared by the native Postgres tests of Promotion composition: it writes the Currency support and
 * the exact Price through Pricing's own persistence under the request role and rebinds a schema-valid precursor to those rows.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CurrentSupportedCurrenciesSuccessSchema } from '@app/pricing-contracts/current-supported-currencies';
import { SetSupportedCurrenciesV2PayloadSchema } from '@app/pricing-contracts/domain/currency-support';
import { PricingRawCompositionReadySchema } from '@app/pricing-contracts/domain/line-composition';
import { PriceRevisionSchema } from '@app/pricing-contracts/domain/price-definition';
import { QuantityTierSelectionSuccessSchema } from '@app/pricing-contracts/domain/quantity-tier';
import { ScheduledPriceRevisionSchema } from '@app/pricing-contracts/domain/price-schedule';
import { ExactPriceLookupFoundSchema } from '@app/pricing-contracts/domain/exact-price-lookup';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect } from 'effect-rstest';

import { resolveCurrentSupportedCurrencies } from '../../src/api/current-supported-currencies.read.ts';
import { currencySupportPersistenceForScope } from '../../src/persistence/currency-support-persistence.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { firstRawLine } from '../unit/support/issue-779-line-value.fixture.ts';

const FixtureValueSchema = Schema.Union([
  Schema.ObjectKeyword,
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Null,
  Schema.Undefined,
]);
export type FixtureValue = typeof FixtureValueSchema.Type;
export const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

export const mapFixtureChildren = (
  value: FixtureValue,
  transform: (value: FixtureValue) => Effect.Effect<FixtureValue, Schema.SchemaError>,
): Effect.Effect<FixtureValue, Schema.SchemaError> => {
  if (Array.isArray(value)) {
    return Schema.decodeUnknownEffect(Schema.Array(FixtureValueSchema))(value).pipe(
      Effect.flatMap(Effect.forEach(transform)),
    );
  }
  if (Schema.is(Schema.ObjectKeyword)(value) && !DateTime.isDateTime(value)) {
    return Effect.forEach(Object.entries(value), ([field, child]) =>
      Schema.decodeUnknownEffect(FixtureValueSchema)(child).pipe(
        Effect.flatMap(transform),
        Effect.map((bound) => [field, bound] as const),
      ),
    ).pipe(Effect.map(Object.fromEntries));
  }
  return Effect.succeed(value);
};

export const produceNativePrice = Effect.fn('test.produceNativeFloorPrice')(function* produceNativePrice(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  composition: typeof PricingRawCompositionReadySchema.Type,
) {
  const line = firstRawLine(composition.lines);
  const { path } = line.unitPriceCalculation.input.exactPrice;
  if (!('usedPrice' in path)) {
    return yield* Effect.die('Expected found exact Price precondition');
  }
  const { priceRevision: oldRevision, request: lookupRequest } = path.usedPrice;
  const key = lookupRequest.exactKey;
  const { operationTime } = composition.decision;
  const money = oldRevision.monetaryAmount;
  const currencies = yield* currencySupportPersistenceForScope(transaction, scope, 'a'.repeat(64));
  const established = yield* currencies.setCurrent({
    ...(yield* Schema.decodeEffect(SetSupportedCurrenciesV2PayloadSchema)({
      expectedState: { state: 'ABSENT' },
      intendedEffectivePeriod: { effectiveFrom: operationTime, effectiveTo: null },
      intent: 'ESTABLISH_CURRENT',
      reason: 'Native floor predicate Currency support',
      schemaVersion: '2',
      supportedCurrencies: ['CZK'],
    })),
    actingPrincipalId: scope.principalId,
    actionInvocationId: yield* nextId,
    tenantId: scope.tenantId,
    trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(operationTime)),
  });
  expect(established.outcome).toBe('CREATED');
  const support = yield* resolveCurrentSupportedCurrencies(
    { effectiveAt: operationTime, tenantId: scope.tenantId },
    { tenantId: scope.tenantId },
    currencies.loadCurrent,
  );
  if (!Schema.is(CurrentSupportedCurrenciesSuccessSchema)(support)) {
    return yield* Effect.die('Native Currency support must be Current');
  }
  const actionInvocationId = yield* nextId;
  const priceId = yield* nextId;
  const assertion = yield* Schema.decodeEffect(PriceSourceAssertionInputSchema)({
    lineage: { kind: 'INITIAL' },
    mapping: { mappingContractRef: 'native-1249:mapping', mappingContractVersion: '1' },
    originalAssertion: { monetaryAmount: money, monetaryBoundary: 'PRE_TAX', unitBasis: key.unitBasis },
    sourceAssertionId: yield* nextId,
    sourceAuthority: { sourceAuthorityRef: 'native-1249:owner-source', sourceAuthorityVersion: '1' },
    sourceRecord: {
      sourceChangeCorrelation: actionInvocationId,
      sourceRecordRef: priceId,
      sourceRecordVersion: '1',
      sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'native-1249:source' },
    },
    timing: { importedAt: operationTime, ownerBusinessEffectiveAt: operationTime, sourceEffectiveAt: operationTime },
  });
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: scope.principalId,
    effectiveFrom: operationTime,
    identityKey: key,
    monetaryAmount: money,
    sourceAssertion: assertion,
    tenantId: scope.tenantId,
    trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(operationTime)),
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    return yield* Effect.die('Native Price assertion not ready');
  }
  const prices = yield* pricePersistenceForScope(transaction, scope);
  expect(
    yield* prices.define({
      actingPrincipalId: scope.principalId,
      actionInvocationId,
      effectiveFrom: operationTime,
      identityKey: key,
      monetaryAmount: money,
      priceRef: {
        moduleId: 'commerce.pricing',
        resourceId: priceId,
        resourceType: 'commerce.pricing.price',
        tenantId: scope.tenantId,
      },
      reason: 'Native Price for floor query',
      requestCorrelationId: actionInvocationId,
      sourceEvidence: prepared.evidence,
      trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(operationTime)),
    }),
  ).toMatchObject({ outcome: 'CREATED' });
  const current = yield* prices.exactLookup(lookupRequest);
  if (!Schema.is(ExactPriceLookupFoundSchema)(current)) {
    return yield* Effect.die('Native Price producer must be FOUND');
  }
  const bindNativePrice = (value: FixtureValue): Effect.Effect<FixtureValue, Schema.SchemaError> =>
    Effect.gen(function* bindNativePriceValue() {
      if (Schema.is(CurrentSupportedCurrenciesSuccessSchema)(value)) {
        return support;
      }
      if (Schema.is(ExactPriceLookupFoundSchema)(value)) {
        return current;
      }
      if (Schema.is(QuantityTierSelectionSuccessSchema)(value) && value.outcome === 'BASE_PRICE_RETAINED') {
        const selected = yield* Schema.decodeUnknownEffect(Schema.toType(QuantityTierSelectionSuccessSchema))(value);
        return {
          ...selected,
          evidence: yield* bindNativePrice(value.evidence),
          resultingUnitPrice: current.priceRevision.monetaryAmount,
        };
      }
      if (
        Schema.is(ScheduledPriceRevisionSchema)(value) &&
        value.definition.revision.revisionId === oldRevision.revisionId
      ) {
        const scheduled = yield* Schema.decodeUnknownEffect(Schema.toType(ScheduledPriceRevisionSchema))(value);
        return {
          ...scheduled,
          definition: { ...value.definition, priceRef: current.priceRef, revision: current.priceRevision },
          effectivePeriod: { ...value.effectivePeriod, effectiveFrom: current.priceRevision.effectiveFrom },
        };
      }
      if (Schema.is(PriceRevisionSchema)(value) && value.revisionId === oldRevision.revisionId) {
        return current.priceRevision;
      }
      if (Schema.is(Schema.String)(value) && value === path.usedPrice.priceRef.resourceId) {
        return current.priceRef.resourceId;
      }
      if (Schema.is(Schema.String)(value) && value === oldRevision.revisionId) {
        return current.priceRevision.revisionId;
      }
      return yield* mapFixtureChildren(value, bindNativePrice);
    });
  return yield* Schema.decodeEffect(PricingRawCompositionReadySchema)(yield* bindNativePrice(composition));
});
