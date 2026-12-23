import { SignedInStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { Schema } from 'effect';

import {
  CoverageCanonicalUuidSchema,
  CoveragePageProductRefsSchema,
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSealSchema,
  GuestCoverageSliceSchema,
  GuestCoverageVerifyResponseSchema,
  coverageBuildRequestSchema,
} from './guest-discovery-coverage.ts';

/**
 * The Party Registry Counterparty (`party.registry.counterparty`) a business buyer acts for, in the canonical
 * lowercase uuid spelling Assortment compares Binding and Boundary subjects in. It is the id Customer Context admits
 * as the Counterparty of a B2B storefront discovery; on the wire it is only a selection, never a grant.
 */
export const CounterpartyCoverageCounterpartyIdSchema = CoverageCanonicalUuidSchema.pipe(
  Schema.brand('CounterpartyCoverageCounterpartyId'),
);
export type CounterpartyCoverageCounterpartyId = typeof CounterpartyCoverageCounterpartyIdSchema.Type;

const sliceFields = GuestCoverageSliceSchema.fields;

/**
 * The exact B2B slice of ONE Counterparty a set is built for: one storefront, B2B Channel, Market and language, and
 * the one company whose Assortment the set states. Two companies never share a set. Tenant and selling Legal Entity
 * are never payload: they come from the verified workload (build) or the admitted storefront actor (verify).
 */
export const CounterpartyCoverageSliceSchema = Schema.Struct({
  channel: Schema.Literal('B2B'),
  counterpartyId: CounterpartyCoverageCounterpartyIdSchema,
  languageTag: sliceFields.languageTag,
  marketId: sliceFields.marketId,
  storefrontAppId: sliceFields.storefrontAppId,
});
export type CounterpartyCoverageSlice = typeof CounterpartyCoverageSliceSchema.Type;

/**
 * One protected build operation for a Counterparty set, with exactly the steps, paging (at most
 * `MAX_GUEST_COVERAGE_PAGE_PRODUCTS` Products per page) and answers of the Guest build. Only the slice differs.
 */
export const CounterpartyCoverageBuildRequestSchema = coverageBuildRequestSchema(CounterpartyCoverageSliceSchema);
export type CounterpartyCoverageBuildRequest = typeof CounterpartyCoverageBuildRequestSchema.Type;

/** The seal, rejections and STATUS answers are the Guest build's; a Counterparty seal is usable for its company only. */
export const CounterpartyCoverageBuildResponseSchema = GuestCoverageBuildResponseSchema;
export type CounterpartyCoverageBuildResponse = typeof CounterpartyCoverageBuildResponseSchema.Type;

/**
 * Live check of one answer page for the business buyer Customer Context admits with `discoveryProof`. The owner admits
 * the buyer again, and the set holds only when that admission names exactly `counterpartyId`, the storefront, Market,
 * language and seller the set was sealed for. Zero Products is legal: the answer is about the whole set.
 */
export const CounterpartyCoverageVerifyRequestSchema = Schema.Struct({
  channel: CounterpartyCoverageSliceSchema.fields.channel,
  counterpartyId: CounterpartyCoverageCounterpartyIdSchema,
  discoveryProof: SignedInStorefrontDiscoveryContextRequestSchema.fields.discoveryProof,
  languageTag: CounterpartyCoverageSliceSchema.fields.languageTag,
  marketId: CounterpartyCoverageSliceSchema.fields.marketId,
  productRefs: CoveragePageProductRefsSchema,
  seal: GuestCoverageSealSchema,
}).annotate({ parseOptions: GUEST_COVERAGE_PARSE_OPTIONS });
export type CounterpartyCoverageVerifyRequest = typeof CounterpartyCoverageVerifyRequestSchema.Type;

/** A complete, bounded company publication and its currently admitted subset, never a page-only rejection list. */
export const CounterpartyCoverageVerifyResponseSchema = Schema.Union([
  GuestCoverageVerifyResponseSchema,
  Schema.Struct({
    eligible: CoveragePageProductRefsSchema,
    policyEpoch: GuestCoverageSealSchema.fields.policyEpoch,
    published: CoveragePageProductRefsSchema,
    status: Schema.Literal('RESTRICTED'),
    validFrom: Schema.DateTimeUtcFromString,
    validUntil: Schema.DateTimeUtcFromString,
  }).check(
    Schema.makeFilter(
      ({ eligible, published, validFrom, validUntil }) =>
        validFrom.epochMilliseconds < validUntil.epochMilliseconds &&
        published.length > 0 &&
        eligible.every((ref) =>
          published.some((member) => member.resourceId === ref.resourceId && member.tenantId === ref.tenantId),
        ),
    ),
  ),
]);
export type CounterpartyCoverageVerifyResponse = typeof CounterpartyCoverageVerifyResponseSchema.Type;
