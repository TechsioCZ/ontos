import { randomUUID } from 'node:crypto';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontNotFoundProblemSchema } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { StorefrontProductsDetailResponseSchema } from '../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { StorefrontProductSearchResponseSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { discoveryOwnerDiagnostic } from './commerce-search-discovery-owner-facts.mts';
import { readDiscoveryGuest } from './commerce-search-discovery-retail.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface DetailInput {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly marketId: string;
  readonly projectionRevision: string;
  readonly revokeVisibility: Effect.Effect<void, Error>;
}

const DetailProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryDetailProof'));
export type DiscoveryDetailProof = typeof DetailProof.Type;
const verified = new WeakMap<object, { readonly catalog: WeakRef<Catalog>; readonly revision: string }>();
export const isDiscoveryDetailProof = (
  proof: typeof Schema.Unknown.Type,
  catalog: Catalog,
  projectionRevision: string,
) => {
  const receipt = Schema.is(DetailProof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === projectionRevision;
};

const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const problem = Schema.decodeUnknownOption(StorefrontNotFoundProblemSchema, { onExcessProperty: 'error' });
const search = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema));
const detail = Schema.decodeUnknownOption(StorefrontProductsDetailResponseSchema, { onExcessProperty: 'error' });
const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const failure = (expected: 200 | 404, reason: string) =>
  new Error(`D24 Guest Product detail ${expected === 200 ? 'visible' : 'after revocation'}: ${reason}`);

const readDetail = Effect.fnUntraced(function* readDetail(input: DetailInput, url: string, expected: 200 | 404) {
  const correlationId = randomUUID();
  const token = Redacted.value(input.bearer);
  const response = yield* HttpClient.get(url, {
    headers: { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlationId },
  }).pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(expected, 'transport failure')),
  );
  const { headers, status } = response;
  const text = yield* response.text.pipe(Effect.mapError(() => failure(expected, 'response read failed')));
  const body = Option.getOrUndefined(json(text));
  if (status !== expected) {
    const code = body?.['code'];
    const suffix =
      Schema.is(Schema.String)(code) && Object.hasOwn(storefrontProblemCatalogue, code) ? ` (${code})` : '';
    return yield* Effect.fail(failure(expected, `expected HTTP ${expected}, received HTTP ${status}${suffix}`));
  }
  if (headers['x-correlation-id'] !== correlationId) {
    return yield* Effect.fail(failure(expected, 'correlation mismatch'));
  }
  if (
    headers['cache-control'] !== 'no-store' ||
    headers['set-cookie'] !== undefined ||
    headers['www-authenticate'] !== undefined ||
    headers['content-type']?.split(';')[0] !== (expected === 200 ? 'application/json' : 'application/problem+json')
  ) {
    return yield* Effect.fail(failure(expected, 'invalid response headers'));
  }
  if (body === undefined) {
    return yield* Effect.fail(failure(expected, 'invalid JSON object'));
  }
  const fields = [
    ...Object.values(headers),
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(body).pipe(
      Effect.mapError(() => failure(expected, 'body encoding failed')),
    ),
  ];
  const privateValues = [token, input.catalog.hidden, input.catalog.hiddenVariant, intent.hiddenTitle];
  if (privateValues.some((value) => fields.some((field) => field.includes(value)))) {
    return yield* Effect.fail(failure(expected, 'privacy violation'));
  }
  return { body, correlationId };
});

export const runDiscoveryDetail = Effect.fn('Discovery.runDetail')(function* runDetail(input: DetailInput) {
  const { catalog, d24BaseUrl, marketId, projectionRevision } = input;
  const { exactSku, title } = yield* readDiscoveryGuest(input);
  yield* verifyDiscoveryListing(catalog, 'exactSku', exactSku.body);
  yield* verifyDiscoveryListing(catalog, 'title', title.body);
  const answer = Option.getOrUndefined(search(title.body));
  const hit = answer?.state === 'results' ? answer.items[0] : undefined;
  if (hit === undefined) {
    return yield* Effect.fail(failure(200, 'missing Search hit'));
  }
  const query = new URLSearchParams({ locale: intent.languageTag, marketId });
  const url = `${d24BaseUrl}/storefront/v1/products/${hit.productId}?${query}`;
  const visible = yield* readDetail(input, url, 200);
  const product = Option.getOrUndefined(detail(visible.body));
  if (
    product?.productId !== hit.productId ||
    product.locale !== intent.languageTag ||
    product.name !== hit.name ||
    product.description !== undefined ||
    product.notices.length !== 0 ||
    product.variants.length !== 1 ||
    product.variants[0]?.variantId !== catalog.permittedVariant
  ) {
    return yield* Effect.fail(failure(200, 'product body mismatch'));
  }

  // A Search hit is a selector, not authority. Replay it even if Search has already caught up.
  yield* input.revokeVisibility.pipe(
    Effect.mapError((error) => new Error(discoveryOwnerDiagnostic(error) ?? 'D24 Guest: visibility revocation failed')),
  );
  const refused = yield* readDetail(input, url, 404);
  const code = 'PRODUCT_NOT_FOUND_OR_VISIBLE';
  const entry = storefrontProblemCatalogue[code];
  const refusal = Option.getOrUndefined(problem(refused.body));
  if (
    refusal?.code !== code ||
    refusal.correlationId !== refused.correlationId ||
    refusal.messageKey !== entry.messageKey ||
    refusal.detail !== entry.csCZ ||
    refusal.title !== 'product not found or visible' ||
    refusal.type !== 'https://ontos.dev/problems/commerce-storefront/product-not-found-or-visible'
  ) {
    return yield* Effect.fail(failure(404, 'refusal body mismatch'));
  }
  const proof = DetailProof.make(Object.freeze({}));
  verified.set(proof, { catalog: new WeakRef(catalog), revision: projectionRevision });
  return proof;
});
