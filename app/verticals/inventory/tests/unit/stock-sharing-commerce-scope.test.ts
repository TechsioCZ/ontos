import { CurrentMarketCatalogResponseSchema } from '@app/commerce-market-catalog/api/current-market-catalog';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { getActionServicePreflight } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { StockPositionSchema } from '../../shared/domain/stock-position.ts';
import { EstablishStockSharingEligibilityInputSchema } from '../../shared/domain/stock-sharing-eligibility.ts';
import { changeStockSharingEligibilityAction } from '../../src/actions/change-stock-sharing-eligibility.action.ts';
import { endStockSharingEligibilityAction } from '../../src/actions/end-stock-sharing-eligibility.action.ts';
import { establishStockSharingEligibilityAction } from '../../src/actions/establish-stock-sharing-eligibility.action.ts';
import {
  preparedStockSharingCommerceValidator,
  stockSharingOwnerRequirements,
} from '../../src/services/stock-sharing-commerce-scope.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const sellingLegalEntityRef = {
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
};
const marketRef = {
  moduleId: 'commerce.market-catalog',
  resourceId: 'cz',
  resourceType: 'commerce.market-catalog.market',
  tenantId,
};
const storefrontRef = { appId: 'shop-cz', tenantId };
const definitionRevisionRef = {
  ...marketRef,
  resourceId: 'definition-1',
  resourceType: 'commerce.market-catalog.market-definition-revision',
};
const inventoryRef = (kind: string) => ({
  moduleId: 'commerce.inventory',
  resourceId: tenantId,
  resourceType: `commerce.inventory.${kind}`,
  tenantId,
});
const effectivePeriod = { startsAt: '1970-01-01T00:00:00.000Z' };
const given = Effect.gen(function* given() {
  yield* TestClock.setTime(0);
  const at = DateTime.makeUnsafe(0);
  const effectiveAt = DateTime.formatIso(at);
  const { scope, subject } = yield* Schema.decodeUnknownEffect(EstablishStockSharingEligibilityInputSchema)({
    effectiveFrom: effectiveAt,
    scope: {
      customerConfigurationId: 'akros',
      ownerConfigurationRef: inventoryRef('inventory-backend-configuration'),
      positionRef: inventoryRef('stock-position'),
    },
    subject: { channel: 'B2C', commerceMarketRef: marketRef, sellingLegalEntityRef, storefrontRef },
  });
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: tenantId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  const position = yield* Schema.decodeUnknownEffect(StockPositionSchema)({
    createdAt: effectiveAt,
    endedAt: null,
    lifecycle: 'CURRENT',
    onHand: { _tag: 'UNKNOWN', meaning: 'ON_HAND', ownerConfigurationRef: scope.ownerConfigurationRef, unitRef },
    ref: scope.positionRef,
    revision: 1,
    scope: {
      customerConfigurationId: 'akros',
      stockItemRef: inventoryRef('stock-item'),
      stockLocationRef: inventoryRef('stock-location'),
      unitRef,
    },
  });
  const catalog = yield* Schema.decodeUnknownEffect(CurrentMarketCatalogResponseSchema)({
    associations: [
      {
        associationRef: {
          ...marketRef,
          resourceId: 'assoc-1',
          resourceType: 'commerce.market-catalog.storefront-association',
        },
        channel: 'B2C',
        effectivePeriod,
        marketDefinitionRevisionRef: definitionRevisionRef,
        marketRef,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: 'source' },
        revision: 1,
        sellingLegalEntityRef,
        storefrontRef,
      },
    ],
    completenessEvidence: {
      observedAt: effectiveAt,
      ownerRevision: 'generation:1',
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `commerce.market-catalog.current:v1:${tenantId}:${legalEntityId}:${effectiveAt}`,
      },
    },
    markets: [
      {
        channels: ['B2C'],
        definitionRevisionRef,
        effectivePeriod,
        jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
        lifecycle: 'ACTIVE',
        marketCode: 'CZ',
        marketRef,
        purpose: 'Retail',
        revision: 1,
        sellingLegalEntityRef,
        supportedLocales: ['cs-CZ'],
      },
    ],
    observedAt: effectiveAt,
  });
  const registry = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)({
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveAt,
    effectiveInterval: { effectiveFrom: effectivePeriod.startsAt },
    lifecycle: 'ACTIVE',
    observedAt: effectiveAt,
    outcome: 'CURRENT',
    ownerRevision: 'revision:1',
    requestedChannel: 'B2C',
    storefrontAppId: storefrontRef.appId,
    tenantId,
  });
  const observation = { actionInvocationId: 'invocation', at, catalog, registry };
  const selection = { effectiveAt, positionRef: scope.positionRef, subject };
  const positions = { read: () => Effect.succeed(Option.some(position)) };
  return { observation, positions, scope, selection };
});

