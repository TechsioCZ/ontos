import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { Redacted } from 'effect';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { DateTime, Effect, Option, Schema } from 'effect';
import { readNow } from './read-clock.ts';
import { normalizeMerchandisingConditionText } from '../../shared/configuration/merchandising.ts';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import { validateLexiconRules } from '../configuration/lexicon/validate.ts';
import { effectivePolicyProblems } from '../configuration/lifecycle/assessment.ts';
import { discoveryFieldRole, discoveryProfileFingerprint } from '../configuration/policy/profile.ts';
import { readEffectiveConfiguration } from './configuration.ts';
import type { EffectiveSearchConfiguration, QueryConfigurationReads } from './configuration.ts';
import { admittedMarket, admitDiscoveryGuest, readDiscoveryContext, withDiscoveryContext } from './context.ts';
import type { DiscoveryContext, DiscoveryContextServices } from './context.ts';
import { readVerifiedDiscoveryPage, runBoundDiscoveryQuery } from './discovery-pipeline.ts';
import type { DiscoveryQueryBinding, DiscoveryQueryInput } from './discovery-pipeline.ts';
import { assembleProducts, explainProduct } from './listing.ts';
import { RELEVANCE } from './order.ts';
import { QueryInvalid, QueryUnavailable } from './outcome.ts';
import { verifyPreviewAuthorization } from './preview-authorization.ts';
import { sameIdentity } from './release.ts';
import type { GuestPreviewRequestSchema } from '@app/commerce-search-contracts/domain/preview';
import { admitStorefrontCompany } from '../services/company-admission.ts';
import { admitStorefrontRetail } from '../services/retail-admission.ts';
import { queryUnavailable, readBoundLane } from './slice-directory.ts';
import type { DiscoveryGuest, ServingLane, readPreviewProfile } from './slice-directory.ts';

export type PreviewRequest = (typeof GuestPreviewRequestSchema.Type)['request'];

type BoundContext = Parameters<typeof runBoundDiscoveryQuery>[2];
export interface PreviewReads extends DiscoveryContextServices {
  readonly configuration: QueryConfigurationReads;
  readonly readPreviewProfile: (discovery: DiscoveryContext) => ReturnType<typeof readPreviewProfile>;
}
type QueryContext = Omit<BoundContext, 'transaction'> & {
  readonly transaction: TransactionCapability<PreviewReads>;
};
type PreviewLane = Effect.Success<ReturnType<typeof readPreviewProfile>>['candidates'][number];

/** Internal composition ports. The independently authorized Guest owns both reads and all verifier calls. */
export interface GuestPreviewServices<E, R> {
  readonly context: QueryContext;
  readonly resolveTerms: DiscoveryQueryInput<E, R>['resolveTerms'];
}

const products = 'PRODUCTS';
const serving = 'SERVING';
const verified = 'VERIFIED';
const emptyQuery = 'empty_query';
const unattributed = { matchedMembers: 0, total: true };
const attributed = { adjustments: true, matchedMembers: 0, total: true } as const;
const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const denied = () => new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Discovery denied' });

const ownerFailure = <E>(failure: E) => (Schema.is(ReadPermissionDenied)(failure) ? failure : unavailable());

interface PreviewAudience {
  readonly boundary: DateTime.Utc | undefined;
  readonly context: QueryContext;
  /** Present only for a Guest test context; a real signed-in selection has no Guest. */
  readonly guest?: DiscoveryGuest;
  readonly languageTag: string;
}

/** The capability the request's own signed-in owner contract needs, or none for a Guest. */
const previewContextCapability = (request: PreviewRequest, capabilities: CommerceSearchCapabilityStates) => {
  if (request.retail !== undefined) {
    return capabilities['customer.retail-discovery'];
  }
  if (request.b2b !== undefined) {
    return capabilities['customer.b2b-discovery'];
  }
  return null;
};

/**
 * Run the same binding reads for every audience. A Guest keeps its single transaction; a real signed-in shopper is
 * admitted and served through `withDiscoveryContext`, the same path as storefront search, so a revoked proof or a moved
 * lane is refused exactly as it is there.
 */
