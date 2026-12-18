import { Effect, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  FeedLabelSchema,
  RecipientAccountKeySchema,
  RecipientSourceKeySchema,
  TargetCountrySchema,
} from '../../../src/domain/identifiers.ts';
import { ItemIdentitySchema, OfferQuantitySchema, itemIdentityKey } from '../../../src/domain/items.ts';
import {
  PUBLICATION_OUTPUT_INVENTORY,
  activationModeOf,
  isFeedOutput,
  isSupportedOutput,
} from '../../../src/domain/outputs.ts';
import {
  claimRegistration,
  offerKeyNamespace,
  registrationScopeKey,
  validateRegistration,
} from '../../../src/domain/registration.ts';
import type { RecipientRegistration } from '../../../src/domain/registration.ts';
import { feedContext, legalEntity } from './fixtures.ts';
import { expectTagged } from '../../support/tagged.ts';

const record = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

const decodeItem = Schema.decodeUnknownSync(ItemIdentitySchema);

interface OfferOverride {
  readonly packageOptionRevisionId?: string;
  readonly quantity?: { readonly amount: string; readonly unit: string };
  readonly variantId?: string;
}

const offer = (override: OfferOverride = {}) =>
  decodeItem({
    _tag: 'OfferItem',
    selection: {
      productId: record('a'),
      quantity: { amount: '1', unit: 'piece' },
      variantId: record('b'),
      ...override,
    },
  });

const decodeQuantity = (amount: string) => Schema.decodeUnknownResult(OfferQuantitySchema)({ amount, unit: 'piece' });

const route = (language: string) =>
  decodeItem({ _tag: 'RouteItem', language, route: { _tag: 'ProductRoute', productId: record('a') } });

const registration = (override: Partial<RecipientRegistration> = {}): RecipientRegistration => ({
  accountKey: RecipientAccountKeySchema.make('shop-account'),
  sourceKey: RecipientSourceKeySchema.make('main-feed'),
  targetCountry: TargetCountrySchema.make('CZ'),
  ...override,
});

const otherSource = registration({ sourceKey: RecipientSourceKeySchema.make('other') });

describe('Approved outputs (#1719)', () => {
  it('lists exactly the four confirmed outputs and counts formats, not targets', () => {
    expect(Object.keys(PUBLICATION_OUTPUT_INVENTORY).toSorted()).toEqual([
      'GOOGLE_MERCHANT',
      'HEUREKA',
      'SITEMAP',
      'ZBOZI',
    ]);
    expect(isSupportedOutput('SITEMAP')).toBe(true);
    expect(isSupportedOutput('SEZNAM_FEED')).toBe(false);
    expect(isSupportedOutput('ORDER_API')).toBe(false);
  });

  it('needs no explicit activation for a sitemap and always needs one for a feed', () => {
    expect(activationModeOf('SITEMAP')).toBe('STANDARD');
    expect(activationModeOf('GOOGLE_MERCHANT')).toBe('EXPLICIT_TENANT_ACTIVATION');
    expect(activationModeOf('HEUREKA')).toBe('EXPLICIT_TENANT_ACTIVATION');
    expect(activationModeOf('ZBOZI')).toBe('EXPLICIT_TENANT_ACTIVATION');
    expect(isFeedOutput('SITEMAP')).toBe(false);
    expect(isFeedOutput('HEUREKA')).toBe(true);
  });
});

describe('Publication Item identity (#1721, invariant 8)', () => {
  it('keeps one identity for one selection and a different one for another Variant, pack or quantity', () => {
    const base = itemIdentityKey(offer());
    expect(base).toBe(itemIdentityKey(offer()));
    expect(itemIdentityKey(offer({ variantId: record('c') }))).not.toBe(base);
    expect(itemIdentityKey(offer({ packageOptionRevisionId: record('d') }))).not.toBe(base);
    expect(itemIdentityKey(offer({ quantity: { amount: '10', unit: 'piece' } }))).not.toBe(base);
  });

  it('has one spelling of a quantity, so equal quantities never make two items', () => {
    const accepted = ['1', '10', '1.5', '0.5', '2.000001', '100000000000'];
    const refused = ['1.0', '1.00', '1.50', '0.50', '01', '0', '0.0', '1.0000001', '-1', '1e3', ' 1', ''];
    expect(accepted.filter((amount) => Result.isFailure(decodeQuantity(amount)))).toEqual([]);
    expect(refused.filter((amount) => Result.isSuccess(decodeQuantity(amount)))).toEqual([]);
  });

  it('keeps the same product in two languages as two route items', () => {
    expect(itemIdentityKey(route('cs'))).not.toBe(itemIdentityKey(route('de')));
    expect(itemIdentityKey(route('cs'))).toBe(itemIdentityKey(route('cs')));
  });
});

