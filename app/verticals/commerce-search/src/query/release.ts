import { CounterpartyCoverageCounterpartyIdSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import { catalogRetailSearchPricingCurrent } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { RetailPublishedPricing } from '@app/commerce-search-contracts/storefront-product-search';
import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CoreSearchPublicGenerationPin } from '@app/core-runtime/search/structured/live';
import { callAnswer } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Context, DateTime, Effect, Match, Option, Schema } from 'effect';
import type { FacetGroup } from '@app/commerce-search-contracts/domain/facets';
import { readNow } from './read-clock.ts';
import type { DiscoveryQueryCallSet } from '../requirements/query-calls.ts';
import { recordCoverageVerdict } from './context.ts';
import type { DeferredAdmission, DiscoveryContext, DiscoveryContextServices } from './context.ts';
import type { StorefrontFastHandle } from './fast-path.ts';
import type { QueryUnavailable } from './outcome.ts';
import { queryUnavailable } from './slice-directory.ts';
import type { DiscoveryGuest } from './slice-directory.ts';

/** A business buyer's admission as a release needs it: the company admitted, and the proof that re-admits the buyer. */
export interface CompanyRelease {
  readonly counterpartyId: string;
  readonly discoveryProof: string;
}

/** The keyed check of the request's group hits, run inside the release's Search transaction. */
interface GroupCheck {
  readonly read: (services: DiscoveryContextServices) => Effect.Effect<void>;
}

export type DiscoveryReleaseContext = Pick<
  ReadRunContext<unknown, DiscoveryQueryCallSet, NoAccessQuestions>,
  'call' | 'scope'
> & {
  /** Present only for a buyer acting for a company, whose page Assortment verifies against that company's seal. */
  readonly company?: CompanyRelease | undefined;
  readonly deferredAdmission?: DeferredAdmission | undefined;
  /** Present only inside the storefront fast path: the release is decided by one fence statement. */
  readonly fast?: { readonly core: CoreSearchPublicGenerationPin; readonly handle: StorefrontFastHandle } | undefined;
  /**
   * The keyed owner check of the request's Category and Content hits, run inside the release's Search transaction.
   */
  readonly groupReads?: GroupCheck | undefined;
};

export interface DiscoveryReleaseIdentity {
  readonly analyzerIdentity: string;
  readonly catalogBasis: CatalogSearchBasis;
  readonly configurationGeneration: number;
  readonly coreActiveRevision: string;
  readonly coreInvalidationRevision: string;
  readonly laneId: string;
  readonly profileFingerprint: string;
  readonly releaseDeadline: DateTime.Utc | null;
  readonly sealDigest: string;
  readonly sealRevision: string;
  readonly sliceBasisKey: string;
}

export type ReleaseGuard = Effect.Effect<void, InstanceType<typeof QueryUnavailable>>;

/** Request-local: replace both checks together. Only a proven local skip may use the deadline check alone. */
export const StorefrontReleaseGuard = Context.Reference<
  (afterLookup: ReleaseGuard, local: ReleaseGuard) => Effect.Effect<void>
>('@app/commerce-search/query/release/StorefrontReleaseGuard', { defaultValue: () => () => Effect.void });

export const releaseRefusal = (proof: VerifiedDiscoveryRelease, at: DateTime.Utc, pricing?: RetailPublishedPricing) => {
  if (!proof.allowsReleaseAt(at)) {
    return 'ReleaseWindowClosed';
  }
  if (pricing !== undefined && !DateTime.isLessThan(at, pricing.validUntil)) {
    return 'RetailPricingNotCurrent';
  }
  return pricing === undefined || catalogRetailSearchPricingCurrent(pricing.catalog, at) ? undefined : 'CatalogStale';
};

export interface VerifiedDiscoveryRelease {
  readonly allowsReleaseAt: (at: DateTime.Utc) => boolean;
  readonly companyFilter?: {
    readonly policyEpoch: string;
    readonly publishedResourceIds: readonly string[];
    readonly resourceIds: readonly string[];
  };
  readonly ownerFence?: { readonly policyEpoch: string; readonly sourceEpoch: string };
  readonly rejectedProductRefs?: VerifyGuestDiscoveryCoverageRequest['productRefs'];
  readonly releasedAt: DateTime.Utc;
  /** The exclusive end of the coverage answer: the seal, the Guest's material and its applicability boundary. */
  readonly validUntil: DateTime.Utc;
}