const resolveAudienceBindings = <A, E, R>(
  admitted: PreviewAudience,
  resolveBindings: (discovery: DiscoveryContext, reads: PreviewReads) => Effect.Effect<A, E, R>,
) => {
  if (admitted.guest !== undefined) {
    const { guest } = admitted;
    return admitted.context
      .transaction(
        Effect.fnUntraced(function* resolveGuestBindings(
          reads: PreviewReads,
          { operationAt }: Parameters<Parameters<QueryContext['transaction']>[0]>[1],
        ) {
          const discovery = yield* readDiscoveryContext(guest, reads.directory, admitted.context.scope, operationAt);
          return yield* resolveBindings(discovery, reads);
        }),
      )
      .pipe(
        Effect.catchIf(Schema.is(TransactionAborted), (failure) =>
          Effect.fail(failure.reason === 'owner_denied' ? denied() : unavailable()),
        ),
      );
  }
  return withDiscoveryContext<PreviewReads, A, E, R, never>(
    admitted.languageTag,
    admitted.context,
    () => ({
      kind: 'read' as const,
      run: Effect.fnUntraced(function* resolveSignedInBindings(discovery: DiscoveryContext, reads: PreviewReads) {
        return yield* resolveBindings(discovery, reads);
      }),
    }),
    admittedMarket(admitted.context).requestedMarketId,
  );
};

const effectiveIntentFor = (intent: PreviewRequest['intent'], admitted: PreviewAudience) =>
  admitted.guest === undefined ? { ...intent, languageTag: admitted.languageTag } : intent;

/**
 * Admits the request's one audience through the existing owner contracts: the Guest, a real signed-in Retail shopper
 * with a Customer Context proof, or a buyer acting for one company. No subject is invented and no staff grant enters
 * the customer query; a refused or revoked proof is a refusal, never a Guest answer.
 */
