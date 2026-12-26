/**
 * A storefront reference may be issued without asking Pricing (#2002): only the removal of a Cart line, which prices
 * nothing, asks for it. The reference then says in its sealed body that Pricing's supported currencies were NOT
 * validated, and every consumer that prices, adds or changes refuses such a reference (fail closed).
 */
import type { OperationalScope } from '@app/core-runtime';
import { RequestExecutionSchema, CallUnavailableSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { StorefrontPurchasingContextViewRequestSchema } from '@app/commerce-customer-context-contracts/purchasing-context';

import { decideCurrency, storefrontPurchasingContextCalls } from '../../src/api/storefront-purchasing-context.read.ts';
import { inheritedSupportMark, reselectDisplayCurrency } from '../../src/services/display-purchase-currency.service.ts';
import {
  openPurchasingContextReference,
  purchasingContextKey,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from '../../src/services/purchasing-context-reference.service.ts';
import type { CurrencyPolicyDecision } from '../../shared/domain/purchase-currency-resolution.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontAppId = 'shop-one';
const principalId = '33333333-3333-4333-8333-333333333333';
const marketId = '44444444-4444-4444-8444-444444444444';
const NOW = 1_800_000_000_000;

const platform = Layer.mergeAll(
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => 7)),
    }),
  ),
  nodeCryptoLayer,
  TestClock.layer(),
);
const binding = { sellingLegalEntityId: legalEntityId, storefrontAppId, tenantId };

const policy: CurrencyPolicyDecision = {
  allowedCurrencies: ['CZK', 'EUR'],
  completeness: {
    observedAt: '2026-12-01T00:00:00.000Z',
    ownerRevision: 'PURCHASE_CURRENCY:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.customer-context.policy.purchase_currency.current' },
  },
  defaultCurrency: 'CZK',
  policyRevisionIds: ['policy-1'],
};

const storefrontRequest = (
  extra: { readonly currencyCode?: string; readonly pricing?: 'NOT_NEEDED' | 'REQUIRED' } = {},
) => Schema.decodeUnknownSync(StorefrontPurchasingContextViewRequestSchema)({ channel: 'B2C', marketId, ...extra });

/** Pricing is out: its call is unavailable. The count says whether it was asked. */
const decide = (input: ReturnType<typeof storefrontRequest>) => {
  let pricingAsked = 0;
  const scope: OperationalScope = {
    authMethod: 'session',
    correlationId: 'pricing-not-needed',
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  };
  const standIn = makeExecutionStandIn(storefrontPurchasingContextCalls, {
    answers: {
      currencySupport: () => {
        pricingAsked += 1;
        return Effect.succeed(CallUnavailableSchema.make({ reason: 'Pricing is down', retryable: true }));
      },
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      currencyPolicy: { resolveCurrent: () => Effect.succeed(policy) },
      guestSessions: { read: () => Effect.succeedNone },
      loadPolicyCandidates: () => Effect.succeed({ sellers: [] }),
    }),
  });
  const run = decideCurrency(
    input,
    {
      access: {},
      call: standIn.call,
      execution: {
        compositionRevision: 'composition-revision-1',
        identity: RequestExecutionSchema.make({ via: 'person' }),
        operationKey: 'commerce.customer-context.api.storefront-purchasing-context',
        owningModuleKey: 'commerce.customer-context',
      },
      readKey: 'commerce.customer-context.api.storefront-purchasing-context',
      scope,
      transaction: standIn.transaction,
    },
    { legalEntityId, marketId, storefrontId: storefrontAppId },
    '2026-12-01T00:00:00.000Z',
  );
  return { asked: () => pricingAsked, run };
};

