import { CurrentMarketCatalogResponseSchema } from '@app/commerce-market-catalog/api/current-market-catalog';
import { describe, expect, it } from 'effect-rstest';
import {
  linkedSettings,
  marketConflict,
  verifyCurrencySave,
  decodeCurrencyRequest,
} from '../../api/market-currency/currency-save.ts';
import type { CurrencySaveIntent } from '../../api/market-currency/currency-save.ts';
import { currencyTarget } from '@app/commerce-market-catalog/currency-target';
import { MarketIdSchema, MarketSettingsSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { Effect, Exit, Schema } from 'effect';
import {
  ConfigurationSchema,
  conflict,
  configureIfChanged,
  CurrencyConflictError,
  saveWithCurrencyPolicy,
} from '../../api/market-currency/currency-save-flow.ts';
import type { CurrencySaveBinding } from '../../api/market-currency/currency-save-flow.ts';

const marketId = Schema.decodeUnknownSync(MarketIdSchema)('30ef3aa2-1879-42aa-9e22-70d59ed01f95');
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-01-01T00:00:00Z';
const intent: CurrencySaveIntent = {
  command: {
    _tag: 'ConfigureMarket',
    currency: 'EUR',
    exchangeRate: '0.0400',
    expectedRevision: 7,
    marketCode: 'SHOP',
    marketId,
    offerMode: 'WHOLE_CATALOGUE',
    roundingMinor: 10,
  },
  consent: 'extend-tenant-support-and-reconcile-seller',
  legalEntityId,
  marketId,
  tenantId,
};
const catalog = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
  associations: [],
  completenessEvidence: {
    observedAt,
    ownerRevision: 'current-market-catalog:r7',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: `markets:${tenantId}:${legalEntityId}` },
  },
  markets: [
    {
      channels: ['B2C'],
      definitionRevisionRef: {
        moduleId: 'commerce.market-catalog',
        resourceId: '44444444-4444-4444-8444-444444444444',
        resourceType: 'commerce.market-catalog.market-definition-revision',
        tenantId,
      },
      effectivePeriod: { startsAt: observedAt },
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'SHOP',
      marketRef: {
        moduleId: 'commerce.market-catalog',
        resourceId: marketId,
        resourceType: 'commerce.market-catalog.market',
        tenantId,
      },
      purpose: 'Currency save readback',
      revision: 7,
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: legalEntityId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
      supportedLocales: ['cs-CZ'],
    },
  ],
  observedAt,
});
const [market] = catalog.markets;
if (market === undefined) {
  throw new Error('Expected a market');
}
const row = Schema.decodeUnknownSync(MarketSettingsSchema)({
  ...intent.command,
  exceptionCounts: { notOffered: 0, offered: 0 },
  exchangeRate: '0.04',
  revision: 7,
  updatedAt: observedAt,
});
const verify = (markets: typeof catalog.markets, rows: readonly (typeof row)[], revision = 7) =>
  verifyCurrencySave(intent, revision, { ...catalog, markets }, rows);

describe('owner readback after ConfigureMarket', () => {
  it('accepts a normalized unchanged resave and the immediately committed next revision', () => {
    expect(verify([market], [row])?.settings).toBe(row);
    expect(verify([market], [{ ...row, revision: 8 }], 8)?.settings.revision).toBe(8);
  });
  it('refuses missing, ambiguous, stale or divergent owner records', () => {
    for (const rows of [
      [],
      [row, row],
      [{ ...row, revision: 8 }],
      [{ ...row, exchangeRate: '1' }],
      [{ ...row, roundingMinor: 1 }],
      [{ ...row, currency: 'PLN' as const }],
    ]) {
      expect(verify([market], rows)).toBeUndefined();
    }
    expect(verify([market], [{ ...row, revision: 9 }], 9)).toBeUndefined();
  });
  it('cannot cross tenant, seller, market or lifecycle boundaries', () => {
    for (const markets of [
      [],
      [market, market],
      [{ ...market, lifecycle: 'SUSPENDED' as const }],
      [{ ...market, marketRef: { ...market.marketRef, tenantId: 'another' } }],
      [{ ...market, sellingLegalEntityRef: { ...market.sellingLegalEntityRef, resourceId: 'another' } }],
      [{ ...market, sellingLegalEntityRef: { ...market.sellingLegalEntityRef, tenantId: 'another' } }],
    ]) {
      expect(verify(markets, [row])).toBeUndefined();
    }
  });
});

