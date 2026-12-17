import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { GuestStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { Schema } from 'effect';

/** One page of candidates or of served members. The owner checks them in one indexed join, never per Product. */
export const MAX_GUEST_COVERAGE_PAGE_PRODUCTS = 30;

const sliceFields = GuestStorefrontDiscoveryContextRequestSchema.fields;
/** Pass explicitly to Schema decoders at coverage wire boundaries. */
export const GUEST_COVERAGE_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

/**
 * PostgreSQL and Catalog discovery treat both hex cases as one uuid. Coverage compares and orders identities
 * as text, so only the lowercase spelling PostgreSQL itself emits is a Product or a tenant here: text equality
 * is then uuid equality and one Product can never be named twice.
 */
const canonicalIdentity = Schema.makeFilter(
  (value: string) => value === value.toLowerCase() || 'An identity must use the lowercase uuid spelling',
);
const ProductIdSchema = ProductRefSchema.fields.resourceId.check(canonicalIdentity);
/** A canonical lowercase uuid, the only spelling coverage compares an owner identity in. */
export const CoverageCanonicalUuidSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity);
export const GuestCoverageProductRefSchema = Schema.Struct({
  ...ProductRefSchema.fields,
  resourceId: ProductIdSchema,
  tenantId: ProductRefSchema.fields.tenantId.check(canonicalIdentity),
});
type CoverageProductRef = typeof GuestCoverageProductRefSchema.Type;

const uniqueProducts = Schema.makeFilter(
  (productRefs: readonly CoverageProductRef[]) =>
    new Set(productRefs.map(({ resourceId, tenantId }) => `${tenantId}:${resourceId}`)).size === productRefs.length ||
    'Product references must be unique',
);
export const CoveragePageProductRefsSchema = Schema.Array(GuestCoverageProductRefSchema).check(
  Schema.isMaxLength(MAX_GUEST_COVERAGE_PAGE_PRODUCTS),
  uniqueProducts,
);

/**
 * Owner stamps are compared for equality. Only the Catalog basis stamp is parsed, with
 * `parseCatalogSearchBasisStamp`, and only at Assortment's Catalog adapter.
 */
const postgresText = Schema.makeFilter(
  (value: string) =>
    (!value.includes('\u0000') && value.isWellFormed()) || 'Coverage text must be well-formed Unicode without NUL',
);
const StampSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isTrimmed(),
  postgresText,
);
const SliceBasisKeySchema = StampSchema.pipe(Schema.brand('GuestCoverageSliceBasisKey'));
export const GuestCoverageSetIdSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity).pipe(
  Schema.brand('GuestCoverageSetId'),
);
export type GuestCoverageSetId = typeof GuestCoverageSetIdSchema.Type;
export const GuestCoverageBuildIdSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity).pipe(
  Schema.brand('GuestCoverageBuildId'),
);
export type GuestCoverageBuildId = typeof GuestCoverageBuildIdSchema.Type;
const OrdinalSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const VersionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const GuestCoverageDigestSchema = Schema.String.check(Schema.isPattern(/^v1-[0-9a-f]{64}$/u));

/**
 * The exact Guest slice a set is built for. Tenant and selling Legal Entity are never payload: they come from
 * the verified workload (build) or from the admitted storefront actor (verify).
 */
export const GuestCoverageSliceSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  languageTag: sliceFields.languageTag,
  marketId: sliceFields.marketId.schema.check(postgresText),
  storefrontAppId: sliceFields.storefrontAppId,
});
export type GuestCoverageSlice = typeof GuestCoverageSliceSchema.Type;

const validity = { validFrom: Schema.DateTimeUtcFromString, validUntil: Schema.DateTimeUtcFromString };
const orderedValidity = Schema.makeFilter(
  (interval: {
    readonly validFrom: Schema.Schema.Type<typeof validity.validFrom>;
    readonly validUntil: Schema.Schema.Type<typeof validity.validUntil>;
  }) =>
    interval.validFrom.epochMilliseconds < interval.validUntil.epochMilliseconds ||
    'A validity interval must start before its exclusive end',
);

