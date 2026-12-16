import { expect, it } from 'effect-rstest';

import {
  componentPolicy,
  OwnerCapabilityMissingError,
  OwnerConfigurationError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
  publicResponseOf,
  resolutionOfOwnerFailure,
  responseFor,
} from '@app/storefront-foundation/resolution';
import type { StorefrontResolution } from '@app/storefront-foundation/resolution';
import { Effect, Logger } from 'effect';

import { singleLanguageProfile } from './support/host-fixtures.ts';
import {
  categoryTarget,
  contentTarget,
  detail,
  disclosed,
  open,
  productTarget,
  uuid,
  channelScope,
} from './support/routing-fixtures.ts';
import { aliasRow, canonicalRow, czechHost, slovakHost, world } from './support/url-world.ts';

const origins = [`https://${czechHost}`, `https://${slovakHost}`];
const hidden = Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);
const productPath = '/cs/produkt/aku-vrtacka';
const product = productTarget(10);
const productRow = canonicalRow({ path: productPath, target: product });
const shown = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;

/** What a visitor is told, to the byte: status, headers and body of the GET answer. */
const told = ({ publicOutcome }: StorefrontResolution) => publicResponseOf(publicOutcome, origins);

// B3-F18, S17: a hidden target is told exactly as a path nobody owns, whichever way it was reached
it.effect(
  'tells a hidden Product the same way at its address, at an old address, with a Variant link and on another host',
  () =>
    Effect.gen(function* matrix() {
      const alias = aliasRow({ path: '/cs/produkt/stary-nazev', target: product });
      const current = canonicalRow({ path: productPath, revision: 2, target: product });
      const w = world({
        addresses: [alias, current],
        gate: hidden,
        hidden: true,
      });
      const absent = told(yield* w.resolve({ rawPath: '/cs/produkt/nikdy-nebylo' }));
      const requests = [
        { rawPath: productPath },
        { rawPath: '/cs/produkt/stary-nazev' },
        { rawPath: productPath, rawQuery: `variant=${uuid(20)}` },
        { rawPath: productPath, rawQuery: 'variant=neni-identifikator' },
        { rawHost: slovakHost, rawPath: productPath },
      ];
      for (const request of requests) {
        const answered = yield* w.resolve(request);
        expect(told(answered)).toEqual(absent);
        expect(answered.publicOutcome.outcome).toBe('NOT_FOUND');
        expect(JSON.stringify(answered.publicOutcome)).not.toContain('location');
      }
      expect(absent.status).toBe(404);
    }),
);

// B3-F05: a refusal with no session is masked, with a session a 403 that names nothing
it.effect('tells a refused visitor with no session what it tells for an absent path', () =>
  Effect.gen(function* refusedWithoutSession() {
    const w = world({
      addresses: [productRow],
      gate: Effect.succeed({ outcome: 'FORBIDDEN' }),
    });
    const absent = told(yield* w.resolve({ rawPath: '/cs/produkt/nikdy-nebylo' }));
    expect(told(yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` }))).toEqual(absent);
  }),
);

// S14: nothing is remembered between two requests: a Product that becomes hidden is not served again
it.effect('asks the owners again on every request', () =>
  Effect.gen(function* fresh() {
    let visible = true;
    const w = world({
      addresses: [productRow],
      gate: Effect.suspend(() =>
        Effect.succeed(visible ? ({ outcome: 'DISCLOSED' } as const) : ({ outcome: 'NOT_DISCLOSED' } as const)),
      ),

      product: Effect.succeed(disclosed(detail(10, [20, 21]))),
    });
    expect((yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` })).publicOutcome.outcome).toBe(
      'OK',
    );
    visible = false;
    expect((yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` })).publicOutcome).toEqual({
      outcome: 'NOT_FOUND',
      reason: 'MASKED',
    });
    visible = true;
    expect((yield* w.resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` })).publicOutcome.outcome).toBe(
      'OK',
    );
    expect(w.calls.gate).toHaveLength(3);
  }),
);

