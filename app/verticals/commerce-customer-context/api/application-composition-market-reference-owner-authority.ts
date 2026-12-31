import type {
  ActiveApplicationCompositionLoad,
  ActiveApplicationCompositionSnapshot,
  OperationalScope,
  TenantModuleStateServiceContract,
} from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
  ReadHandlerUnavailable,
  TenantModuleStateService,
} from '@app/core-runtime';
import { CartMarketAffectedUseSourceEvidenceSchema } from '@app/commerce-cart-finalization-contracts/market-affected-use';
import { executeMarketAffectedUseWithAuthorization as executeCartMarketAffectedUse } from '@app/commerce-cart-finalization-contracts/market-affected-use/client';
import { OrderMarketAffectedUseSourceEvidenceSchema } from '@app/commerce-order-contracts/market-affected-use';
import { executeMarketAffectedUseWithAuthorization as executeOrderMarketAffectedUse } from '@app/commerce-order-contracts/market-affected-use/client';
import { MarketAffectedUseSourceEvidenceSchema } from '@app/customer-market-retirement-contracts';
import type {
  MarketAffectedUseAssessmentRequest,
  MarketAffectedUseSourceEvidence,
} from '@app/customer-market-retirement-contracts';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Clock, Config, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';

import { MarketReferenceOwnerDeploymentStateAuthorityService } from '../src/api/market-affected-use-assessment.read.ts';
import type {
  MarketReferenceOwnerDeploymentStateAuthority,
  MarketReferenceOwnerLiveUse,
} from '../src/api/market-affected-use-assessment.read.ts';

const marketReferenceOwnerModuleIds = ['commerce.cart', 'commerce.order'] as const;
export type MarketReferenceOwnerModuleId = (typeof marketReferenceOwnerModuleIds)[number];

/** The source identity each installed owner's affected-use evidence must carry. */
export const marketReferenceOwnerSourceIds = {
  'commerce.cart': 'commerce.cart.market-affected-use',
  'commerce.order': 'commerce.order.market-affected-use',
} as const satisfies Record<MarketReferenceOwnerModuleId, string>;

/**
 * UNIMPLEMENTED is the retained evidence identity for absence from this Composition; it proves neither that
 * owner code never existed nor that historical obligations ended. INSTALLED proves presence in the same
 * snapshot and is only valid next to that owner's own affected-use evidence.
 */
export const CompositionStateSchema = Schema.Literals(['INSTALLED', 'UNIMPLEMENTED', 'NOT_INSTALLED_FOR_TENANT']);
export type CompositionState = typeof CompositionStateSchema.Type;

/** What an installed owner answered; its evidence is in the encoded form both sides of the wire agree on. */
export interface MarketReferenceOwnerAnswer {
  readonly evaluatedAt: DateTime.Utc;
  readonly liveUseCount: number;
  readonly marketRef: MarketAffectedUseAssessmentRequest['marketRef'];
  readonly sourceEvidence: typeof MarketAffectedUseSourceEvidenceSchema.Encoded;
  readonly tenantId: MarketAffectedUseAssessmentRequest['tenantId'];
}

/** One installed owner's affected-use read, bound to the active Composition revision it is called under. */
export type MarketReferenceOwnerRead = (
  input: MarketAffectedUseAssessmentRequest,
  scope: OperationalScope,
  compositionRevision: string,
) => Effect.Effect<MarketReferenceOwnerAnswer, ReadHandlerUnavailable>;

export type MarketReferenceOwnerReads = Readonly<Record<MarketReferenceOwnerModuleId, MarketReferenceOwnerRead>>;