/**
 * The owner-issued seal of one set of exact positive Product proofs. It is a stamp, not a grant: it names the
 * set and the bases it was proven on, and is only ever usable through `verify-guest-discovery-coverage`.
 * `validUntil` is exclusive.
 */
export const GuestCoverageSealSchema = Schema.Struct({
  catalogBasis: StampSchema,
  classificationBasis: StampSchema,
  digest: GuestCoverageDigestSchema,
  policyEpoch: StampSchema,
  setId: GuestCoverageSetIdSchema,
  sliceBasisKey: SliceBasisKeySchema,
  ...validity,
}).check(orderedValidity);
export type GuestCoverageSeal = typeof GuestCoverageSealSchema.Type;

/** Catalog orders its inventory by Product identity; canonical UUID text sorts the same way. */
const precedes = (left: string, right: string): boolean => left < right;
interface PageInterval {
  readonly afterProductId?: string;
  readonly terminal: boolean;
  readonly throughProductId?: string;
}
const forwardInterval = Schema.makeFilter((interval: PageInterval) => {
  if (interval.throughProductId === undefined) {
    return interval.terminal || 'Only the exhausted end of the Catalog cover may have no last Product';
  }
  return (
    interval.afterProductId === undefined ||
    precedes(interval.afterProductId, interval.throughProductId) ||
    'A page interval must move forward'
  );
});
const intervalEnd = { terminal: Schema.Boolean, throughProductId: Schema.optionalKey(ProductIdSchema) };

/**
 * The Catalog inventory interval a staged page covers, exactly as Catalog attested it: from the root or after
 * a Product, through a last Product. `terminal` is Catalog's exhausted suffix. Only a terminal interval may
 * have no last Product: an empty Catalog is a terminal root, and an exhausted empty suffix is terminal AFTER.
 */
export const GuestCoveragePageIntervalSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('root'), ...intervalEnd }).check(forwardInterval),
  Schema.Struct({ afterProductId: ProductIdSchema, kind: Schema.Literal('after'), ...intervalEnd }).check(
    forwardInterval,
  ),
]);
export type GuestCoveragePageInterval = typeof GuestCoveragePageIntervalSchema.Type;

const begin = Schema.Literal('BEGIN');
const page = Schema.Literal('PAGE');
const patch = Schema.Literal('PATCH');
const seal = Schema.Literal('SEAL');
const status = Schema.Literal('STATUS');
const sealed = Schema.Literal('SEALED');
const staged = Schema.Literal('STAGED');
const rejected = Schema.Literal('REJECTED');
const current = Schema.Literal('CURRENT');
const stale = Schema.Literal('STALE');
const unverifiable = Schema.Literal('UNVERIFIABLE');

const SealReferenceSchema = Schema.Struct({
  digest: GuestCoverageDigestSchema,
  setId: GuestCoverageSetIdSchema,
});

const insideInterval = (interval: GuestCoveragePageInterval, productId: string): boolean =>
  interval.throughProductId !== undefined &&
  !precedes(interval.throughProductId, productId) &&
  (interval.kind === 'root' || precedes(interval.afterProductId, productId));
const productsInsideInterval = Schema.makeFilter(
  (staging: { readonly interval: GuestCoveragePageInterval; readonly productRefs: readonly CoverageProductRef[] }) =>
    staging.productRefs.every(({ resourceId }) => insideInterval(staging.interval, resourceId)) ||
    'Staged Products must lie inside the page interval',
);

/**
 * One protected build operation of the projection workload. BEGIN opens a staged build on an expected Catalog
 * basis; PAGE stages one ordered Catalog page (an empty page still records its interval); SEAL closes the chain
 * and names the page count and the last Product of the terminal page (absent when that page was empty); STATUS
 * reports whether a seal is current.
 *
 * PATCH catches a sealed set up to a new Catalog basis with the changed Products. A catch-up is a chain of
 * parts like a build: every part is staged and only the terminal part issues the new seal, so no seal on the
 * new basis ever omits a changed Product of a longer catch-up.
 *
 * The audience of a build is its slice: BEGIN, PATCH and STATUS name it, PAGE and SEAL continue the stored build.
 */
