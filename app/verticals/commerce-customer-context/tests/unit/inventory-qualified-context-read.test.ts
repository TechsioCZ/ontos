import { InventoryBackendConfigurationCurrentResponseSchema } from '@app/inventory-contracts/inventory-backend-configuration-current';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  inventoryQualifiedContextCalls,
  runInventoryQualifiedContext,
} from '../../src/api/inventory-qualified-context.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';
import { noSubjectRestrictions } from '../../src/services/purchase-purpose-market.ts';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '77777777-7777-4777-8777-777777777777';
const sessionId = '70000000-0000-4000-8000-000000000001';
const digest = 'e'.repeat(64);
const configurationId = 'customer-configuration-1';
interface ConfiguredCustomerConfiguration {
  readonly customerConfigurationId: string;
  readonly tenantId: string;
}
/** The deployment setting: a JSON list of Tenant entries, or none at all. */
const platformWith = (customerConfigurations: readonly ConfiguredCustomerConfiguration[] | undefined) => {
  const purchasingKey = Base64.encode(Uint8Array.from({ length: 32 }, () => 5));
  const settings =
    customerConfigurations === undefined
      ? { ONTOS_PURCHASING_CONTEXT_KEY: purchasingKey }
      : {
          ONTOS_CUSTOMER_CONTEXT_CUSTOMER_CONFIGURATIONS: JSON.stringify(customerConfigurations),
          ONTOS_PURCHASING_CONTEXT_KEY: purchasingKey,
        };
  return Layer.mergeAll(ConfigProvider.layer(ConfigProvider.fromUnknown(settings)), nodeCryptoLayer);
};
const platform = platformWith([{ customerConfigurationId: configurationId, tenantId }]);
const setup = Layer.build(platform).pipe(Effect.tap(() => TestClock.setTime(NOW)));
const InventoryAnswerSchema = Schema.Literals([
  'CURRENT',
  'DOWN',
  'FOREIGN_TENANT',
  'NOT_YET_SELECTED',
  'OTHER_CONFIGURATION',
]);
type InventoryAnswer = typeof InventoryAnswerSchema.Type;
const inventoryStatement = (answer: InventoryAnswer) =>
  Schema.decodeUnknownSync(InventoryBackendConfigurationCurrentResponseSchema)({
    configuration: {
      configurationId: '90000000-0000-4000-8000-000000000001',
      customerConfigurationId: answer === 'OTHER_CONFIGURATION' ? 'customer-configuration-2' : configurationId,
      revision: 1 as const,
      selectedAt: answer === 'NOT_YET_SELECTED' ? '2999-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z',
      selection: {
        backend: 'ontos_wms' as const,
        backendId: 'backend-1',
        exactReservationCapability: 'SUPPORTED' as const,
        stockCorrectionCapability: 'SUPPORTED' as const,
      },
      tenantId: answer === 'FOREIGN_TENANT' ? '99999999-9999-4999-8999-999999999999' : tenantId,
    },
  });
const continuity = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
};
const claim = {
  candidateDigest: digest,
  operation: 'PREPARE' as const,
  purpose: 'PURCHASE' as const,
  scope: {
    channelId: 'B2C' as const,
    holder: { continuity, kind: 'GUEST' as const },
    marketId,
    sellingLegalEntityId: legalEntityId,
    storefrontId,
    tenantId,
  },
};
const scope = {
  authMethod: 'session' as const,
  correlationId: 'inventory-qualified',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };
const authorityWith = (market: PurchasePurposeMarketEligibility, current: boolean) =>
  purchasePurposeContextAuthority(
    {
      market,
      rights: {
        counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
        guestSession: () =>
          Effect.succeed(
            Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: !current }),
          ),
        retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
      },
    },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );

const asked: string[] = [];
const run = (contextRef: string, current: boolean, marketAnswered: boolean, inventory: InventoryAnswer = 'CURRENT') => {
  const standIn = makeExecutionStandIn(inventoryQualifiedContextCalls, {
    answers: {
      backendConfiguration: (request: { readonly customerConfigurationId: string }) => {
        asked.push(request.customerConfigurationId);
        return Effect.succeed(
          inventory === 'DOWN'
            ? { _tag: 'Unavailable' as const, reason: 'Inventory is down', retryable: true as const }
            : { _tag: 'Ok' as const, value: inventoryStatement(inventory) },
        );
      },
      resolveMarket: () =>
        Effect.succeed(
          marketAnswered
            ? { _tag: 'Ok', value: marketResolved({ sellingLegalEntityId: legalEntityId, tenantId }, marketId) }
            : { _tag: 'Unavailable', reason: 'The Market owner is down', retryable: true },
        ),
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      authorityWith: (market: PurchasePurposeMarketEligibility) => authorityWith(market, current),
      // The claim of this suite is a Guest, so no Counterparty profile is ever asked for.
      counterpartyProfile: () => Effect.succeed(Option.none()),
      // The claim of this suite is a Guest, so no signed-in holder's restrictions are ever asked for.
      subjectRestrictions: noSubjectRestrictions,
      verifierAuthorityWith: (market: PurchasePurposeMarketEligibility) => authorityWith(market, current),
    }),
  });
  return runInventoryQualifiedContext(
    { contextRef, request: claim },
    {
      access: {},
      call: standIn.call,
      execution: {
        compositionRevision: 'composition-revision-1',
        identity: RequestExecutionSchema.make({ via: 'person' }),
        operationKey: 'commerce.customer-context.api.inventory-qualified-context',
        owningModuleKey: 'commerce.customer-context',
      },
      readKey: 'commerce.customer-context.api.inventory-qualified-context',
      scope,
      transaction: standIn.transaction,
    },
  );
};

