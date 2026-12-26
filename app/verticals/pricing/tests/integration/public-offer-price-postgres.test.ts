import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { QuantityTierIdentityKeySchema } from '@app/pricing-contracts/domain/quantity-tier';
import { PublicOfferPriceQuestionSchema } from '@app/pricing-contracts/public-offer-price';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { ManagePriceReductionPayloadSchema } from '../../shared/actions/manage-price-reduction.ts';
import { applyManagePriceReduction } from '../../src/actions/manage-price-reduction.action.ts';
import { publicOfferPriceSources } from '../../src/api/public-offer-price.read.ts';
import { priceReductionPersistenceForScope } from '../../src/services/price-reduction-persistence.service.ts';
import { quantityTierPersistenceForScope } from '../../src/services/quantity-tier-persistence.service.ts';
import { resolvePublicOfferPrice } from '../../src/services/public-offer-price.service.ts';
import { seedStorefrontCurrency, seedStorefrontPrice } from '../support/storefront-price.fixture.ts';

const DECLARED_AT = '2026-12-10T00:00:00.000Z';

/*
 * The price D27 and the Storefront edge read before Tax (#1722, #1731), from Pricing's own Currency Support, Price,
 * Quantity Tier and fee persistence under the runtime role.
 */

const EFFECTIVE_FROM = '2026-01-01T00:00:00.000Z';
const nextUuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const NOW = '2026-12-13T10:00:00.000Z';

