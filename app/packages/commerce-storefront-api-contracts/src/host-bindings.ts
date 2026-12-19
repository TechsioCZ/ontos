import { Schema, SchemaTransformation, Struct, Predicate } from 'effect';
import { StorefrontContentUseKeySchema, StorefrontContentSchema } from './product-content.ts';
import { StorefrontExactQuantitySchema } from './price.ts';
import {
  StorefrontProductsDetailResponseSchema,
  StorefrontProductVariantAvailabilityResponseSchema,
  StorefrontProductVariantPriceResponseSchema,
} from './product-model.ts';
import { StorefrontContextResponseSchema } from './context.ts';

const storefrontAppId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).pipe(Schema.brand('StorefrontAppId')),
);
const storefrontApplicationId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('StorefrontApplicationId')),
);
const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));

/**
 * A public hostname as the Registry stores it: dot-separated lower-case ASCII labels of letters, digits and inner
 * hyphens, no port, no trailing dot, no address literal. An internationalized name is its `xn--` form. The Registry's
 * own normalizer is stricter still (a last label with a letter, never a number), and the serving gate compares each
 * host with that normalizer, so an answer that passes this shape and not that one admits nothing.
 */
const normalizedHostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/** One host the application is bound to now; a released host is not listed. */
export const StorefrontHostBindingSchema = Schema.Struct({
  /** The normalized public hostname, in lower case without port. */
  host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253), Schema.isPattern(normalizedHostPattern)),
  /** The revision of the binding, which changes when the host is rebound. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type StorefrontHostBinding = typeof StorefrontHostBindingSchema.Type;

const segment = Schema.String.check(Schema.isMaxLength(35), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));
const tag = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64));
const bindingSnapshot = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const publicRouting = Schema.Struct({
  bindingSnapshot: Schema.optionalKey(bindingSnapshot),
  defaultLanguage: Schema.optionalKey(tag),
  indexable: Schema.Boolean,
  languages: Schema.Array(
    Schema.Struct({
      catalogLocale: tag,
      language: tag,
      namespaces: Schema.Struct({ content: segment, product: segment, productCategory: segment }),
      preferredHost: StorefrontHostBindingSchema.fields.host,
      urlSegment: Schema.optionalKey(segment),
    }),
  ),
  variantParameter: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z0-9_.-]+$/u)),
  ),
  xDefaultLanguage: Schema.optionalKey(tag),
});

/** Internal routing snapshot. Never include the binding in a public resource response. */
export const StorefrontHostBindingsResponseSchema = Schema.Struct({
  /** The Current bound hosts of the application, ordered by `host`. Empty: the application holds none now. */
  hosts: Schema.Array(StorefrontHostBindingSchema),
  /** Only enabled routes whose preferred host is current. No unpublished address inventory. */
  routing: Schema.optionalKey(publicRouting),
  /** The application as its registration names it. */
  storefrontAppId,
  /** The application's identity in the Registry. */
  storefrontApplicationId,
  /** The Tenant of the credential, which the application belongs to. */
  tenantId,
});
export type StorefrontHostBindingsResponse = typeof StorefrontHostBindingsResponseSchema.Type;

const identifier = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const addressPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048));
const addressLanguage = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64));
const contentScope = Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']);
const home = Schema.Struct({ kind: Schema.Literal('HOMEPAGE') });
const product = Schema.Struct({
  kind: Schema.Literal('PRODUCT'),
  productId: Schema.toEncoded(identifier.pipe(Schema.brand('ProductId'))),
});
const article = Schema.Struct({
  contentId: Schema.toEncoded(identifier.pipe(Schema.brand('ContentId'))),
  contentScope,
  kind: Schema.Literal('CONTENT'),
  productId: identifier.pipe(Schema.brand('ProductId'), Schema.toEncoded, Schema.optionalKey),
  useKey: StorefrontContentUseKeySchema,
});
const publicTarget = Schema.Union([
  home,
  product,
  article,
  Schema.Struct({
    categoryId: Schema.toEncoded(identifier.pipe(Schema.brand('CategoryId'))),
    kind: Schema.Literal('PRODUCT_CATEGORY'),
  }),
]);