it('prepares exact owner facts only on establish and change', () => {
  expect(getActionServicePreflight(establishStockSharingEligibilityAction)).toBeDefined();
  expect(getActionServicePreflight(changeStockSharingEligibilityAction)).toBeDefined();
  expect(getActionServicePreflight(endStockSharingEligibilityAction)).toBeUndefined();
  expect(stockSharingOwnerRequirements.map(({ entrypointKey }) => entrypointKey)).toEqual([
    establishStockSharingEligibilityAction.descriptor.actionKey,
    establishStockSharingEligibilityAction.descriptor.actionKey,
    changeStockSharingEligibilityAction.descriptor.actionKey,
    changeStockSharingEligibilityAction.descriptor.actionKey,
  ]);
});
it.effect(
  'requires a Current Market and its exact Registry association, but no Registry proof for a seller-wide channel',
  () =>
    Effect.gen(function* verify() {
      const { observation, positions, scope, selection } = yield* given;
      const validate = (candidate: Parameters<typeof preparedStockSharingCommerceValidator>[1]) =>
        preparedStockSharingCommerceValidator(selection, candidate, positions).validateCurrent(
          scope,
          selection.subject,
          selection.effectiveAt,
        );
      expect((yield* validate(observation)).verification).toBe('OWNER_VERIFIED_CURRENT');
      const missing = { ...observation, catalog: { ...observation.catalog, associations: [] } };
      expect(yield* Effect.flip(validate(missing))).toMatchObject({ reason: 'COMMERCE_SCOPE_NOT_CURRENT' });
      const wildcard = {
        ...selection,
        subject: { channel: selection.subject.channel, sellingLegalEntityRef: selection.subject.sellingLegalEntityRef },
      };
      const validator = preparedStockSharingCommerceValidator(
        wildcard,
        { actionInvocationId: missing.actionInvocationId, at: missing.at, catalog: missing.catalog },
        positions,
      );
      expect((yield* validator.validateCurrent(scope, wildcard.subject, wildcard.effectiveAt)).verification).toBe(
        'OWNER_VERIFIED_CURRENT',
      );
    }).pipe(withStandInDatabaseClock),
);
it.effect('refuses missing, stale, cross-request and misbound owner evidence and a changed local backend', () =>
  Effect.gen(function* refuse() {
    const { observation, positions, scope, selection } = yield* given;
    for (const candidate of [
      { actionInvocationId: observation.actionInvocationId, at: observation.at, catalog: observation.catalog },
      { ...observation, at: DateTime.subtract(observation.at, { seconds: 31 }) },
      { ...observation, registry: { ...observation.registry, tenantId: legalEntityId } },
      { ...observation, catalog: { ...observation.catalog, observedAt: DateTime.add(observation.at, { seconds: 1 }) } },
    ]) {
      const validator = preparedStockSharingCommerceValidator(selection, candidate, positions);
      expect(
        (yield* Effect.flip(validator.validateCurrent(scope, selection.subject, selection.effectiveAt))).code,
      ).toBe('stock_sharing_eligibility_unavailable');
    }
    const validator = preparedStockSharingCommerceValidator(selection, observation, positions);
    expect(
      yield* Effect.flip(
        validator.validateCurrent(scope, { ...selection.subject, channel: 'B2B' }, selection.effectiveAt),
      ),
    ).toMatchObject({ code: 'stock_sharing_eligibility_unavailable' });
    const foreign = yield* Schema.decodeUnknownEffect(EstablishStockSharingEligibilityInputSchema)({
      effectiveFrom: selection.effectiveAt,
      scope: { ...scope, customerConfigurationId: 'other' },
      subject: selection.subject,
    });
    expect(
      yield* Effect.flip(validator.validateCurrent(foreign.scope, selection.subject, selection.effectiveAt)),
    ).toMatchObject({ reason: 'POSITION_SCOPE_MISMATCH' });
  }).pipe(withStandInDatabaseClock),
);