const issuedRef = Effect.gen(function* issuedRef() {
  const outcome = yield* authorityWith(eligible, true).issue(claim);
  return 'contextRef' in outcome ? outcome.contextRef : '';
});

it.effect(
  'states the slice of a verified context from Inventory’s Current statement of the configured Customer Configuration',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* verified() {
          asked.length = 0;
          const result = yield* run(yield* issuedRef, true, true);
          expect(labelOf(result.result)).toBe('INVENTORY_QUALIFIED_CONTEXT_CURRENT');
          expect(result.result).toMatchObject({
            customerConfigurationId: configurationId,
            evidenceRef: 'inventory:backend-configuration:90000000-0000-4000-8000-000000000001:r1',
            tenantId,
          });
          // Inventory is asked for the configured Customer Configuration only, never one the request names.
          expect(asked).toEqual([configurationId]);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('is unavailable, never positive, for unanswered, foreign, conflicting or not yet selected statements', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* failClosed() {
        const contextRef = yield* issuedRef;
        for (const answer of ['DOWN', 'FOREIGN_TENANT', 'OTHER_CONFIGURATION', 'NOT_YET_SELECTED'] as const) {
          const result = yield* run(contextRef, true, true, answer);
          expect(labelOf(result.result)).toBe(
            'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
          );
        }
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect(
  'asks Inventory nothing and states no slice for a Tenant without exactly one configured Customer Configuration',
  () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* unconfigured() {
          const contextRef = yield* issuedRef;
          asked.length = 0;
          for (const configured of [
            undefined,
            [],
            [{ customerConfigurationId: configurationId, tenantId: '99999999-9999-4999-8999-999999999999' }],
            [
              { customerConfigurationId: configurationId, tenantId },
              { customerConfigurationId: 'customer-configuration-2', tenantId },
            ],
          ]) {
            const result = yield* run(contextRef, true, true).pipe(
              Effect.provideContext(yield* Layer.build(platformWith(configured))),
            );
            expect(labelOf(result.result)).toBe(
              'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
            );
          }
          expect(asked).toEqual([]);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
);

it.effect('refuses a context that is not the verified one and never states a positive slice', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* refused() {
        const contextRef = yield* issuedRef;
        const ended = yield* run(contextRef, false, true);
        expect(labelOf(ended.result)).toBe('INVENTORY_QUALIFIED_CONTEXT_REFUSED:CONTEXT_NOT_AUTHORIZED');
        const foreign = yield* run('ccc:purchase:not.a.sealed.reference.at.all', true, true);
        expect(labelOf(foreign.result)).toBe('INVENTORY_QUALIFIED_CONTEXT_REFUSED:CONTEXT_MISMATCH');
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('is unavailable, never verified, while the Market owner cannot answer', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* marketDown() {
        const result = yield* run(yield* issuedRef, true, false);
        expect(labelOf(result.result)).toBe('INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE:PURCHASE_CONTEXT_UNAVAILABLE');
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses a context reference past its lifetime and never states a positive slice from it (#1935)', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* stale() {
        const contextRef = yield* issuedRef;
        // inside its lifetime the same reference is the verified context
        const fresh = yield* run(contextRef, true, true);
        expect(labelOf(fresh.result)).toBe('INVENTORY_QUALIFIED_CONTEXT_CURRENT');
        // one millisecond before the end it still is; at the end and after it, it is not
        yield* TestClock.setTime(NOW + 5 * 60_000 - 1);
        expect(labelOf((yield* run(contextRef, true, true)).result)).toBe('INVENTORY_QUALIFIED_CONTEXT_CURRENT');
        for (const at of [NOW + 5 * 60_000, NOW + 60 * 60_000]) {
          yield* TestClock.setTime(at);
          const result = yield* run(contextRef, true, true);
          expect(labelOf(result.result)).toMatch(/^INVENTORY_QUALIFIED_CONTEXT_REFUSED:/u);
        }
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);