const variantId = Schema.toEncoded(identifier.pipe(Schema.brand('VariantId')));
export const MAXIMUM_ADDRESS_ALTERNATES = 8;
export const MAXIMUM_HOMEPAGE_USES = 14;
export const StorefrontPageQuerySchema = Schema.Struct({
  hintVariantId: Schema.optionalKey(variantId),
  homepageUses: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1847))),
  host: StorefrontHostBindingSchema.fields.host,
  includeHomepage: Schema.optionalKey(Schema.Literal('true')),
  language: Schema.optionalKey(addressLanguage),
  marketId: identifier.pipe(Schema.brand('MarketId'), Schema.toEncoded, Schema.optionalKey),
  path: Schema.optionalKey(addressPath),
  productUses: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1055))),
  quantity: Schema.optionalKey(StorefrontExactQuantitySchema),
  resource: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  sellingLegalEntityId: identifier.pipe(Schema.brand('SellingLegalEntityId'), Schema.toEncoded, Schema.optionalKey),
  variantId: Schema.optionalKey(variantId),
});
export type StorefrontPageQuery = typeof StorefrontPageQuerySchema.Type;
export const StorefrontPublicPathSchema = addressPath.check(Schema.isPattern(/^\//u));
export const localizedSelectors = {
  homepageUses: StorefrontPageQuerySchema.fields.homepageUses,
  host: Schema.optionalKey(StorefrontHostBindingSchema.fields.host),
  includeHomepage: StorefrontPageQuerySchema.fields.includeHomepage,
  sellingLegalEntityId: StorefrontPageQuerySchema.fields.sellingLegalEntityId,
};
const query = StorefrontPageQuerySchema.fields;
const commonQuery = {
  homepageUses: query.homepageUses,
  host: query.host,
  language: query.language,
  marketId: query.marketId,
  path: query.path,
  sellingLegalEntityId: query.sellingLegalEntityId,
};
export const HomepageQuerySchema = Schema.Struct({
  ...commonQuery,
  resource: Schema.optionalKey(Schema.Literal('homepage')),
});
export const LocalizedArticleQuerySchema = Schema.Struct({
  ...commonQuery,
  includeHomepage: query.includeHomepage,
  resource: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^content:.+/u), Schema.isMaxLength(1024))),
});
export const LocalizedProductQuerySchema = Schema.Struct({
  ...query,
  resource: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^product:.+/u), Schema.isMaxLength(1024))),
});

const purchase = Schema.Struct({
  availability: StorefrontProductVariantAvailabilityResponseSchema,
  price: StorefrontProductVariantPriceResponseSchema,
});
const alternates = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      host: StorefrontHostBindingSchema.fields.host,
      language: addressLanguage,
      path: addressPath,
      url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2400))),
    }),
  ).check(Schema.isMaxLength(MAXIMUM_ADDRESS_ALTERNATES)),
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  status: Schema.Literals(['COMPLETE', 'LIMIT_REACHED', 'UNAVAILABLE']),
});
const canonicalUrl = Schema.String.check(Schema.isMaxLength(2400));
/** Verified self links for existing identifier-based item reads; absent only without a public address. */
export const StorefrontResourceUrlFields = {
  alternates: Schema.optionalKey(alternates),
  canonicalUrl: Schema.optionalKey(canonicalUrl),
};
// A campaign or historical alias outside the resource's namespace can only release a verified redirect.
const redirect = Schema.TaggedStruct('REDIRECT', {
  canonicalUrl,
  disposition: Schema.Literals(['TEMPORARY', 'PERMANENT']),
  host: StorefrontHostBindingSchema.fields.host,
  language: addressLanguage,
  path: addressPath,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
});
export const StorefrontAddressResponseSchema = Schema.Union([
  Schema.TaggedStruct('UNKNOWN', {}),
  Schema.TaggedStruct('GONE', {}),
  Schema.TaggedStruct('FOUND', {
    alternates: Schema.optionalKey(alternates),
    canonicalUrl: Schema.optionalKey(canonicalUrl),
    content: Schema.optionalKey(StorefrontContentSchema),
    disposition: Schema.Literals(['CANONICAL', 'PERMANENT', 'TEMPORARY']),
    homepage: Schema.optionalKey(
      Schema.Struct({
        host: StorefrontHostBindingSchema.fields.host,
        path: addressPath,
      }),
    ),
    host: StorefrontHostBindingSchema.fields.host,
    language: addressLanguage,
    navigationHint: Schema.optionalKey(Schema.Literals(['APPLIED', 'NOT_APPLIED'])),
    path: addressPath,
    product: Schema.optionalKey(StorefrontProductsDetailResponseSchema),
    purchase: Schema.optionalKey(purchase),
    revision: Schema.Int.check(Schema.isGreaterThan(0)),
    target: publicTarget,
    texts: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          content: StorefrontContentSchema,
          contentScope,
        }),
      ).check(Schema.isMaxLength(MAXIMUM_HOMEPAGE_USES)),
    ),
    variantId: Schema.optionalKey(variantId),
  }),
  redirect,
]);
export type StorefrontAddressResponse = typeof StorefrontAddressResponseSchema.Type;