// B3-F16, S6: a HEAD request is the same decision as a GET: same status and headers, no body
it.effect('answers a HEAD request with the status and headers of the GET and no body', () =>
  Effect.gen(function* head() {
    const w = world({ ...shown, addresses: [productRow] });
    const unknown = yield* w.resolve({ rawPath: '/cs/produkt/nikdy-nebylo' });
    const hiddenOne = yield* world({ addresses: [productRow], gate: hidden }).resolve({
      rawPath: productPath,
    });
    for (const answered of [unknown, hiddenOne]) {
      const get = responseFor(told(answered), 'GET');
      const headResponse = responseFor(told(answered), 'HEAD');
      expect(headResponse.status).toBe(get.status);
      expect(headResponse.headers).toEqual(get.headers);
      expect(headResponse.body).toBeNull();
    }
  }),
);

// B3-F07, S16: an owner that cannot answer is an outage whatever the target; its evidence stays with the operator
it.effect('keeps the owner evidence out of everything a visitor is told and out of the log', () =>
  Effect.gen(function* redacted() {
    const logged: string[] = [];
    const logger = Logger.make(({ message }) => {
      logged.push(JSON.stringify(message));
    });
    const w = world({
      addresses: [productRow],
      gate: Effect.fail(
        new OwnerUnavailableError({
          correlationId: 'corr-1',
          ownerCode: 'ASSORTMENT_DOWN',
          reason: `down ${productPath}`,
        }),
      ),
    });
    const answered = yield* w
      .resolve({ rawPath: productPath, rawQuery: `variant=${uuid(20)}` })
      .pipe(Effect.provide(Logger.layer([logger])));
    expect(answered.diagnostic).toEqual({
      correlationId: 'corr-1',
      ownerCode: 'ASSORTMENT_DOWN',
      reason: 'OWNER_UNAVAILABLE',
    });
    const response = JSON.stringify(told(answered));
    for (const secret of ['corr-1', 'ASSORTMENT_DOWN', productPath, uuid(10), czechHost]) {
      expect(response).not.toContain(secret);
      expect(logged.join(' ')).not.toContain(productPath);
      expect(logged.join(' ')).not.toContain(uuid(10));
    }
    expect(logged.length).toBeGreaterThan(0);
  }),
);

// B3-D3, IC-a: a Category has no public read yet: the capability is told as an outage, after the gate disclosed it
it.effect('blocks a disclosed Category on the missing public read and masks a hidden one', () =>
  Effect.gen(function* category() {
    const target = categoryTarget(11);
    const row = canonicalRow({ path: '/cs/kategorie/naradi', target });
    const blocked = world({
      addresses: [row],
      category: Effect.fail(
        new OwnerCapabilityMissingError({ capability: 'PRODUCT_CATEGORY_PUBLIC_READ', reason: 'no read' }),
      ),
      gate: open,
    });
    const answered = yield* blocked.resolve({ rawPath: '/cs/kategorie/naradi' });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'CAPABILITY_MISSING' });
    expect(answered.diagnostic?.reason).toBe('OWNER_CAPABILITY_MISSING');
    const masked = yield* world({
      addresses: [row],
      gate: hidden,
    }).resolve({
      rawPath: '/cs/kategorie/naradi',
    });
    expect(masked.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'MASKED' });
  }),
);

// B3-D3, A2-F16: a Content page of a Channel or Storefront scope is blocked and the Tenant text never stands in for it
it.effect('blocks a scoped Content page on the missing scoped read', () =>
  Effect.gen(function* scoped() {
    const target = contentTarget(30, { useKey: 'about-us' }, channelScope);
    const row = canonicalRow({ path: '/cs/clanky/o-nas', target });
    const w = world({
      addresses: [row],
      content: Effect.fail(new OwnerCapabilityMissingError({ capability: 'SCOPED_CONTENT', reason: 'not yet' })),
      gate: open,
    });
    const answered = yield* w.resolve({ rawPath: '/cs/clanky/o-nas' });
    expect(answered.publicOutcome).toEqual({ outcome: 'UNAVAILABLE', reason: 'CAPABILITY_MISSING' });
    expect(w.calls.content.every(({ scope }) => scope.kind !== 'TENANT')).toBe(true);
  }),
);