describe('Recipient registration (#1720, invariant 7)', () => {
  it.effect('needs a feed label for Google and refuses one for the comparison shops and any sitemap', () =>
    Effect.gen(function* checkRegistrations() {
      const withLabel = registration({ feedLabel: 'CZ' });
      yield* validateRegistration('GOOGLE_MERCHANT', withLabel);
      yield* validateRegistration('ZBOZI', registration());
      const failures = [
        yield* Effect.flip(validateRegistration('GOOGLE_MERCHANT', registration())),
        yield* Effect.flip(validateRegistration('HEUREKA', withLabel)),
        yield* Effect.flip(validateRegistration('SITEMAP', registration())),
      ];
      expect(failures.every(Predicate.isTagged('RecipientRegistrationInvalid'))).toBe(true);
    }),
  );

  it.effect('refuses a country no approved format serves, when the registration is made (#1720 AC1)', () =>
    Effect.gen(function* country() {
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
        const label = output === 'GOOGLE_MERCHANT' ? { feedLabel: 'CZ' } : {};
        const refused = yield* Effect.flip(
          validateRegistration(output, registration({ ...label, targetCountry: TargetCountrySchema.make('SK') })),
        );
        expectTagged(refused, 'RecipientRegistrationInvalid', {
          reason: `A ${output} feed serves the Czech Republic only: its prices are in CZK`,
        });
      }
    }),
  );

  it('refuses text XML cannot carry in an account key, a source key and a feed label when the registration is created', () => {
    const decoders = [
      ['accountKey', Schema.decodeUnknownResult(RecipientAccountKeySchema)],
      ['sourceKey', Schema.decodeUnknownResult(RecipientSourceKeySchema)],
      ['feedLabel', Schema.decodeUnknownResult(FeedLabelSchema)],
    ] as const;
    const unrepresentable = ['a\u0001b', 'a\u0000b', 'a\uFFFEb', 'lone \uD800 surrogate', 'lone \uDC00 low'];
    for (const [field, decode] of decoders) {
      for (const value of unrepresentable) {
        expect({ accepted: Result.isSuccess(decode(value)), field, value }).toEqual({ accepted: false, field, value });
      }
      // Ordinary text stays valid, also outside the basic plane and with the whitespace XML allows inside the text.
      for (const value of ['Obchod s.r.o.', 'Čaj & káva', 'shop \u{1F600}', 'a\tb']) {
        expect({ accepted: Result.isSuccess(decode(value)), field, value }).toEqual({ accepted: true, field, value });
      }
    }
  });

  it('names the replaced source by format, account and source, never by Storefront, Channel or Market', () => {
    expect(registrationScopeKey('HEUREKA', registration())).toBe(registrationScopeKey('HEUREKA', registration()));
    expect(registrationScopeKey('HEUREKA', registration())).not.toBe(registrationScopeKey('ZBOZI', registration()));
    expect(registrationScopeKey('HEUREKA', registration())).not.toBe(registrationScopeKey('HEUREKA', otherSource));
  });

  it('separates Google offers by account, language and feed label and the comparison shops by account only', () => {
    const google = registration({ feedLabel: 'CZ' });
    const czGoogle = feedContext({ language: 'cs', output: 'GOOGLE_MERCHANT' });
    const deGoogle = feedContext({ language: 'de', output: 'GOOGLE_MERCHANT' });
    expect(offerKeyNamespace(czGoogle, google)).not.toBe(offerKeyNamespace(deGoogle, google));
    const otherMarket = feedContext({
      commercial: { currency: 'CZK', marketId: 'other', sellingLegalEntityId: legalEntity },
      language: 'de',
    });
    expect(offerKeyNamespace(otherMarket, registration())).toBe(offerKeyNamespace(feedContext(), registration()));
  });

  it('refuses a second holder of one source and lets the holder itself claim again', () => {
    const scope = registrationScopeKey('HEUREKA', registration());
    const held = [{ scopeKey: scope, targetKey: 'target-a' }];
    const second = claimRegistration(scope, held, 'target-b');
    expect(Predicate.isTagged(second, 'AlreadyHeld')).toBe(true);
    expect(second).toMatchObject({ holder: 'target-a' });
    expect(Predicate.isTagged(claimRegistration(scope, held, 'target-a'), 'Claimable')).toBe(true);
    const otherScope = registrationScopeKey('HEUREKA', otherSource);
    expect(Predicate.isTagged(claimRegistration(otherScope, held, 'target-b'), 'Claimable')).toBe(true);
  });
});
