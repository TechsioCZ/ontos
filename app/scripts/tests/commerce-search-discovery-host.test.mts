import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryOfferedSorts,
} from '../integration/support/commerce-search-discovery-expected.mts';
import {
  discoveryCatalogBasis,
  verifyDiscoveryListing,
} from '../integration/support/commerce-search-discovery-host-assertions.mts';

const catalog = {
  hidden: randomUUID(),
  hiddenVariant: randomUUID(),
  permitted: randomUUID(),
  permittedVariant: randomUUID(),
};
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const skuReason = { code: 'SKU', historical: false, kind: 'code' };
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const title = {
  link: unavailableLink,
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: intent.permittedTitle,
  productId: catalog.permitted,
};
const sku = {
  ...title,
  exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
  matches: [skuReason],
};
const gtinReason = { code: 'GTIN', historical: false, kind: 'code' };
const packaging = { ...title, matches: [gtinReason] };
const page = (item: Schema.Json, extra: Readonly<Record<string, Schema.Json>> = {}) =>
  JSON.stringify({ items: [item], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', ...extra });

describe('D24 Guest listing against independently issued identities', () => {
  it.effect('accepts one exact Current SKU and a title match without a target', () =>
    Effect.all([
      verifyDiscoveryListing(catalog, 'exactSku', page(sku, { total: 1 })),
      verifyDiscoveryListing(catalog, 'title', page(title)),
    ]).pipe(Effect.asVoid),
  );

  it.effect('accepts only a Current packaging GTIN on a complete Product-only page', () =>
    Effect.gen(function* packagingListing() {
      yield* verifyDiscoveryListing(catalog, 'packageGtin', page(packaging, { total: 1 }));
      for (const item of [
        { ...packaging, exactTarget: sku.exactTarget },
        { ...packaging, exactTarget: { ...sku.exactTarget, kind: 'package', packageId: randomUUID() } },
        { ...packaging, option: randomUUID() },
        { ...packaging, quantity: 6 },
        { ...packaging, matches: [{ ...gtinReason, quantity: 6 }] },
        { ...packaging, matches: [{ ...gtinReason, historical: true }] },
        { ...packaging, matches: [skuReason] },
        { ...packaging, matches: [] },
        { ...packaging, matches: [gtinReason, gtinReason] },
        { ...packaging, matches: [gtinReason, ...title.matches] },
        { ...packaging, productId: catalog.hidden },
      ]) {
        yield* Effect.flip(verifyDiscoveryListing(catalog, 'packageGtin', page(item)));
      }
      yield* Effect.flip(
        verifyDiscoveryListing(catalog, 'packageGtin', page(packaging, { nextCursor: catalog.hidden })),
      );
    }),
  );

  it.effect('rejects historical, ambiguous, missing, package and wrong-Variant preselection', () =>
    Effect.gen(function* wrongTarget() {
      for (const item of [
        title,
        { ...sku, matches: [{ ...skuReason, historical: true }] },
        { ...sku, matches: [skuReason, { ...skuReason, code: 'GTIN' }] },
        { ...sku, matches: [skuReason, skuReason] },
        { ...title, matches: sku.matches },
        { ...sku, exactTarget: { ...sku.exactTarget, variantId: catalog.hiddenVariant } },
        { ...sku, exactTarget: { ...sku.exactTarget, kind: 'package', packageId: randomUUID() } },
      ]) {
        yield* Effect.flip(verifyDiscoveryListing(catalog, 'exactSku', page(item)));
      }
    }),
  );

  it.effect('does not mistake a code hit or invented choice for a title match', () =>
    Effect.gen(function* wrongTitle() {
      for (const item of [
        { ...title, matches: [] },
        { ...title, matches: [...title.matches, skuReason] },
        { ...title, exactTarget: sku.exactTarget },
        { ...title, name: intent.hiddenTitle },
      ]) {
        yield* Effect.flip(verifyDiscoveryListing(catalog, 'title', page(item)));
      }
    }),
  );

  it.effect(
    'rejects leaked data, a partial page, duplicate results and an empty query without echoing the response',
    () =>
      Effect.gen(function* invalidPages() {
        const hidden = { ...title, name: intent.hiddenTitle, productId: catalog.hidden };
        for (const body of [
          page(hidden),
          page(title, { items: [title, hidden] }),
          page(title, { items: [title, title] }),
          page(title, { nextCursor: catalog.hidden }),
          page(title, { total: 2 }),
          page(title, { facets: { items: [], state: 'ready' } }),
          page(title, { sort: 'TITLE_ASC' }),
          page({ ...title, privateMatch: hidden }),
          JSON.stringify({ state: 'empty_query' }),
          'not JSON',
        ]) {
          const failure = yield* Effect.flip(verifyDiscoveryListing(catalog, 'title', body));
          expect(failure.message).not.toContain(catalog.hidden);
          expect(failure.message).not.toContain(intent.hiddenTitle);
        }
        yield* Effect.flip(verifyDiscoveryListing({ ...catalog, hidden: catalog.permitted }, 'title', page(title)));
      }),
  );
});

describe('Catalog Guest fence before enrollment', () => {
  const tenantId = randomUUID();
  const epochs = { incarnation: randomUUID(), inventoryEpoch: '99', sourceEpoch: '9007199254740993' };
  const fence = { ...epochs, fence: { assignments: 2, hierarchy: 1 }, impacts: null, nextBoundary: null };
  it.effect('preserves bigint epochs and microsecond boundaries, omitting only an absent edge', () =>
    Effect.gen(function* preserved() {
      for (const locale of [intent.languageTag, discoveryEnglish.languageTag] as const) {
        const basis = { ...epochs, locale, schemaVersion: '1', tenantId };
        expect(yield* discoveryCatalogBasis(tenantId, fence, locale)).toStrictEqual(basis);
        const nextBoundary = '2030-01-01T00:00:00.123456Z';
        expect(yield* discoveryCatalogBasis(tenantId, { ...fence, nextBoundary }, locale)).toStrictEqual({
          ...basis,
          nextBoundary,
        });
      }
    }),
  );
  it.effect('refuses missing classification revisions, invalid epochs and malformed effective edges', () =>
    Effect.gen(function* invalidFence() {
      for (const row of [
        null,
        { ...fence, fence: null },
        { ...fence, inventoryEpoch: '-1' },
        { ...fence, nextBoundary: 'soon' },
      ]) {
        yield* Effect.flip(discoveryCatalogBasis(tenantId, row, intent.languageTag));
      }
    }),
  );
});
