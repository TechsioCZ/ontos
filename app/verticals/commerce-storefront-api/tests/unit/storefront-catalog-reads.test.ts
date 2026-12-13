import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): the demo storefronts' Market Catalog and Catalog image reads through the
 * governed `storefront-catalog-reads` routes (contract `storefront-catalog-reads.ts`).
 */

const MARKET_PATH = '/commerce-market-catalog-api/reads/current-market-catalog';
const MEDIA_PATH = '/catalog-api/reads/catalog-media-content';
const productId = '11111111-1111-4111-8111-111111111111';
const assetId = '22222222-2222-4222-8222-222222222222';

const period = { startsAt: '2026-01-01T00:00:00.000Z' };
const catalog = {
  associations: [
    {
      channel: 'B2C',
      effectivePeriod: period,
      marketRef: { resourceId: 'market-cz' },
      sellingLegalEntityRef: { resourceId: client.sellingLegalEntityId },
      storefrontRef: { appId: client.storefrontAppId, tenantId: client.tenantId },
    },
  ],
  markets: [
    {
      effectivePeriod: period,
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'CZ',
      marketRef: { resourceId: 'market-cz' },
      sellingLegalEntityRef: { resourceId: client.sellingLegalEntityId },
      supportedLocales: ['cs-CZ'],
    },
  ],
};
const image = { contentBase64: 'aGk=', contentSha256: 'b'.repeat(64), mimeType: 'image/webp' };

const ask = (
  path: string,
  body: NonNullable<Sent['body']>,
  headers: Readonly<Record<string, string | null>> = {},
): Sent => ({
  body,
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path,
});

const owners: Owners = ({ pathname }) => {
  if (pathname === MARKET_PATH) {
    return json(200, {
      ...catalog,
      associations: catalog.associations.map((association) => ({ ...association, provenance: { kind: 'MIGRATION' } })),
    });
  }
  return pathname === MEDIA_PATH ? json(200, image) : undefined;
};

describe('Storefront catalog reads (demo)', () => {
  it.live('RD-01 answers the current market catalog with only the fields a storefront chooses its market by', () =>
    Effect.gen(function* marketCatalog() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(ask('/catalog-reads/market-catalog', { at: '2026-12-13T10:00:00.000Z' }));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(catalog);
    }),
  );

  it.live('RD-02 reads an image of a Product of the storefront’s own Tenant and hides one Catalog does not serve', () =>
    Effect.gen(function* catalogImage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const question = { assetId, productId, rendition: 'full' };
      const answer = yield* wire.send(ask('/catalog-reads/media', question));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(image);
      expect(wire.calls[0]?.body).toStrictEqual({
        assetId,
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId: client.tenantId,
        },
        rendition: 'full',
      });

      const hiding = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () =>
        json(404, { _tag: 'CatalogMediaContentNotFoundProblem', status: 404 }),
      );
      const hidden = yield* hiding.send(ask('/catalog-reads/media', question));
      expect(hidden.status).toBe(404);
      expect(decodeJson(hidden.text)).toMatchObject({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' });
    }),
  );

  it.live('ID-03 RD-08 refuses a read without a token or from an unlisted origin', () =>
    Effect.gen(function* refusedRead() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const at = { at: '2026-12-13T10:00:00.000Z' };
      const missing = yield* wire.send(ask('/catalog-reads/market-catalog', at, { authorization: null }));
      const foreign = yield* wire.send(ask('/catalog-reads/market-catalog', at, { origin: 'https://evil.example' }));
      expect([missing.status, foreign.status]).toStrictEqual([401, 403]);
      expect(wire.calls).toStrictEqual([]);
    }),
  );
});
