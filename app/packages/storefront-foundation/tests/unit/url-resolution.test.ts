import { expect, it } from 'effect-rstest';

import { LocalizedProductResponseSchema } from '@app/commerce-storefront-api-contracts/host-bindings';
import { STOREFRONT_PRODUCT_VARIANT_MAXIMUM } from '@app/commerce-storefront-api-contracts/products';
import { OwnerIndeterminateError, OwnerUnavailableError } from '@app/storefront-foundation/resolution';
import { Effect, Redacted, Schema } from 'effect';

import { singleLanguageProfile } from './support/host-fixtures.ts';

import { aliasRow, canonicalRow, czechHost, slovakHost, world, choices, resolvedMarket } from './support/url-world.ts';
import {
  content,
  contentTarget,
  detail,
  disclosed,
  open,
  productTarget,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';

const productPath = '/cs/produkt/aku-vrtacka';
const product = productTarget(10);
const productRow = canonicalRow({ path: productPath, target: product });
const shown = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const visibleProduct = () => world({ ...shown, addresses: [productRow] });

// B3-F01, S1: a disclosed Product at its own address is a page; the answer carries the canonical URL and revision
it.effect('answers a disclosed Product at its own address with a page', () =>
  Effect.gen(function* page() {
    const w = visibleProduct();
    const { diagnostic, publicOutcome } = yield* w.resolve({ rawPath: productPath });
    expect(diagnostic).toBeUndefined();
    expect(publicOutcome).toMatchObject({
      canonical: `https://${czechHost}${productPath}`,
      language: 'cs',
      outcome: 'OK',
      revision: 1,
      target: product,
    });
    expect(w.calls.addresses.map(({ method }) => method)).toEqual(['GET']);
  }),
);

// B3-F02, S4, AC2: an address nobody owns is a 404, not a page
it.effect('answers a path with no address with a plain not found', () =>
  Effect.gen(function* unknown() {
    const w = visibleProduct();
    const answered = yield* w.resolve({ rawPath: '/cs/produkt/nic' });
    expect(answered).toEqual({
      diagnostic: { reason: 'ADDRESS_UNKNOWN' },
      publicOutcome: { outcome: 'NOT_FOUND', reason: 'UNKNOWN' },
    });
    expect(w.calls.addresses).toHaveLength(1);
    expect(w.calls.gate).toHaveLength(0);
    expect(w.calls.product).toHaveLength(0);
  }),
);

// carried: a path needs no valid UTF-8, and one that has none is a not found and never a defect
it.effect('answers an invalid escape or invalid UTF-8 in a path with a not found', () =>
  Effect.gen(function* malformed() {
    const w = visibleProduct();
    for (const rawPath of ['/%FF', '/cs/produkt/%C3', '/cs/%2e%2e/x', '//', '/cs/produkt/a%00b']) {
      const answered = yield* w.resolve({ rawPath });
      expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' });
      expect(answered.diagnostic?.reason).toBe('MALFORMED_URL');
    }
    expect(w.calls.gate).toHaveLength(0);
  }),
);

// B3-F04, F18, S8: a hidden Product is answered exactly as an address no Product owns
it.effect('answers a hidden Product as masked and never as anything that tells it from an absent one', () =>
  Effect.gen(function* hidden() {
    const w = world({
      addresses: [productRow],
      gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }),
    });
    const answered = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
    expect(answered.diagnostic).toEqual({ reason: 'NOT_DISCLOSED' });
    expect(w.calls.product).toHaveLength(0);
  }),
);