const unavailable = (reason: string, cause?: unknown): ReadHandlerUnavailable => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const compositionEvidence = (
  moduleId: MarketReferenceOwnerModuleId,
  proof:
    | { readonly state: Exclude<CompositionState, 'NOT_INSTALLED_FOR_TENANT'> }
    | { readonly state: 'NOT_INSTALLED_FOR_TENANT'; readonly tenantId: string },
  snapshot: ActiveApplicationCompositionSnapshot,
): Effect.Effect<MarketAffectedUseSourceEvidence, ReadHandlerUnavailable> => {
  const { revision } = snapshot.composition;
  const { state } = proof;
  const presence = state === 'INSTALLED' ? 'present' : 'absent';
  const predicate = proof.state === 'NOT_INSTALLED_FOR_TENANT' ? `tenant-absent:${proof.tenantId}` : presence;
  const binding = proof.state === 'NOT_INSTALLED_FOR_TENANT' ? `${state}\0${proof.tenantId}` : state;
  return Schema.decodeEffect(MarketAffectedUseSourceEvidenceSchema)({
    completenessEvidence: {
      nextApplicabilityBoundary: DateTime.formatIso(snapshot.validUntil),
      observedAt: DateTime.formatIso(snapshot.observedAt),
      ownerRevision: revision,
      scope: {
        declaredScopeRef: `application-composition:${revision}`,
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: `application-composition:module:${moduleId}:${predicate}`,
      },
    },
    currentness: 'CURRENT',
    digest: Hex.encode(sha256(utf8ToBytes(`${revision}\0${moduleId}\0${binding}`))),
    generation: revision,
    ownerRevision: revision,
    sourceId: `application-composition:${moduleId}:${state}`,
  }).pipe(
    Effect.mapError((cause) => unavailable(`Application Composition evidence for ${moduleId} is invalid`, cause)),
  );
};

/**
 * The owner's answer is used only when it describes exactly the requested Tenant, Market and instant and its
 * evidence covers the owner predicate of the trusted Legal Entity; anything else is not this proof.
 */
const verifiedOwnerEvidence = (
  moduleId: MarketReferenceOwnerModuleId,
  answer: MarketReferenceOwnerAnswer,
  input: MarketAffectedUseAssessmentRequest,
  legalEntityId: string,
): Effect.Effect<MarketAffectedUseSourceEvidence, ReadHandlerUnavailable> => {
  const sourceId = marketReferenceOwnerSourceIds[moduleId];
  const evidence = answer.sourceEvidence;
  const { scope } = evidence.completenessEvidence;
  const evaluatedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(input.evaluatedAt));
  const observedAt = DateTime.make(evidence.completenessEvidence.observedAt);
  if (
    answer.tenantId !== input.tenantId ||
    answer.marketRef.tenantId !== input.tenantId ||
    answer.marketRef.resourceId !== input.marketRef.resourceId ||
    DateTime.toEpochMillis(answer.evaluatedAt) !== evaluatedAt ||
    !Number.isSafeInteger(answer.liveUseCount) ||
    answer.liveUseCount < 0 ||
    evidence.sourceId !== sourceId ||
    scope.kind !== 'EXACT_PREDICATE' ||
    scope.predicateRef !== `${sourceId}:${input.tenantId}:${legalEntityId}:${input.marketRef.resourceId}` ||
    evidence.ownerRevision !== `${sourceId}:${evidence.digest}` ||
    Option.isNone(observedAt) ||
    DateTime.toEpochMillis(observedAt.value) > evaluatedAt
  ) {
    return Effect.fail(unavailable(`Market-reference owner ${moduleId} returned affected use for another scope`));
  }
  return Schema.decodeEffect(MarketAffectedUseSourceEvidenceSchema)(evidence).pipe(
    Effect.mapError((cause) => unavailable(`Market-reference owner ${moduleId} returned invalid evidence`, cause)),
  );
};

type ReadStates = TenantModuleStateServiceContract['getTenantModuleStates'];

interface OwnerProofContext {
  readonly input: MarketAffectedUseAssessmentRequest;
  readonly legalEntityId: string;
  readonly ownerReads: MarketReferenceOwnerReads;
  readonly readStates: ReadStates;
  readonly scope: OperationalScope;
  readonly snapshot: ActiveApplicationCompositionSnapshot;
}

interface OwnerProof {
  readonly evidence: readonly MarketAffectedUseSourceEvidence[];
  readonly liveUse: MarketReferenceOwnerLiveUse | null;
}

