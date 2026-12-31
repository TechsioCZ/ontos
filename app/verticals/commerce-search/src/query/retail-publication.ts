import {
  catalogRetailBasisCurrent,
  catalogRetailSearchPricingCurrent,
  catalogRetailSearchPricingMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { CatalogRetailSearchPricingResponse } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { RETAIL_PRICING_TOO_MANY } from '@app/commerce-search-contracts/storefront-product-search';
import type { RetailPublishedPricing } from '@app/commerce-search-contracts/storefront-product-search';
import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import type { CoreSearchGenerationState, CoreSearchProjectionUnit } from '@app/core-runtime';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredReadConstraint } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Equal, Option, Result } from 'effect';
import { readNow } from './read-clock.ts';
import type { RetailAdmission } from '../services/retail-admission.ts';
import type { DiscoveryContext, DiscoveryContextServices } from './context.ts';
import type { CursorBindingInput } from './cursor.ts';
import { unavailableCoreQuery } from './order.ts';
import { decodeServingEntry } from './slice-directory.ts';
import type { DiscoveryReleaseEvidence, DiscoveryReleaseIdentity } from './release.ts';

// The bound copy can have private symbol markers. Compare JSON by its persisted value, including
// the previous staging record that may legitimately remain attached to an already sealed lane.
const sameSealedLane = (a: DiscoveryContext['lane'], b: DiscoveryContext['lane']) =>
  a.sliceId === b.sliceId &&
  a.sliceBasisKey === b.sliceBasisKey &&
  a.coverageSetId === b.coverageSetId &&
  a.coverageDigest === b.coverageDigest &&
  a.sealRevision === b.sealRevision &&
  a.coreActiveRevision === b.coreActiveRevision &&
  a.coreInvalidationRevision === b.coreInvalidationRevision &&
  a.classificationBasis === b.classificationBasis &&
  a.profileFingerprint === b.profileFingerprint &&
  a.analyzerIdentity === b.analyzerIdentity &&
  a.policyEpoch === b.policyEpoch &&
  Equal.equals(a.releaseDeadline, b.releaseDeadline) &&
  DateTime.Order(a.validFrom, b.validFrom) === 0 &&
  DateTime.Order(a.validUntil, b.validUntil) === 0 &&
  coreSearchStableJson(a.catalogBasis) === coreSearchStableJson(b.catalogBasis) &&
  coreSearchStableJson(a.attributeRoleBindings) === coreSearchStableJson(b.attributeRoleBindings) &&
  coreSearchStableJson(a.successor) === coreSearchStableJson(b.successor);

/** Only metadata from the published lane. Neither the physical slice nor its Guest seal grants Retail access. */
export const readRetailInventory = Effect.fnUntraced(function* readRetailInventory(
  services: DiscoveryContextServices,
  discovery: DiscoveryContext,
  identity: DiscoveryReleaseIdentity,
  generation: CoreSearchGenerationState,
  unit: CoreSearchProjectionUnit,
) {
  const { releasedPopulation, storefrontFence } = services;
  if (releasedPopulation === undefined || storefrontFence === undefined) {
    return yield* unavailableCoreQuery();
  }
  const { guest: dimensions, lane } = discovery;
  const { catalogBasis } = identity;
  const population = yield* releasedPopulation
    .read({ catalogBasis, generation, lane })
    .pipe(Effect.catch(unavailableCoreQuery));
  if (Option.isNone(population)) {
    return yield* unavailableCoreQuery();
  }
  // The Catalog routine exposes both the source epoch and classification fence. Do not accept catch-up,
  // even when a changed Product is outside this page. Policy generation is sampled in the same statement.
  const fence = yield* storefrontFence
    .observe(
      dimensions,
      lane.laneId,
      {
        productIds: [],
        sourceEpoch: catalogBasis.sourceEpoch,
      },
      { basis: generation, sealedStage: true, unit },
    )
    .pipe(Effect.catch(unavailableCoreQuery));
  const now = yield* readNow;
  if (
    Option.isNone(fence.entry) ||
    fence.entry.value.sliceState !== 'ACTIVE' ||
    fence.entry.value.marketId !== dimensions.marketId
  ) {
    return yield* unavailableCoreQuery();
  }
  // The inventory requires a sealed lane. Resolving against the earlier Core generation here
  // could hide a successor staged between that read and the final statement.
  const served = decodeServingEntry(fence.entry, dimensions, now, (row) => row, {
    expectedState: 'SERVING',
    laneId: identity.laneId,
  });
  if (Result.isFailure(served) || !sameSealedLane(served.success.lane, lane)) {
    return yield* unavailableCoreQuery();
  }
  const catalog = decodeGuestSearchFenceRow(fence.catalog).pipe(
    // A draft-only advance can be CURRENT for Guest but changes Retail's full inventory.
    Option.filter(
      (row) => row.inventoryEpoch === catalogBasis.inventoryEpoch && row.sourceEpoch === catalogBasis.sourceEpoch,
    ),
    Option.flatMap((row) => guestSearchFenceVerdict(row, catalogBasis, now)),
    Option.getOrUndefined,
  );
  if (
    served.success.configurationGeneration !== identity.configurationGeneration ||
    catalog?.searchBasis !== 'CURRENT' ||
    catalog.classificationBasis !== lane.classificationBasis ||
    Option.isNone(fence.policyEpoch) ||
    !catalogRetailBasisCurrent(now, catalogBasis.nextBoundary)
  ) {
    return yield* unavailableCoreQuery();
  }
  return { policyGeneration: fence.policyEpoch.value, population: population.value };
});