// B3-F03: a language the deployment does not take is absent, and a stated one that the path repeats is moved
it.effect('answers an unsupported language as absent', () =>
  Effect.gen(function* language() {
    const w = world({ ...shown, addresses: [productRow] });
    const answered = yield* w.resolve({ rawPath: '/de/produkt/aku-vrtacka' });
    expect(answered.publicOutcome).toEqual({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' });
    expect(answered.diagnostic?.reason).toBe('LANGUAGE_UNSUPPORTED');
    expect(w.calls.gate).toHaveLength(0);
  }),
);

it.effect('moves a redundant language prefix of a single-language application after the gate', () =>
  Effect.gen(function* prefix() {
    const deployment = singleLanguageProfile();
    const row = canonicalRow({ path: '/produkt/aku-vrtacka', target: product });
    const options = { addresses: [row], deployment };
    const visible = world({ ...options, ...shown });
    const moved = yield* visible.resolve({ rawPath: '/cs/produkt/aku-vrtacka' });
    expect(moved.publicOutcome).toEqual({
      location: `https://${czechHost}/produkt/aku-vrtacka`,
      outcome: 'PERMANENT_REDIRECT',
      status: 308,
    });
    expect(visible.calls.gate).toHaveLength(1);
    const secret = world({ ...options, gate: hidden });
    const absent = told(yield* secret.resolve({ rawPath: '/cs/produkt/nikdy-nebylo' }));
    expect(told(yield* secret.resolve({ rawPath: '/cs/produkt/aku-vrtacka' }))).toEqual(absent);
    expect(secret.calls.addresses).toHaveLength(2);
  }),
);

const down = (code: string) => Effect.fail(new OwnerUnavailableError({ ownerCode: code, reason: 'down' }));

// B3-F07, B3-F08: a mandatory component that fails fails the whole request, as an outage and never as absence
it.effect('answers the failure of every mandatory component the resolver reads as an outage and never as a page', () =>
  Effect.gen(function* mandatory() {
    const category = categoryTarget(11);
    const categoryRow = canonicalRow({ path: '/cs/kategorie/naradi', target: category });
    const contentRow = canonicalRow({ path: '/cs/clanky/o-nas', target: contentTarget(30) });
    const asked = [
      ['MARKET', world({ ...shown, addresses: [productRow], market: down('MARKET') }), productPath],
      ['DISCLOSURE', world({ addresses: [productRow], gate: down('GATE') }), productPath],
      ['PRODUCT_FACTS', world({ addresses: [productRow], gate: open, product: down('P') }), productPath],
      [
        'CONTENT_FACTS',
        world({
          addresses: [contentRow],
          content: down('C'),
          gate: open,
        }),
        '/cs/clanky/o-nas',
      ],
      [
        'CATEGORY_FACTS',
        world({
          addresses: [categoryRow],
          category: down('K'),
          gate: open,
        }),
        '/cs/kategorie/naradi',
      ],
      ['ADDRESS', world({ unavailable: true }), productPath],
    ] as const;
    for (const [component, served, rawPath] of asked) {
      expect(componentPolicy[component]).toBe('MANDATORY');
      const answered = yield* served.resolve({
        rawPath,
        rawQuery: rawPath === productPath ? `variant=${uuid(20)}` : '',
      });
      expect(answered.publicOutcome.outcome).toBe('UNAVAILABLE');
      expect(answered.publicOutcome).not.toHaveProperty('location');
    }
  }),
);

// B3-F07, B3-F08: the owner failures of a page read are told by the same tables as the resolution of the URL
it('answers an owner failure of a page read as the same outage, with a rate limit as its own 429', () => {
  const outcomes = [
    new OwnerUnavailableError({ reason: 'down' }),
    new OwnerIndeterminateError({ reason: 'cannot verify' }),
    new OwnerConfigurationError({ reason: 'bad' }),
    new OwnerResponseMismatchError({ reason: 'other product' }),
    new OwnerCapabilityMissingError({ capability: 'MEDIA_DELIVERY', reason: 'no' }),
  ].map((error) => resolutionOfOwnerFailure(error).publicOutcome.outcome);
  expect(new Set(outcomes)).toEqual(new Set(['UNAVAILABLE']));
  expect(
    resolutionOfOwnerFailure(new OwnerRateLimitedError({ reason: 'slow', retryAfterSeconds: 7 })).publicOutcome,
  ).toEqual({
    outcome: 'RATE_LIMITED',
    retryAfterSeconds: 7,
  });
});