/** Composition absence, tenant absence and an owner answer are three distinct proofs. */
const proveOwner = Effect.fn('ApplicationCompositionMarketReferenceOwnerAuthority.proveOwner')(function* proveOwner(
  moduleId: MarketReferenceOwnerModuleId,
  context: OwnerProofContext,
) {
  const { input, legalEntityId, ownerReads, scope, snapshot } = context;
  if (!snapshot.composition.modules.some((module) => module.moduleId === moduleId)) {
    const absence = yield* compositionEvidence(moduleId, { state: 'UNIMPLEMENTED' }, snapshot);
    return { evidence: [absence], liveUse: null } satisfies OwnerProof;
  }
  // Core retains a row on deactivation and archival. Shell's refusal conflates those states with no row.
  const states = yield* context
    .readStates(input.tenantId, [moduleId])
    .pipe(Effect.mapError((cause) => unavailable(`Cannot verify tenant installation of ${moduleId}`, cause)));
  if (states.length === 0) {
    const absence = yield* compositionEvidence(
      moduleId,
      { state: 'NOT_INSTALLED_FOR_TENANT', tenantId: input.tenantId },
      snapshot,
    );
    return { evidence: [absence], liveUse: null } satisfies OwnerProof;
  }
  const [record] = states;
  if (states.length !== 1 || record?.moduleKey !== moduleId) {
    return yield* unavailable(`Contradictory tenant installation evidence for ${moduleId}`);
  }
  const answer = yield* ownerReads[moduleId](input, scope, snapshot.composition.revision).pipe(
    Effect.mapError((cause) =>
      unavailable(
        `Market-reference owner ${moduleId} has tenant state ${record.state}; its affected use is unavailable`,
        cause,
      ),
    ),
  );
  const evidence = yield* Effect.all(
    [
      compositionEvidence(moduleId, { state: 'INSTALLED' }, snapshot),
      verifiedOwnerEvidence(moduleId, answer, input, legalEntityId),
    ],
    { concurrency: 2 },
  );
  const liveUse = answer.liveUseCount > 0 ? { count: answer.liveUseCount, moduleId } : null;
  return { evidence, liveUse } satisfies OwnerProof;
});

export const makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority = (
  load: ActiveApplicationCompositionLoad,
  { ownerReads, readStates }: Pick<OwnerProofContext, 'ownerReads' | 'readStates'>,
): MarketReferenceOwnerDeploymentStateAuthority => ({
  proveReferenceOwnerStates: Effect.fn(
    'ApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority.proveReferenceOwnerStates',
  )(function* proveReferenceOwnerStates(input: MarketAffectedUseAssessmentRequest, scope: OperationalScope) {
    const { legalEntityId } = scope;
    if (legalEntityId === undefined || input.tenantId !== scope.tenantId) {
      return yield* unavailable('Market-reference owner evidence requires the trusted Tenant and Legal Entity');
    }
    const snapshot = yield* load.pipe(
      Effect.mapError((cause) => unavailable('Authoritative Application Composition evidence is unavailable', cause)),
    );
    const context: OwnerProofContext = { input, legalEntityId, ownerReads, readStates, scope, snapshot };
    const owners = yield* Effect.forEach(marketReferenceOwnerModuleIds, (moduleId) => proveOwner(moduleId, context), {
      concurrency: 1,
    });
    return Object.freeze({
      liveOwnerUses: Object.freeze(owners.flatMap(({ liveUse }) => (liveUse === null ? [] : [liveUse]))),
      sourceEvidence: Object.freeze(owners.flatMap(({ evidence }) => evidence)),
    });
  }),
});

const httpUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0
      ? undefined
      : 'A trusted HTTP(S) gateway URL is required',
  ),
);
const ownerConfiguration = Config.all({
  cart: Config.schema(httpUrl, 'ONTOS_COMMERCE_CART_API_BASE_URL'),
  order: Config.schema(httpUrl, 'ONTOS_COMMERCE_ORDER_API_BASE_URL'),
});

/**
 * Relays the retiring user to an installed owner under the trusted Legal Entity. The gateway context must
 * belong to the same active Composition revision the presence proof names.
 */
const delegatedOwnerContext = Effect.fn('ApplicationCompositionMarketReferenceOwnerAuthority.delegatedOwnerContext')(
  function* delegatedOwnerContext(
    audience: 'commerce-cart' | 'commerce-order',
    configuredBaseUrl: Option.Option<URL>,
    crypto: SecureRandom.SecureRandom['Service'],
    scope: OperationalScope,
    compositionRevision: string,
  ) {
    if (Option.isNone(configuredBaseUrl)) {
      return yield* unavailable(`The ${audience} affected-use endpoint is not configured`);
    }
    const delegation = yield* acquireDelegatedGatewayContext(
      {
        audience,
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        subject: { _tag: 'Assertion', scope },
      },
      crypto,
    ).pipe(Effect.mapError((cause) => unavailable(`The ${audience} gateway context is unavailable`, cause)));
    if (
      delegation.compositionRevision !== compositionRevision ||
      delegation.expiresAt * 1000 <= (yield* Clock.currentTimeMillis)
    ) {
      return yield* unavailable('Shell returned an expired or mismatched gateway credential');
    }
    return { baseUrl: configuredBaseUrl.value, delegation };
  },
);

