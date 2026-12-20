import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { choices } from '../../api/market-currency/choices.ts';

const seller = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
const allowed = (currencyCode: string) =>
  ({
    policyRevisionId: crypto.randomUUID(),
    scope: { kind: 'SELLER', sellingLegalEntityId: seller },
    value: { currencyCode, kind: 'ALLOWED_CURRENCY_CONSTRAINT' },
  }) as const;
const channel = (code: string) =>
  ({ ...allowed(code), scope: { channelId: 'B2C', kind: 'CHANNEL_SELLER', sellingLegalEntityId: seller } }) as const;
const preferred = (currencyCode: string) =>
  ({ ...allowed(currencyCode), value: { currencyCode, kind: 'DEFAULT_CURRENCY' } }) as const;

const marketId = crypto.randomUUID();
const settings = [{ currency: 'CZK', marketId }];
it.effect('retains the AKROS storefront-only seed without inheriting its default for a new market', () =>
  Effect.gen(function* verifyChoices() {
    const rows = [allowed('CZK'), preferred('CZK')].map((row) => ({
      ...row,
      scope: {
        ...channel('CZK').scope,
        commerceMarketId: marketId,
        kind: 'STOREFRONT_MARKET_CHANNEL_SELLER' as const,
        storefrontId: 'akros-storefront',
      },
    }));
    const before = { supportedCurrencies: ['CZK', 'EUR'] };
    expect(yield* choices({ marketId }, settings, rows, before)).toEqual({
      additions: [],
      currencies: ['CZK'],
      defaultCurrency: 'CZK',
      retained: [{ ...settings[0], eligible: true }],
    });
    expect(yield* choices({}, settings, rows, before)).toEqual({
      additions: [],
      currencies: ['CZK', 'EUR'],
      retained: [{ ...settings[0], eligible: true }],
    });
  }),
);
it.effect('keeps an empty first market distinct from a consent-required addition', () =>
  Effect.gen(function* verifyChoices() {
    expect(yield* choices({}, [], [], null)).toEqual({ additions: [], currencies: [], retained: [] });
    expect(yield* choices({ candidate: 'EUR' }, [], [], null)).toEqual({
      additions: ['EUR'],
      candidate: { code: 'EUR', status: 'consent-required' },
      currencies: ['EUR'],
      retained: [],
    });
    expect(yield* choices({ candidate: 'ZZZ' }, [], [], null)).toMatchObject({ candidate: { status: 'ineligible' } });
  }),
);
it.effect('rejects allowed EUR as a default when CZK wins', () =>
  Effect.gen(function* verifyChoices() {
    const rows = [allowed('CZK'), allowed('EUR'), preferred('CZK')];
    expect(yield* choices({ candidate: 'EUR' }, [], rows, { supportedCurrencies: ['EUR', 'CZK'] })).toEqual({
      additions: [],
      candidate: { code: 'EUR', status: 'ineligible' },
      currencies: ['CZK'],
      defaultCurrency: 'CZK',
      retained: [],
    });
  }),
);
it.effect('fails rather than presenting conflicting defaults as empty', () =>
  Effect.gen(function* verifyChoices() {
    expect(yield* Effect.flip(choices({}, [], [preferred('EUR'), preferred('CZK')], null))).toBe(
      'inconsistent-owner-state',
    );
  }),
);