const binding: CurrencySaveBinding<string> = {
  configure: () => Effect.succeed({ _tag: 'Configured', revision: 7 } as const),
  preflight: () => Effect.succeed('authority'),
  read: () => {
    const evidence = verify([market], [row]);
    return evidence === undefined ? conflict('changed') : Effect.succeed(evidence);
  },
  reconcileAndVerify: () => Effect.succeed('verified'),
};

describe('explicit currency save', () => {
  it.effect('does not send a command when the preflight names an owner review, nor provision a proposal', () =>
    Effect.gen(function* checkReviewAndProposal() {
      const review = saveWithCurrencyPolicy(intent, {
        ...binding,
        configure: () => Effect.die('unexpected command'),
        preflight: () => conflict('purchase-policy'),
      });
      expect(yield* Effect.flip(review)).toEqual(new CurrencyConflictError({ reason: 'purchase-policy' }));
      const proposed = saveWithCurrencyPolicy(intent, {
        ...binding,
        configure: () => Effect.succeed({ _tag: 'Proposed' } as const),
        read: () => Effect.die('unexpected read'),
      });
      expect(yield* proposed).toEqual({ status: 'proposed' });
    }),
  );
  it.effect('does not mistake an acknowledgement for verification', () =>
    Effect.gen(function* requireVerification() {
      const missing = saveWithCurrencyPolicy(intent, {
        ...binding,
        read: () => conflict('changed'),
        reconcileAndVerify: () => Effect.die('unexpected provisioning'),
      });
      expect(yield* missing).toEqual({ revision: 7, status: 'incomplete' });
      expect(
        yield* saveWithCurrencyPolicy(intent, {
          ...binding,
          configure: () => Effect.succeed({ _tag: 'Reload' } as const),
        }),
      ).toEqual({
        status: 'reload',
      });
    }),
  );
  it.effect('retains the committed revision after a partial failure and can retry unchanged', () =>
    Effect.gen(function* retryAfterPartialFailure() {
      const failed = saveWithCurrencyPolicy(intent, {
        ...binding,
        reconcileAndVerify: () => Effect.fail('unavailable'),
      });
      expect(yield* failed).toEqual({ revision: 7, status: 'incomplete' });
      expect(yield* saveWithCurrencyPolicy(intent, binding)).toEqual({ revision: 7, status: 'verified' });
    }),
  );
});

describe('narrow currency request', () => {
  it.effect('only accepts an explicit price-list command, never actor, scope, grant or forwarding fields', () =>
    Effect.gen(function* rejectUnexpectedFields() {
      const request = { command: intent.command, consent: intent.consent };
      expect(yield* decodeCurrencyRequest(request)).toEqual(request);
      for (const invalid of [
        { command: intent.command },
        { ...request, tenantId: 'other' },
        { ...request, legalEntityId: 'other' },
        { ...request, authority: 'allowed' },
        { ...request, command: { ...intent.command, _tag: 'RemoveMarket' } },
        { ...request, command: { ...intent.command, principalId: 'other' } },
      ]) {
        expect(Exit.isFailure(yield* Effect.exit(decodeCurrencyRequest(invalid)))).toBe(true);
      }
    }),
  );
});