type RetailInventory = Effect.Success<ReturnType<typeof readRetailInventory>>;

const retailCustomer = ({
  principalId,
  subject,
  tenantId,
}: RetailAdmission['context']): CursorBindingInput['scope']['customer'] => ({
  kind: 'retail',
  principal: { principalId, tenantId },
  profileBindingRef: {
    moduleId: 'commerce.customer-context',
    resourceId: subject.bindingId,
    resourceType: 'commerce.customer-context.retail-portal-profile-binding',
    tenantId,
  },
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: subject.profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
});

const pricingDeadline = (
  approvedUntil: DateTime.Utc,
  laneUntil: DateTime.Utc,
  { catalogBasis, releaseDeadline }: DiscoveryReleaseIdentity,
) => {
  const end = DateTime.min(approvedUntil, laneUntil);
  const sealed = releaseDeadline === null ? end : DateTime.min(end, releaseDeadline);
  return catalogBasis.nextBoundary === undefined
    ? sealed
    : DateTime.min(sealed, DateTime.makeUnsafe(catalogBasis.nextBoundary));
};

/**
 * The earliest one-unit handoff lease within `end`, or `null` when a handoff has no lease or was assessed before
 * pricing began.
 */
const handoffDeadline = (
  { pricing }: Extract<CatalogRetailSearchPricingResponse, { kind: 'verified' }>,
  start: DateTime.Utc,
  end: DateTime.Utc,
) => {
  let deadline = end;
  for (const { evidence } of pricing.handoffs) {
    if (evidence.validUntil === undefined || DateTime.isLessThan(DateTime.makeUnsafe(evidence.assessedAt), start)) {
      return null;
    }
    deadline = DateTime.min(deadline, DateTime.makeUnsafe(evidence.validUntil));
  }
  return deadline;
};

const matchesPricingScope = (
  context: RetailAdmission['context'],
  guest: DiscoveryContext['guest'],
  { catalogBasis, coreActiveRevision, coreInvalidationRevision }: DiscoveryReleaseIdentity,
  pin: RetailInventory['population']['pin'],
) =>
  context.tenantId === guest.tenantId &&
  context.marketId === guest.marketId &&
  context.sellingLegalEntityId === guest.sellingLegalEntityId &&
  context.storefrontAppId === guest.storefrontAppId &&
  context.languageTag === guest.languageTag &&
  context.channel === guest.channel &&
  context.visibility === 'PUBLIC' &&
  catalogBasis.tenantId === context.tenantId &&
  catalogBasis.locale === context.languageTag &&
  pin.activeRevision === coreActiveRevision &&
  pin.invalidationRevision === coreInvalidationRevision;