export interface DiscoveryReleaseEvidence {
  readonly catalogBasis: CatalogSearchBasis;
  readonly facets: readonly FacetGroup[];
  readonly guest: DiscoveryGuest;
  readonly identity: DiscoveryReleaseIdentity;
  /** The local release deadline, independent of the issued seal interval. */
  readonly laneValidUntil: DateTime.Utc | null;
  readonly productRefs: VerifyGuestDiscoveryCoverageRequest['productRefs'];
  readonly readAt: DateTime.Utc;
  readonly requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>;
  readonly seal: VerifyGuestDiscoveryCoverageRequest['seal'];
}

const facetBelongsTo = (facet: FacetGroup, tenantId: string): boolean => {
  if (facet.key.kind === 'attribute' && facet.key.definitionRef.tenantId !== tenantId) {
    return false;
  }
  if (facet.kind === 'range') {
    return facet.unitRef.tenantId === tenantId;
  }
  return facet.values.every(({ value }) =>
    Match.value(value).pipe(
      Match.discriminatorsExhaustive('kind')({
        brand: ({ brandRef }) => brandRef.tenantId === tenantId,
        category: ({ categoryRef }) => categoryRef.tenantId === tenantId,
        controlled: ({ valueRef }) => valueRef.tenantId === tenantId,
        measurement: ({ unitRef }) => unitRef.tenantId === tenantId,
        special: () => true,
        text: () => true,
      }),
    ),
  );
};

const sameCatalogBasis = Schema.toEquivalence(CatalogSearchBasisSchema);

const sameDeadline = (first: DateTime.Utc | null, fresh: DateTime.Utc | null): boolean =>
  first === null || fresh === null ? first === fresh : DateTime.toEpochMillis(first) === DateTime.toEpochMillis(fresh);

export const sameIdentity = (first: DiscoveryReleaseIdentity, fresh: DiscoveryReleaseIdentity): boolean =>
  first.analyzerIdentity === fresh.analyzerIdentity &&
  sameCatalogBasis(first.catalogBasis, fresh.catalogBasis) &&
  first.configurationGeneration === fresh.configurationGeneration &&
  first.coreActiveRevision === fresh.coreActiveRevision &&
  first.coreInvalidationRevision === fresh.coreInvalidationRevision &&
  first.laneId === fresh.laneId &&
  first.profileFingerprint === fresh.profileFingerprint &&
  sameDeadline(first.releaseDeadline, fresh.releaseDeadline) &&
  first.sealDigest === fresh.sealDigest &&
  first.sealRevision === fresh.sealRevision &&
  first.sliceBasisKey === fresh.sliceBasisKey;

const matchesScope = (evidence: DiscoveryReleaseEvidence, scope: DiscoveryReleaseContext['scope']): boolean => {
  const { catalogBasis, facets, guest, productRefs, requestedMarketId, seal } = evidence;
  const { tenantId } = scope;
  return (
    guest.tenantId === tenantId &&
    guest.sellingLegalEntityId === scope.legalEntityId &&
    guest.storefrontAppId === scope.trustedStorefrontId &&
    catalogBasis.tenantId === tenantId &&
    catalogBasis.locale === guest.languageTag &&
    catalogSearchBasisStamp(catalogBasis) === seal.catalogBasis &&
    (requestedMarketId === undefined || requestedMarketId === guest.marketId) &&
    productRefs.every((ref) => ref.tenantId === tenantId) &&
    facets.every((facet) => facetBelongsTo(facet, tenantId))
  );
};

/**
 * The release of a verified page: sample `releasedAt`, which must lie before every hard end (coverage validity, the
 * seal's `validUntil`, the lane's release deadline and Catalog's next effective edge) and not before the page's read.
 */
