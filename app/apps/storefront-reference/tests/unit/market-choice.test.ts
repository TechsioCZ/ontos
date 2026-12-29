import { selectionOfCookie } from '@app/storefront-foundation/bff';
import { MarketFacts, resolutionOfRefusal } from '@app/storefront-foundation/resolution';
import { referenceApiRules, urlResolutionDouble } from '@app/storefront-foundation/testing';
import { StorefrontMarketChoicesSchema } from '@app/storefront-url-contracts';
import { Effect, FiberSet, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { guardStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import { storefrontWorld } from '../support/world.ts';

type GuardServices = Effect.Services<ReturnType<typeof guardStorefrontRequest>>;

const ORIGIN = 'https://shop.example.test';
const PRODUCT = '/cs/produkt/aku-vrtacka';
const SELLER = '0198c000-0000-7000-8000-0000000000a1';

const choices = Schema.decodeUnknownSync(StorefrontMarketChoicesSchema)([
  { marketId: 'market-cz', sellingLegalEntityId: SELLER },
  { marketId: 'market-sk', sellingLegalEntityId: SELLER },
]);

const marketOf = (marketId: string, marketCode: string, currencyCode: string) => ({
  currencyCode,
  locales: { primary: 'cs-CZ', supported: ['cs-CZ'] },
  marketCode,
  marketId,
  sellingLegalEntityId: SELLER,
  state: 'ACTIVE',
  validity: { from: '2026-01-01T00:00:00.000Z' },
});

const isMarkets = ({ url }: { readonly url: URL }) => url.pathname.endsWith('/storefront/v1/markets');

const directory = () =>
  Response.json({
    channel: 'B2C',
    markets: [marketOf('market-cz', 'CZ', 'CZK'), marketOf('market-sk', 'SK', 'EUR')],
  });

const world = () =>
  storefrontWorld(
    {},
    [referenceApiRules[0], [isMarkets, directory], ...referenceApiRules.slice(1)],
    urlResolutionDouble(resolutionOfRefusal({ choices, reason: 'SELECTION_REQUIRED' })),
  );

const serve = (scripted: ReturnType<typeof storefrontWorld>, path: string, init: RequestInit) =>
  Effect.gen(function* serveOnce() {
    const run = yield* FiberSet.makeRuntimePromise<GuardServices>().pipe(
      Effect.provideContext(yield* Layer.build(scripted.layer)),
    );
    const rendered: string[] = [];
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(guardStorefrontRequest(context, next))));
    app.all('*', (context) => {
      rendered.push(context.req.url);
      return new Response('page');
    });
    const response = yield* Effect.promise(async () => await app.request(`${ORIGIN}${path}`, init));
    const body = yield* Effect.promise(() => response.text());
    return { body, rendered, response };
  });

const get = (scripted: ReturnType<typeof storefrontWorld>, path = PRODUCT) =>
  serve(scripted, path, { headers: { host: 'shop.example.test' } });

/** The token the form's first button submits with its Market. */
const tokenOf = (body: string) => /value="(?<token>v2\.[^ "]+) /u.exec(body)?.groups?.['token'] ?? '';

interface Submitted {
  readonly cookie?: string;
  readonly market?: string;
  readonly origin?: string;
  readonly token?: string;
}

/** The form's own submission, as a browser makes it: the fields it holds, its cookies and the origin of its page. */
const submit = (scripted: ReturnType<typeof storefrontWorld>, sent: Submitted) => {
  const body = new URLSearchParams({ market: `${sent.token ?? ''} ${sent.market ?? ''}` }).toString();
  return serve(scripted, PRODUCT, {
    body,
    headers: {
      'content-length': String(body.length),
      'content-type': 'application/x-www-form-urlencoded',
      cookie: sent.cookie ?? '',
      host: 'shop.example.test',
      origin: sent.origin ?? ORIGIN,
    },
    method: 'POST',
  });
};