const shared = {
  catalogLocale: Schema.optionalKey(tag),
  context: StorefrontContextResponseSchema,
  hostRevision: StorefrontHostBindingSchema.fields.revision,
  indexable: Schema.Boolean,
  variantParameter: publicRouting.fields.variantParameter,
  xDefaultLanguage: publicRouting.fields.xDefaultLanguage,
};
const pageResponse = Schema.Struct({
  ...shared,
  page: StorefrontAddressResponseSchema,
});
export type StorefrontPageResponse = typeof pageResponse.Type;
export interface StorefrontPageCodec extends Schema.Codec<StorefrontPageResponse, typeof pageResponse.Encoded> {
  readonly fields: typeof pageResponse.fields;
}
export const StorefrontPageResponseSchema: StorefrontPageCodec = pageResponse;

const [unknown, gone, found] = StorefrontAddressResponseSchema.members;
const routeFields = {
  alternates,
  canonicalUrl,
  disposition: found.fields.disposition,
  host: found.fields.host,
  language: found.fields.language,
  path: found.fields.path,
  revision: found.fields.revision,
};
const localizedProduct = Schema.Struct({
  ...shared,
  page: Schema.Union([
    unknown,
    gone,
    redirect,
    Schema.TaggedStruct('FOUND', {
      ...routeFields,
      homepage: found.fields.homepage,
      navigationHint: found.fields.navigationHint,
      product: StorefrontProductsDetailResponseSchema,
      purchase: found.fields.purchase,
      target: product,
      texts: found.fields.texts,
      variantId: found.fields.variantId,
    }),
  ]),
});
const localizedArticle = Schema.Struct({
  ...shared,
  page: Schema.Union([
    unknown,
    gone,
    redirect,
    Schema.TaggedStruct('FOUND', {
      ...routeFields,
      content: StorefrontContentSchema,
      homepage: found.fields.homepage,
      target: article,
    }),
  ]),
});
const homepage = Schema.Struct({
  ...shared,
  page: Schema.Union([
    unknown,
    gone,
    redirect,
    Schema.TaggedStruct('FOUND', {
      ...routeFields,
      target: home,
      texts: found.fields.texts,
    }),
  ]),
});
export type LocalizedProductResponse = typeof localizedProduct.Type;
export type LocalizedArticleResponse = typeof localizedArticle.Type;
export type HomepageResponse = typeof homepage.Type;

