import { releaseGate } from '@app/storefront-foundation/bff';
import type { GateDecision } from '@app/storefront-foundation/bff';
import {
  OwnerCapabilityMissingError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  channelScope,
  contentTarget,
  detail,
  disclosed,
  open,
  productTarget,
  uuid,
} from './support/routing-fixtures.ts';
import type { World } from './support/url-world.ts';
import { aliasRow, canonicalRow, choices, czechHost, profile, world } from './support/url-world.ts';

const product = productTarget(10);
const productPath = '/cs/produkt/aku-vrtacka';
const productRow = canonicalRow({ path: productPath, target: product });
const shown = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const hidden = Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);

/** What a visitor's browser receives for one request, as far as a test can tell without a page being rendered. */
interface Received {
  readonly body: string | null;
  readonly headers: readonly (readonly [string, string])[];
  readonly kind: GateDecision<string>['kind'];
  readonly status: number | null;
}

const receive = (served: World, method: 'GET' | 'HEAD', rawPath: string, rawQuery = '') =>
  Effect.gen(function* received() {
    const headers = new Headers({ host: czechHost });
    const decision = yield* releaseGate({
      profile,
      reads: () => Effect.succeed('VIEW'),
      request: { headers, method, rawPath, rawQuery },
    }).pipe(Effect.provide(served.layer));
    if (decision.kind !== 'ANSWER') {
      return { body: null, headers: [], kind: decision.kind, status: null } satisfies Received;
    }
    const { response } = decision;
    return {
      body: yield* Effect.promise(() => response.text()),
      headers: [...response.headers].toSorted(([a], [b]) => a.localeCompare(b)),
      kind: decision.kind,
      status: response.status,
    } satisfies Received;
  });

/** Both methods of one request: the same decision, and a HEAD that carries no body. */
const bothMethods = (served: World, rawPath: string, rawQuery = '') =>
  Effect.gen(function* pair() {
    const get = yield* receive(served, 'GET', rawPath, rawQuery);
    const head = yield* receive(served, 'HEAD', rawPath, rawQuery);
    expect(head.kind).toBe(get.kind);
    expect(head.status).toBe(get.status);
    expect(head.headers).toEqual(get.headers);
    if (head.kind === 'ANSWER') {
      expect(head.body).toBe('');
    }
    return get;
  });

const absentPath = '/cs/produkt/nikdy-nebylo';

// S1: the page is released only for a disclosed Product at its own address
it.effect('releases a page only for a disclosed Product, for GET and for HEAD', () =>
  Effect.gen(function* released() {
    const served = world({ ...shown, addresses: [productRow] });
    const get = yield* receive(served, 'GET', productPath);
    expect(get.kind).toBe('RENDER');
    expect((yield* receive(served, 'HEAD', productPath)).kind).toBe('RENDER');
  }),
);

// S4, S8, S9, S17: absence, hiddenness and a refusal with no session are one answer to the byte, whatever the method
it.effect('answers an absent path, a hidden Product and a refused guest with the same bytes', () =>
  Effect.gen(function* alike() {
    const absent = yield* bothMethods(world({ ...shown, addresses: [productRow] }), absentPath);
    expect(absent).toMatchObject({ body: 'Not found', kind: 'ANSWER', status: 404 });
    const hiddenOne = world({ addresses: [productRow], gate: hidden, hidden: true });
    const refused = world({
      addresses: [productRow],
      gate: Effect.succeed({ outcome: 'FORBIDDEN' }),
    });
    const withVariant = `variant=${uuid(20)}`;
    for (const [served, rawQuery] of [
      [hiddenOne, ''],
      [hiddenOne, withVariant],
      [refused, withVariant],
    ] as const) {
      expect(yield* bothMethods(served, productPath, rawQuery)).toEqual(absent);
    }
  }),
);

