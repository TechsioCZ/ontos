import { releaseGate } from '@app/storefront-foundation/bff';
import { OwnerUnavailableError } from '@app/storefront-foundation/resolution';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { detail, disclosed, open, productTarget } from './support/routing-fixtures.ts';
import type { World } from './support/url-world.ts';
import { aliasRow, canonicalRow, choices, czechHost, profile, slovakHost, world } from './support/url-world.ts';

const product = productTarget(10);
const productPath = '/cs/produkt/aku-vrtacka';
const absentPath = '/cs/produkt/nikdy-nebylo';
const oldPath = '/cs/produkt/stary-nazev';
const oldRow = aliasRow({ path: oldPath, target: product });
const productRow = canonicalRow({ path: productPath, revision: 2, target: product });
const visible = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const hidden = { gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const), hidden: true };

/** The deployment states no Market, so the owner asks every visitor to choose one. */
const noMarket = {
  market: Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' }, outcome: 'DISCLOSED' } as const),
};
const withMarket = {};

const stored = { addresses: [oldRow, productRow] };

/** Everything a visitor can tell of one answer: its kind, status, every header and the body, to the byte. */
const receive = (served: World, method: 'GET' | 'HEAD', rawPath: string, host = czechHost) =>
  Effect.gen(function* received() {
    const decision = yield* releaseGate({
      profile,
      reads: () => Effect.succeed('VIEW'),
      request: { headers: new Headers({ host }), method, rawPath, rawQuery: '' },
    }).pipe(Effect.provide(served.layer));
    if (decision.kind !== 'ANSWER') {
      return { body: null, headers: [], kind: decision.kind, status: null } as const;
    }
    const { response } = decision;
    return {
      body: yield* Effect.promise(() => response.text()),
      headers: [...response.headers].toSorted(([a], [b]) => a.localeCompare(b)),
      kind: decision.kind,
      status: response.status,
    } as const;
  });

const METHODS = ['GET', 'HEAD'] as const;

// B3-F04, B3-F18, S8, S17, AC4 (review H1): the Market is request-wide, so no stored address may tell itself from an absent path
it.effect('answers a stored hidden, a stored visible and an absent address alike while no Market is stated', () =>
  Effect.gen(function* matrix() {
    for (const method of METHODS) {
      const absent = yield* receive(world({ ...visible, ...noMarket, ...stored }), method, absentPath);
      const kinds = [
        { ...hidden, ...noMarket },
        { ...visible, ...noMarket },
      ];
      for (const owners of kinds) {
        const served = world({ ...owners, ...stored });
        for (const path of [productPath, oldPath]) {
          expect(yield* receive(served, method, path)).toEqual(absent);
        }
        // an alternate host is the same address asked for elsewhere
        expect(yield* receive(served, method, productPath, slovakHost)).toEqual(
          yield* receive(served, method, absentPath, slovakHost),
        );
      }
      expect(absent).toMatchObject({ kind: 'ANSWER', status: 409 });
    }
  }),
);

// A segment a language had before is no current language's, and a stored address under it is told no sooner for that
it.effect(
  'answers a stored and an absent address under a former language segment alike, whatever the Market says',
  () =>
    Effect.gen(function* matrix() {
      // the profile used to say `cz` for Czech, and before that no segment at all
      for (const former of ['/cz', '']) {
        const storedPath = `${former}/produkt/stary-nazev`;
        const served = (owners: Parameters<typeof world>[0]) =>
          world({
            ...owners,
            addresses: [aliasRow({ path: storedPath, target: product }), productRow],
          });
        for (const owners of [
          { ...visible, ...noMarket },
          { ...hidden, ...noMarket },
          { ...hidden, ...withMarket },
          { ...visible, market: Effect.fail(new OwnerUnavailableError({ reason: 'down' })) },
        ]) {
          for (const method of METHODS) {
            const unknown = served(owners);
            const known = served(owners);
            const absent = yield* receive(unknown, method, `${former}/produkt/nikdy-nebylo`);
            expect(yield* receive(known, method, storedPath)).toEqual(absent);
            expect(known.calls.market).toBe(unknown.calls.market);
          }
        }
      }
    }),
);

// B3-F04, S8: with a stated Market a hidden address is an absent one to the byte, and only a disclosed one differs
it.effect('answers a stored hidden address as an absent one and a visible one as a page when a Market is stated', () =>
  Effect.gen(function* matrix() {
    for (const method of METHODS) {
      const absent = yield* receive(world({ ...hidden, ...withMarket, ...stored }), method, absentPath);
      expect(absent).toMatchObject({ kind: 'ANSWER', status: 404 });
      const masked = world({ ...hidden, ...withMarket, ...stored });
      for (const path of [productPath, oldPath]) {
        expect(yield* receive(masked, method, path)).toEqual(absent);
      }
      const shown = world({ ...visible, ...withMarket, ...stored });
      expect(yield* receive(shown, method, productPath)).toMatchObject({ kind: 'RENDER' });
      expect(yield* receive(shown, method, oldPath)).toMatchObject({ kind: 'ANSWER', status: 308 });
      expect(yield* receive(shown, method, absentPath)).toEqual(absent);
    }
  }),
);

// B3-F18 (review H1/M1): a Market owner that is down is request-wide: stored and absent addresses are answered alike
it.effect('answers a stored and an absent address alike while the Market owner is down', () =>
  Effect.gen(function* outage() {
    const down = {
      market: Effect.fail(new OwnerUnavailableError({ ownerCode: 'CONTEXT_DOWN', reason: 'down' })),
    };
    for (const method of METHODS) {
      const served = world({ ...visible, ...down, ...stored });
      const absent = yield* receive(served, method, absentPath);
      expect(absent).toMatchObject({ kind: 'ANSWER', status: 503 });
      expect(yield* receive(served, method, productPath)).toEqual(absent);
      expect(yield* receive(served, method, oldPath)).toEqual(absent);
    }
  }),
);

// the Market is read once for a request in a language scope, before any address
it.effect('reads the Market once, before the address, including on the homepage', () =>
  Effect.gen(function* order() {
    const served = world({ ...visible, ...stored });
    yield* receive(served, 'GET', absentPath);
    expect(served.calls.market).toBe(1);
    expect(served.calls.addresses).toHaveLength(1);
    const again = world({ ...visible, ...stored });
    yield* receive(again, 'GET', productPath);
    expect(again.calls.market).toBe(1);
    const home = world({ ...visible, ...stored });
    yield* receive(home, 'GET', '/cs');
    expect(home.calls.market).toBe(1);
  }),
);

// IC-01 (review M2): the answer of a required Market choice is a 409, never indexable, with a fixed safe body
it.effect('answers a required Market choice with a 409, noindex, no-store and a fixed body for GET and HEAD', () =>
  Effect.gen(function* selection() {
    const served = world({ ...visible, ...noMarket, ...stored });
    const get = yield* receive(served, 'GET', productPath);
    expect(get).toMatchObject({ body: 'Market selection required', kind: 'ANSWER', status: 409 });
    const headers = new Map(get.headers);
    expect(headers.get('x-robots-tag')).toBe('noindex');
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('location')).toBeUndefined();
    const head = yield* receive(served, 'HEAD', productPath);
    expect(head).toMatchObject({ body: '', status: 409 });
    expect(head.headers).toEqual(get.headers);
    expect(JSON.stringify(get)).not.toContain(choices[0].marketId);
  }),
);