// B3-F05, S9: 403 only where the owner admitted the target's existence and a session is there to be told no
it.effect('answers a refused visitor with a session 403 and one without a session as masked', () =>
  Effect.gen(function* forbidden() {
    const refusal = { correlationId: 'corr-1', outcome: 'FORBIDDEN', ownerCode: 'PRODUCT_FORBIDDEN' } as const;
    const w = world({ addresses: [productRow], gate: Effect.succeed(refusal) });
    const signedIn = yield* w.resolve({ customerSession: Redacted.make('session'), rawPath: productPath });
    expect(signedIn.publicOutcome).toEqual({ outcome: 'FORBIDDEN' });
    expect(signedIn.diagnostic).toEqual({
      correlationId: 'corr-1',
      ownerCode: 'PRODUCT_FORBIDDEN',
      reason: 'FORBIDDEN',
    });
    const anonymous = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    expect(anonymous.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
    expect(anonymous.diagnostic?.reason).toBe('FORBIDDEN');
  }),
);

// B3-F14, S10: an old address of a hidden Product leads nowhere and names no Location
it.effect('answers the old address of a hidden Product without any destination', () =>
  Effect.gen(function* hiddenAlias() {
    const alias = aliasRow({ path: '/cs/produkt/stary-nazev', target: product });
    const current = canonicalRow({ path: productPath, revision: 2, target: product });
    const w = world({
      addresses: [alias, current],
      gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }),
    });
    const answered = yield* w.resolve({ rawPath: '/cs/produkt/stary-nazev' });
    expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
  }),
);

// T10, B2: an alias of a disclosed Product is sent to the canonical once, after the gate answered
it.effect('sends the old address of a disclosed Product to its canonical address', () =>
  Effect.gen(function* alias() {
    const old = aliasRow({ path: '/cs/produkt/stary-nazev', target: product });
    const current = canonicalRow({ path: productPath, revision: 2, target: product });
    const w = world({
      ...shown,
      addresses: [old, current],
    });
    const answered = yield* w.resolve({ rawPath: '/cs/produkt/stary-nazev' });
    expect(answered.publicOutcome).toEqual({
      location: `https://${czechHost}${productPath}`,
      outcome: 'PERMANENT_REDIRECT',
      status: 308,
    });
    expect(w.calls.gate).toHaveLength(1);
  }),
);

// B3-F07, S12: a mandatory Content owner that is down is a 503, never a 410 and never an older revision
it.effect('answers a Content page whose owner is unavailable with a 503 that keeps the owner evidence', () =>
  Effect.gen(function* outage() {
    const target = contentTarget(30);
    const row = canonicalRow({ path: '/cs/clanky/o-nas', target });
    const w = world({
      addresses: [row],
      content: Effect.fail(
        new OwnerUnavailableError({ correlationId: 'corr-9', ownerCode: 'CONTENT_UNAVAILABLE', reason: 'down' }),
      ),
      gate: open,
    });
    const answered = yield* w.resolve({ rawPath: '/cs/clanky/o-nas' });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE' });
    expect(answered.diagnostic).toEqual({
      correlationId: 'corr-9',
      ownerCode: 'CONTENT_UNAVAILABLE',
      reason: 'OWNER_UNAVAILABLE',
    });
  }),
);

// B3-F08, S13: INDETERMINATE stays its own reason and does not publish the Product
it.effect('keeps an indeterminate owner apart from an unavailable one and from a missing one', () =>
  Effect.gen(function* indeterminate() {
    const w = world({
      addresses: [productRow],
      gate: Effect.fail(
        new OwnerIndeterminateError({ ownerCode: 'ASSORTMENT_VERIFICATION_UNAVAILABLE', reason: 'cannot verify' }),
      ),
    });
    const answered = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' });
    expect(answered.diagnostic).toEqual({
      ownerCode: 'ASSORTMENT_VERIFICATION_UNAVAILABLE',
      reason: 'OWNER_INDETERMINATE',
    });
  }),
);

