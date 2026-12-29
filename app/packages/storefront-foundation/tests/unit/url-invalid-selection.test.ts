import { decideMarket } from '@app/storefront-foundation/bff';
import { MarketFacts } from '@app/storefront-foundation/resolution';
import type { MarketFactsQuery } from '@app/storefront-foundation/resolution';
import { StorefrontSellingLegalEntityIdSchema } from '@app/storefront-url-contracts';
import { Effect, Layer, Logger, References, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { receive } from './support/gate-receive.ts';
import { detail, disclosed, open, productTarget, requestContext } from './support/routing-fixtures.ts';
import { aliasRow, canonicalRow, choices, profile, resolvedMarket, slovakHost, world } from './support/url-world.ts';

const product = productTarget(10);
const productPath = '/cs/produkt/aku-vrtacka';
const absentPath = '/cs/produkt/nikdy-nebylo';
const oldPath = '/cs/produkt/stary-nazev';
const productRow = canonicalRow({ path: productPath, revision: 2, target: product });
const stored = {
  addresses: [aliasRow({ path: oldPath, target: product }), productRow],
};
const visible = { gate: open, product: Effect.succeed(disclosed(detail(10, [20, 21]))) } as const;
const hidden = { gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const) };

const [offered] = choices;
const foreignSeller = Schema.decodeUnknownSync(StorefrontSellingLegalEntityIdSchema)(
  '0198c000-0000-7000-8000-0000000000ff',
);

/** The Market owner as the adapter is: no selection asks for a choice, an offered one resolves, any other is invalid. */
const owner = ({ selection }: MarketFactsQuery) => {
  if (selection === undefined) {
    return Effect.succeed({ facts: { choices, status: 'SELECTION_REQUIRED' }, outcome: 'DISCLOSED' } as const);
  }
  return choices.some(
    ({ marketId, sellingLegalEntityId }) =>
      marketId === selection.marketId && sellingLegalEntityId === selection.sellingLegalEntityId,
  )
    ? Effect.succeed({ facts: resolvedMarket, outcome: 'DISCLOSED' } as const)
    : Effect.succeed({ outcome: 'INVALID_SELECTION' } as const);
};

const cookieOf = (value: string) => `ontos-market=${value}`;
const METHODS = ['GET', 'HEAD'] as const;

/** Every way a cookie can name a Market the owner does not offer, and one the cookie syntax already refuses. */
const forged = {
  'a forged foreign Selling Legal Entity': cookieOf(`${offered.marketId}:${foreignSeller}`),
  'a malformed value': cookieOf('cz:not-an-identifier'),
  'an unknown Market': cookieOf(`nowhere:${offered.sellingLegalEntityId}`),
  'a stale Market that is no longer offered': cookieOf(`sk:${offered.sellingLegalEntityId}`),
} as const;

// B3-F18, IC-01, review N2: a selection the owner does not offer is no selection: the visitor is offered the choice again
it.effect('answers a Market selection the owner does not offer as no selection, stored or absent, GET and HEAD', () =>
  Effect.gen(function* invalid() {
    for (const method of METHODS) {
      const none = yield* receive(world({ ...visible, ...stored, market: owner }), method, absentPath);
      expect(none).toMatchObject({ kind: 'ANSWER', status: 409 });
      for (const cookie of Object.values(forged)) {
        for (const owners of [visible, hidden]) {
          const served = world({ ...owners, ...stored, market: owner });
          for (const path of [productPath, oldPath, absentPath]) {
            expect(yield* receive(served, method, path, { cookie })).toEqual(none);
          }
          expect(yield* receive(served, method, productPath, { cookie, host: slovakHost })).toEqual(
            yield* receive(served, method, absentPath, { cookie, host: slovakHost }),
          );
        }
      }
    }
  }),
);

// review N2: the owner is asked again without the selection that it refused, and not a third time
it.effect('asks the owner again without a selection it refused, once, and never sends the refused one twice', () =>
  Effect.gen(function* again() {
    const served = world({ ...visible, ...stored, market: owner });
    yield* receive(served, 'GET', productPath, { cookie: forged['a forged foreign Selling Legal Entity'] });
    expect(served.calls.marketQueries.map(({ selection }) => selection)).toEqual([
      { marketId: offered.marketId, sellingLegalEntityId: foreignSeller },
      undefined,
    ]);
    const chosen = world({ ...visible, ...stored, market: owner });
    const page = yield* receive(chosen, 'GET', productPath, {
      cookie: cookieOf(`${offered.marketId}:${offered.sellingLegalEntityId}`),
    });
    expect(page).toMatchObject({ kind: 'RENDER' });
    expect(chosen.calls.market).toBe(1);
  }),
);

// review N2: a junk cookie is no owner contract violation, so it writes no warning
it.effect('logs no warning and no owner mismatch for a selection the owner does not offer', () =>
  Effect.gen(function* quiet() {
    const levels: string[] = [];
    const text: string[] = [];
    const logger = Logger.make(({ logLevel, message }) => {
      levels.push(logLevel);
      text.push(JSON.stringify(message));
    });
    const served = world({ ...visible, ...stored, market: owner });
    yield* receive(served, 'GET', productPath, { cookie: forged['an unknown Market'] }).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    );
    expect(levels).not.toContain('Warn');
    expect(levels).not.toContain('Error');
    expect(text.join('')).not.toContain('OWNER_RESPONSE_MISMATCH');
  }),
);

// review N2: a Market the deployment itself states and the owner does not offer is its configuration, not the visitor's
it.effect('answers a deployment Market the owner does not offer as a configuration problem, not as absence', () =>
  Effect.gen(function* configured() {
    const stating = {
      ...profile,
      d24: { ...profile.d24, marketId: offered.marketId, sellingLegalEntityId: offered.sellingLegalEntityId },
    };
    const served = world({
      ...visible,
      ...stored,
      deployment: stating,
      market: () => Effect.succeed({ outcome: 'INVALID_SELECTION' } as const),
    });
    const answered = yield* receive(served, 'GET', productPath, { deployment: stating });
    expect(answered).toMatchObject({ kind: 'ANSWER', status: 503 });
    expect(yield* receive(served, 'GET', absentPath, { deployment: stating })).toEqual(answered);
  }),
);

// review N2: the homepage reads its own Market, and a selection the owner does not offer is no selection there either
it.effect('reads the homepage Market without a selection the owner does not offer', () =>
  Effect.gen(function* home() {
    const asked: (MarketFactsQuery['selection'] | undefined)[] = [];
    const layer = Layer.succeed(MarketFacts, {
      read: (query) => {
        asked.push(query.selection);
        return owner(query);
      },
    });
    const decision = yield* decideMarket(profile, requestContext(), {
      marketId: offered.marketId,
      sellingLegalEntityId: foreignSeller,
    }).pipe(Effect.provideContext(yield* Layer.build(layer)));
    expect(decision).toMatchObject({ choices, outcome: 'SELECTION_REQUIRED' });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBeUndefined();
  }),
);