const issued = Effect.fn('MarketChoiceTest.issued')(function* issuedForm(scripted: ReturnType<typeof storefrontWorld>) {
  const page = yield* get(scripted);
  const cookie = page.response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  return { cookie, token: tokenOf(page.body) };
});

it.effect('offers every Market the owner permits, none preselected, in a form that names no target', () =>
  Effect.gen(function* offered() {
    const scripted = world();
    const { body, rendered, response } = yield* get(scripted);
    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(rendered).toEqual([]);
    expect(body).toContain('<html lang="cs-CZ">');
    expect(body).toContain('<form method="post">');
    expect(body).toContain('type="submit"');
    expect(body).toContain(` market-cz:${SELLER}"`);
    expect(body).toContain(` market-sk:${SELLER}"`);
    expect(body).toContain('CZ (CZK)');
    expect(body).toContain('SK (EUR)');
    expect(body).not.toContain('checked');
    expect(body).not.toContain('selected');
    expect(body).not.toContain('aku-vrtacka');
    expect(tokenOf(body)).not.toBe('');
  }),
);

it.effect('keeps the chosen Market in the visitor’s cookie and asks for the same address again', () =>
  Effect.gen(function* chosen() {
    const scripted = world();
    const form = yield* issued(scripted);
    const { rendered, response } = yield* submit(scripted, { ...form, market: `market-sk:${SELLER}` });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${ORIGIN}${PRODUCT}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [cookie = ''] = response.headers.getSetCookie();
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    // The browser sends back what it was given, and the backend reads the Market that was chosen out of it.
    expect(selectionOfCookie(cookie.split(';')[0] ?? '')).toEqual({
      marketId: 'market-sk',
      sellingLegalEntityId: SELLER,
    });
    expect(rendered).toEqual([]);
  }),
);

it.effect('changes nothing for a submission of another origin, without its token or with half a Market', () =>
  Effect.gen(function* forged() {
    const scripted = world();
    const form = yield* issued(scripted);
    const market = `market-cz:${SELLER}`;
    const refused = [
      [{ ...form, market, origin: 'https://evil.example' }, 403],
      [{ cookie: form.cookie, market }, 403],
      [{ market, token: form.token }, 403],
      [{ ...form, market: 'market-cz' }, 400],
      [{ ...form }, 400],
    ] as const;
    for (const [sent, status] of refused) {
      const { response } = yield* submit(scripted, sent);
      expect([sent, response.status]).toEqual([sent, status]);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  }),
);

it.effect(
  'keeps the earlier cookie removed and the form token together when the offered choice replaces a stale one',
  () =>
    Effect.gen(function* stale() {
      const scripted = world();
      const { response } = yield* serve(scripted, PRODUCT, {
        headers: { cookie: `ontos-market=gone%3A${SELLER}`, host: 'shop.example.test' },
      });
      const cookies = response.headers.getSetCookie();
      expect(cookies.filter((cookie) => cookie.startsWith('__Host-ontos-csrf='))).toHaveLength(1);
      expect(cookies.filter((cookie) => cookie.startsWith('ontos-market=;'))).toHaveLength(1);
    }),
);

it.effect('offers the choices where the page’s own read is the one that needs a Market', () =>
  Effect.gen(function* homepage() {
    const base = storefrontWorld({}, [referenceApiRules[0], [isMarkets, directory], ...referenceApiRules.slice(1)]);
    const undecided = Layer.succeed(MarketFacts, {
      read: () =>
        Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' as const }, outcome: 'DISCLOSED' as const }),
    });
    const { body, rendered, response } = yield* get({ ...base, layer: Layer.merge(base.layer, undecided) }, '/cs');
    expect(response.status).toBe(409);
    expect(rendered).toEqual([]);
    expect(body).toContain('CZ (CZK)');
    expect(body).toContain('SK (EUR)');
  }),
);
