import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import examples from '@app/commerce-storefront-api-contracts/examples/storefront-v1.json' with { type: 'json' };
import {
  CallLimits,
  d24PageLayer,
  D24Reader,
  StorefrontOwnerFacts,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { StorefrontApplicationIdentitySchema, StorefrontRequestContextSchema } from '@app/storefront-url-contracts';
import { Layer, Schema } from 'effect';

import { decodeProfile, deploymentLayer, tenantA } from './deployment.ts';
import type { fakeNetwork } from '@app/storefront-foundation/testing';

export const productId = '11111111-1111-4111-8111-111111111111';
export const variantId = '22222222-2222-4222-8222-222222222222';
export const unitId = '33333333-3333-4333-8333-333333333333';

export const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)({
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId: tenantA,
});

export const context = (overrides: Partial<typeof StorefrontRequestContextSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(StorefrontRequestContextSchema)({
    application,
    channel: 'B2C',
    host: 'shop.example.test',
    language: 'cs-CZ',
    ...overrides,
  });

export const productRef = (tenantId: string = tenantA, resourceId: string = productId) =>
  Schema.decodeUnknownSync(ProductRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
export const variantRef = (tenantId: string = tenantA, resourceId: string = variantId) =>
  Schema.decodeUnknownSync(VariantRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.variant',
    tenantId,
  });

const ExampleRoutesSchema = Schema.Record(
  Schema.String,
  Schema.Struct({
    exchanges: Schema.Array(
      Schema.Struct({
        request: Schema.Struct({ query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
        response: Schema.Struct({ body: Schema.optionalKey(Schema.Json), status: Schema.Int }),
      }),
    ),
  }),
);
const routes = Schema.decodeUnknownSync(ExampleRoutesSchema)(examples.routes);

/** A recorded exchange of the published contract examples: the body is what the API itself documents. */
export const exampleExchange = (key: string, status: number, query?: Record<string, string>) => {
  const found = routes[key]?.exchanges.find(
    (exchange) =>
      exchange.response.status === status &&
      (query === undefined || Object.entries(query).every(([name, value]) => exchange.request.query?.[name] === value)),
  );
  if (found === undefined) {
    throw new Error(`No example for ${key} ${status}`);
  }
  return found;
};

const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

export const exampleBody = (key: string, status: number, query?: Record<string, string>) =>
  Schema.decodeUnknownSync(JsonObjectSchema)(exampleExchange(key, status, query).response.body);

/** The whole page: its own call budget, correlation id and the owner fact ports over the scripted network. */
export const pageLayer = (
  network: ReturnType<typeof fakeNetwork>,
  calls = 8,
  profile = decodeProfile(),
  response?: StorefrontPageResponse,
) => {
  const base = Layer.merge(network.layer, deploymentLayer(profile, response));
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provide(Layer.mergeAll(base, tokens, CallLimits.layer)));
  const facts = StorefrontOwnerFacts.layer.pipe(Layer.provide(Layer.merge(base, reader)));
  return Layer.mergeAll(facts, tokens, reader, d24PageLayer(calls, 'page-1'));
};
