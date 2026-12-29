import { releaseGate } from '@app/storefront-foundation/bff';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { receive } from './support/gate-receive.ts';
import { detail, disclosed, homepageTarget, open, productTarget } from './support/routing-fixtures.ts';
import { canonicalRow, czechHost, profile, resolvedMarket, world } from './support/url-world.ts';

const product = productTarget(10);
const productPath = '/cs/produkt/aku-vrtacka';
const productRow = canonicalRow({ path: productPath, revision: 2, target: product });
const stored = { addresses: [productRow] };
const hidden = { gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const) };
const visible = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;

it.effect('requests a hidden or absent resource once with the public path as its key', () =>
  Effect.gen(function* costs() {
    for (const path of [productPath, '/cs/clanky/o-nas', '/cs/produkt/stazeno', '/cs/produkt/nikdy']) {
      const served = world({ ...stored, hidden: true });
      expect(yield* receive(served, 'GET', path)).toMatchObject({ status: 404 });
      expect(served.calls.market).toBe(1);
      const resource = path.includes('/produkt/') ? 'products' : 'contents';
      expect(served.calls.addresses.map(({ url }) => url.pathname)).toEqual([
        `/storefront/v1/${resource}/${encodeURIComponent(path)}`,
      ]);
      expect(served.calls.addresses[0]?.url.searchParams.has('path')).toBe(false);
      expect(served.calls.gate).toHaveLength(0);
      expect(served.calls.product).toHaveLength(0);
    }
  }),
);

// review M2: where no address can be told apart by the read, none is made
it.effect('asks the gate nothing for a path under no Product or Content namespace', () =>
  Effect.gen(function* elsewhere() {
    for (const path of ['/cs/kategorie/nikdy', '/cs/stary-jmenny-prostor/nikdy', '/cs/wp-login.php']) {
      const served = world({ ...hidden, ...stored });
      expect(yield* receive(served, 'GET', path), path).toMatchObject({ status: 404 });
      expect(served.calls.gate, path).toHaveLength(0);
    }
  }),
);

// review N4: the Market the resolver read is the Market of the page, and the page is told it
it.effect('hands the Market the resolver read to the page reads, with the visitor selection, and asks it once', () =>
  Effect.gen(function* handed() {
    const served = world({ ...visible, ...stored });
    const pages: { readonly market: unknown; readonly selection: unknown }[] = [];
    const cookie = `ontos-market=${resolvedMarket.status === 'RESOLVED' ? resolvedMarket.market.marketId : ''}:${resolvedMarket.status === 'RESOLVED' ? resolvedMarket.market.sellingLegalEntityId : ''}`;
    const decision = yield* releaseGate({
      profile,
      reads: ({ context, marketSelection }) =>
        Effect.sync(() => {
          pages.push({ market: context.market, selection: marketSelection });
          return 'VIEW';
        }),
      request: { headers: new Headers({ cookie, host: czechHost }), method: 'GET', rawPath: productPath, rawQuery: '' },
    }).pipe(Effect.provideContext(yield* Layer.build(served.layer)));
    expect(decision.kind).toBe('RENDER');
    expect(pages).toHaveLength(1);
    expect(pages[0]?.market).toEqual(resolvedMarket.status === 'RESOLVED' ? resolvedMarket.market : undefined);
    expect(served.calls.market).toBe(1);
  }),
);

// The resolver supplies the homepage Market so its reads need not ask for it again.
it.effect('hands the resolved Market to the homepage', () =>
  Effect.gen(function* home() {
    const homeRow = canonicalRow({ path: '/cs', revision: 3, target: homepageTarget });
    const served = world({
      ...visible,
      addresses: [homeRow],
    });
    const pages: unknown[] = [];
    yield* releaseGate({
      profile,
      reads: ({ context }) =>
        Effect.sync(() => {
          pages.push(context.market);
          return 'VIEW';
        }),
      request: { headers: new Headers({ host: czechHost }), method: 'GET', rawPath: '/cs', rawQuery: '' },
    }).pipe(Effect.provideContext(yield* Layer.build(served.layer)));
    expect(pages).toEqual([resolvedMarket.status === 'RESOLVED' ? resolvedMarket.market : undefined]);
    expect(served.calls.market).toBe(1);
  }),
);