// S10: an old address of a hidden Product names no Location; of a disclosed one it moves permanently
it.effect('moves an old address with a Location only once the Product is disclosed', () =>
  Effect.gen(function* moved() {
    const alias = aliasRow({ path: '/cs/produkt/stary-nazev', target: product });
    const current = canonicalRow({ path: productPath, revision: 2, target: product });
    const options = {
      addresses: [alias, current],
    };
    const shownAlias = yield* bothMethods(world({ ...options, ...shown }), '/cs/produkt/stary-nazev');
    expect(shownAlias.status).toBe(308);
    expect(shownAlias.headers).toContainEqual(['location', `https://${czechHost}${productPath}`]);
    const secret = yield* bothMethods(world({ ...options, gate: hidden }), '/cs/produkt/stary-nazev');
    expect(secret).toMatchObject({ body: 'Not found', status: 404 });
    expect(secret.headers.map(([name]) => name)).not.toContain('location');
  }),
);

it.effect('answers only an explicit Registry retirement with 410', () =>
  Effect.gen(function* retired() {
    const served = world({ gone: '/cs/produkt/stazeno' });
    expect(yield* bothMethods(served, '/cs/produkt/stazeno')).toMatchObject({ body: 'Gone', status: 410 });
    expect(yield* bothMethods(served, '/cs/produkt/neprozradit')).toMatchObject({ body: 'Not found', status: 404 });
  }),
);

// S12, S13, S16: an owner that cannot answer is a 503 with no body of the owner's; a rate limit is a 429 with its wait
it.effect('answers an outage as 503, an owner that cannot verify as 503 and a rate limit as 429', () =>
  Effect.gen(function* outages() {
    const down = world({
      addresses: [productRow],
      gate: Effect.fail(new OwnerUnavailableError({ ownerCode: 'ASSORTMENT_DOWN', reason: `down ${productPath}` })),
    });
    const downAnswer = yield* bothMethods(down, productPath, `variant=${uuid(20)}`);
    expect(downAnswer).toMatchObject({ body: 'Service unavailable', status: 503 });
    const body = JSON.stringify(downAnswer);
    for (const secret of ['ASSORTMENT_DOWN', productPath]) {
      expect(body).not.toContain(secret);
    }
    const cannotVerify = world({
      addresses: [productRow],
      gate: Effect.fail(new OwnerIndeterminateError({ reason: 'cannot verify' })),
    });
    expect(yield* bothMethods(cannotVerify, productPath, `variant=${uuid(20)}`)).toMatchObject({ status: 503 });
    const limited = world({
      addresses: [productRow],
      gate: Effect.fail(new OwnerRateLimitedError({ reason: 'slow', retryAfterSeconds: 9 })),
    });
    const limitedAnswer = yield* bothMethods(limited, productPath, `variant=${uuid(20)}`);
    expect(limitedAnswer.status).toBe(429);
    expect(limitedAnswer.headers).toContainEqual(['retry-after', '9']);
  }),
);

// B3-D3: a Category or scoped Content that no owner can read yet is an outage, never a page and never absence
it.effect('answers a target no owner can read yet with 503', () =>
  Effect.gen(function* blocked() {
    const target = contentTarget(30, { useKey: 'about-us' }, channelScope);
    const row = canonicalRow({ path: '/cs/clanky/o-nas', target });
    const served = world({
      addresses: [row],
      content: Effect.fail(new OwnerCapabilityMissingError({ capability: 'SCOPED_CONTENT', reason: 'not yet' })),
      gate: open,
    });
    expect(yield* bothMethods(served, '/cs/clanky/o-nas')).toMatchObject({ status: 503 });
  }),
);

// IC-01, T7: a Market choice is a 409 that is not indexed, decided before anything is told of a target
it.effect('answers a required Market choice with a 409 and renders nothing', () =>
  Effect.gen(function* selecting() {
    const served = world({
      ...shown,
      addresses: [productRow],

      market: Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' }, outcome: 'DISCLOSED' }),
    });
    expect(yield* bothMethods(served, productPath)).toMatchObject({ kind: 'ANSWER', status: 409 });
  }),
);

// carried: a path that is no valid UTF-8 is a 404, never a 500
it.effect('answers an invalid escape as 404', () =>
  Effect.gen(function* escapes() {
    const served = world({ ...shown, addresses: [productRow] });
    for (const path of ['/%FF', '/cs/produkt/%E0%A4%A', '/%']) {
      expect(yield* bothMethods(served, path)).toMatchObject({ body: 'Not found', status: 404 });
    }
  }),
);