// B3-F05/F18: a Content page withdrawn or not selected is a 404 for the page; the reasons stay apart
it.effect('answers a Content page without a usable publication with a 404 and keeps why', () =>
  Effect.gen(function* withdrawn() {
    const target = contentTarget(30);
    const row = canonicalRow({ path: '/cs/clanky/o-nas', target });
    const cases = [
      ['SELECTED_WITHDRAWN', 'UNPUBLISHED'],
      ['SELECTED_NOT_PUBLISHED', 'UNPUBLISHED'],
      ['NO_SELECTION', 'UNPUBLISHED'],
      ['LANGUAGE_MISSING', 'LANGUAGE_MISSING'],
    ] as const;
    for (const [owner, shown404] of cases) {
      const w = world({
        addresses: [row],
        content: Effect.succeed({ correlationId: 'c1', outcome: owner, ownerCode: 'CONTENT_NOT_FOUND' }),
        gate: open,
      });
      const answered = yield* w.resolve({ rawPath: '/cs/clanky/o-nas' });
      expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: shown404 });
      expect(answered.diagnostic).toEqual({ correlationId: 'c1', ownerCode: 'CONTENT_NOT_FOUND', reason: owner });
    }
  }),
);

// S9, AC8: the old address of a withdrawn article gives no destination and nothing of an older text
it.effect('answers the old address of a withdrawn Content page with a 404 and no destination', () =>
  Effect.gen(function* withdrawnAlias() {
    const target = contentTarget(30);
    const old = aliasRow({ path: '/cs/clanky/stary-nazev', target });
    const current = canonicalRow({ path: '/cs/clanky/o-nas', revision: 2, target });
    const w = world({
      addresses: [old, current],
      content: Effect.succeed({ correlationId: 'c1', outcome: 'SELECTED_WITHDRAWN', ownerCode: 'CONTENT_NOT_FOUND' }),
      gate: open,
    });
    const answered = yield* w.resolve({ rawPath: '/cs/clanky/stary-nazev' });
    expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'UNPUBLISHED' });
  }),
);

// S7: a newer draft does not change the page of the published Current
it.effect('serves the published Content even when a newer draft exists', () =>
  Effect.gen(function* draft() {
    const target = contentTarget(30);
    const row = canonicalRow({ path: '/cs/clanky/o-nas', target });
    const w = world({
      addresses: [row],
      content: Effect.succeed(disclosed(content(30))),
      gate: open,
    });
    const answered = yield* w.resolve({ rawPath: '/cs/clanky/o-nas' });
    expect(answered.publicOutcome).toMatchObject({ outcome: 'OK', target });
  }),
);

// B3-D4, T8: an exact Variant the Product does not list is a 404 that names the Product's canonical, not another Variant
it.effect('answers an exact Variant link the Product does not list with a 404 and never as a page', () =>
  Effect.gen(function* variant() {
    const w = visibleProduct();
    const listed = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    expect(listed.publicOutcome).toMatchObject({
      outcome: 'OK',
      selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(20) },
    });
    for (const rawQuery of [
      `variant=${uuid(99)}`,
      `variant=${uuid(20)}&variant=${uuid(21)}`,
      'variant=',
      'variant=nope',
    ]) {
      const invalid = yield* w.resolve({ rawPath: productPath, rawQuery });
      expect(invalid.publicOutcome).toEqual({
        canonicalProduct: `https://${czechHost}${productPath}`,
        outcome: 'NOT_FOUND',
        reason: 'VARIANT_INVALID',
      });
      expect(invalid.diagnostic?.reason).toBe('INVALID_SELECTION');
    }
  }),
);

/** The authenticated localized answer the server prepares before resolving the URL. */
const preparedProduct = (fields: Partial<Extract<typeof LocalizedProductResponseSchema.Encoded, { _tag: 'FOUND' }>>) =>
  world({
    response: Schema.decodeUnknownSync(LocalizedProductResponseSchema)({
      _tag: 'FOUND',
      alternates: { entries: [], revision: 1, status: 'COMPLETE' },
      canonicalUrl: `https://${czechHost}${productPath}`,
      context: { channel: 'B2C', choices: [], ...resolvedMarket },
      disposition: 'CANONICAL',
      host: czechHost,
      hostRevision: 1,
      indexable: true,
      language: 'cs',
      path: productPath,
      product: detail(10, [20, 21]),
      revision: 1,
      ...fields,
    }),
  });