const catalogRef = (tenantId: string, resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

const recordedInstants = <Instant>(versions: readonly { readonly recordedAt: Instant }[]) =>
  versions.map(({ recordedAt }) => recordedAt);

const publicOfferPrice = Effect.scoped(
  Effect.gen(function* publicOfferPrice() {
    const [tenantId, legalEntityId, otherLegalEntityId] = [yield* nextUuid, yield* nextUuid, yield* nextUuid];
    const [marketId, productId, variantId, unitId] = [
      yield* nextUuid,
      yield* nextUuid,
      yield* nextUuid,
      yield* nextUuid,
    ];
    const { runtime: runtimeClient } = yield* testDatabaseClients;
    const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
    const tenantScope: OperationalScope = {
      ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authContextRef: 'job:public-offer-price-test:run:1',
        authMethod: 'system',
        principalId: yield* nextUuid,
        tenantId,
      })),
      correlationId: 'public-offer-price-test',
    };
    const companyScope = (sellingLegalEntityId: string): OperationalScope => ({
      ...tenantScope,
      legalEntityId: sellingLegalEntityId,
    });

    yield* runtime.transaction((transaction) =>
      installOperationalScope(transaction, tenantScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap((scoped) =>
          seedStorefrontCurrency(scoped, tenantScope, { currencyCode: 'CZK', effectiveFrom: EFFECTIVE_FROM }),
        ),
      ),
    );
    const { priceId } = yield* runtime.transaction((transaction) =>
      installOperationalScope(transaction, companyScope(legalEntityId), FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap((scoped) =>
          seedStorefrontPrice(scoped, companyScope(legalEntityId), {
            amount: '10.005',
            currencyCode: 'CZK',
            effectiveFrom: EFFECTIVE_FROM,
            marketId,
            productId,
            unitId,
            variantId,
          }),
        ),
      ),
    );

    const packageOption = { packageDefinitionId: yield* nextUuid, revision: 2 };
    yield* runtime.transaction((transaction) =>
      installOperationalScope(transaction, companyScope(legalEntityId), FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap((scoped) =>
          seedStorefrontPrice(scoped, companyScope(legalEntityId), {
            amount: '55',
            currencyCode: 'CZK',
            effectiveFrom: EFFECTIVE_FROM,
            marketId,
            packageOption,
            productId,
            unitId,
            variantId,
          }),
        ),
      ),
    );

    const price = (sellingLegalEntityId: string, askedVariantId: string, pack?: typeof packageOption) =>
      runtime.transaction((transaction) =>
        Effect.gen(function* ask() {
          const scope = companyScope(sellingLegalEntityId);
          const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
          const asked = {
            channelId: 'B2C',
            currencyCode: 'CZK',
            marketId,
            productId,
            quantity: '3',
            unitId,
            unitRuleRevision: 1,
            variantId: askedVariantId,
          };
          return yield* resolvePublicOfferPrice(
            yield* Schema.decodeUnknownEffect(PublicOfferPriceQuestionSchema)(
              pack === undefined ? asked : { ...asked, packageOption: pack },
            ),
            { sellingLegalEntityId, tenantId },
            NOW,
            yield* publicOfferPriceSources(scoped, scope, 'public-offer-price-test'),
          );
        }),
      );

    expect(yield* price(legalEntityId, variantId)).toMatchObject({
      currencyCode: 'CZK',
      monetaryBoundary: 'PRE_TAX',
      netAmount: '30.02',
      outcome: 'PRICED',
    });
    // A pack and its Variant each have their own Price; neither stands in for the other (#1745).
    expect(yield* price(legalEntityId, variantId, packageOption)).toMatchObject({
      netAmount: '165',
      outcome: 'PRICED',
    });
    expect(yield* price(legalEntityId, variantId, { ...packageOption, revision: 3 })).toEqual({
      outcome: 'NO_PRICE',
      reason: 'PRICE_ABSENT',
    });
    expect(yield* price(legalEntityId, yield* nextUuid)).toEqual({ outcome: 'NO_PRICE', reason: 'PRICE_ABSENT' });
    expect(yield* price(otherLegalEntityId, variantId)).toEqual({ outcome: 'NO_PRICE', reason: 'PRICE_ABSENT' });

    // #1731: a reduction is stated only as the merchant declares it, and only over prices that were on record
    const { admin: adminClient } = yield* testDatabaseClients;
    const [revision] = yield* adminClient<{ readonly id: string }>`
      select price_revision_id::text as id from pricing.price_revisions
      where tenant_id = ${tenantId}::uuid and price_id = ${priceId}::uuid`;
    const declaration = yield* Schema.decodeUnknownEffect(ManagePriceReductionPayloadSchema)({
      intent: 'DECLARE',
      priceRef: { moduleId: 'commerce.pricing', resourceId: priceId, resourceType: 'commerce.pricing.price', tenantId },
      priceRevisionId: revision?.id,
      reason: 'A declared reduction',
      startsAt: DECLARED_AT,
    });
    const act = (sellingLegalEntityId: string, payload: typeof declaration) =>
      runtime.transaction((transaction) =>
        Effect.gen(function* apply() {
          const scope = companyScope(sellingLegalEntityId);
          const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
          return yield* applyManagePriceReduction(
            payload,
            {
              actingPrincipalId: scope.principalId,
              actionInvocationId: yield* nextUuid,
              legalEntityId: sellingLegalEntityId,
              tenantId,
              trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(NOW)),
            },
            priceReductionPersistenceForScope(scoped, scope),
          );
        }),
      );
    // another company sees neither the schedule nor the price
    expect(yield* Effect.flip(act(otherLegalEntityId, declaration))).toMatchObject({
      code: 'price_reduction_revision_not_scheduled',
    });
    expect(yield* act(legalEntityId, declaration)).toMatchObject({ declarationNumber: 1, outcome: 'DECLARED' });

    // nothing was recorded 30 days before the start, so no earlier price is stated
    const unrecorded = yield* price(legalEntityId, variantId);
    expect(unrecorded).toMatchObject({ netAmount: '30.02', outcome: 'PRICED' });
    expect(unrecorded).not.toHaveProperty('reduction');

    let tierKey: typeof QuantityTierIdentityKeySchema.Type | undefined;
    // a Quantity Tier of the Price is part of what the offer cost, so its history is read too
    yield* runtime.transaction((transaction) =>
      Effect.gen(function* tier() {
        const scope: OperationalScope = {
          ...companyScope(legalEntityId),
          authMethod: 'session',
        };
        const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
        const persistence = yield* quantityTierPersistenceForScope(scoped, scope);
        const unitRef = catalogRef(tenantId, 'commerce.catalog.product-unit', unitId);
        const identityKey = yield* Schema.decodeUnknownEffect(QuantityTierIdentityKeySchema)({
          priceRef: declaration.priceRef,
          quantityBasis: {
            catalogQuantityBasis: {
              targetDivisibilityRevision: 1,
              targetRef: catalogRef(tenantId, 'commerce.catalog.variant', variantId),
              unitRef,
              unitRuleRevision: 1,
            },
            priceUnitBasis: { quantity: '1', unitRef },
          },
          thresholdQuantity: '2',
        });
        tierKey = identityKey;
        const created = yield* persistence.define({
          actingPrincipalId: scope.principalId,
          actionInvocationId: yield* nextUuid,
          effectivePeriod: { effectiveFrom: EFFECTIVE_FROM, effectiveTo: null },
          expectedState: { state: 'ABSENT' },
          identityKey,
          reason: 'A tier from two pieces',
          requestCorrelationId: 'public-offer-price-test',
          resultingUnitPrice: { amount: '9', currencyCode: 'CZK' },
          trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(EFFECTIVE_FROM)),
        });
        expect(created.outcome).toBe('QUANTITY_TIER_CREATED');
      }),
    );
    // LABELLED: the recording instants are moved back by a direct write, as nothing here was recorded before the test
    yield* adminClient`update pricing.price_schedule_revisions set recorded_at = ${EFFECTIVE_FROM}::timestamptz
      where tenant_id = ${tenantId}::uuid`;
    yield* adminClient`update pricing.quantity_tier_schedule_revisions set recorded_at = ${EFFECTIVE_FROM}::timestamptz
      where tenant_id = ${tenantId}::uuid`;
    expect(yield* price(legalEntityId, variantId)).toMatchObject({
      netAmount: '27',
      reduction: {
        charges: [{ from: '2026-11-10T00:00:00.000Z', netAmount: '27', to: DECLARED_AT }],
        startedAt: DECLARED_AT,
      },
    });

    const stored = <A, E>(
      use: (persistence: ReturnType<typeof priceReductionPersistenceForScope>) => Effect.Effect<A, E>,
    ) =>
      runtime.transaction((transaction) =>
        installOperationalScope(transaction, companyScope(legalEntityId), FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((scoped) => use(priceReductionPersistenceForScope(scoped, companyScope(legalEntityId)))),
        ),
      );
    const retireTier = (sellingLegalEntityId: string) =>
      runtime.transaction((transaction) =>
        Effect.gen(function* retire() {
          const scope: OperationalScope = { ...companyScope(sellingLegalEntityId), authMethod: 'session' };
          const scoped = yield* installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
          const persistence = yield* quantityTierPersistenceForScope(scoped, scope);
          const identityKey = yield* Effect.fromNullishOr(tierKey);
          const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe(NOW));
          const read = yield* persistence.readSchedule({ identityKey, trustedOperationAt });
          const schedule = read.outcome === 'QUANTITY_TIER_SCHEDULE_CURRENT' ? read.schedule : undefined;
          const current = yield* Effect.fromNullishOr(schedule?.current);
          const retired = yield* persistence.revise({
            actingPrincipalId: scope.principalId,
            actionInvocationId: yield* nextUuid,
            effectiveTo: NOW,
            expectedCurrent: {
              effectivePeriod: current.effectivePeriod,
              identityKey,
              revision: current.definition.revision.revision,
              revisionId: current.definition.revision.revisionId,
              scheduleRevision: schedule?.scheduleRevision ?? 0,
            },
            identityKey,
            intent: 'RETIRE_CURRENT',
            reason: 'The tier ends',
            requestCorrelationId: 'public-offer-price-test',
            trustedOperationAt,
          });
          expect(retired.outcome).toBe('QUANTITY_TIER_REVISED');
        }),
      );
    const standing = stored((persistence) => persistence.reduction(priceId, revision?.id ?? ''));
    // LABELLED: the revision is recorded later than the declared start, as a correction keeping that start would be
    const laterRecorded = '2026-12-12T00:00:00.000Z';
    yield* adminClient`update pricing.price_schedule_revisions set recorded_at = ${laterRecorded}::timestamptz
      where tenant_id = ${tenantId}::uuid`;
    expect(yield* standing).toMatchObject({ startsAt: laterRecorded });
    // LABELLED: the price itself ends; the statement about it ends with it
    const priceEnds = '2026-12-31T00:00:00.000Z';
    yield* adminClient`update pricing.price_schedule_entries set effective_to = ${priceEnds}::timestamptz
      where tenant_id = ${tenantId}::uuid and price_revision_id = ${revision?.id ?? ''}::uuid`;
    expect(yield* standing).toMatchObject({ endsAt: priceEnds });
    yield* adminClient`update pricing.price_schedule_entries set effective_to = null
      where tenant_id = ${tenantId}::uuid and price_revision_id = ${revision?.id ?? ''}::uuid`;
    yield* adminClient`update pricing.price_schedule_revisions set recorded_at = ${EFFECTIVE_FROM}::timestamptz
      where tenant_id = ${tenantId}::uuid`;

    // a withdrawn declaration states nothing again, and the earlier statement stays on record
    const withdrawal = yield* Schema.decodeUnknownEffect(ManagePriceReductionPayloadSchema)({
      intent: 'WITHDRAW',
      priceRef: declaration.priceRef,
      priceRevisionId: revision?.id,
      reason: 'Declared by mistake',
    });
    expect(yield* act(legalEntityId, withdrawal)).toMatchObject({ declarationNumber: 2, outcome: 'WITHDRAWN' });
    expect(yield* price(legalEntityId, variantId)).not.toHaveProperty('reduction');
    expect(
      yield* adminClient`select declaration_number, withdrawn from pricing.price_reduction_declarations
        where tenant_id = ${tenantId}::uuid order by declaration_number`,
    ).toHaveLength(2);

    // only the version standing when the period began and those recorded during it are read
    yield* retireTier(legalEntityId);
    const retiredRecorded = '2026-06-01T00:00:00.000Z';
    yield* adminClient`update pricing.quantity_tier_schedule_revisions set recorded_at = ${retiredRecorded}::timestamptz
      where tenant_id = ${tenantId}::uuid and recorded_at > ${retiredRecorded}::timestamptz`;
    const versionsSince = (from: string) =>
      stored((persistence) =>
        persistence.history({
          channelId: 'B2C',
          currencyCode: 'CZK',
          from,
          marketId,
          priceId,
          to: NOW,
          variantId,
        }),
      ).pipe(Effect.map((history) => history.tiers.map(recordedInstants)));
    expect(yield* versionsSince('2026-11-10T00:00:00.000Z')).toEqual([[retiredRecorded]]);
    expect(yield* versionsSince('2026-03-01T00:00:00.000Z')).toEqual([[EFFECTIVE_FROM, retiredRecorded]]);
  }),
);

it.layer(NodeCrypto.layer, { excludeTestServices: true })('Pricing public offer price', (suite) => {
  suite.effect(
    'prices a quantity of one stored Price and states no price for another Variant or company',
    () => publicOfferPrice,
  );
});
