import { RetailPriceCohortSchema } from '@app/commerce-search-contracts/domain/retail-price-order';
import { StorefrontListingResultsSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import { RetailListingPricingSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type {
  RetailListingPricing,
  StorefrontProductSearchResponseSchema,
} from '@app/commerce-search-contracts/storefront-product-search';
import { Schema, Struct } from 'effect';

type Listing = typeof StorefrontProductSearchResponseSchema.Type;
const samePage = Schema.toEquivalence(StorefrontListingResultsSchema);
const { catalog, context } = RetailListingPricingSchema.fields;
const sameScope = Schema.toEquivalence(
  Schema.Struct(Struct.omit(context.fields, ['evaluatedAt', 'nextApplicabilityBoundary'])),
);
// The decoded Catalog contract binds pricing to this exact basis and ordered roster.
const sameSelections = Schema.toEquivalence(catalog.fields.selections);
const sameCohortList = Schema.toEquivalence(Schema.Array(RetailPriceCohortSchema));
type Cohorts = RetailListingPricing['priceCohorts'];
const sameCohorts = (before: Cohorts, after: Cohorts) =>
  before === undefined || after === undefined ? before === after : sameCohortList(before, after);
const handoff = catalog.fields.pricing.fields.handoffs.value;
const sameHandoff = Schema.toEquivalence(handoff);
type Handoff = typeof handoff.Type;

// Catalog issues a fresh membership attestation UUID per read, even within the same clock millisecond.
const sameMaterial = (original: Handoff, renewed: Handoff) => {
  const { completeness, evidence } = original;
  if (completeness.nextApplicabilityBoundary === undefined || evidence.validUntil === undefined) {
    return false;
  }
  return sameHandoff(original, {
    ...renewed,
    completeness: {
      ...renewed.completeness,
      nextApplicabilityBoundary: completeness.nextApplicabilityBoundary,
      observedAt: completeness.observedAt,
    },
    evidence: {
      ...renewed.evidence,
      assessedAt: evidence.assessedAt,
      membership: {
        ...renewed.evidence.membership,
        attestationId: evidence.membership.attestationId,
        observedAt: evidence.membership.observedAt,
      },
      validUntil: evidence.validUntil,
    },
  });
};

export const sameRetailListing = (original: Listing, renewed: Listing): boolean => {
  if (original.state !== 'results' || renewed.state !== 'results') {
    return false;
  }
  const before = original.retailPricing;
  const after = renewed.retailPricing;
  if (before === undefined || after === undefined) {
    return false;
  }
  const left = before.catalog.pricing.handoffs;
  const right = after.catalog.pricing.handoffs;
  const issued = new Set([...left, ...right].map(({ evidence }) => evidence.membership.attestationId));
  return (
    before.publication === after.publication &&
    sameScope(before.context, after.context) &&
    samePage(original, renewed) &&
    sameSelections(before.catalog.selections, after.catalog.selections) &&
    // The renewed observation must name the same relevant selections the prices were asked for.
    sameCohorts(before.priceCohorts, after.priceCohorts) &&
    before.priceFacet === after.priceFacet &&
    left.length === right.length &&
    issued.size === left.length + right.length &&
    left.every((item, index) => {
      const next = right[index];
      return next !== undefined && sameMaterial(item, next);
    })
  );
};
