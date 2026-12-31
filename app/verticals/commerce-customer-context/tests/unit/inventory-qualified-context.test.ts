import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';

import {
  InventoryQualifiedContextOutcomeSchema,
  InventoryQualifiedContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/inventory-qualified-context';
import { DateTime, Effect, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import { customerConfigurationEvidence } from '../../src/services/inventory-customer-configuration.service.ts';
import type {
  InventoryBackendConfigurationStatement,
  InventoryCustomerConfigurationSource,
} from '../../src/services/inventory-customer-configuration.service.ts';
import { inventoryQualifiedContextProducer } from '../../src/services/inventory-qualified-context.service.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
} from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '20000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '30000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '60000000-0000-4000-8000-000000000001';
const sessionId = '70000000-0000-4000-8000-000000000001';
const setup = purchasingContextAt(NOW, 4);
const claim = {
  candidateDigest: 'a'.repeat(64),
  operation: 'PREPARE' as const,
  purpose: 'PURCHASE' as const,
  scope: {
    channelId: 'B2C' as const,
    holder: {
      continuity: {
        guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
        guestSessionRef: `ccc:guest-session:${sessionId}`,
      },
      kind: 'GUEST' as const,
    },
    marketId,
    sellingLegalEntityId,
    storefrontId,
    tenantId,
  },
};
const authorityFor = (guestCurrent: boolean, market: 'ELIGIBLE' | 'UNAVAILABLE' = 'ELIGIBLE') =>
  purchasePurposeContextAuthority(
    {
      market: {
        verify: () =>
          market === 'ELIGIBLE'
            ? Effect.succeed('ELIGIBLE')
            : Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'MARKET_UNVERIFIABLE' })),
      },
      rights: {
        counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
        guestSession: () =>
          Effect.succeed(
            Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: !guestCurrent }),
          ),
        retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
      },
    },
    { legalEntityId: sellingLegalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );

it('names the intent through its purchase-purpose context and carries no Customer Configuration', () => {
  expect('customerConfigurationId' in InventoryQualifiedContextRequestSchema.fields).toBe(false);
  expect(
    Schema.is(InventoryQualifiedContextOutcomeSchema)({
      _tag: 'INVENTORY_QUALIFIED_CONTEXT_REFUSED',
      reason: 'CONTEXT_MISMATCH',
    }),
  ).toBe(true);
});

const stated: InventoryCustomerConfigurationSource = {
  current: () =>
    Effect.succeed(
      Option.some({
        customerConfigurationId: 'customer-configuration-1',
        evidenceRef: 'inventory:backend-configuration:cfg-1:r1',
        observedAt: DateTime.makeUnsafe('2027-01-15T08:00:00.000Z'),
      }),
    ),
};
const unstated: InventoryCustomerConfigurationSource = { current: () => Effect.succeed(Option.none()) };

it.effect('states the slice of a verified intent from the owner statement of the Customer Configuration', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* verified() {
        const authority = authorityFor(true);
        const issued = yield* authority.issue(claim);
        const contextRef = 'contextRef' in issued ? issued.contextRef : '';
        expect(contextRef).not.toBe('');
        const outcome = yield* inventoryQualifiedContextProducer(authority, stated).produce({
          contextRef,
          request: claim,
        });
        expect(Schema.is(InventoryQualifiedContextOutcomeSchema)(outcome)).toBe(true);
        expect(labelOf(outcome)).toBe('INVENTORY_QUALIFIED_CONTEXT_CURRENT');
        expect(outcome).toMatchObject({
          channel: 'B2C',
          commerceMarketRef: {
            moduleId: 'commerce.market-catalog',
            resourceId: marketId,
            resourceType: 'commerce.market-catalog.market',
            tenantId,
          },
          customerConfigurationId: 'customer-configuration-1',
          evidenceRef: 'inventory:backend-configuration:cfg-1:r1',
          observedAt: '2027-01-15T08:00:00.000Z',
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: sellingLegalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
          storefrontRef: { appId: storefrontId, tenantId },
          tenantId,
        });
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('is unavailable, never positive, without an owner statement of the Customer Configuration', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* withoutStatement() {
        const authority = authorityFor(true);
        const issued = yield* authority.issue(claim);
        const contextRef = 'contextRef' in issued ? issued.contextRef : '';
        const outcome = yield* inventoryQualifiedContextProducer(authority, unstated).produce({
          contextRef,
          request: claim,
        });
        expect(labelOf(outcome)).toBe(
          'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
        );
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

const configurationTenant = '20000000-0000-4000-8000-000000000001';
type StatementOverrides = Partial<InventoryBackendConfigurationStatement>;
const configurationResponse = (overrides: StatementOverrides = {}): InventoryBackendConfigurationStatement => ({
  configurationId: '90000000-0000-4000-8000-000000000001',
  customerConfigurationId: 'customer-configuration-1',
  revision: 1,
  selectedAt: DateTime.makeUnsafe('2027-01-01T00:00:00.000Z'),
  tenantId: configurationTenant,
  ...overrides,
});
const asked = { customerConfigurationId: 'customer-configuration-1', tenantId: configurationTenant };
const evidenceNow = DateTime.makeUnsafe('2027-01-15T08:00:00.000Z');

it('accepts only the statement of exactly the asked Tenant and Customer Configuration, already selected', () => {
  expect(Option.isSome(customerConfigurationEvidence(asked, configurationResponse(), evidenceNow))).toBe(true);
  // Missing is the absence of an answer; foreign, conflicting and not yet selected statements are no evidence.
  for (const overrides of [
    { tenantId: '99999999-0000-4000-8000-000000000001' },
    { customerConfigurationId: 'customer-configuration-2' },
    { selectedAt: DateTime.makeUnsafe('2027-02-01T00:00:00.000Z') },
  ]) {
    expect(Option.isNone(customerConfigurationEvidence(asked, configurationResponse(overrides), evidenceNow))).toBe(
      true,
    );
  }
});

it.effect('refuses another intent or a revoked right, and reports an owner that cannot answer as unavailable', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* refusals() {
        const live = authorityFor(true);
        const issued = yield* live.issue(claim);
        const contextRef = 'contextRef' in issued ? issued.contextRef : '';
        const produce = (authority: ReturnType<typeof authorityFor>, candidateDigest = claim.candidateDigest) =>
          inventoryQualifiedContextProducer(authority, stated).produce({
            contextRef,
            request: { ...claim, candidateDigest },
          });
        expect(labelOf(yield* produce(live, 'b'.repeat(64)))).toBe(
          'INVENTORY_QUALIFIED_CONTEXT_REFUSED:CONTEXT_MISMATCH',
        );
        expect(labelOf(yield* produce(authorityFor(false)))).toBe(
          'INVENTORY_QUALIFIED_CONTEXT_REFUSED:CONTEXT_NOT_AUTHORIZED',
        );
        expect(labelOf(yield* produce(authorityFor(true, 'UNAVAILABLE')))).toBe(
          'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:PURCHASE_CONTEXT_UNAVAILABLE',
        );
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);