const admitPreviewAudience = Effect.fnUntraced(function* admitPreviewAudience(
  request: PreviewRequest,
  context: QueryContext,
): Effect.fn.Return<PreviewAudience, InstanceType<typeof QueryUnavailable> | ReadPermissionDenied> {
  const { languageTag } = request.intent;
  if (request.retail !== undefined) {
    const retail = yield* admitStorefrontRetail(languageTag, request.retail, context).pipe(
      Effect.catchTag('SignedInSelectionDenied', () => Effect.fail(denied())),
    );
    if (request.audience?.channel === 'B2C' && request.audience.retailProfileId !== retail.context.retailProfileId) {
      return yield* denied();
    }
    return {
      boundary: retail.context.nextApplicabilityBoundary,
      context: { ...context, retail },
      languageTag: retail.context.languageTag,
    };
  }
  if (request.b2b !== undefined) {
    const company = yield* admitStorefrontCompany(languageTag, request.b2b, context);
    return {
      boundary: company.context.nextApplicabilityBoundary,
      context: { ...context, company },
      languageTag: company.context.languageTag,
    };
  }
  const guest = yield* admitDiscoveryGuest(languageTag, context);
  return { boundary: guest.nextApplicabilityBoundary, context, guest, languageTag: guest.languageTag };
});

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
  capabilities: CommerceSearchCapabilityStates,
  purpose: Parameters<typeof effectivePolicyProblems>[3],
) {
  const registry = yield* CommerceSearchCapabilities;
  const facts = Option.getOrUndefined(registry.scopeEvidence(configuration.scope));
  const [language] = configuration.scope.languageTag.split('-');
  if (facts === undefined || (language !== 'cs' && language !== 'en')) {
    return yield* unavailable();
  }
  const problems = yield* effectivePolicyProblems(configuration, capabilities, facts.catalog, purpose);
  if (problems.length > 0) {
    return yield* unavailable();
  }
  if (configuration.lexicon.length > 0) {
    if (facts.catalog === undefined) {
      return yield* unavailable();
    }
    yield* validateLexiconRules({
      bounds: registry.lexiconBounds,
      protectedIdentityTerms: facts.catalog.protectedIdentityTerms,
      rules: configuration.lexicon,
    }).pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  }
  const fingerprint = yield* discoveryProfileFingerprint({
    analyzer: facts.profileAnalyzer,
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
  const until = lane.validUntil.pipe(DateTime.min(lane.releaseDeadline ?? lane.validUntil), DateTime.toEpochMillis);
  const normalizedQuery = normalizeMerchandisingConditionText(query);
  return !configuration.merchandising.rules.some(
    ({ condition, endsAt, startsAt }) =>
      (condition === undefined ||
        (condition.languageTag === configuration.scope.languageTag &&
          normalizeMerchandisingConditionText(condition.manuallyAuthoredText) === normalizedQuery)) &&
      [startsAt, endsAt].some((edge) => edge !== undefined && from < edge && edge < until),
  );
};

const comparisonSide = Effect.fnUntraced(function* comparisonSide(
  result: Effect.Success<ReturnType<typeof runBoundDiscoveryQuery>>,
  { configuration }: DiscoveryQueryBinding,
) {
  const observation = readVerifiedDiscoveryPage(result.verifiedPage);
  const { total } = result.page;
  // CATCHING_UP proves at most the surviving page hits, never a comparable result set or its aggregates.
  if (observation.proof.rejectedProductRefs !== undefined || total === undefined) {
    return yield* unavailable();
  }
  const hits = yield* assembleProducts(observation);
  // Full search requests no facet counts; an empty projection is not a measured result.
  return {
    observation,
    page: {
      groupOrder: configuration.options.groupOrder,
      productRefs: hits.map(({ identity }) => identity.productRef),
      total,
    },
  };
});

/** Only a newly minted owner proof is outside the staff receipt. Admission checks its profile/company. */
const authorizedQuestion = (request: PreviewRequest) => {
  const { b2b, retail, ...question } = request;
  const { audience } = question;
  if (audience === undefined) {
    return b2b === undefined && retail === undefined ? question : null;
  }
  const matches =
    audience.channel === 'B2C'
      ? b2b === undefined && retail?.marketId === audience.marketId
      : retail === undefined && b2b?.marketId === audience.marketId && b2b.counterpartyId === audience.counterpartyId;
  return matches ? question : null;
};

const authorizeExecution = (request: PreviewRequest, scope: OperationalScope, receipt: Redacted.Redacted) => {
  const question = authorizedQuestion(request);
  return question === null ? Effect.fail(denied()) : verifyPreviewAuthorization(question, scope, receipt);
};
export const previewDiscovery = Effect.fnUntraced(function* previewDiscovery<E, R>(
  request: PreviewRequest,
  receipt: Redacted.Redacted,
  services: GuestPreviewServices<E, R>,
) {
  const registry = yield* CommerceSearchCapabilities;
  const capabilities = yield* registry.read;
  const contextCapability = previewContextCapability(request, capabilities);
  if (
    capabilities['preview.guest-test-scope'].kind === 'not_installed' ||
    contextCapability?.kind === 'not_installed' ||
    'cursor' in request.intent
  ) {
    return yield* unavailable();
  }
  const { context } = services;
  const { scope } = context;
  const { allowsReleaseAt, namesMerchandisingRules } = yield* authorizeExecution(request, scope, receipt);
  const { intent, revisionId } = request;
  const admitted = yield* admitPreviewAudience(request, context);
  if (intent.purpose === emptyQuery) {
    if (!allowsReleaseAt(yield* DateTime.now)) {
      return yield* denied();
    }
    return { kind: emptyQuery } as const;
  }
  const effectiveIntent = effectiveIntentFor(intent, admitted);
  const proposedSelector = { kind: 'revision', revisionId } as const;
  const resolveBindings = Effect.fnUntraced(function* resolveBindings(
    discovery: DiscoveryContext,
    reads: PreviewReads,
  ) {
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
    const { candidates, metrics } = yield* reads.readPreviewProfile(discovery).pipe(Effect.mapError(ownerFailure));
    const [matchesLive, matchesProposed] = yield* Effect.all(
      [
        profileMatcher(configuration, metrics, scope, capabilities, 'SERVE'),
        profileMatcher(proposed, metrics, scope, capabilities, 'ACTIVATE'),
      ],
      { concurrency: 1 },
    );
    const now = yield* readNow;
    if (
      !matchesLive(discovery.lane) ||
      !currentForSlice(discovery.lane, discovery, now) ||
      (admitted.boundary !== undefined && DateTime.Order(now, admitted.boundary) >= 0)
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
      if (!coversDraftSchedule(proposed, discovery.lane, now, effectiveIntent.query)) {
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
    const selected = yield* readBoundLane(discovery.guest, reads.directory, scope, now, candidate.laneId, verified);
    if (
      selected.configurationGeneration !== discovery.configurationGeneration ||
      !currentForSlice(selected.lane, discovery, now) ||
      !matchesProposed(selected.lane) ||
      !coversDraftSchedule(proposed, selected.lane, now, effectiveIntent.query)
    ) {
      return yield* unavailable();
    }
    return {
      live,
      proposed: {
        configuration: proposed,
        configurationSelector: proposedSelector,
        discovery: selected,
        emitContinuation: false,
        expectedState: verified,
      } as const satisfies DiscoveryQueryBinding,
      scheduleCheckedAt: now,
    };
  });
  const bindings = yield* resolveAudienceBindings(admitted, resolveBindings);
  const { explain } = request;
  const input = {
    group: products,
    // Only Explain for a staff member who may manage the merchandising rules asks Core which applied to each hit.
    include: explain !== undefined && namesMerchandisingRules ? attributed : unattributed,
    intent: effectiveIntent,
    pageSize: 24,
    resolveTerms: (discovery: DiscoveryContext, configuration: EffectiveSearchConfiguration) =>
      services.resolveTerms(discovery, configuration).pipe(Effect.mapError(ownerFailure)),
  } as const;
  const compare = (binding: DiscoveryQueryBinding) =>
    runBoundDiscoveryQuery(input, binding, admitted.context).pipe(
      Effect.catchIf(Schema.is(QueryInvalid), () => Effect.fail(unavailable())),
      Effect.flatMap((result) => comparisonSide(result, binding)),
    );
  const [{ observation: baseline, page: live }, { observation: candidate, page: proposed }] = yield* Effect.all(
    [compare(bindings.live), compare(bindings.proposed)],
    { concurrency: 1 },
  );
  // Distinct lanes may have separate seals, but they must describe the same Guest and owner facts.
  const before = baseline.evidence.seal;
  const after = candidate.evidence.seal;
  if (
    before.sliceBasisKey !== after.sliceBasisKey ||
    before.catalogBasis !== after.catalogBasis ||
    before.classificationBasis !== after.classificationBasis ||
    before.policyEpoch !== after.policyEpoch
  ) {
    return yield* unavailable();
  }
  // A separate draft lane's verification cannot detect a live publication change during the second read.
  if (
    baseline.identity.laneId !== candidate.identity.laneId &&
    !sameIdentity(baseline.identity, yield* baseline.rereadIdentity())
  ) {
    return yield* unavailable();
  }
  const releaseAt = yield* readNow;
  // The staff receipt is sealed and judged on the process clock; the owners' evidence only on theirs.
  if (!allowsReleaseAt(yield* DateTime.now)) {
    return yield* denied();
  }
  if (
    DateTime.isLessThan(candidate.evidence.readAt, bindings.scheduleCheckedAt) ||
    !baseline.proof.allowsReleaseAt(releaseAt) ||
    !candidate.proof.allowsReleaseAt(releaseAt)
  ) {
    return yield* unavailable();
  }
  if (explain === undefined) {
    return { kind: 'comparison', live, proposed } as const;
  }
  // Explain reads nothing more: both sides come from the pages just released and, when the receipt names rules, the
  // orders they were ranked with.
  const explainSide = (observation: typeof baseline, side: typeof live) =>
    explainProduct(
      observation.page.hits,
      { adjustmentRules: observation.adjustmentRules, query: intent.query, slots: observation.slots },
      side.productRefs,
      explain,
    );
  return {
    kind: 'explanation',
    live: yield* explainSide(baseline, live),
    proposed: yield* explainSide(candidate, proposed),
  } as const;
});