export const releaseProof = Effect.fnUntraced(function* releaseProof(
  { catalogBasis, laneValidUntil, readAt, seal }: DiscoveryReleaseEvidence,
  scope: DiscoveryReleaseContext['scope'],
  coverageEnd: DateTime.Utc,
  rejectedProductRefs?: VerifiedDiscoveryRelease['rejectedProductRefs'],
): Effect.fn.Return<VerifiedDiscoveryRelease, InstanceType<typeof QueryUnavailable>> {
  const sealEnd = seal.validUntil;
  const catalogEnd = catalogBasis.nextBoundary;
  const releasedAt = yield* readNow;
  const allowsReleaseAt = (at: DateTime.Utc): boolean => {
    // A sample represents a whole millisecond; compare its exclusive end at Catalog precision.
    const sampleEnd = DateTime.add(at, { milliseconds: 1 });
    return (
      !DateTime.isLessThan(at, releasedAt) &&
      DateTime.isLessThan(at, coverageEnd) &&
      DateTime.isLessThan(at, sealEnd) &&
      (laneValidUntil === null || DateTime.isLessThan(at, laneValidUntil)) &&
      (catalogEnd === undefined || DateTime.formatIso(sampleEnd).replace('Z', '000Z') <= catalogEnd)
    );
  };
  if (DateTime.isLessThan(releasedAt, readAt) || !allowsReleaseAt(releasedAt)) {
    return yield* queryUnavailable(scope, 'ReleaseWindowClosed');
  }
  const proof = { allowsReleaseAt, releasedAt, validUntil: coverageEnd };
  return rejectedProductRefs === undefined ? proof : { ...proof, rejectedProductRefs };
});

/**
 * A company's page: Assortment re-admits the buyer through Customer Context for exactly the company the lane is sealed
 * for, checks the admission's B2B basis against the seal and fences Catalog, and answers CURRENT or CATCHING_UP (drop
 * the named Products) for this company alone. Anything else, a lane of another company or a page without the buyer's
 * admission is unavailable: a company is never served on the fast path.
 */
const verifyCompanyRelease = Effect.fnUntraced(function* verifyCompanyRelease<R>(
  evidence: DiscoveryReleaseEvidence,
  context: DiscoveryReleaseContext,
  counterpartyId: string,
  recheck: () => Effect.Effect<DiscoveryReleaseIdentity, InstanceType<typeof QueryUnavailable>, R>,
) {
  const { guest, identity, productRefs, seal } = evidence;
  const { call, company, scope } = context;
  const unavailable = queryUnavailable(scope, 'QueryProjectionUnavailable');
  // Only the canonical company id keys an index; any other spelling has no lane to verify.
  const sealedFor = Schema.decodeUnknownOption(CounterpartyCoverageCounterpartyIdSchema)(counterpartyId);
  if (
    Option.isNone(sealedFor) ||
    company === undefined ||
    company.counterpartyId !== counterpartyId ||
    guest.channel !== 'B2B' ||
    context.fast !== undefined ||
    context.deferredAdmission !== undefined
  ) {
    return yield* unavailable;
  }
  const coverage = yield* call('companyCoverage', {
    channel: 'B2B',
    counterpartyId: sealedFor.value,
    discoveryProof: company.discoveryProof,
    languageTag: guest.languageTag,
    marketId: guest.marketId,
    productRefs,
    seal,
  });
  const answer = Option.getOrUndefined(callAnswer(coverage));
  if (
    answer === undefined ||
    answer.status === 'STALE' ||
    answer.status === 'UNVERIFIABLE' ||
    !sameIdentity(identity, yield* recheck())
  ) {
    return yield* unavailable;
  }
  if (answer.status === 'RESTRICTED') {
    const { eligible, policyEpoch, published } = answer;
    const publishedResourceIds = published.map(({ resourceId }) => resourceId);
    const resourceIds = eligible.map(({ resourceId }) => resourceId);
    const approved = new Set<string>(resourceIds);
    if (
      policyEpoch === seal.policyEpoch ||
      [...published, ...eligible].some((ref) => ref.tenantId !== scope.tenantId) ||
      productRefs.some(({ resourceId }) => !publishedResourceIds.some((id) => id === resourceId))
    ) {
      return yield* unavailable;
    }
    const rejected = productRefs.filter(({ resourceId }) => !approved.has(resourceId));
    const proof = yield* releaseProof(evidence, scope, answer.validUntil, rejected.length === 0 ? undefined : rejected);
    if (DateTime.isLessThan(proof.releasedAt, answer.validFrom)) {
      return yield* unavailable;
    }
    return { ...proof, companyFilter: { policyEpoch, publishedResourceIds, resourceIds } };
  }
  const catchUp = answer.status === 'CATCHING_UP';
  return yield* releaseProof(evidence, scope, answer.validUntil, catchUp ? answer.rejectedProductRefs : undefined);
});