/** A currency decision that was made, not the refusal for a Pricing outage. */
const decidedOutcome = <Decision>(outcome: Decision | 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE') =>
  outcome === 'PRICING_CURRENCY_SUPPORT_UNAVAILABLE' ? Effect.die(outcome) : Effect.succeed(outcome);

describe('storefront purchasing context without Pricing (#2002)', () => {
  it.effect('refuses with the Pricing outage while Pricing is out when pricing is required, stated or not', () =>
    Effect.gen(function* required() {
      for (const extra of [{}, { pricing: 'REQUIRED' as const }]) {
        const { asked, run } = decide(storefrontRequest(extra));
        expect(yield* run).toBe('PRICING_CURRENCY_SUPPORT_UNAVAILABLE');
        expect(asked()).toBe(1);
      }
    }).pipe(Effect.provide(platform)),
  );

  it.effect('decides the currency from the Market and the policy alone, asking Pricing nothing', () =>
    Effect.gen(function* notNeeded() {
      const { asked, run } = decide(storefrontRequest({ pricing: 'NOT_NEEDED' }));
      const decided = yield* run.pipe(Effect.flatMap(decidedOutcome));
      expect(asked()).toBe(0);
      expect(decided.selection).toMatchObject({ currencyCode: 'CZK', source: 'POLICY_DEFAULT' });
      // Nothing is claimed about what Pricing supports.
      expect(decided.supportedCurrencies).toBeNull();
    }).pipe(Effect.provide(platform)),
  );

  it.effect('still honours an explicit currency choice the policy allows, and refuses one it does not', () =>
    Effect.gen(function* explicit() {
      const allowed = yield* decide(storefrontRequest({ currencyCode: 'EUR', pricing: 'NOT_NEEDED' })).run.pipe(
        Effect.flatMap(decidedOutcome),
      );
      expect(allowed.selection).toMatchObject({ currencyCode: 'EUR', source: 'EXPLICIT_CHOICE' });
      const refused = yield* decide(storefrontRequest({ currencyCode: 'USD', pricing: 'NOT_NEEDED' })).run.pipe(
        Effect.flatMap(decidedOutcome),
      );
      expect(refused.selection).toMatchObject({ reason: 'POLICY_UNSUPPORTED' });
    }).pipe(Effect.provide(platform)),
  );
});

const facts = (extra: Partial<PurchasingContextFacts> = {}): PurchasingContextFacts => ({
  audience: 'MARKET',
  channel: 'B2C',
  currencyCode: 'CZK',
  expiresAt: NOW + 300_000,
  issuedAt: NOW,
  marketId,
  nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
  principalId,
  ...extra,
});

describe('the sealed mark that Pricing support was not validated', () => {
  it.effect('is sealed, opens as stated and leaves a reference without it exactly as before', () =>
    Effect.gen(function* sealed() {
      const key = yield* purchasingContextKey;
      const plain = yield* sealPurchasingContextReference(key, binding, facts({ supportedCurrencies: 'CZK,EUR' }));
      const bare = yield* sealPurchasingContextReference(key, binding, facts());
      const marked = yield* sealPurchasingContextReference(key, binding, facts({ supportUnvalidated: '1' }));
      expect(yield* openPurchasingContextReference(key, binding, marked)).toEqual(
        Option.some(facts({ supportUnvalidated: '1' })),
      );
      expect(yield* openPurchasingContextReference(key, binding, plain)).toEqual(
        Option.some(facts({ supportedCurrencies: 'CZK,EUR' })),
      );
      // The body of an unmarked reference gains no field; the mark is a field of its own, authenticated.
      expect(marked.split('.')).toHaveLength(bare.split('.').length + 1);
      const tampered = marked.replace(/\.1\.(?<mac>[^.]+)$/u, '..$<mac>');
      expect(tampered).not.toBe(marked);
      expect(yield* openPurchasingContextReference(key, binding, tampered)).toEqual(Option.none());
    }).pipe(Effect.provide(platform)),
  );

  it('selects a customer’s display currency from the policy where Pricing support was not validated', () => {
    const source = { currencyCode: 'CZK', supportUnvalidated: '1' } as const;
    expect(reselectDisplayCurrency({ policy, source })).toMatchObject({ currencyCode: 'CZK' });
    // Without the mark an absent support is the empty one, as before: no usable currency.
    expect(reselectDisplayCurrency({ policy, source: { currencyCode: 'CZK' } })).not.toMatchObject({
      currencyCode: 'CZK',
    });
  });
});

describe('a customer’s display context issued on a storefront reference', () => {
  it('carries the mark on, so what is not validated at the storefront is not validated for the customer', () => {
    expect(inheritedSupportMark({ supportUnvalidated: '1' })).toStrictEqual({ supportUnvalidated: '1' });
    expect(inheritedSupportMark({ supportedCurrencies: 'CZK' })).toStrictEqual({});
    expect(inheritedSupportMark({})).toStrictEqual({});
  });
});
