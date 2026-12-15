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

/** Admit every published Product before any dictionary, matching or counting, then re-admit the same set at release. */
export const authorizeRetailPublication = Effect.fnUntraced(function* authorizeRetailPublication(
  admission: RetailAdmission,
  inventory: RetailInventory,
) {
  const { policyGeneration, population } = inventory;
  const { pin, productRefs } = population;
  const { activeGenerationKey, activeRevision, invalidationRevision } = pin;
  const resourceIds = Object.freeze(productRefs.map(({ resourceId }) => resourceId));
  const approvedIds = new Set(resourceIds);
  const constraint: CoreSearchStructuredReadConstraint = Object.freeze({
    activeGenerationKey,
    activeRevision,
    invalidationRevision,
    resourceIds,
  });
  const { context, disclose } = admission;
  const authorize = Effect.fnUntraced(function* authorize() {
    const answer = yield* disclose(productRefs).pipe(Effect.catch(unavailableCoreQuery));
    const now = yield* DateTime.now;
    if (
      answer.policyGeneration !== policyGeneration ||
      DateTime.isLessThan(now, context.evaluatedAt) ||
      !DateTime.isLessThan(now, context.nextApplicabilityBoundary) ||
      !DateTime.isLessThan(now, answer.validUntil)
    ) {
      return yield* unavailableCoreQuery();
    }
    return DateTime.min(context.nextApplicabilityBoundary, answer.validUntil);
  });
  const validUntil = yield* authorize();
  // Bind value data only. The first read has been frozen with a private copy marker, the second is fresh.
  const inventoryStamp = coreSearchStableDigest(inventory);
  const renew = Effect.fnUntraced(function* renew(refs: DiscoveryReleaseEvidence['productRefs']) {
    if (!refs.every((ref) => ref.tenantId === context.tenantId && approvedIds.has(ref.resourceId))) {
      return yield* unavailableCoreQuery();
    }
    return DateTime.min(validUntil, yield* authorize());
  });
  return {
    constraint,
    customer: retailCustomer(context),
    matches: (current: RetailInventory) => coreSearchStableDigest(current) === inventoryStamp,
    renew,
    stamp: coreSearchStableDigest({ evidenceRef: context.evidenceRef, inventoryStamp }),
  };
});