it.effect.each(['PERMANENT', 'TEMPORARY'] as const)(
  'never redirects a %s alias on contradictory Variant evidence',
  (disposition) =>
    Effect.gen(function* contradictory() {
      const capped = Array.from({ length: STOREFRONT_PRODUCT_VARIANT_MAXIMUM }, (_, index) => 1000 + index);
      for (const fields of [
        {},
        { variantId: uuid(21) },
        { product: detail(10, [21]), variantId: uuid(20) },
        { product: detail(10, capped), variantId: uuid(20) },
      ]) {
        const w = preparedProduct({ disposition, ...fields });
        const answered = yield* w.resolve({ rawPath: '/cs/produkt/old', rawQuery: `variant=${uuid(20)}` });
        expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' });
        expect(answered.diagnostic?.reason).toBe('OWNER_RESPONSE_MISMATCH');
        expect(w.calls.addresses).toHaveLength(0);
        expect(w.calls.product).toHaveLength(0);
      }
    }),
);

it.effect.each(['APPLIED', 'NOT_APPLIED'] as const)(
  'keeps a %s navigation hint separate from an exact choice',
  (navigationHint) =>
    Effect.gen(function* hinted() {
      const w = preparedProduct({ navigationHint });
      const { publicOutcome } = yield* w.resolve({ rawPath: productPath });
      expect(publicOutcome).toMatchObject({ navigationHint, outcome: 'OK' });
      expect(publicOutcome).not.toHaveProperty('selection');
      const invalid = yield* w.resolve({ rawPath: productPath, rawQuery: 'variant=' });
      expect(invalid.publicOutcome).toEqual({
        canonicalProduct: `https://${czechHost}${productPath}`,
        outcome: 'NOT_FOUND',
        reason: 'VARIANT_INVALID',
      });
    }),
);

// carried (a2): the Product detail lists at most 200 Variants, so an exact Variant beyond them cannot be told invalid
it.effect('does not call an exact Variant invalid when the Product lists as many as D24 can', () =>
  Effect.gen(function* capped() {
    const listed = Array.from({ length: 200 }, (_, index) => 1000 + index);
    const w = world({
      addresses: [productRow],
      gate: open,

      product: Effect.succeed(disclosed(detail(10, listed))),
    });
    const answered = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(99)}` });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'CAPABILITY_MISSING' });
    expect(answered.diagnostic?.reason).toBe('OWNER_CAPABILITY_MISSING');
  }),
);

// A hidden Product's Variant link says nothing about the Product
it.effect('answers a Variant link of a hidden Product as masked whatever the Variant is', () =>
  Effect.gen(function* maskedVariant() {
    const w = world({
      addresses: [productRow],
      gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }),
    });
    const a = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    const b = yield* w.resolve({ rawPath: productPath, rawQuery: 'variant=bogus' });
    expect(a.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
    expect(b.publicOutcome).toEqual(a.publicOutcome);
  }),
);

// IC-01, T7: a visitor who has to choose a Market is not told a Product, a redirect or its absence
it.effect('asks for a Market selection with the choices and does not read the Product', () =>
  Effect.gen(function* selection() {
    const w = world({
      ...shown,
      addresses: [productRow],

      market: Effect.succeed({
        facts: { choices, status: 'SELECTION_REQUIRED' },
        outcome: 'DISCLOSED',
      }),
    });
    const answered = yield* w.resolve({ rawPath: productPath });
    expect(answered.publicOutcome).toEqual({ choices, outcome: 'SELECTION_REQUIRED' });
    expect(answered.diagnostic?.reason).toBe('SELECTION_REQUIRED');
    expect(w.calls.gate).toHaveLength(0);
  }),
);

// B3-F18, T15: an alternate host never names the canonical of a hidden Product
it.effect('sends an alternate host to the canonical only after the Product is disclosed', () =>
  Effect.gen(function* alternate() {
    const visible = visibleProduct();
    const sent = yield* visible.resolve({ rawHost: slovakHost, rawPath: productPath });
    expect(sent.publicOutcome).toEqual({
      location: `https://${czechHost}${productPath}`,
      outcome: 'PERMANENT_REDIRECT',
      status: 308,
    });
    const hiddenWorld = world({
      addresses: [productRow],
      gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }),
    });
    const hidden = yield* hiddenWorld.resolve({ rawHost: slovakHost, rawPath: productPath });
    expect(hidden.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
  }),
);

