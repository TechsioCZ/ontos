import { describe, expect, it } from 'effect-rstest';
import { verifyCurrencySave, decodeCurrencyRequest } from '../../api/market-currency/currency-save.ts';
import type { CurrencySaveIntent } from '../../api/market-currency/currency-save.ts';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import { Effect, Exit, Schema } from 'effect';
import { configureIfChanged, saveWithCurrencyPolicy } from '../../api/market-currency/currency-save-flow.ts';
import type { CurrencySaveBinding } from '../../api/market-currency/currency-save-flow.ts';

const marketId = Schema.decodeUnknownSync(MarketIdSchema)('30ef3aa2-1879-42aa-9e22-70d59ed01f95');
const intent: CurrencySaveIntent = {
  command: {
    _tag: 'ConfigureMarket',
    marketId,
    marketCode: 'SHOP',
    expectedRevision: 7,
    currency: 'EUR',
    exchangeRate: '0.0400',
    roundingMinor: 10,
    offerMode: 'WHOLE_CATALOGUE',
  },
  consent: 'extend-tenant-support-and-reconcile-seller',
  legalEntityId: 'seller',
  marketId,
  tenantId: 'tenant',
};
const market = {
  lifecycle: 'ACTIVE',
  marketCode: 'SHOP',
  marketRef: { resourceId: marketId, tenantId: 'tenant' },
  sellingLegalEntityRef: { resourceId: 'seller', tenantId: 'tenant' },
};
const row = { ...intent.command, exchangeRate: '0.04', revision: 7 };
const verify = (markets: readonly (typeof market)[], rows: readonly (typeof row)[], revision = 7) =>
  verifyCurrencySave(
    intent,
    revision,
    { markets } as unknown as Parameters<typeof verifyCurrencySave>[2],
    rows as unknown as Parameters<typeof verifyCurrencySave>[3],
  );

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
      [{ ...market, lifecycle: 'SUSPENDED' }],
      [{ ...market, marketRef: { ...market.marketRef, tenantId: 'another' } }],
      [{ ...market, sellingLegalEntityRef: { ...market.sellingLegalEntityRef, resourceId: 'another' } }],
      [{ ...market, sellingLegalEntityRef: { ...market.sellingLegalEntityRef, tenantId: 'another' } }],
    ]) {
      expect(verify(markets, [row])).toBeUndefined();
    }
  });
});

const binding: CurrencySaveBinding<string> = {
  preflight: () => Effect.succeed('authority'),
  configure: () => Effect.succeed(7),
  read: () => Effect.succeed(verify([market], [row])),
  reconcileAndVerify: () => Effect.succeed('verified'),
};

describe('explicit currency save', () => {
  it('does not send a command without authority or provision a proposal', () => {
    const forbidden = saveWithCurrencyPolicy(intent, {
      ...binding,
      preflight: () => Effect.fail('forbidden'),
      configure: () => Effect.die('unexpected command'),
    });
    expect(Effect.runSync(Effect.flip(forbidden))).toBe('forbidden');
    const proposed = saveWithCurrencyPolicy(intent, {
      ...binding,
      configure: () => Effect.succeed('proposed'),
      read: () => Effect.die('unexpected read'),
    });
    expect(Effect.runSync(proposed)).toEqual({ status: 'proposed' });
  });
  it('does not mistake an acknowledgement for verification', () => {
    const missing = saveWithCurrencyPolicy(intent, {
      ...binding,
      read: () => Effect.succeed(undefined),
      reconcileAndVerify: () => Effect.die('unexpected provisioning'),
    });
    expect(Effect.runSync(missing)).toEqual({ revision: 7, status: 'incomplete' });
    expect(
      Effect.runSync(saveWithCurrencyPolicy(intent, { ...binding, configure: () => Effect.succeed(undefined) })),
    ).toEqual({ status: 'reload' });
  });
  it('retains the committed revision after a partial failure and can retry unchanged', () => {
    const failed = saveWithCurrencyPolicy(intent, { ...binding, reconcileAndVerify: () => Effect.fail('unavailable') });
    expect(Effect.runSync(failed)).toEqual({ revision: 7, status: 'incomplete' });
    expect(Effect.runSync(saveWithCurrencyPolicy(intent, binding))).toEqual({ revision: 7, status: 'verified' });
  });
});

describe('narrow currency request', () => {
  it('only accepts an explicit price-list command, never actor, scope, grant or forwarding fields', () => {
    const request = { command: intent.command, consent: intent.consent };
    expect(Effect.runSync(decodeCurrencyRequest(request))).toEqual(request);
    for (const invalid of [
      { command: intent.command },
      { ...request, tenantId: 'other' },
      { ...request, legalEntityId: 'other' },
      { ...request, authority: 'allowed' },
      { ...request, command: { ...intent.command, _tag: 'RemoveMarket' } },
      { ...request, command: { ...intent.command, principalId: 'other' } },
    ]) {
      expect(Exit.isFailure(Effect.runSyncExit(decodeCurrencyRequest(invalid)))).toBe(true);
    }
  });
});

it('skips the owner write on unchanged retry and refuses stale settings before dispatch', () => {
  const evidence = verify([market], [row]);
  if (evidence === undefined) throw new Error('Expected evidence');
  const write = Effect.die('unexpected duplicate write');
  expect(Effect.runSync(configureIfChanged(intent, evidence.catalog, [evidence.settings], write))).toBe(7);
  expect(
    Effect.runSync(
      Effect.flip(configureIfChanged(intent, evidence.catalog, [{ ...evidence.settings, revision: 8 }], write)),
    ),
  ).toBe('conflict');
  expect(
    Effect.runSync(
      configureIfChanged(intent, evidence.catalog, [{ ...evidence.settings, roundingMinor: 1 }], Effect.succeed(8)),
    ),
  ).toBe(8);
});