it.effect('skips the owner write on unchanged retry and refuses stale settings before dispatch', () =>
  Effect.gen(function* checkRetryDispatch() {
    const evidence = verify([market], [row]);
    if (evidence === undefined) {
      throw new Error('Expected evidence');
    }
    const write = Effect.die('unexpected duplicate write');
    expect(yield* configureIfChanged(intent, evidence.catalog, [evidence.settings], write)).toEqual(
      ConfigurationSchema.cases.Configured.make({ revision: 7 }),
    );
    expect(
      yield* Effect.flip(configureIfChanged(intent, evidence.catalog, [{ ...evidence.settings, revision: 8 }], write)),
    ).toEqual(new CurrencyConflictError({ reason: 'changed' }));
    expect(
      yield* configureIfChanged(
        intent,
        evidence.catalog,
        [{ ...evidence.settings, roundingMinor: 1 }],
        Effect.succeed({ _tag: 'Configured', revision: 8 } as const),
      ),
    ).toEqual(ConfigurationSchema.cases.Configured.make({ revision: 8 }));
  }),
);

describe('a currency conflict names the market state to put right', () => {
  const encoded = Schema.encodeSync(CurrentMarketCatalogResponseSchema)(catalog);
  const [definition] = encoded.markets;
  const linked = Schema.decodeUnknownSync(CurrentMarketCatalogResponseSchema)({
    ...encoded,
    associations: [
      {
        associationRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: '55555555-5555-4555-8555-555555555555',
          resourceType: 'commerce.market-catalog.storefront-association',
          tenantId,
        },
        channel: 'B2C',
        effectivePeriod: { startsAt: observedAt },
        marketDefinitionRevisionRef: definition?.definitionRevisionRef,
        marketRef: definition?.marketRef,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: 'Currency conflict fixture' },
        revision: 1,
        sellingLegalEntityRef: definition?.sellingLegalEntityRef,
        storefrontRef: { appId: currencyTarget.storefrontId, tenantId },
      },
    ],
  });
  const withMarket = (changes: Partial<typeof market>) => ({
    ...linked,
    markets: [{ ...market, ...changes }],
  });
  it('distinguishes first creation from unknown, stale, inactive, unlinked or duplicate settings', () => {
    expect(linkedSettings([], catalog, intent)).toEqual([]);
    expect(linkedSettings([row], linked, intent, marketId)).toEqual([row]);
    expect(linkedSettings([], linked, intent, marketId)).toEqual([]);
    for (const source of [
      catalog,
      { ...linked, markets: [] },
      withMarket({ lifecycle: 'SUSPENDED' }),
      { ...linked, markets: [...linked.markets, ...linked.markets] },
    ]) {
      expect(linkedSettings([], source, intent, marketId)).toBeNull();
    }
    expect(linkedSettings([row, row], linked, intent, marketId)).toBeNull();
    for (const source of [
      catalog,
      { ...linked, markets: [] },
      withMarket({ lifecycle: 'SUSPENDED' }),
      withMarket({ marketCode: 'OTHER' }),
    ]) {
      expect(linkedSettings([row], source, intent, marketId)).toBeNull();
    }
  });
  it('lets an active market the e-shop sells in B2C through', () => {
    expect(marketConflict(intent, linked)).toBeUndefined();
  });
  it('tells a suspended market (AKROS-PL on STABLE) from a stale page', () => {
    expect(marketConflict(intent, withMarket({ lifecycle: 'SUSPENDED' }))).toBe('market-inactive');
    expect(marketConflict(intent, withMarket({ marketCode: 'OTHER' }))).toBe('changed');
  });
  it('names a market the e-shop does not sell in B2C exactly once', () => {
    expect(marketConflict(intent, { ...linked, associations: [] })).toBe('market-unlinked');
    expect(marketConflict(intent, { ...linked, associations: [...linked.associations, ...linked.associations] })).toBe(
      'market-unlinked',
    );
    expect(marketConflict(intent, withMarket({ channels: ['B2B'] }))).toBe('market-unlinked');
  });
});
