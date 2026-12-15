import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import type { CoreSearchGenerationState } from '@app/core-runtime';
import { coreSearchStableDigest } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredReadConstraint } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Option } from 'effect';
import type { RetailAdmission } from '../services/retail-admission.ts';
import type { DiscoveryContext, DiscoveryContextServices } from './context.ts';
import type { CursorBindingInput } from './cursor.ts';
import { unavailableCoreQuery } from './order.ts';
import type { DiscoveryReleaseEvidence, DiscoveryReleaseIdentity } from './release.ts';

/** Only metadata from the published lane. Neither the physical slice nor its Guest seal grants Retail access. */
export const readRetailInventory = Effect.fnUntraced(function* readRetailInventory(
  services: DiscoveryContextServices,
  discovery: DiscoveryContext,
  identity: DiscoveryReleaseIdentity,
  generation: CoreSearchGenerationState,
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
    .observe(dimensions, lane.laneId, {
      productIds: [],
      sourceEpoch: catalogBasis.sourceEpoch,
    })
    .pipe(Effect.catch(unavailableCoreQuery));
  const now = yield* DateTime.now;
  const catalog = decodeGuestSearchFenceRow(fence.catalog).pipe(
    // A draft-only advance can be CURRENT for Guest but changes Retail's full inventory.
    Option.filter(
      (row) => row.inventoryEpoch === catalogBasis.inventoryEpoch && row.sourceEpoch === catalogBasis.sourceEpoch,
    ),
    Option.flatMap((row) => guestSearchFenceVerdict(row, catalogBasis, now)),
    Option.getOrUndefined,
  );
  if (
    catalog?.searchBasis !== 'CURRENT' ||
    catalog.classificationBasis !== lane.classificationBasis ||
    Option.isNone(fence.policyEpoch) ||
    (catalogBasis.nextBoundary !== undefined &&
      DateTime.formatIso(DateTime.add(now, { milliseconds: 1 })).replace('Z', '000Z') > catalogBasis.nextBoundary)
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
    const now = yield* DateTime.now;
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
  return {
    constraint,
    customer: retailCustomer(context),
    matches: (current: RetailInventory) => coreSearchStableDigest(current) === inventoryStamp,
    renew,
    stamp: coreSearchStableDigest({ evidenceRef: context.evidenceRef, inventoryStamp, resourceIds }),
  };
});