export const coverageBuildRequestSchema = <Slice extends Schema.Top>(slice: Slice) =>
  Schema.Union([
    Schema.Struct({
      buildId: GuestCoverageBuildIdSchema,
      buildVersion: VersionSchema,
      catalogBasis: StampSchema,
      slice,
      step: begin,
    }),
    Schema.Struct({
      buildId: GuestCoverageBuildIdSchema,
      catalogBasis: StampSchema,
      interval: GuestCoveragePageIntervalSchema,
      pageOrdinal: OrdinalSchema,
      productRefs: CoveragePageProductRefsSchema,
      step: page,
    }).check(
      productsInsideInterval,
      Schema.makeFilter(
        ({ interval, pageOrdinal }) =>
          (pageOrdinal === 0) === (interval.kind === 'root') || 'Only page zero is the root',
      ),
    ),
    Schema.Struct({
      buildVersion: VersionSchema,
      catalogBasis: StampSchema,
      partOrdinal: OrdinalSchema,
      patchId: GuestCoverageBuildIdSchema,
      previous: SealReferenceSchema,
      productRefs: CoveragePageProductRefsSchema,
      slice,
      step: patch,
      terminal: Schema.Boolean,
    }),
    Schema.Struct({
      buildId: GuestCoverageBuildIdSchema,
      catalogBasis: StampSchema,
      pageCount: VersionSchema,
      step: seal,
      throughProductId: Schema.optionalKey(ProductIdSchema),
    }),
    Schema.Struct({
      seal: SealReferenceSchema,
      slice,
      step: status,
    }),
  ]).annotate({ parseOptions: GUEST_COVERAGE_PARSE_OPTIONS });

export const GuestCoverageBuildRequestSchema = coverageBuildRequestSchema(GuestCoverageSliceSchema);
export type GuestCoverageBuildRequest = typeof GuestCoverageBuildRequestSchema.Type;

/**
 * Why the owner did not advance a build. No reason names a Product or a rule. BUILD_INCONSISTENT: the staged
 * evidence is not one set of exact proofs, start a new build. NO_COMMON_INTERVAL: a policy boundary cuts the
 * build, start a new build after it. BASIS_CHANGED: an owner basis moved under the build, rebuild now.
 */
export const GuestCoverageBuildRejectionSchema = Schema.Literals([
  'BASIS_CHANGED',
  'BUILD_INCONSISTENT',
  'BUILD_SEALED',
  'BUILD_UNKNOWN',
  'CLASSIFICATION_UNAVAILABLE',
  'COVER_INCOMPLETE',
  'NO_COMMON_INTERVAL',
  'PAGE_OUT_OF_ORDER',
  'POLICY_UNAVAILABLE',
  'SLICE_NOT_APPLICABLE',
]);
export type GuestCoverageBuildRejection = typeof GuestCoverageBuildRejectionSchema.Type;

/**
 * Nothing is usable before a SEALED outcome. A staged page returns the exact Products it proved positive so the
 * worker can prepare their documents; a Product that is absent is an internal omission, never a stated DENY.
 */
export const GuestCoverageBuildResponseSchema = Schema.Union([
  Schema.Struct({
    buildId: GuestCoverageBuildIdSchema,
    outcome: Schema.Literal('STARTED'),
    sliceBasisKey: SliceBasisKeySchema,
    step: begin,
  }),
  Schema.Struct({
    buildId: GuestCoverageBuildIdSchema,
    includedProductRefs: CoveragePageProductRefsSchema,
    outcome: staged,
    pageOrdinal: OrdinalSchema,
    step: page,
  }),
  Schema.Struct({
    includedProductRefs: CoveragePageProductRefsSchema,
    outcome: staged,
    partOrdinal: OrdinalSchema,
    patchId: GuestCoverageBuildIdSchema,
    step: patch,
  }),
  Schema.Struct({
    includedProductRefs: CoveragePageProductRefsSchema,
    outcome: sealed,
    seal: GuestCoverageSealSchema,
    step: patch,
  }),
  Schema.Struct({ outcome: sealed, seal: GuestCoverageSealSchema, step: seal }),
  Schema.Struct({ outcome: current, seal: GuestCoverageSealSchema, step: status }),
  Schema.Struct({ outcome: Schema.Union([stale, unverifiable]), step: status }),
  Schema.Struct({
    outcome: rejected,
    reason: GuestCoverageBuildRejectionSchema,
    step: Schema.Union([begin, page, patch, seal]),
  }),
]);
export type GuestCoverageBuildResponse = typeof GuestCoverageBuildResponseSchema.Type;

