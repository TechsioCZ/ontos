/**
 * The Market and Catalog calls a Read makes through the delegated gateway, for a Guest (#1930, #1950, #346): neither
 * is allowed to ask an owner without its active requirement.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { OperationalScope } from '@app/core-runtime';
import type { GatewayDelegationRequest } from '@app/shared-contracts/gateway-context-server';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CustomerCommercePolicyInstantSchema,
  ExactPositiveCommerceQuantitySchema,
} from '../../shared/domain/customer-commerce-policy.ts';

import { commerceQuantityCatalogPortFromEnvironment } from '../../src/integrations/commerce-quantity-catalog.ts';
import { purchasePurposeMarketPortFromEnvironment } from '../../src/integrations/purchase-purpose-market-gateway.ts';
import { fakeDelegatedAcquire, issuedDelegatedContext } from '../support/delegated-gateway-acquisition.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '20000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '30000000-0000-4000-8000-000000000001';
const sessionId = '70000000-0000-4000-8000-000000000001';
const continuity = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
};
const scope: OperationalScope = {
  authMethod: 'api_key',
  correlationId: 'gateway-owner-fixes',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const issued = issuedDelegatedContext({ compositionRevision: 'a'.repeat(64) });
const guestClaim = {
  channelId: 'B2C' as const,
  holder: { continuity, kind: 'GUEST' as const },
  marketId,
  sellingLegalEntityId,
  storefrontId,
  tenantId,
};

it.layer(nodeCryptoLayer)((suite) => {
  suite.effect('asks the Market owner for a Guest only with the active requirement, and never otherwise', () =>
    Effect.gen(function* guestMarket() {
      const acquisitions: GatewayDelegationRequest[] = [];
      const executions: unknown[] = [];
      const port = yield* purchasePurposeMarketPortFromEnvironment(
        {
          requestCorrelation: 'guest-market',
          requirementKey: 'commerce.customer-context.requirement.commerce-quantity-resolution-purchase-purpose-market',
          subject: { _tag: 'Assertion', scope },
        },
        { legalEntityId: sellingLegalEntityId, storefrontId, tenantId },
        (payload) => {
          executions.push(payload);
          return Effect.die('the Market owner must not be asked without its requirement');
        },
        fakeDelegatedAcquire(issued, acquisitions),
      );
      // No execution lease of the Read is active here: the requirement cannot be proven, so nothing is acquired or asked.
      const verdict = yield* port
        .verify(guestClaim)
        .pipe(Effect.catchTag('PurchasePurposeOwnerUnavailable', ({ reason }) => Effect.succeed(reason)));
      expect(verdict).toBe('MARKET_UNVERIFIABLE');
      expect(acquisitions).toHaveLength(0);
      expect(executions).toHaveLength(0);
    }),
  );

  suite.effect('never puts a Guest claim of an unknown Channel to the Market owner', () =>
    Effect.gen(function* unknownChannel() {
      const executions: unknown[] = [];
      const port = yield* purchasePurposeMarketPortFromEnvironment(
        {
          requestCorrelation: 'guest-market',
          requirementKey: 'commerce.customer-context.requirement.purchase-currency-purchase-purpose-market',
          subject: { _tag: 'Assertion', scope },
        },
        { legalEntityId: sellingLegalEntityId, storefrontId, tenantId },
        (payload) => {
          executions.push(payload);
          return Effect.die('not asked');
        },
        fakeDelegatedAcquire(issued),
      );
      expect(yield* port.verify({ ...guestClaim, channelId: 'WHOLESALE' })).toBe('NOT_ELIGIBLE');
      expect(executions).toHaveLength(0);
    }),
  );
});

const line = {
  lineId: 'line-1',
  requestedQuantity: Schema.decodeUnknownSync(ExactPositiveCommerceQuantitySchema)('2'),
  selection: Schema.decodeUnknownSync(CatalogSelectionSchema)({
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: '50000000-0000-4000-8000-000000000011',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: '50000000-0000-4000-8000-000000000012',
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  }),
};

it.layer(nodeCryptoLayer)((suite) => {
  suite.effect('asks Catalog for a Guest line only with the active requirement, and never otherwise', () =>
    Effect.gen(function* guestCatalog() {
      const acquisitions: GatewayDelegationRequest[] = [];
      const executions: unknown[] = [];
      const port = yield* commerceQuantityCatalogPortFromEnvironment(
        {
          requestCorrelation: 'guest-catalog',
          requirementKey: 'commerce.customer-context.requirement.commerce-quantity-resolution-catalog',
          subject: { _tag: 'Assertion', scope },
        },
        (payload) => {
          executions.push(payload);
          return Effect.die('Catalog must not be asked without its requirement');
        },
        fakeDelegatedAcquire(issued, acquisitions),
      );
      const failure = yield* port
        .resolveCurrentSelections({
          lines: [line],
          observedAt: yield* Schema.decodeUnknownEffect(CustomerCommercePolicyInstantSchema)(
            '2026-12-21T09:00:00.000Z',
          ),
          tenantId,
        })
        .pipe(Effect.flip);
      expect(failure.code).toBe('catalog_quantity_normalization_unavailable');
      expect(acquisitions).toHaveLength(0);
      expect(executions).toHaveLength(0);
    }),
  );
});
