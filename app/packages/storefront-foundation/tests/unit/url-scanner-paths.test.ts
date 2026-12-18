import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { receive } from './support/gate-receive.ts';
import { detail, disclosed, open, productTarget } from './support/routing-fixtures.ts';
import { aliasRow, canonicalRow, choices, slovakHost, world } from './support/url-world.ts';
import { multilingualProfile, singleLanguageProfile } from './support/host-fixtures.ts';

const product = productTarget(10);
const visible = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const hidden = { gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const), hidden: true };
const noMarket = {
  market: Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' }, outcome: 'DISCLOSED' } as const),
};
const METHODS = ['GET', 'HEAD'] as const;

const single = singleLanguageProfile();
const multi = multilingualProfile();

/** What bots ask a public shop for: none is the shape of an address of any profile, current or former. */
const scanned = [
  '/wp-login.php',
  '/.env',
  '/xmlrpc.php',
  '/favicon.ico/',
  '/wp-admin/admin-ajax.php',
  '/.git/config',
  '/cgi-bin/luci/;stok=/locale',
];

// review N3: a path that cannot be an address asks no owner, so a bot cannot spend the shared bucket of the Storefront API
it.effect('asks no owner for a path that cannot be an address, on a single-language profile', () =>
  Effect.gen(function* scanners() {
    for (const method of METHODS) {
      for (const path of scanned) {
        const served = world({ ...visible, deployment: single });
        const answered = yield* receive(served, method, path, { deployment: single });
        expect(answered, path).toMatchObject({ kind: 'ANSWER', status: 404 });
        expect(served.calls.market, path).toBe(0);
        expect(served.calls.gate, path).toHaveLength(0);
        expect(served.calls.product, path).toHaveLength(0);
      }
    }
  }),
);

it.effect('asks no owner for a path below a language that cannot be an address, on a two-language profile', () =>
  Effect.gen(function* scanners() {
    for (const path of scanned) {
      const served = world({ ...visible, deployment: multi });
      const answered = yield* receive(served, 'GET', `/cs${path.replace(/\/$/u, '')}`, { deployment: multi });
      expect(answered, path).toMatchObject({ kind: 'ANSWER', status: 404 });
      expect(served.calls.market, path).toBe(0);
    }
    const other = world({ ...visible, deployment: multi });
    yield* receive(other, 'GET', '/sk/wp-login.php', { deployment: multi, host: slovakHost });
    expect(other.calls.market).toBe(0);
  }),
);

// review N3 and H1: what may hold an address depends on the path and the profile's history, so it is the same for a
// stored path and an absent one
it.effect('consults the Registry for possible aliases even outside current namespaces', () =>
  Effect.gen(function* addressLike() {
    for (const path of [
      '/cs/produkt/nikdy',
      '/cs/stary-jmenny-prostor/nikdy',
      '/cs/static',
      '/cs/server-status',
      '/cs/a/b/c/d',
    ]) {
      const served = world({ ...visible, deployment: multi });
      yield* receive(served, 'GET', path, { deployment: multi });
      expect(served.calls.market, path).toBe(1);
      expect(served.calls.addresses, path).toHaveLength(1);
    }
  }),
);

// B3-F18, S17, review H1 and N3: an address stored under a namespace the profile no longer has is told from an absent
// one by no one, so the shape rule may not look at the namespaces of the current profile
it.effect('answers an address under a former namespace as an absent one while a Market is required', () =>
  Effect.gen(function* former() {
    const formerPath = '/cs/stary-jmenny-prostor/stary-nazev';
    const canonicalPath = '/cs/produkt/aku-vrtacka';
    const row = canonicalRow({ path: canonicalPath, revision: 2, target: product });
    const stored = {
      addresses: [aliasRow({ path: formerPath, target: product }), row],
    };
    for (const method of METHODS) {
      for (const owners of [visible, hidden]) {
        const served = world({ ...owners, ...noMarket, ...stored });
        const present = yield* receive(served, method, formerPath);
        const absent = yield* receive(served, method, '/cs/stary-jmenny-prostor/nikdy-nebylo');
        expect(present).toMatchObject({ kind: 'ANSWER', status: 409 });
        expect(present).toEqual(absent);
      }
      const settled = world({ ...hidden, ...stored });
      expect(yield* receive(settled, method, formerPath)).toEqual(
        yield* receive(settled, method, '/cs/stary-jmenny-prostor/nikdy-nebylo'),
      );
    }
  }),
);
