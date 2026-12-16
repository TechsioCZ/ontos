/**
 * The hosts the storefront's own application is bound to now (ADR-0037, amendment of 11 December 2026). A storefront
 * backend reads it with its own credential to prove that the hostname it serves, its configuration and the client
 * credential the API verified all name the same application and Tenant. The Storefront Registry answers it for the
 * credential's own binding; no parameter names another application, host or Tenant, so no other one can be read.
 */
import { StorefrontContentUseKeySchema } from './product-content.ts';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { subjectTextCodes, subjectOperations } from './contents.ts';
import { edgeTest, publicRead, PRODUCT_LISTING } from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** The Registry's read of the hosts of the calling client's own application. */
export const STOREFRONT_APPLICATION_HOSTS = 'commerce.storefront-registry.api.storefront-application-hosts';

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

/** The public answer: declare allowlisted fields here, never an owner schema. */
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
const publicTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('HOMEPAGE') }),
  Schema.Struct({
    kind: Schema.Literal('PRODUCT'),
    productId: Schema.toEncoded(identifier.pipe(Schema.brand('ProductId'))),
  }),
  Schema.Struct({
    categoryId: Schema.toEncoded(identifier.pipe(Schema.brand('CategoryId'))),
    kind: Schema.Literal('PRODUCT_CATEGORY'),
  }),
  Schema.Struct({
    contentId: Schema.toEncoded(identifier.pipe(Schema.brand('ContentId'))),
    contentScope: Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']),
    kind: Schema.Literal('CONTENT'),
    productId: Schema.optionalKey(Schema.toEncoded(identifier.pipe(Schema.brand('ProductId')))),
    useKey: StorefrontContentUseKeySchema,
  }),
]);

const variantId = Schema.toEncoded(identifier.pipe(Schema.brand('VariantId')));
export const MAXIMUM_ADDRESS_ALTERNATES = 8;
export const StorefrontAddressQuerySchema = Schema.Struct({
  alternates: Schema.optionalKey(Schema.Literal('true')),
  bindingSnapshot: Schema.optionalKey(bindingSnapshot),
  hintVariantId: Schema.optionalKey(variantId),
  host: Schema.optionalKey(StorefrontHostBindingSchema.fields.host),
  language: addressLanguage,
  marketId: Schema.optionalKey(Schema.toEncoded(identifier.pipe(Schema.brand('MarketId')))),
  path: Schema.optionalKey(addressPath),
  target: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  variantId: Schema.optionalKey(variantId),
});
export type StorefrontAddressQuery = typeof StorefrontAddressQuerySchema.Type;
export const StorefrontAddressResponseSchema = Schema.Union([
  Schema.TaggedStruct('UNKNOWN', {}),
  Schema.TaggedStruct('GONE', {}),
  Schema.TaggedStruct('FOUND', {
    alternates: Schema.optionalKey(
      Schema.Struct({
        entries: Schema.Array(
          Schema.Struct({
            host: StorefrontHostBindingSchema.fields.host,
            language: addressLanguage,
            path: addressPath,
          }),
        ).check(Schema.isMaxLength(MAXIMUM_ADDRESS_ALTERNATES)),
        revision: Schema.Int.check(Schema.isGreaterThan(0)),
        status: Schema.Literals(['COMPLETE', 'LIMIT_REACHED', 'UNAVAILABLE']),
      }),
    ),
    disposition: Schema.Literals(['CANONICAL', 'PERMANENT', 'TEMPORARY']),
    host: StorefrontHostBindingSchema.fields.host,
    language: addressLanguage,
    navigationHint: Schema.optionalKey(Schema.Literals(['APPLIED', 'NOT_APPLIED'])),
    path: addressPath,
    revision: Schema.Int.check(Schema.isGreaterThan(0)),
    target: publicTarget,
    variantId: Schema.optionalKey(variantId),
  }),
]);
export type StorefrontAddressResponse = typeof StorefrontAddressResponseSchema.Type;

const hostBindingsEndpoints = [
  HttpApiEndpoint.get('resolve', '/storefront/v1/addresses', {
    error: storefrontProblemSchemas,
    query: StorefrontAddressQuerySchema,
    success: StorefrontAddressResponseSchema,
  }),
  HttpApiEndpoint.get('read', '/storefront/v1/host-bindings', {
    error: storefrontProblemSchemas,
    success: StorefrontHostBindingsResponseSchema,
  }),
] as const;

const bindingGroup = 'host-bindings';
export const HostBindingsChannelApi = HttpApi.make('HostBindingsChannelApi').add(
  HttpApiGroup.make('host-bindings')
    .add(...hostBindingsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(hostBindingsEndpoints, {
        read: publicRead({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: [
            'AUTHORIZATION_UNAVAILABLE',
            'INTERNAL_ERROR',
            'ORIGIN_NOT_ALLOWED',
            'OWNER_SERVICE_TIMEOUT',
            'REQUEST_INVALID',
            'REQUEST_LIMIT_EXCEEDED',
            'REQUEST_TOO_LARGE',
            'STOREFRONT_AUTHENTICATION_FAILED',
            'STOREFRONT_CHANNEL_FORBIDDEN',
            'STOREFRONT_CONFIGURATION_UNAVAILABLE',
            'STOREFRONT_NOT_CURRENT',
            'STOREFRONT_NOT_PERMITTED',
          ],
          ownerOperations: [STOREFRONT_APPLICATION_HOSTS],
          positive: [edgeTest(bindingGroup, 'RD-01')],
          purpose:
            'The hosts the storefront’s own application is bound to now: the application’s `storefrontAppId`, its Registry `storefrontApplicationId`, its `tenantId` and each Current host with its binding revision, ordered by `host`. A host the application released is not listed, and no host or application of another Tenant is ever answered. The read takes no parameter: any query member is `REQUEST_INVALID`. A storefront backend compares the answer with the host it serves and with its configuration before it serves a request; `STOREFRONT_NOT_CURRENT` means the application is not serving, `AUTHORIZATION_UNAVAILABLE` that the Registry cannot say.',
        }),
        resolve: publicRead({
          audience: { actors: ['guest'], channels: ['B2C'] },
          errorCodes: subjectTextCodes,
          ownerOperations: [STOREFRONT_APPLICATION_HOSTS, ...subjectOperations, PRODUCT_LISTING],
          positive: [edgeTest(bindingGroup, 'RD-02')],
          purpose:
            'Resolve an exact host and path or look up a target in the requested language. Pass routing.bindingSnapshot from the host binding read to reject changes to the current hosts or public routing during page assembly. Pass alternates=true to check up to eight other assigned languages in the same address inventory revision. COMPLETE includes only verified translations, possibly none. LIMIT_REACHED and UNAVAILABLE retain the primary and return no alternate entries. Only publish a complete set. Homepage Content uses require separate verification by the storefront. Supply either host and path together or target alone. Target references are homepage, product:<uuid> or content:<uuid>/<useKey>/<scope> with an optional /product:<uuid>. Scope is tenant, channel:B2C or storefront:B2C:<appId>. Only a currently visible representation returns its preferred host and canonical path. PERMANENT and TEMPORARY redirect directly to that address. For a Product, variantId requires exact membership in the visible detail. A missing exact Variant returns UNKNOWN. Alternatively hintVariantId reports APPLIED or NOT_APPLIED without changing the canonical address. UNKNOWN discloses nothing. GONE indicates explicit withdrawal.',
        }),
      }),
    ),
);
