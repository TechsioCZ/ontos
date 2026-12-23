/*
 * Pricing's own fixture for the composed display price proof (#895): the Tenant's Current Currency Support and one
 * Current price per Variant, written by Pricing's own persistence under the runtime role. The Actions that publish them
 * need staff admission, which this proof is not about.
 */
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { SetSupportedCurrenciesV2PayloadSchema } from '@app/pricing-contracts/domain/currency-support';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { currencySupportPersistenceForScope } from '../../src/persistence/currency-support-persistence.ts';
import { pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';

const PRICING = 'commerce.pricing' as const;
const SOURCE = 'TEST:storefront-price';
const uuid = SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));

class StorefrontPriceFixtureFailure extends Schema.TaggedError<StorefrontPriceFixtureFailure>()(
  'StorefrontPriceFixtureFailure',
  { stage: Schema.String },
) {}

/** The Tenant's one Current Currency Support. `effectiveFrom` is in the past, so host and database clocks may differ. */
export const seedStorefrontCurrency = Effect.fn(function* seedStorefrontCurrency(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  input: { readonly currencyCode: string; readonly effectiveFrom: string },
) {
  // Currency Support persistence does not depend on the composition revision.
  const currency = yield* currencySupportPersistenceForScope(transaction, scope, SOURCE);
  const payload = yield* Schema.decodeUnknownEffect(SetSupportedCurrenciesV2PayloadSchema)({
    expectedState: { state: 'ABSENT' },
    intendedEffectivePeriod: { effectiveFrom: input.effectiveFrom, effectiveTo: null },
    intent: 'ESTABLISH_CURRENT',
    reason: 'Composed storefront price proof',
    schemaVersion: '2',
    supportedCurrencies: [input.currencyCode],
  });
  const { outcome } = yield* currency.setCurrent({
    ...payload,
    actingPrincipalId: scope.principalId,
    actionInvocationId: yield* uuid,
    tenantId: scope.tenantId,
    trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(input.effectiveFrom)),
  });
  return outcome === 'CREATED'
    ? undefined
    : yield* new StorefrontPriceFixtureFailure({ stage: `Currency Support ${outcome}` });
});