// The storefront renderer uses a common routing model internally. Each HTTP resource
// exposes only its own representation and derives its identity from the returned record.
const metadata = [
  'catalogLocale',
  'context',
  'hostRevision',
  'indexable',
  'variantParameter',
  'xDefaultLanguage',
] as const;
const outcomes = [
  Schema.TaggedStruct('UNKNOWN', shared),
  Schema.TaggedStruct('GONE', shared),
  Schema.Struct({ ...shared, ...redirect.fields }),
] as const;
const routed = { ...shared, ...routeFields };
const productWire = Schema.Union([
  ...outcomes,
  Schema.TaggedStruct('FOUND', {
    ...routed,
    homepage: found.fields.homepage,
    navigationHint: found.fields.navigationHint,
    product: StorefrontProductsDetailResponseSchema,
    purchase: found.fields.purchase,
    texts: found.fields.texts,
    variantId: found.fields.variantId,
  }),
]);
const articleWire = Schema.Union([
  ...outcomes,
  Schema.TaggedStruct('FOUND', {
    ...routed,
    content: StorefrontContentSchema,
    contentScope,
    homepage: found.fields.homepage,
    productId: article.fields.productId,
  }),
]);
const collectionWire = Schema.Union([
  ...outcomes,
  Schema.TaggedStruct('FOUND', {
    ...routed,
    entries: Schema.Array(Schema.Struct({ content: StorefrontContentSchema, contentScope })).check(
      Schema.isMaxLength(MAXIMUM_HOMEPAGE_USES),
    ),
  }),
]);
const outcome = (value: (typeof outcomes)[number]['Type']) => ({
  ...Struct.pick(value, metadata),
  page: Predicate.isTagged(value, 'REDIRECT') ? Struct.omit(value, metadata) : { _tag: value._tag },
});
export const LocalizedProductResponseSchema: Schema.Codec<LocalizedProductResponse, typeof productWire.Encoded> =
  productWire.pipe(
    Schema.decodeTo(
      Schema.toType(localizedProduct),
      SchemaTransformation.transform({
        decode: (value): LocalizedProductResponse => {
          if (!Predicate.isTagged(value, 'FOUND')) {
            return outcome(value);
          }
          return {
            ...Struct.pick(value, metadata),
            page: { ...Struct.omit(value, metadata), target: { kind: 'PRODUCT', productId: value.product.productId } },
          };
        },
        encode: ({ page, ...base }) => {
          if (!Predicate.isTagged(page, 'FOUND')) {
            return { ...base, ...page };
          }
          return { ...base, ...Struct.omit(page, ['target']) };
        },
      }),
    ),
  );
export const LocalizedArticleResponseSchema: Schema.Codec<LocalizedArticleResponse, typeof articleWire.Encoded> =
  articleWire.pipe(
    Schema.decodeTo(
      Schema.toType(localizedArticle),
      SchemaTransformation.transform({
        decode: (value): LocalizedArticleResponse => {
          if (!Predicate.isTagged(value, 'FOUND')) {
            return outcome(value);
          }
          const { contentScope: scope, productId, ...row } = Struct.omit(value, metadata);
          const target = {
            contentId: value.content.contentId,
            contentScope: scope,
            kind: 'CONTENT' as const,
            useKey: value.content.useKey,
          };
          return {
            ...Struct.pick(value, metadata),
            page: { ...row, target: productId === undefined ? target : { ...target, productId } },
          };
        },
        encode: ({ page, ...base }) => {
          if (!Predicate.isTagged(page, 'FOUND')) {
            return { ...base, ...page };
          }
          const { target, ...row } = page;
          const item = { ...base, ...row, contentScope: target.contentScope };
          return target.productId === undefined ? item : { ...item, productId: target.productId };
        },
      }),
    ),
  );
export const HomepageResponseSchema: Schema.Codec<HomepageResponse, typeof collectionWire.Encoded> =
  collectionWire.pipe(
    Schema.decodeTo(
      Schema.toType(homepage),
      SchemaTransformation.transform({
        decode: (value): HomepageResponse => {
          if (!Predicate.isTagged(value, 'FOUND')) {
            return outcome(value);
          }
          const { entries, ...row } = Struct.omit(value, metadata);
          return { ...Struct.pick(value, metadata), page: { ...row, target: { kind: 'HOMEPAGE' }, texts: entries } };
        },
        encode: ({ page, ...base }) => {
          if (!Predicate.isTagged(page, 'FOUND')) {
            return { ...base, ...page };
          }
          const { texts, ...row } = Struct.omit(page, ['target']);
          return { ...base, ...row, entries: texts ?? [] };
        },
      }),
    ),
  );
