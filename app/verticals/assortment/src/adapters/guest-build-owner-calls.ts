import { GuestCoverageProductRefSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoveragePageInterval } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchIntervalSchema,
  CatalogSearchPositionSchema,
  CatalogSearchProductRefSchema,
  parseCatalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis, CatalogSearchPosition } from '@app/catalog-selection-contracts/catalog-search-basis';
import { discoveryClassificationsOperation } from '@app/catalog-selection-contracts/discovery-classifications';
import { executeDiscoveryClassificationsWithAuthorization } from '@app/catalog-selection-contracts/discovery-classifications/client';
import {
  DiscoveryCoverRequestSchema,
  discoveryClassificationsMatchRequest,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type {
  DiscoveryClassificationObservation,
  DiscoveryClassificationsRequest,
  DiscoveryClassificationsResponse,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  GuestMaterialBasisSchema,
  GuestProjectionTupleSchema,
} from '@app/commerce-customer-context-contracts/guest-projection-basis';
import {
  GuestDiscoverySliceBasisRequestSchema,
  GuestDiscoverySliceBasisResponseSchema,
  guestDiscoverySliceBasisOperation,
} from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import type { GuestDiscoverySliceBasisRequest } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { executeGuestDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis/client';
import {
  B2bDiscoverySliceBasisRequestSchema,
  b2bDiscoverySliceBasisOperation,
} from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import type { B2bDiscoverySliceBasisRequest } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import { executeB2bDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis/client';
import { readVerifiedGatewayCompositionRevision } from '@app/core-runtime';
import type {
  OntosOperationRequirementSchema,
  OntosRegisteredWorkloadCallInput,
  OperationalScope,
} from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { CoverageSlice } from '../services/coverage-audience.ts';

/** A retryable failure: an owner, its transport or Assortment's own store could not answer now. */
export class GuestBuildOwnerUnavailable extends Schema.TaggedError<GuestBuildOwnerUnavailable>()(
  'GuestBuildOwnerUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.String },
) {}

const buildJobKey = 'commerce.search.run-search-projection-work';
const buildSourceWorkload = 'commerce.search.discovery-projection';
const buildWorkload = 'commerce.assortment.discovery-build-facts';
const buildEntrypoint = 'commerce.assortment.api.seal-guest-discovery-coverage';

export const guestBuildClassificationsCall = {
  audience: 'catalog',
  declarationKey: 'commerce.catalog.discovery-classifications.read',
  evidence: 'commerce.catalog.evidence.discovery-classifications',
  operationRequirementKey: 'commerce.assortment.requirement.guest-build-classifications',
  provider: discoveryClassificationsOperation.provider,
} as const;

export const guestBuildSliceBasisCall = {
  audience: 'commerce-customer-context',
  declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
  evidence: 'commerce.customer-context.evidence.guest-discovery-slice-basis',
  operationRequirementKey: 'commerce.assortment.requirement.guest-build-slice-basis',
  provider: guestDiscoverySliceBasisOperation.provider,
} as const;

const counterpartyBuildEntrypoint = 'commerce.assortment.api.seal-counterparty-discovery-coverage';

/** A company build reads Catalog under its own requirement: the same Catalog declaration as the Guest build. */
export const counterpartyBuildClassificationsCall = {
  ...guestBuildClassificationsCall,
  operationRequirementKey: 'commerce.assortment.requirement.counterparty-build-classifications',
} as const;

/** A company build is sealed on Customer Context's B2B slice basis of its storefront tuple, never on a Guest one. */
export const counterpartyBuildSliceBasisCall = {
  audience: 'commerce-customer-context',
  declarationKey: 'commerce.customer-context.b2b-discovery-slice-basis.read',
  evidence: 'commerce.customer-context.evidence.b2b-discovery-slice-basis',
  operationRequirementKey: 'commerce.assortment.requirement.counterparty-build-slice-basis',
  provider: b2bDiscoverySliceBasisOperation.provider,
} as const;

/** One delegated owner call of a build read: which owner, under which declaration and requirement. */
interface BuildOwnerCall {
  readonly audience: string;
  readonly declarationKey: string;
  readonly evidence: string;
  readonly operationRequirementKey: string;
  readonly provider: { readonly entrypointKey: string; readonly moduleId: string; readonly schemaVersion: string };
}

const guestBuildCalls = [guestBuildClassificationsCall, guestBuildSliceBasisCall] as const;
const counterpartyBuildCalls = [counterpartyBuildClassificationsCall, counterpartyBuildSliceBasisCall] as const;

/**
 * The delegated calls the build read makes. Each is relayed from the authenticated Search build scope: the
 * source workload is Search's discovery projection, the target is Assortment's own build facts, and no worker
 * runs in Assortment, so no row names a worker.
 */
const buildWorkloadCall = (call: BuildOwnerCall) => ({
  audience: call.audience,
  declarationKey: call.declarationKey,
  entrypointKey: call.provider.entrypointKey,
  jobKey: buildJobKey,
  legalEntityScope: 'required' as const,
  schemaVersion: call.provider.schemaVersion,
  sourceWorkloadKey: buildSourceWorkload,
  workloadKey: buildWorkload,
});

/**
 * The delegated calls the build reads make. Each is relayed from the authenticated Search build scope: the source
 * workload is Search's discovery projection, the target is Assortment's own build facts, and no worker runs in
 * Assortment, so no row names a worker. The company build's Catalog call is the Guest build's registration; its B2B
 * slice basis call is its own.
 */
export const guestBuildWorkloadCalls = guestBuildCalls.map(
  buildWorkloadCall,
) satisfies readonly OntosRegisteredWorkloadCallInput[];
export const counterpartyBuildWorkloadCalls = [counterpartyBuildSliceBasisCall].map(
  buildWorkloadCall,
) satisfies readonly OntosRegisteredWorkloadCallInput[];

const buildRequirements = (calls: readonly BuildOwnerCall[], entrypointKey: string, condition: string) =>
  calls.map((call) => ({
    callers: [
      {
        declarationKey: call.declarationKey,
        kind: 'registered' as const,
        legalEntityScope: 'subject' as const,
        pinPrincipal: false,
      },
    ],
    condition,
    entrypointKey,
    evidence: [call.evidence],
    key: call.operationRequirementKey,
    provider: call.provider,
  })) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];

export const guestBuildOperationRequirements = buildRequirements(
  guestBuildCalls,
  buildEntrypoint,
  'commerce.assortment.condition.guest-discovery-build-required',
);
export const counterpartyBuildOperationRequirements = buildRequirements(
  counterpartyBuildCalls,
  counterpartyBuildEntrypoint,
  'commerce.assortment.condition.counterparty-discovery-build-required',
);

type ProductRefs = readonly (typeof GuestCoverageProductRefSchema.Type)[];

const verdict = <Tag extends string>(tag: Tag) => Schema.TaggedStruct(tag, {});
const staleVerdict = verdict('STALE');
const invalidStampVerdict = verdict('INVALID_STAMP');

/** The Customer Context projection basis of the exact slice, or the owner's statement that it has none. */
export const GuestBuildSliceAnswerSchema = Schema.Union([
  Schema.TaggedStruct('ELIGIBLE', { basis: GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis }),
  verdict('NOT_APPLICABLE'),
]);
export type GuestBuildSliceAnswer = typeof GuestBuildSliceAnswerSchema.Type;

/**
 * The owner-attested material basis of one exact storefront slice, of either Channel: the storefront, Market, seller
 * and language tuple, the Storefront Registry application the slug names, the stable key issued over those facts and
 * how long they hold. Customer Context attests it; Assortment never takes it from a caller. A Counterparty slice is
 * attested by the B2B basis of its storefront tuple: the basis names no Counterparty.
 */
const materialFields = GuestMaterialBasisSchema.fields;
export const CoverageSliceBasisSchema = Schema.Struct({
  basisKey: materialFields.basisKey,
  interval: materialFields.interval,
  storefrontApplicationId: materialFields.storefrontApplicationId,
  tuple: Schema.Struct({ ...GuestProjectionTupleSchema.fields, channel: Schema.Literals(['B2B', 'B2C']) }),
});
export type CoverageSliceBasis = typeof CoverageSliceBasisSchema.Type;

/** The basis of the exact slice, or the owner's statement that the slice has none. */
export const CoverageSliceAnswerSchema = Schema.Union([
  Schema.TaggedStruct('ELIGIBLE', { basis: CoverageSliceBasisSchema }),
  verdict('NOT_APPLICABLE'),
]);
export type CoverageSliceAnswer = typeof CoverageSliceAnswerSchema.Type;

/** The Catalog-attested page, in the form the coverage store takes as its trusted owner cover. */
export const GuestBuildOwnerCoverSchema = Schema.Struct({
  catalogBasis: Schema.String,
  interval: CatalogSearchIntervalSchema,
  position: CatalogSearchPositionSchema,
  productRefs: Schema.Array(GuestCoverageProductRefSchema),
});

/**
 * INVALID_STAMP: the Catalog stamp is not the exact basis spelling of the verified tenant. INVALID_REQUEST: the
 * page is not a Catalog page at all (refs outside the interval, unordered, of another tenant, or an empty page
 * that is not terminal). Neither makes a remote call.
 */
export const GuestBuildCoverAnswerSchema = Schema.Union([
  Schema.TaggedStruct('COVERED', { cover: GuestBuildOwnerCoverSchema }),
  verdict('NOT_COVERED'),
  staleVerdict,
  invalidStampVerdict,
  verdict('INVALID_REQUEST'),
]);
export type GuestBuildCoverAnswer = typeof GuestBuildCoverAnswerSchema.Type;

/** The complete changed set of one catch-up, or why the catch-up cannot be a patch. */
export const GuestBuildImpactAnswerSchema = Schema.Union([
  Schema.TaggedStruct('IMPACTED', { productRefs: Schema.Array(CatalogSearchProductRefSchema) }),
  verdict('REBUILD'),
  staleVerdict,
  invalidStampVerdict,
]);
export type GuestBuildImpactAnswer = typeof GuestBuildImpactAnswerSchema.Type;

export type GuestBuildObserveAnswer = Extract<DiscoveryClassificationsResponse, { _tag: 'OBSERVED' | 'UNAVAILABLE' }>;
export type GuestBuildFenceAnswer = Extract<
  DiscoveryClassificationsResponse,
  { _tag: 'FENCE_OBSERVED' | 'UNAVAILABLE' }
>;
export type GuestBuildVerifyAnswer = Extract<
  DiscoveryClassificationsResponse,
  { _tag: 'CURRENT' | 'STALE' | 'UNAVAILABLE' }
>;

/**
 * The owner answers one build operation needs. Every call is made outside any local transaction with a fresh
 * delegated assertion. A transport failure, or an owner that cannot answer a slice basis, a page cover or an
 * impact range, is `GuestBuildOwnerUnavailable`; an unavailable classification is an answer, because a build
 * cannot be completed without it.
 */
export interface GuestBuildOwnerCalls {
  readonly coverPage: (
    catalogBasis: string,
    interval: GuestCoveragePageInterval,
    productRefs: ProductRefs,
  ) => Effect.Effect<GuestBuildCoverAnswer, GuestBuildOwnerUnavailable>;
  readonly impacted: (
    previousCatalogBasis: string,
    catalogBasis: string,
  ) => Effect.Effect<GuestBuildImpactAnswer, GuestBuildOwnerUnavailable>;
  readonly observe: (
    effectiveAt: DateTime.Utc,
    productRefs: ProductRefs,
  ) => Effect.Effect<GuestBuildObserveAnswer, GuestBuildOwnerUnavailable>;
  readonly observeFence: () => Effect.Effect<GuestBuildFenceAnswer, GuestBuildOwnerUnavailable>;
  readonly sliceBasis: (slice: CoverageSlice) => Effect.Effect<CoverageSliceAnswer, GuestBuildOwnerUnavailable>;
  readonly verify: (
    observations: readonly DiscoveryClassificationObservation[],
  ) => Effect.Effect<GuestBuildVerifyAnswer, GuestBuildOwnerUnavailable>;
}

/**
 * The Catalog basis behind a stamp, only when the text is the exact stamp of a basis of the verified tenant.
 * This is the one place outside Catalog where the stamp is parsed; everywhere else it is compared as text.
 */
const tenantCatalogBasis = (
  scope: Pick<OperationalScope, 'tenantId'>,
  stamp: string,
): Option.Option<CatalogSearchBasis> =>
  Result.getSuccess(parseCatalogSearchBasisStamp(stamp)).pipe(
    Option.filter(({ tenantId }) => tenantId === scope.tenantId),
  );

/** Whether the build may name this Catalog stamp at all, checked before any owner call. */
export const isGuestBuildCatalogBasis = (scope: Pick<OperationalScope, 'tenantId'>, stamp: string): boolean =>
  Option.isSome(tenantCatalogBasis(scope, stamp));

const unavailable = (reason: string, cause?: unknown) =>
  new GuestBuildOwnerUnavailable(cause === undefined ? { reason } : { cause, reason });

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

const ownerPorts = {
  acquire: acquireDelegatedGatewayContext,
  classifications: executeDiscoveryClassificationsWithAuthorization,
  sliceBasis: executeGuestDiscoverySliceBasisWithAuthorization,
};

const counterpartyOwnerPorts = {
  acquire: acquireDelegatedGatewayContext,
  classifications: executeDiscoveryClassificationsWithAuthorization,
  sliceBasis: executeB2bDiscoverySliceBasisWithAuthorization,
};

const UNAVAILABLE_ANSWER = { _tag: 'UNAVAILABLE' } as const;
const catalogUnavailable = () => unavailable('Catalog could not answer the build evidence');

/** A non-terminal page continues on its own basis right after its last Product. */
const coverPosition = (
  basis: CatalogSearchBasis,
  cover: typeof DiscoveryCoverRequestSchema.Type,
): Option.Option<CatalogSearchPosition> => {
  if (cover.terminal) {
    return Option.some({ _tag: 'SUFFIX_EXHAUSTED' });
  }
  const { throughProductId } = cover.interval;
  return throughProductId === undefined
    ? Option.none()
    : Option.some({ _tag: 'MORE', cursor: { afterProductId: throughProductId, basis } });
};

const coverRequest = (basis: CatalogSearchBasis, interval: GuestCoveragePageInterval, productRefs: ProductRefs) => {
  const end = interval.throughProductId === undefined ? {} : { throughProductId: interval.throughProductId };
  return Schema.decodeUnknownOption(DiscoveryCoverRequestSchema)({
    _tag: 'COVER',
    basis,
    interval:
      interval.kind === 'root'
        ? { _tag: 'ROOT', ...end }
        : { _tag: 'AFTER', afterProductId: interval.afterProductId, ...end },
    productRefs,
    terminal: interval.terminal,
  });
};

/** Issues one delegated owner assertion from the verified build scope, current under its own composition. */
const issuer = (scope: OperationalScope, acquire: (typeof ownerPorts)['acquire']) =>
  Effect.fn('GuestBuildOwnerCalls.issue')(function* issue(call: BuildOwnerCall) {
    const authority = yield* acquire(
      {
        audience: call.audience,
        callingAppId: 'assortment',
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: call.declarationKey,
          operationRequirementKey: call.operationRequirementKey,
          scope,
        },
      },
      crypto,
    ).pipe(Effect.mapError((cause) => unavailable('Could not acquire the delegated owner assertion', cause)));
    const now = yield* DateTime.now;
    const expected = readVerifiedGatewayCompositionRevision(scope);
    if (
      expected === undefined ||
      authority.compositionRevision !== expected ||
      authority.expiresAt * 1000 <= DateTime.toEpochMillis(now)
    ) {
      return yield* unavailable('The delegated owner assertion is not current');
    }
    return [
      authority.authorization,
      scope.correlationId,
      { baseUrl: authority.apiBaseUrl, compositionRevision: authority.compositionRevision },
    ] as const;
  });

type IssueAuthorization = ReturnType<typeof issuer>;

/** The owner calls of one build read, from its Catalog call and its Customer Context slice basis binding. */
const coverageBuildOwnerCalls = (
  scope: OperationalScope,
  ports: Pick<typeof ownerPorts, 'acquire' | 'classifications'>,
  classificationsCall: BuildOwnerCall,
  sliceBasisFor: (issue: IssueAuthorization) => GuestBuildOwnerCalls['sliceBasis'],
): GuestBuildOwnerCalls => {
  const issue = issuer(scope, ports.acquire);

  /** A Catalog answer that does not answer its own request is treated like Catalog's own UNAVAILABLE. */
  const classifications = Effect.fn('GuestBuildOwnerCalls.classifications')(function* classify(
    request: DiscoveryClassificationsRequest,
  ) {
    const authorization = yield* issue(classificationsCall);
    const answer = yield* ports
      .classifications(request, ...authorization)
      .pipe(Effect.mapError((cause) => unavailable('Could not read Catalog discovery classifications', cause)));
    return discoveryClassificationsMatchRequest(request, answer) ? answer : UNAVAILABLE_ANSWER;
  });

  const sliceBasis = sliceBasisFor(issue);

  const coverPage = Effect.fn('GuestBuildOwnerCalls.coverPage')(function* coverPage(
    catalogBasis: string,
    interval: GuestCoveragePageInterval,
    productRefs: ProductRefs,
  ) {
    const basis = tenantCatalogBasis(scope, catalogBasis);
    if (Option.isNone(basis)) {
      return { _tag: 'INVALID_STAMP' } as const;
    }
    const request = coverRequest(basis.value, interval, productRefs);
    const position = request.pipe(Option.flatMap((cover) => coverPosition(basis.value, cover)));
    if (Option.isNone(request) || Option.isNone(position)) {
      return { _tag: 'INVALID_REQUEST' } as const;
    }
    const answer = yield* classifications(request.value);
    const covered: GuestBuildCoverAnswer = {
      _tag: 'COVERED',
      cover: { catalogBasis, interval: request.value.interval, position: position.value, productRefs },
    };
    return yield* Match.value(answer).pipe(
      Match.tag('COVERED', () => Effect.succeed(covered)),
      Match.tag('NOT_COVERED', () => Effect.succeed<GuestBuildCoverAnswer>({ _tag: 'NOT_COVERED' })),
      Match.tag('STALE', () => Effect.succeed<GuestBuildCoverAnswer>({ _tag: 'STALE' })),
      Match.orElse(() => Effect.fail(catalogUnavailable())),
    );
  });

  const impacted = Effect.fn('GuestBuildOwnerCalls.impacted')(function* impacted(
    previousCatalogBasis: string,
    catalogBasis: string,
  ) {
    const previous = tenantCatalogBasis(scope, previousCatalogBasis);
    const target = tenantCatalogBasis(scope, catalogBasis);
    if (Option.isNone(previous) || Option.isNone(target)) {
      return { _tag: 'INVALID_STAMP' } as const;
    }
    const answer = yield* classifications({ _tag: 'IMPACTED', basis: target.value, previousBasis: previous.value });
    return yield* Match.value(answer).pipe(
      Match.tag('IMPACTED', ({ productRefs }) =>
        Effect.succeed<GuestBuildImpactAnswer>({ _tag: 'IMPACTED', productRefs }),
      ),
      Match.tag('REBUILD', () => Effect.succeed<GuestBuildImpactAnswer>({ _tag: 'REBUILD' })),
      Match.tag('STALE', () => Effect.succeed<GuestBuildImpactAnswer>({ _tag: 'STALE' })),
      Match.orElse(() => Effect.fail(catalogUnavailable())),
    );
  });

  const observe = Effect.fn('GuestBuildOwnerCalls.observe')(function* observe(
    effectiveAt: DateTime.Utc,
    productRefs: ProductRefs,
  ) {
    const answer = yield* classifications({ _tag: 'OBSERVE', effectiveAt, productRefs });
    return Match.value(answer).pipe(
      Match.tag('OBSERVED', (observed): GuestBuildObserveAnswer => observed),
      Match.orElse((): GuestBuildObserveAnswer => UNAVAILABLE_ANSWER),
    );
  });

  const observeFence = Effect.fn('GuestBuildOwnerCalls.observeFence')(function* observeFence() {
    const answer = yield* classifications({ _tag: 'OBSERVE_FENCE' });
    return Match.value(answer).pipe(
      Match.tag('FENCE_OBSERVED', (observed): GuestBuildFenceAnswer => observed),
      Match.orElse((): GuestBuildFenceAnswer => UNAVAILABLE_ANSWER),
    );
  });

  const verify = Effect.fn('GuestBuildOwnerCalls.verify')(function* verify(
    observations: readonly DiscoveryClassificationObservation[],
  ) {
    const answer = yield* classifications({ _tag: 'VERIFY', observations });
    return Match.value(answer).pipe(
      Match.tag('CURRENT', 'STALE', (answered): GuestBuildVerifyAnswer => answered),
      Match.orElse((): GuestBuildVerifyAnswer => UNAVAILABLE_ANSWER),
    );
  });

  return { coverPage, impacted, observe, observeFence, sliceBasis, verify };
};

/** Customer Context's Guest basis attests B2C slices only: a Counterparty slice is never a Guest slice. */
const guestSliceBasis =
  (scope: OperationalScope, port: (typeof ownerPorts)['sliceBasis']) =>
  (issue: IssueAuthorization): GuestBuildOwnerCalls['sliceBasis'] =>
    Effect.fn('GuestBuildOwnerCalls.sliceBasis')(function* sliceBasis(slice: CoverageSlice) {
      if (slice.channel !== 'B2C') {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const decoded = Schema.decodeUnknownOption(GuestDiscoverySliceBasisRequestSchema)(
        {
          channel: slice.channel,
          languageTag: slice.languageTag,
          marketId: slice.marketId,
          storefrontAppId: slice.storefrontAppId,
        },
        { onExcessProperty: 'error' },
      );
      if (Option.isNone(decoded)) {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const request: GuestDiscoverySliceBasisRequest = decoded.value;
      const authorization = yield* issue(guestBuildSliceBasisCall);
      const answer = yield* port(request, ...authorization).pipe(
        Effect.mapError((cause) => unavailable('Could not read the Customer Context slice basis', cause)),
      );
      if (answer.outcome === 'UNAVAILABLE') {
        return yield* unavailable('Customer Context could not attest the slice basis');
      }
      if (answer.outcome === 'NOT_APPLICABLE') {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const { tuple } = answer.basis;
      if (
        tuple.tenantId !== scope.tenantId ||
        tuple.sellingLegalEntityId !== scope.legalEntityId ||
        tuple.channel !== request.channel ||
        tuple.languageTag !== request.languageTag ||
        tuple.marketId !== request.marketId ||
        tuple.storefrontAppId !== request.storefrontAppId
      ) {
        return yield* unavailable('Customer Context did not answer the exact slice');
      }
      return { _tag: 'ELIGIBLE', basis: answer.basis } as const;
    });

/**
 * Customer Context's B2B basis attests the storefront tuple of a company slice; it names no Counterparty, so the
 * company is dropped from the request. A Guest slice is never a B2B slice.
 */
const counterpartySliceBasis =
  (scope: OperationalScope, port: (typeof counterpartyOwnerPorts)['sliceBasis']) =>
  (issue: IssueAuthorization): GuestBuildOwnerCalls['sliceBasis'] =>
    Effect.fn('CounterpartyBuildOwnerCalls.sliceBasis')(function* sliceBasis(slice: CoverageSlice) {
      if (slice.channel !== 'B2B') {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const decoded = Schema.decodeUnknownOption(B2bDiscoverySliceBasisRequestSchema)(
        {
          channel: slice.channel,
          languageTag: slice.languageTag,
          marketId: slice.marketId,
          storefrontAppId: slice.storefrontAppId,
        },
        { onExcessProperty: 'error' },
      );
      if (Option.isNone(decoded)) {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const request: B2bDiscoverySliceBasisRequest = decoded.value;
      const authorization = yield* issue(counterpartyBuildSliceBasisCall);
      const answer = yield* port(request, ...authorization).pipe(
        Effect.mapError((cause) => unavailable('Could not read the Customer Context B2B slice basis', cause)),
      );
      if (answer.outcome === 'UNAVAILABLE') {
        return yield* unavailable('Customer Context could not attest the B2B slice basis');
      }
      if (answer.outcome === 'NOT_APPLICABLE') {
        return { _tag: 'NOT_APPLICABLE' } as const;
      }
      const { tuple } = answer.basis;
      if (
        tuple.tenantId !== scope.tenantId ||
        tuple.sellingLegalEntityId !== scope.legalEntityId ||
        tuple.channel !== request.channel ||
        tuple.languageTag !== request.languageTag ||
        tuple.marketId !== request.marketId ||
        tuple.storefrontAppId !== request.storefrontAppId
      ) {
        return yield* unavailable('Customer Context did not answer the exact B2B slice');
      }
      return { _tag: 'ELIGIBLE', basis: answer.basis } as const;
    });

/**
 * The production binding of the Guest build. Every owner call acquires its own delegated assertion from the verified
 * build scope and refuses an assertion of another composition revision or one that already expired.
 */
export const guestBuildOwnerCalls = (
  scope: OperationalScope,
  ports: typeof ownerPorts = ownerPorts,
): GuestBuildOwnerCalls =>
  coverageBuildOwnerCalls(scope, ports, guestBuildClassificationsCall, guestSliceBasis(scope, ports.sliceBasis));

/** The production binding of a company build: the same Catalog evidence under its own requirement, the B2B basis. */
export const counterpartyBuildOwnerCalls = (
  scope: OperationalScope,
  ports: typeof counterpartyOwnerPorts = counterpartyOwnerPorts,
): GuestBuildOwnerCalls =>
  coverageBuildOwnerCalls(
    scope,
    ports,
    counterpartyBuildClassificationsCall,
    counterpartySliceBasis(scope, ports.sliceBasis),
  );
