import { ReadPermissionDenied, isVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { TransactionAborted } from '@app/core-runtime/sdk';
import { DateTime, Effect, Option, Schema } from 'effect';
import { normalizeMerchandisingConditionText } from '../../shared/configuration/merchandising.ts';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import { discoveryFieldRole, discoveryProfileFingerprint } from '../configuration/policy/profile.ts';
import { readEffectiveConfiguration } from './configuration.ts';
import type { EffectiveSearchConfiguration } from './configuration.ts';
import { admitDiscoveryGuest, readDiscoveryContext } from './context.ts';
import type { DiscoveryContext } from './context.ts';
import { readVerifiedDiscoveryPage, runBoundDiscoveryQuery } from './discovery-pipeline.ts';
import type { DiscoveryQueryBinding, DiscoveryQueryInput } from './discovery-pipeline.ts';
import { RELEVANCE } from './order.ts';
import { QueryInvalid, QueryUnavailable } from './outcome.ts';
import type { FullSearchIntent } from './request.ts';
import { queryUnavailable, readBoundLane } from './slice-directory.ts';
import type { ServingLane } from './slice-directory.ts';

export interface PreviewRequest {
  readonly intent: Omit<FullSearchIntent, 'cursor'>;
  readonly revisionId: string;
  readonly storefrontAppId: string;
}

type QueryContext = Parameters<typeof runBoundDiscoveryQuery>[2];
type PreviewLane = Pick<
  ServingLane,
  | 'attributeRoleBindings'
  | 'laneId'
  | 'profileFingerprint'
  | 'releaseDeadline'
  | 'sliceId'
  | 'state'
  | 'tenantId'
  | 'validFrom'
  | 'validUntil'
>;

/** Internal composition ports. The independently authorized Guest owns both reads and all verifier calls. */
export interface GuestPreviewServices<E, R> {
  readonly authorizeGuestTest: (
    tenantId: OperationalScope['tenantId'],
    storefrontAppId: string,
  ) => Effect.Effect<Option.Option<QueryContext>, E, R>;
  readonly readSliceProfile: (
    discovery: DiscoveryContext,
  ) => Effect.Effect<{ readonly candidates: readonly PreviewLane[]; readonly metrics: readonly string[] }, E, R>;
  readonly resolveTerms: DiscoveryQueryInput<E, R>['resolveTerms'];
}

const products = 'PRODUCTS';
const serving = 'SERVING';
const verified = 'VERIFIED';
const emptyQuery = 'empty_query';
const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const denied = () => new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Discovery denied' });

const ownerFailure = <E>(failure: E) => (Schema.is(ReadPermissionDenied)(failure) ? failure : unavailable());

const currentForSlice = (lane: PreviewLane, discovery: DiscoveryContext, now: DateTime.Utc) =>
  lane.tenantId === discovery.guest.tenantId &&
  lane.sliceId === discovery.lane.sliceId &&
  DateTime.Order(now, lane.validFrom) >= 0 &&
  DateTime.Order(now, lane.validUntil) < 0 &&
  (lane.releaseDeadline === null || DateTime.Order(now, lane.releaseDeadline) < 0);

const profileMatcher = Effect.fnUntraced(function* profileMatcher(
  configuration: EffectiveSearchConfiguration,
  metrics: readonly string[],
  scope: OperationalScope,
) {
  const capabilities = yield* CommerceSearchCapabilities;
  const analyzer = Option.getOrUndefined(capabilities.scopeEvidence(configuration.scope))?.profileAnalyzer;
  const [language] = configuration.scope.languageTag.split('-');
  if (analyzer === undefined || (language !== 'cs' && language !== 'en')) {
    return yield* unavailable();
  }
  const fingerprint = yield* discoveryProfileFingerprint({
    analyzer,
    group: products,
    language,
    metrics: metrics.toSorted(compareCoreSearchText),
    options: configuration.options,
  }).pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  const bindings = coreSearchStableJson(
    Object.fromEntries(
      configuration.options.fields.flatMap(({ enabled, key }) =>
        enabled && key.kind === 'ATTRIBUTE' ? [[discoveryFieldRole(key), key.definitionRef.resourceId]] : [],
      ),
    ),
  );
  return (lane: PreviewLane) =>
    lane.profileFingerprint === fingerprint && coreSearchStableJson(lane.attributeRoleBindings) === bindings;
});

// A draft can introduce schedule edges absent from the live publication. The selected lane's
// own release horizon must already cover them; never rewrite the issued seal or local deadline.
const coversDraftSchedule = (
  configuration: EffectiveSearchConfiguration,
  lane: ServingLane,
  now: DateTime.Utc,
  query: string,
) => {
  if (configuration.options.defaultSort !== RELEVANCE) {
    return true;
  }
  const from = DateTime.toEpochMillis(now);
  const until = Math.min(
    DateTime.toEpochMillis(lane.validUntil),
    lane.releaseDeadline === null ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(lane.releaseDeadline),
  );
  const normalizedQuery = normalizeMerchandisingConditionText(query);
  return !configuration.merchandising.rules.some(
    ({ condition, endsAt, startsAt }) =>
      (condition === undefined ||
        (condition.languageTag === configuration.scope.languageTag &&
          normalizeMerchandisingConditionText(condition.manuallyAuthoredText) === normalizedQuery)) &&
      [startsAt, endsAt].some((edge) => edge !== undefined && from < edge && edge < until),
  );
};

export const previewDiscovery = Effect.fnUntraced(function* previewDiscovery<E, R>(
  request: PreviewRequest,
  verifiedStaffScope: OperationalScope,
  services: GuestPreviewServices<E, R>,
) {
  const registry = yield* CommerceSearchCapabilities;
  const capabilities = yield* registry.read;
  if (capabilities['preview.guest-test-scope'].kind === 'not_installed' || 'cursor' in request.intent) {
    return yield* unavailable();
  }
  const { tenantId } = verifiedStaffScope;
  const authorized = yield* services
    .authorizeGuestTest(tenantId, request.storefrontAppId)
    .pipe(Effect.mapError(ownerFailure));
  if (Option.isNone(authorized)) {
    return yield* unavailable();
  }
  const context = authorized.value;
  const { scope } = context;
  if (
    !isVerifiedGatewayPrincipalContext(scope) ||
    scope.authMethod !== 'oauth_client' ||
    scope.trustedStorefrontChannel !== 'B2C'
  ) {
    return yield* denied();
  }
  if (scope.tenantId !== tenantId || scope.trustedStorefrontId !== request.storefrontAppId) {
    return yield* unavailable();
  }
  const { intent, revisionId } = request;
  const guest = yield* admitDiscoveryGuest(intent.languageTag, context);
  if (intent.purpose === emptyQuery) {
    return { kind: emptyQuery } as const;
  }
  const proposedSelector = { kind: 'revision', revisionId } as const;
  const bindings = yield* context
    .transaction(
      Effect.fnUntraced(function* resolveBindings(
        reads: Parameters<Parameters<QueryContext['transaction']>[0]>[0],
        { operationAt }: Parameters<Parameters<QueryContext['transaction']>[0]>[1],
      ) {
        const discovery = yield* readDiscoveryContext(guest, reads.directory, scope, operationAt);
        const [configuration, proposed] = yield* Effect.all(
          [
            readEffectiveConfiguration(discovery, reads.configuration, scope),
            readEffectiveConfiguration(discovery, reads.configuration, scope, undefined, proposedSelector),
          ],
          { concurrency: 1 },
        );
        if (proposed.revisionId !== revisionId) {
          return yield* unavailable();
        }
        const { candidates, metrics } = yield* services.readSliceProfile(discovery).pipe(Effect.mapError(ownerFailure));
        const [matchesLive, matchesProposed] = yield* Effect.all(
          [profileMatcher(configuration, metrics, scope), profileMatcher(proposed, metrics, scope)],
          { concurrency: 1 },
        );
        const now = yield* DateTime.now;
        if (
          !matchesLive(discovery.lane) ||
          !currentForSlice(discovery.lane, discovery, now) ||
          (guest.nextApplicabilityBoundary !== undefined && DateTime.Order(now, guest.nextApplicabilityBoundary) >= 0)
        ) {
          return yield* unavailable();
        }
        const live = {
          configuration,
          configurationSelector: { kind: 'active' },
          discovery,
          emitContinuation: false,
          expectedState: serving,
        } as const satisfies DiscoveryQueryBinding;
        if (matchesProposed(discovery.lane)) {
          if (!coversDraftSchedule(proposed, discovery.lane, now, intent.query)) {
            return yield* unavailable();
          }
          return {
            live,
            proposed: { ...live, configuration: proposed, configurationSelector: proposedSelector },
            scheduleCheckedAt: now,
          };
        }
        const [candidate] = candidates
          .filter((lane) => lane.state === verified && currentForSlice(lane, discovery, now) && matchesProposed(lane))
          .toSorted((left, right) => compareCoreSearchText(left.laneId, right.laneId));
        if (candidate === undefined) {
          return yield* unavailable();
        }
        const selected = yield* readBoundLane(guest, reads.directory, scope, now, candidate.laneId, verified);
        if (
          selected.configurationGeneration !== discovery.configurationGeneration ||
          !currentForSlice(selected.lane, discovery, now) ||
          !matchesProposed(selected.lane) ||
          !coversDraftSchedule(proposed, selected.lane, now, intent.query)
        ) {
          return yield* unavailable();
        }
        return {
          live,
          proposed: {
            configuration: proposed,
            configurationSelector: proposedSelector,
            discovery: { ...selected, guest },
            emitContinuation: false,
            expectedState: verified,
          } as const satisfies DiscoveryQueryBinding,
          scheduleCheckedAt: now,
        };
      }),
    )
    .pipe(
      Effect.catchIf(Schema.is(TransactionAborted), (failure) =>
        Effect.fail(failure.reason === 'owner_denied' ? denied() : unavailable()),
      ),
    );
  const input = {
    group: products,
    include: { matchedMembers: 0, total: true },
    intent,
    pageSize: 24,
    resolveTerms: (discovery: DiscoveryContext, configuration: EffectiveSearchConfiguration) =>
      services.resolveTerms(discovery, configuration).pipe(Effect.mapError(ownerFailure)),
  } as const;
  const [live, proposed] = yield* Effect.all(
    [runBoundDiscoveryQuery(input, bindings.live, context), runBoundDiscoveryQuery(input, bindings.proposed, context)],
    { concurrency: 1 },
  ).pipe(Effect.catchIf(Schema.is(QueryInvalid), () => Effect.fail(unavailable())));
  const liveObservation = readVerifiedDiscoveryPage(live.verifiedPage);
  const proposedObservation = readVerifiedDiscoveryPage(proposed.verifiedPage);
  if (DateTime.isLessThan(proposedObservation.evidence.readAt, bindings.scheduleCheckedAt)) {
    return yield* unavailable();
  }
  const comparison = {
    kind: 'comparison',
    live: { facets: live.page.facets, productRefs: liveObservation.evidence.productRefs, total: live.page.total },
    proposed: {
      facets: proposed.page.facets,
      productRefs: proposedObservation.evidence.productRefs,
      total: proposed.page.total,
    },
  } as const;
  const releaseAt = yield* DateTime.now;
  if (!liveObservation.proof.allowsReleaseAt(releaseAt) || !proposedObservation.proof.allowsReleaseAt(releaseAt)) {
    return yield* unavailable();
  }
  return comparison;
});
