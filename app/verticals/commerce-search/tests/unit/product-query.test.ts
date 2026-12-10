import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import {
  CoreSearchProjectionStore,
  CoreSearchQueryRuntime,
  ReadHandlerUnavailable,
  TrustedPrincipalContextSchema,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
} from '@app/core-runtime';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { productTitleProjectionRegistration } from '../../src/projection/product-title-registration.ts';
import { queryCurrentProductTitles } from '../../src/services/product-query.ts';

const tenantId = 'c0143aa8-44b3-4f4b-aedd-58258382f2ac';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:commerce.search:run:unit-test',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000003',
    tenantId,
  }),
  correlationId: 'product-search-query-test',
};
const productRef = Schema.decodeUnknownSync(ProductRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: '00000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const queryRuntime = Layer.effect(CoreSearchQueryRuntime, createCoreSearchQueryRuntime).pipe(
  Layer.provide(
    Layer.succeed(
      CoreSearchProjectionStore,
      makeInMemoryCoreSearchProjectionStore([productTitleProjectionRegistration]),
    ),
  ),
);

it.effect('reports an absent Core generation as unavailable even when the owner-safe set is empty', () =>
  Effect.gen(function* projectionUnavailable() {
    const failure = yield* queryCurrentProductTitles({ locale: 'cs', query: 'not found', scope, titles: [] }).pipe(
      Effect.flip,
    );
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }).pipe(Effect.provide(queryRuntime)),
);

it.effect('does not throw away unavailable index coverage and match a disclosed Catalog title directly', () =>
  Effect.gen(function* noCatalogSearchFallback() {
    const failure = yield* queryCurrentProductTitles({
      locale: 'cs',
      query: 'Káva',
      scope,
      titles: [{ productRef, revision: 1, title: 'Káva' }],
    }).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }).pipe(Effect.provide(queryRuntime)),
);