/** Ask about the complete Catalog page, not just Guest matches. Core must see exactly the approved inventory. */
export const authorizeRetailPublication = Effect.fnUntraced(function* authorizeRetailPublication(
  admission: RetailAdmission,
  inventory: RetailInventory,
) {
  const { policyGeneration, population } = inventory;
  const { indexedResourceIds, pin, productRefs } = population;
  const { activeGenerationKey, activeRevision, invalidationRevision } = pin;
  const { context, disclose } = admission;
  const publishedResourceIds = Object.freeze([...indexedResourceIds]);
  const published = new Set(publishedResourceIds);
  const authorize = Effect.fnUntraced(function* authorize() {
    const answer = yield* disclose(productRefs).pipe(Effect.catch(unavailableCoreQuery));
    const now = yield* readNow;
    if (
      answer.policyGeneration !== policyGeneration ||
      !answer.approvedResourceIds.every((id) => published.has(id)) ||
      DateTime.isLessThan(now, context.evaluatedAt) ||
      !DateTime.isLessThan(now, context.nextApplicabilityBoundary) ||
      !DateTime.isLessThan(now, answer.validUntil)
    ) {
      return yield* unavailableCoreQuery();
    }
    return {
      resourceIds: Object.freeze([...answer.approvedResourceIds]),
      validUntil: DateTime.min(context.nextApplicabilityBoundary, answer.validUntil),
    };
  });
  const { resourceIds, validUntil } = yield* authorize();
  const approvedIds = new Set(resourceIds);
  const constraint: CoreSearchStructuredReadConstraint = Object.freeze({
    activeGenerationKey,
    activeRevision,
    invalidationRevision,
    publishedResourceIds,
    resourceIds,
  });
  // Bind value data only. The first read has been frozen with a private copy marker, the second is fresh.
  const inventoryStamp = coreSearchStableDigest(inventory);
  const renew = Effect.fnUntraced(function* renew(refs: DiscoveryReleaseEvidence['productRefs']) {
    if (!refs.every((ref) => ref.tenantId === context.tenantId && approvedIds.has(ref.resourceId))) {
      return yield* unavailableCoreQuery();
    }
    const renewed = yield* authorize();
    // Both responses are in Catalog order, including decisions for Products outside this page.
    if (
      renewed.resourceIds.length !== resourceIds.length ||
      !renewed.resourceIds.every((id, i) => id === resourceIds[i])
    ) {
      return yield* unavailableCoreQuery();
    }
    return DateTime.min(validUntil, renewed.validUntil);
  });
  const stamp = coreSearchStableDigest({ evidenceRef: context.evidenceRef, inventoryStamp, resourceIds });
  const price = Effect.fnUntraced(function* price(
    refs: DiscoveryReleaseEvidence['productRefs'],
    { guest, lane }: DiscoveryContext,
    identity: DiscoveryReleaseIdentity,
    readAt: DateTime.Utc,
  ) {
    if (admission.pricing === undefined) {
      return yield* Effect.undefined;
    }
    const ids = new Set(refs.map(({ resourceId }) => resourceId));
    if (ids.size !== refs.length) {
      return yield* unavailableCoreQuery();
    }
    const ordered = productRefs.filter(({ resourceId }) => ids.has(resourceId));
    const { catalogBasis, releaseDeadline } = identity;
    const start = yield* readNow;
    const end = pricingDeadline(validUntil, lane.validUntil, identity);
    if (
      !matchesPricingScope(context, guest, identity, pin) ||
      DateTime.isLessThan(start, readAt) ||
      DateTime.isLessThan(start, context.evaluatedAt) ||
      DateTime.isLessThan(readAt, lane.validFrom) ||
      !DateTime.isLessThan(start, end) ||
      ordered.length !== refs.length ||
      new Set(ordered.map((ref) => ref.resourceId)).size !== ids.size ||
      !refs.every((ref) => ref.tenantId === context.tenantId && approvedIds.has(ref.resourceId)) ||
      !ordered.every((ref) => ref.tenantId === context.tenantId && published.has(ref.resourceId))
    ) {
      return yield* unavailableCoreQuery();
    }
    const request = { amount: '1', expectedBasis: catalogBasis, productRefs: ordered } as const;
    const catalog = yield* admission.pricing(request).pipe(Effect.catch(unavailableCoreQuery));
    const now = yield* readNow;
    // Catalog's statement is about this page and this basis: it is released only while both still hold.
    if (DateTime.isLessThan(now, start) || !DateTime.isLessThan(now, end)) {
      return yield* unavailableCoreQuery();
    }
    if (catalog.kind === 'too_many') {
      // Catalog verified more selections than one priced batch holds: the page is released without prices, saying so.
      return catalogRetailBasisCurrent(now, catalogBasis.nextBoundary)
        ? RETAIL_PRICING_TOO_MANY
        : yield* unavailableCoreQuery();
    }
    if (
      !catalogRetailSearchPricingMatchesRequest(request, catalog) ||
      !catalogRetailSearchPricingCurrent(catalog, now)
    ) {
      return yield* unavailableCoreQuery();
    }
    const deadline = handoffDeadline(catalog, start, end);
    if (deadline === null) {
      return yield* unavailableCoreQuery();
    }
    const publication = coreSearchStableDigest({
      authority: stamp,
      customer: retailCustomer(context),
      guest,
      identity: { ...identity, releaseDeadline: releaseDeadline === null ? null : DateTime.formatIso(releaseDeadline) },
      pin,
      storefrontApplicationId: context.storefrontApplicationId,
    });
    return (renewedUntil: DateTime.Utc): RetailPublishedPricing => ({
      catalog,
      context,
      publication,
      validUntil: DateTime.min(deadline, renewedUntil),
    });
  });
  return {
    constraint,
    customer: retailCustomer(context),
    matches: (current: RetailInventory) => coreSearchStableDigest(current) === inventoryStamp,
    price,
    renew,
    stamp,
  };
});

/**
 * The release of a Retail question that asks for no Product: Assortment, which decides Products only, is not asked,
 * and Categories and Content are public. It stands while Customer Context's admission of this request does; the
 * release still rechecks the publication it was read from.
 */
export const retailReleaseWithoutProducts = ({ context }: RetailAdmission) =>
  Effect.fnUntraced(function* releaseWithoutProducts(refs: DiscoveryReleaseEvidence['productRefs']) {
    const now = yield* readNow;
    if (
      refs.length > 0 ||
      DateTime.isLessThan(now, context.evaluatedAt) ||
      !DateTime.isLessThan(now, context.nextApplicabilityBoundary)
    ) {
      return yield* unavailableCoreQuery();
    }
    return context.nextApplicabilityBoundary;
  });