// T10: a spelling that is not the address's own is sent to it, and an unknown one stays unknown
it.effect('sends a non-canonical spelling of a known address to the canonical one', () =>
  Effect.gen(function* spelling() {
    const w = visibleProduct();
    for (const rawPath of [`${productPath}/`, '/cs/PRODUKT/aku-vrtacka']) {
      const answered = yield* w.resolve({ rawPath });
      expect(answered.publicOutcome).toMatchObject({
        location: `https://${czechHost}${productPath}`,
        outcome: 'PERMANENT_REDIRECT',
      });
    }
    const unknown = yield* w.resolve({ rawPath: '/cs/PRODUKT/nic/' });
    expect(unknown.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' });
  }),
);

// carried: an owner adapter that dies is undecided, not a 500 and not a not found; its reason is its own (review M4)
it.effect('answers a defect of an owner as undecided with its own reason', () =>
  Effect.gen(function* defect() {
    const w = world({ addresses: [productRow], gate: Effect.die('boom') });
    const answered = yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' });
    expect(answered.diagnostic?.reason).toBe('INTERNAL_DEFECT');
  }),
);

// review L4: an alias asked for with the redundant language prefix is moved like the alias itself, after the gate
it.effect('moves an old address spelled with the redundant language prefix, only after the gate disclosed it', () =>
  Effect.gen(function* prefixed() {
    const deployment = singleLanguageProfile();
    const old = aliasRow({ path: '/produkt/stary-nazev', target: product });
    const current = canonicalRow({ path: '/produkt/aku-vrtacka', revision: 2, target: product });
    const options = {
      addresses: [old, current],
      deployment,
    };
    const visible = world({ ...options, ...shown });
    const moved = yield* visible.resolve({ rawPath: '/cs/produkt/stary-nazev' });
    expect(moved.publicOutcome).toEqual({
      location: `https://${czechHost}/produkt/aku-vrtacka`,
      outcome: 'PERMANENT_REDIRECT',
      status: 308,
    });
    expect(visible.calls.gate).toHaveLength(1);
    const secret = world({ ...options, gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    const hiddenAnswer = yield* secret.resolve({ rawPath: '/cs/produkt/stary-nazev' });
    const absent = yield* secret.resolve({ rawPath: '/cs/produkt/nikdy-nebylo' });
    // masked and unknown are two reasons of one public answer: the table gives both the same status and bytes
    expect([hiddenAnswer.publicOutcome.outcome, absent.publicOutcome.outcome]).toEqual(['NOT_FOUND', 'NOT_FOUND']);
    expect(hiddenAnswer.publicOutcome).not.toHaveProperty('location');
  }),
);

// review L6, B1-F09: a move keeps the Variant link and drops the measurement parameters: the preferred URL has none
it.effect('drops the measurement parameters of a moved request and keeps the exact Variant', () =>
  Effect.gen(function* measured() {
    const old = aliasRow({ path: '/cs/produkt/stary-nazev', target: product });
    const current = canonicalRow({ path: productPath, revision: 2, target: product });
    const w = world({
      ...shown,
      addresses: [old, current],
    });
    const moved = yield* w.resolve({
      rawPath: '/cs/produkt/stary-nazev',
      rawQuery: `utm_source=news&gclid=abc&variant=${uuid(20)}`,
    });
    expect(moved.publicOutcome).toEqual({
      location: `https://${czechHost}${productPath}?variant=${uuid(20)}`,
      outcome: 'PERMANENT_REDIRECT',
      status: 308,
    });
  }),
);