/**
 * Live check of a response against the admitted Guest. Zero members is legal: a zero-hit answer is still an
 * answer about the whole set. The storefront, tenant and seller come from the relayed storefront actor.
 *
 * `requestedMarketId` is the Guest's own market selection, absent when the Guest took the storefront default.
 * The owner admits the Guest again with exactly that selection, so a default that moved since admission is
 * seen. `marketId` is the market of the slice the answer was served from; the admitted market must equal it
 * and the market of the sealed set.
 */
export const GuestCoverageVerifyRequestSchema = Schema.Struct({
  channel: GuestCoverageSliceSchema.fields.channel,
  languageTag: GuestCoverageSliceSchema.fields.languageTag,
  marketId: GuestCoverageSliceSchema.fields.marketId,
  productRefs: CoveragePageProductRefsSchema,
  requestedMarketId: Schema.optionalKey(GuestCoverageSliceSchema.fields.marketId),
  seal: GuestCoverageSealSchema,
}).check(
  Schema.makeFilter(
    (request) =>
      request.requestedMarketId === undefined ||
      request.requestedMarketId === request.marketId ||
      'An explicit market selection is never served from the slice of another market',
  ),
);
export type GuestCoverageVerifyRequest = typeof GuestCoverageVerifyRequestSchema.Type;

/**
 * The whole answer is CURRENT for an interval, or it is not. The response never carries a count, a Product, or
 * which check failed.
 */
export const GuestCoverageVerifyResponseSchema = Schema.Union([
  Schema.Struct({ status: current, ...validity }).check(orderedValidity),
  Schema.Struct({
    rejectedProductRefs: CoveragePageProductRefsSchema,
    status: Schema.Literal('CATCHING_UP'),
    ...validity,
  }).check(orderedValidity),
  Schema.Struct({ status: stale }),
  Schema.Struct({ status: unverifiable }),
]);
export type GuestCoverageVerifyResponse = typeof GuestCoverageVerifyResponseSchema.Type;

/**
 * Search's lean live decision for one page of a lane whose seal Assortment's policy has moved past while the runner
 * reseals: the presented seal names the Guest slice (Assortment reads its own build behind it, never a caller's
 * basis), and the page's Products are decided again under the live policy, exactly as `verify-guest-discovery-coverage`
 * decides them when the policy epoch moved. The caller has already proved everything else about the page.
 */
export const GuestCoverageDecideNowRequestSchema = Schema.Struct({
  channel: GuestCoverageSliceSchema.fields.channel,
  languageTag: GuestCoverageSliceSchema.fields.languageTag,
  marketId: GuestCoverageSliceSchema.fields.marketId,
  productRefs: CoveragePageProductRefsSchema,
  seal: GuestCoverageSealSchema,
});
export type GuestCoverageDecideNowRequest = typeof GuestCoverageDecideNowRequestSchema.Type;

/**
 * DECIDED: the presented Products the live Guest policy admits now, the committed policy generation that decided
 * them, and the policy's next boundary when one is scheduled (exclusive). UNVERIFIABLE: the seal is not this Guest
 * slice's, or names no stored set.
 */
export const GuestCoverageDecideNowResponseSchema = Schema.Union([
  Schema.Struct({
    eligibleProductIds: Schema.Array(ProductIdSchema).check(Schema.isMaxLength(MAX_GUEST_COVERAGE_PAGE_PRODUCTS)),
    policyEpoch: StampSchema,
    status: Schema.Literal('DECIDED'),
    validUntil: Schema.optionalKey(Schema.DateTimeUtcFromString),
  }),
  Schema.Struct({ status: unverifiable }),
]);
export type GuestCoverageDecideNowResponse = typeof GuestCoverageDecideNowResponseSchema.Type;
