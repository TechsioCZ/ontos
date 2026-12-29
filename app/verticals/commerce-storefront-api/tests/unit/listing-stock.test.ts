import { StorefrontPurchasingContextViewSchema } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import { StorefrontStockRosterSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontStockRoster } from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { readListingStock } from '../../api/ingress/listing-stock.ts';

const tenantId = '2a7b7c74-be2a-4c75-9a5b-5b8b2b5bee33';
const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const legalEntityId = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e';
const marketId = '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5b';
const instant = '2026-12-01T08:00:00.000Z';
const issuedAt = '2026-12-01T07:59:59.000Z';
const expiresAt = '2026-12-01T08:00:02.000Z';
const productA = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const productB = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a12';
const a1 = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd41';
const a2 = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd42';
const b1 = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd43';
const catalogRef = <Kind extends string>(resourceType: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${resourceType}`,
    tenantId,
  }) as const;
const unitRef = catalogRef('product-unit', unitId);

const now = DateTime.toEpochMillis(DateTime.makeUnsafe(instant));
const sessionId = '28c654c4-597c-4746-a47e-88adf0cc1254';
const guest = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
  kind: 'GUEST',
};
const issuedView = (actor: typeof guest) =>
  Schema.decodeUnknownSync(StorefrontPurchasingContextViewSchema)({
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketContextRef: 'context',
    marketId,
    operationTime: issuedAt,
    outcome: 'ISSUED',
    purchasingContext: {
      accessDecision: {
        decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified',
        decisionRevision: 'nonce',
      },
      actor,
      commercialSettingsDecision: {
        decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
        decisionRevision: 'nonce',
      },
      contextRef: 'context',
      contextRevision: '1',
      currencyResolution: {
        currencyCode: 'CZK',
        resolutionRef: 'ccc:display-only:currency:decided-when-issued',
        resolutionRevision: '1',
      },
      subject: actor,
    },
    sellingLegalEntityId: legalEntityId,
    validUntil: expiresAt,
  });
const view = issuedView(guest);
const anonymousView = issuedView({
  guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
  guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
  kind: 'GUEST',
});

const channel: StorefrontChannelRequestContext = {
  channel: 'B2C',
  correlationId: 'correlation',
  delegate: () =>
    Effect.succeed({
      apiBaseUrl: new URL('https://availability.invalid'),
      authorization: Redacted.make('credential'),
      compositionRevision: 'revision',
    }),
  refuse: () => Effect.die('unexpected refusal'),
  sellingLegalEntityId: legalEntityId,
  startedAtMillis: now - 1100,
  storefrontAppId: 'shop',
  tenantId,
};

type NamedRoster = Extract<StorefrontStockRoster, { readonly state: 'named' }>['products'];

const namedRoster = (roster: StorefrontStockRoster): NamedRoster => (roster.state === 'named' ? roster.products : []);

const products = namedRoster(
  Schema.decodeUnknownSync(StorefrontStockRosterSchema)({
    products: [
      {
        productRef: catalogRef('product', productA),
        variants: [
          { unitRef, variantRef: catalogRef('variant', a1) },
          { unitRef, variantRef: catalogRef('variant', a2) },
        ],
      },
      {
        productRef: catalogRef('product', productB),
        variants: [{ unitRef, variantRef: catalogRef('variant', b1) }],
      },
    ],
    state: 'named',
  }),
);

const asked = products.flatMap(({ productRef, variants }) =>
  variants.map(({ unitRef: unit, variantRef }) => ({ selection: { productRef, variantRef }, unitRef: unit })),
);

const answerBody = (items: typeof asked, contextRef = 'context') => ({
  evaluatedAt: instant,
  items: items.map((item) => ({ ...item, available: { amount: '5', unitRef }, state: 'IN_STOCK' })),
  purchasingContext: {
    contextRef,
    contextRevision: '1',
    dimensions: { ownerRef: contextRef, ownerRevisionRef: '1', storefrontRef: 'shop' },
    scope: { channelId: 'B2C', legalEntityId, marketId, tenantId },
    verificationRef: 'ccc:display-only:verification:nonce',
  },
});

const read = (
  roster: NamedRoster,
  respond: () => Response,
  options: {
    readonly guestSessionRef?: string;
    readonly market?: string;
    readonly purchasing?: Effect.Effect<StorefrontPurchasingContextView>;
  } = {},
) =>
  Effect.gen(function* readStock() {
    yield* TestClock.setTime(now);
    const bodies: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      bodies.push(await new Request(input, init).json());
      return respond();
    };
    const answer = yield* readListingStock(
      options.guestSessionRef === undefined ? channel : { ...channel, guestSessionRef: options.guestSessionRef },
      options.market ?? marketId,
      roster,
      options.purchasing ?? Effect.succeed(anonymousView),
      now + 3000,
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    return { answer, bodies };
  });

describe('Listing stock from one Availability set read (#1696, #874)', () => {
  it.effect('asks Availability once for every Variant of the listed page in the display context', () =>
    Effect.gen(function* guestWithSession() {
      const { answer, bodies } = yield* read(products, () => Response.json(answerBody(asked)), {
        guestSessionRef: guest.guestSessionRef,
        purchasing: Effect.succeed(view),
      });
      expect(Option.isSome(answer)).toBe(true);
      expect(Option.getOrUndefined(answer)).toHaveLength(3);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toStrictEqual({ contextResolutionRef: 'context', items: asked });
    }),
  );

  it.effect('reads the same display context without a guest session, as for a signed-in Retail visitor', () =>
    Effect.gen(function* anonymous() {
      const { answer } = yield* read(products, () => Response.json(answerBody(asked)));
      expect(Option.isSome(answer)).toBe(true);
      expect(Option.getOrUndefined(answer)).toHaveLength(3);
    }),
  );

  it.effect('leaves no stock when the answer items are in another order', () =>
    Effect.gen(function* reversed() {
      const { answer } = yield* read(products, () => Response.json(answerBody(asked.toReversed())));
      expect(Option.isNone(answer)).toBe(true);
    }),
  );

  it.effect('leaves no stock when the answer names another context', () =>
    Effect.gen(function* otherContext() {
      const { answer } = yield* read(products, () => Response.json(answerBody(asked, 'other')));
      expect(Option.isNone(answer)).toBe(true);
    }),
  );

  it.effect('leaves no stock when Availability is unavailable', () =>
    Effect.gen(function* unavailable() {
      const { answer } = yield* read(products, () => new Response(null, { status: 503 }));
      expect(Option.isNone(answer)).toBe(true);
    }),
  );

  it.effect('asks nothing for a roster without Variants', () =>
    Effect.gen(function* empty() {
      const emptyProducts = namedRoster(
        yield* Schema.decodeUnknownEffect(StorefrontStockRosterSchema)({
          products: [
            { productRef: catalogRef('product', productA), variants: [] },
            { productRef: catalogRef('product', productB), variants: [] },
          ],
          state: 'named',
        }),
      );
      const { answer, bodies } = yield* read(emptyProducts, () => Response.json(answerBody([])), {
        purchasing: Effect.die('unexpected'),
      });
      expect(answer).toEqual(Option.some([]));
      expect(bodies).toEqual([]);
    }),
  );

  it.effect('asks nothing for a Market other than the display context of the answer', () =>
    Effect.gen(function* otherMarket() {
      const { answer, bodies } = yield* read(products, () => Response.json(answerBody(asked)), {
        market: '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5c',
      });
      expect(Option.isNone(answer)).toBe(true);
      expect(bodies).toEqual([]);
    }),
  );
});