const ownerRequest = (input: MarketAffectedUseAssessmentRequest) => ({
  evaluatedAt: DateTime.makeUnsafe(input.evaluatedAt),
  marketRef: input.marketRef,
  tenantId: input.tenantId,
});

const ownerAnswer = (
  response: Omit<MarketReferenceOwnerAnswer, 'liveUseCount' | 'sourceEvidence'> & {
    readonly liveUses: { readonly count: number };
  },
  sourceEvidence: MarketReferenceOwnerAnswer['sourceEvidence'],
): MarketReferenceOwnerAnswer => ({
  evaluatedAt: response.evaluatedAt,
  liveUseCount: response.liveUses.count,
  marketRef: response.marketRef,
  sourceEvidence,
  tenantId: response.tenantId,
});

const cartOwnerRead = (
  configuredBaseUrl: Option.Option<URL>,
  crypto: SecureRandom.SecureRandom['Service'],
): MarketReferenceOwnerRead =>
  Effect.fn('ApplicationCompositionMarketReferenceOwnerAuthority.cartOwnerRead')(function* readCart(
    input: MarketAffectedUseAssessmentRequest,
    scope: OperationalScope,
    compositionRevision: string,
  ) {
    const { baseUrl, delegation } = yield* delegatedOwnerContext(
      'commerce-cart',
      configuredBaseUrl,
      crypto,
      scope,
      compositionRevision,
    );
    const response = yield* executeCartMarketAffectedUse(
      ownerRequest(input),
      delegation.authorization,
      scope.correlationId,
      { baseUrl, compositionRevision },
    ).pipe(Effect.mapError((cause) => unavailable('The commerce-cart affected-use read failed', cause)));
    const sourceEvidence = yield* Schema.encodeEffect(CartMarketAffectedUseSourceEvidenceSchema)(
      response.sourceEvidence,
    ).pipe(Effect.mapError((cause) => unavailable('The commerce-cart affected-use evidence is invalid', cause)));
    return ownerAnswer(response, sourceEvidence);
  });

const orderOwnerRead = (
  configuredBaseUrl: Option.Option<URL>,
  crypto: SecureRandom.SecureRandom['Service'],
): MarketReferenceOwnerRead =>
  Effect.fn('ApplicationCompositionMarketReferenceOwnerAuthority.orderOwnerRead')(function* readOrder(
    input: MarketAffectedUseAssessmentRequest,
    scope: OperationalScope,
    compositionRevision: string,
  ) {
    const { baseUrl, delegation } = yield* delegatedOwnerContext(
      'commerce-order',
      configuredBaseUrl,
      crypto,
      scope,
      compositionRevision,
    );
    const response = yield* executeOrderMarketAffectedUse(
      ownerRequest(input),
      delegation.authorization,
      scope.correlationId,
      { baseUrl, compositionRevision },
    ).pipe(Effect.mapError((cause) => unavailable('The commerce-order affected-use read failed', cause)));
    const sourceEvidence = yield* Schema.encodeEffect(OrderMarketAffectedUseSourceEvidenceSchema)(
      response.sourceEvidence,
    ).pipe(Effect.mapError((cause) => unavailable('The commerce-order affected-use evidence is invalid', cause)));
    return ownerAnswer(response, sourceEvidence);
  });

export const applicationCompositionMarketReferenceOwnerDeploymentStateAuthorityLive = Layer.effect(
  MarketReferenceOwnerDeploymentStateAuthorityService,
  Effect.gen(function* marketReferenceOwnerAuthorityLayer() {
    const composition = yield* ActiveApplicationCompositionService;
    const crypto = yield* SecureRandom.SecureRandom;
    const states = yield* TenantModuleStateService;
    const configured: Option.Option<{ readonly cart: URL; readonly order: URL }> = yield* ownerConfiguration.pipe(
      Effect.match({ onFailure: Option.none, onSuccess: Option.some }),
    );
    return makeApplicationCompositionMarketReferenceOwnerDeploymentStateAuthority(
      loadActiveApplicationComposition(composition),
      {
        ownerReads: {
          'commerce.cart': cartOwnerRead(configured.pipe(Option.map(({ cart }) => cart)), crypto),
          'commerce.order': orderOwnerRead(configured.pipe(Option.map(({ order }) => order)), crypto),
        },
        readStates: states.getTenantModuleStates,
      },
    );
  }),
);