/** One Current price of one unit of the Variant, for the Market and Channel of the company, with no Price Group unless one is named. */
export const seedStorefrontPrice = Effect.fn(function* seedStorefrontPrice(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  input: {
    readonly amount: string;
    readonly channelId?: 'B2B' | 'B2C';
    readonly currencyCode: string;
    readonly effectiveFrom: string;
    readonly marketId: string;
    /** A price of one whole pack at this content revision instead of the Variant on its own. */
    readonly packageOption?: { readonly packageDefinitionId: string; readonly revision: number };
    /** A price of one Price Group only, which no public read may state. */
    readonly priceGroupId?: string;
    readonly productId: string;
    readonly unitId: string;
    readonly variantId: string;
  },
) {
  const { currencyCode, marketId } = input;
  const priceId = yield* uuid;
  const catalogRef = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId: scope.tenantId,
  });
  const unitBasis = { quantity: '1', unitRef: catalogRef('commerce.catalog.product-unit', input.unitId) };
  const loose = {
    productRef: catalogRef('commerce.catalog.product', input.productId),
    variantRef: catalogRef('commerce.catalog.variant', input.variantId),
  };
  const packOf = ({ packageDefinitionId, revision }: NonNullable<typeof input.packageOption>) => {
    const optionRef = catalogRef('commerce.catalog.package-definition', packageDefinitionId);
    return { contentRevision: { resourceRef: optionRef, revision }, optionRef };
  };
  const identityKey = yield* Schema.decodeUnknownEffect(PriceIdentityKeySchema)({
    catalogSelection:
      input.packageOption === undefined ? loose : { ...loose, packageOption: packOf(input.packageOption) },
    commercialScope: { channelId: input.channelId ?? 'B2C', marketId, sellingLegalEntityId: scope.legalEntityId },
    currencyCode,
    priceGroupSelector:
      input.priceGroupId === undefined
        ? { kind: 'NO_GROUP' }
        : {
            kind: 'PRICE_GROUP',
            priceGroupRef: {
              moduleId: 'pricing.price-group-catalog',
              resourceId: input.priceGroupId,
              resourceType: 'pricing.price-group-catalog.price-group',
              tenantId: scope.tenantId,
            },
          },
    unitBasis,
  });
  const reason = 'Revise storefront unit price';
  const evidence = Effect.fn(function* evidence(
    amount: string,
    trustedOperationAt: Date,
    key: typeof identityKey,
    predecessor?: string,
  ) {
    const effectiveFrom = trustedOperationAt.toISOString();
    const actionInvocationId = yield* uuid;
    const monetaryAmount = { amount, currencyCode };
    const sourceAssertion = yield* Schema.decodeUnknownEffect(PriceSourceAssertionInputSchema)({
      lineage:
        predecessor === undefined
          ? { kind: 'INITIAL' }
          : { kind: 'SUPERSESSION', reason, supersededSourceAssertionId: predecessor },
      mapping: { mappingContractRef: SOURCE, mappingContractVersion: '1' },
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: key.unitBasis },
      sourceAssertionId: yield* uuid,
      sourceAuthority: { sourceAuthorityRef: SOURCE, sourceAuthorityVersion: '1' },
      sourceRecord: {
        sourceChangeCorrelation: actionInvocationId,
        sourceRecordRef: predecessor === undefined ? priceId : `price-revision:${actionInvocationId}`,
        sourceRecordVersion: '1',
        sourceSystem: { ownerModuleId: PRICING, sourceSystemRef: SOURCE },
      },
      timing: { importedAt: effectiveFrom, ownerBusinessEffectiveAt: effectiveFrom, sourceEffectiveAt: effectiveFrom },
    });

    const prepared = preparePriceSourceEvidence({
      actingPrincipalId: scope.principalId,
      effectiveFrom,
      identityKey: key,
      monetaryAmount,
      sourceAssertion,
      tenantId: scope.tenantId,
      trustedOperationAt,
    });
    if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
      return yield* new StorefrontPriceFixtureFailure({ stage: `Price source ${prepared.outcome}` });
    }
    return {
      command: {
        actionInvocationId,
        effectiveFrom,
        monetaryAmount,
        requestCorrelationId: actionInvocationId,
        sourceEvidence: prepared.evidence,
        trustedOperationAt,
      },
      sourceAssertionId: sourceAssertion.sourceAssertionId,
    };
  });
  const priceRef = {
    moduleId: PRICING,
    resourceId: priceId,
    resourceType: 'commerce.pricing.price',
    tenantId: scope.tenantId,
  } as const;
  const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe(input.effectiveFrom));
  const initial = yield* evidence(input.amount, trustedOperationAt, identityKey);
  const prices = yield* pricePersistenceForScope(transaction, scope);
  const { outcome } = yield* prices.define({
    actingPrincipalId: scope.principalId,
    ...initial.command,
    identityKey,
    priceRef,
    reason: 'Composed storefront price proof',
  });
  if (outcome !== 'CREATED') {
    return yield* new StorefrontPriceFixtureFailure({ stage: `Price ${outcome}` });
  }
  const revise = Effect.fn(function* revise(
    currentTransaction: ScopedTransactionExecutor,
    nextAmount: string,
    at: Date,
  ) {
    const owner = yield* pricePersistenceForScope(currentTransaction, scope);
    const read = yield* owner.readSchedule(priceRef, at);
    if (
      read.outcome !== 'PRICE_SCHEDULE_CURRENT' ||
      read.schedule.current === undefined ||
      read.schedule.scheduleRevision !== 1
    ) {
      return yield* new StorefrontPriceFixtureFailure({ stage: 'Expected seeded current price' });
    }
    const { current } = read.schedule;
    const next = yield* evidence(nextAmount, at, current.definition.identityKey, initial.sourceAssertionId);
    const result = yield* owner.revise({
      ...next.command,
      actingPrincipalId: scope.principalId,
      expectedCurrent: {
        effectivePeriod: current.effectivePeriod,
        priceRef,
        revision: current.definition.revision.revision,
        revisionId: current.definition.revision.revisionId,
        scheduleRevision: read.schedule.scheduleRevision,
      },
      intent: 'VALUE_ONLY_CURRENT',
      priceRef,
      reason,
    });
    if (result.outcome !== 'REVISED') {
      return yield* new StorefrontPriceFixtureFailure({ stage: `Revision ${result.outcome}` });
    }
    return result;
  });
  return { priceId, revise, sourceAssertionId: initial.sourceAssertionId };
});