/** The page was read from the bound publication of the presented seal, in the relayed scope, after the seal began. */
const boundToSeal = (evidence: DiscoveryReleaseEvidence, scope: DiscoveryReleaseContext['scope']) => {
  const { catalogBasis, identity, laneValidUntil, readAt, seal } = evidence;
  return (
    matchesScope(evidence, scope) &&
    sameCatalogBasis(identity.catalogBasis, catalogBasis) &&
    sameDeadline(laneValidUntil, identity.releaseDeadline) &&
    identity.sealDigest === seal.digest &&
    identity.sliceBasisKey === seal.sliceBasisKey &&
    !DateTime.isLessThan(readAt, seal.validFrom)
  );
};

/**
 * Verify live admission, then prove the serving publication stayed unchanged. The coverage verification's fresh
 * admission is the authority on the Guest: Assortment checks its material basis against the seal and ends CURRENT at
 * the Guest's applicability boundary and material end.
 */
export const verifyDiscoveryRelease = Effect.fn('CommerceSearch.verifyDiscoveryRelease')(
  function* verifyDiscoveryRelease<R>(
    evidence: DiscoveryReleaseEvidence,
    context: DiscoveryReleaseContext,
    recheck: () => Effect.Effect<DiscoveryReleaseIdentity, InstanceType<typeof QueryUnavailable>, R>,
    fenceRecheck?: (
      observed: DiscoveryContext,
    ) => Effect.Effect<DiscoveryReleaseIdentity, InstanceType<typeof QueryUnavailable>, R>,
    renewRetail?: (
      refs: DiscoveryReleaseEvidence['productRefs'],
    ) => Effect.Effect<DateTime.Utc, InstanceType<typeof QueryUnavailable>>,
  ): Effect.fn.Return<VerifiedDiscoveryRelease, InstanceType<typeof QueryUnavailable>, R> {
    const { guest, identity, productRefs, requestedMarketId, seal } = evidence;
    const { call, scope } = context;
    const unavailable = queryUnavailable(scope, 'QueryProjectionUnavailable');
    if (!boundToSeal(evidence, scope)) {
      return yield* unavailable;
    }
    if (renewRetail !== undefined) {
      const validUntil = yield* renewRetail(productRefs);
      if (!sameIdentity(identity, yield* recheck())) {
        return yield* unavailable;
      }
      return yield* releaseProof(evidence, scope, validUntil);
    }
    if (guest.counterpartyId !== undefined) {
      return yield* verifyCompanyRelease(evidence, context, guest.counterpartyId, recheck);
    }
    if (context.fast !== undefined && fenceRecheck !== undefined) {
      return yield* context.fast.handle.release(
        { ...evidence, core: context.fast.core },
        context.groupReads,
        fenceRecheck,
        call,
      );
    }
    const request = {
      channel: guest.channel,
      languageTag: guest.languageTag,
      marketId: guest.marketId,
      productRefs,
      seal,
    };

    // One combined owner proof: Assortment re-admits the Guest and has Catalog observe the presented search basis and
    // classification fence at one owner instant, so CURRENT already covers the Catalog basis (decision 7).
    const coverageCall = call(
      'coverage',
      requestedMarketId === undefined ? request : { ...request, requestedMarketId },
    );
    const coverage = yield* coverageCall;
    const coverageAnswer = Option.getOrUndefined(callAnswer(coverage));
    const catchUp = coverageAnswer?.status === 'CATCHING_UP';
    yield* recordCoverageVerdict(context.deferredAdmission, coverageAnswer?.status === 'CURRENT' || catchUp);
    if (coverageAnswer?.status !== 'CURRENT' && !catchUp) {
      return yield* unavailable;
    }
    const fresh = yield* recheck();
    if (!sameIdentity(identity, fresh)) {
      return yield* unavailable;
    }

    return yield* releaseProof(
      evidence,
      context.scope,
      coverageAnswer.validUntil,
      catchUp ? coverageAnswer.rejectedProductRefs : undefined,
    );
  },
);
