import {
  ownerResponseTransport,
  ownerResponseLimits,
  STOREFRONT_RESPONSE_BYTES,
} from '../../src/integrations/storefront-owner/storefront-owner-response-budget.service.ts';
import { makeStorefrontProblem, StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontChannel,
  StorefrontProblem,
  StorefrontProblemCause,
} from '@app/commerce-storefront-api-contracts';
import { StorefrontChannelBoundary } from '@app/commerce-storefront-api-contracts/channel-boundary';
import { StorefrontChannelRequest } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontChangeChannelContext,
  StorefrontChannelRequestContext,
  StorefrontCustomerChange,
  StorefrontCustomerChannelContext,
  StorefrontDelegationScope,
  StorefrontOwnerDelegation,
  StorefrontPublicChangeChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import {
  COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
  presentsStaffSession,
  shopperClientHeadersOf,
} from '@app/commerce-customer-context-contracts/portal-session';
import { ModuleStateGate } from '@app/core-runtime';
import type { TenantModuleEntrypoint } from '@app/core-runtime';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  GatewayPrincipalVerifierConfiguration,
  assertionTimeHolds,
  bindGatewayPrincipalVerifier,
} from '@app/gateway-principal-verifier/server';
import type { GatewayAssertionClaimsVerification } from '@app/gateway-principal-verifier/server';
import {
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_SEARCH_READ_TTL_SECONDS,
} from '@app/shared-contracts';
import type { GatewayOperation } from '@app/shared-contracts';
import { ExternalGatewayContextRequestSchema } from '@app/shared-contracts/external-identity';
import { issueExternalGatewayContext } from '@app/shared-contracts/server/external-identity-client';
import { withOwnModuleCredential } from '@app/shared-contracts/gateway-context-server';
import { issueDelegatedGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import {
  Clock,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Scope,
} from 'effect';
import type { Types } from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
  FetchHttpClient,
  HttpClient,
  HttpEffect,
  HttpMiddleware,
  HttpServerRequest,
  HttpServerResponse,
  HttpTraceContext,
} from 'effect/http';
import { HttpApiError } from 'effect/http-api';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { admitChannelBodyLength, admitChannelRequestHeaders, channelBodyLimit } from './channel-admission.ts';
import {
  ChannelClientSlots,
  clientInFlightLimit,
  clientLimitEntries,
  clientLimitsOf,
  clientRequestRate,
} from './channel-concurrency.ts';
import { storefrontCorsHeaders } from './channel-cors.ts';
import {
  AdmittedRouteDeadline,
  requestOwnerAttempts,
  channelRouteBody,
  channelRouteLimits,
  channelRouteKeys,
  channelRoutes,
  isChangeForm,
  isGuestOrCustomerForm,
  PUBLISHED_CHANNEL_ROUTES,
} from './channel-routes.ts';
import { ChannelRelayTransport } from './channel-relay-transport.ts';
import { ChannelRequestState } from './channel-request-state.ts';
import type { Outcome, SearchTimings } from './channel-request-state.ts';
import type {
  ChangeRouteKey,
  ChannelRouteForm,
  ChannelRouteKey,
  QuestionRouteKey,
  ReadRouteKey,
} from './channel-routes.ts';
import { answeredOutcome, ownerFactsOf, ownerFailureOf, recordChannelRequest } from './channel-telemetry.ts';
import type {
  ChannelRequestRecord,
  OwnerTrail,
  StorefrontConfigurationReason,
  StorefrontPartialReason,
} from './channel-telemetry.ts';
import { customerGatewayRefusal, verifyCustomerSession } from './customer-session.ts';
import type { CustomerSessionRefused, VerifiedCustomerSession } from './customer-session.ts';
import { isBodyTooLarge, sanitizeChannelDefect } from './http-error-seam.ts';
import { beginOwnerWork } from './overlapped-owner-work.ts';
import { SearchReadShares } from './search-read-shares.ts';
import {
  mapOwnerChangeFailure,
  mapOwnerDeadline,
  mapOwnerReadFailure,
  retryAfterSecondsOf,
} from './owner-outcome-mapping.ts';
import type { OwnerCause } from './owner-outcome-mapping.ts';
import {
  ChannelRequestIdentity,
  annotateWithRequestIdentity,
  asOwnWork,
  channelHeaderRedaction,
  channelTracePropagation,
  resolveChannelRequestIdentity,
} from './request-identity-seam.ts';
import type { OwnWork } from './request-identity-seam.ts';

const AUDIENCE = 'commerce-storefront-api' as const;
const principalVerifier = bindGatewayPrincipalVerifier(AUDIENCE, ultramodernApiMarker);

/**
 * The route a handler serves and the Channels it states for it. The definition owns both: a handler that states other
 * Channels, or is of another form than its route, is refused when the handlers are built (`declaredRoute`).
 */
interface RouteDeclaration<Key extends ChannelRouteKey> {
  readonly channels: readonly StorefrontChannel[];
  readonly routeKey: Key;
}

/** Fails, as the handlers are built, when a handler does not match the form and Channels its definition gives its route. */
const declaredRoute = <const Form extends ChannelRouteForm>(
  form: Form,
  { channels, routeKey }: RouteDeclaration<ChannelRouteKey>,
) => {
  const route = channelRoutes[routeKey];
  Option.getOrThrow(Option.liftPredicate(route.form, Schema.is(Schema.Literal(form))));
  Option.getOrThrow(Option.liftPredicate(channels.join(','), Schema.is(Schema.Literal(route.channels.join(',')))));
};

const elapsedMillis = (start: bigint, end: bigint) => Number((end - start) / 1_000_000n);

/** Each Guest phase runs at most once. Include refused, failed and interrupted waits, not just successes. */
const timeSearchPhase = Effect.fnUntraced(function* timeSearchPhase<A, E, R>(
  timings: Ref.Ref<SearchTimings>,
  phase: keyof SearchTimings,
  task: Effect.Effect<A, E, R>,
  startedAt?: bigint,
) {
  const start = startedAt ?? (yield* Clock.monotonicTimeNanos);
  return yield* task.pipe(
    Effect.ensuring(
      Clock.monotonicTimeNanos.pipe(
        Effect.flatMap((end) => Ref.update(timings, (current) => ({ ...current, [phase]: elapsedMillis(start, end) }))),
      ),
    ),
  );
});

export const timeGuestSearch = Effect.fnUntraced(function* timeGuestSearch<A, E, R>(
  phase: 'searchDelegationMillis' | 'searchOwnerMillis',
  task: Effect.Effect<A, E, R>,
) {
  const timings = Option.getOrUndefined(yield* Effect.serviceOption(ChannelRequestState))?.searchTimings;
  return yield* timings === undefined ? task : timeSearchPhase(timings, phase, task);
});

const noteOwnerCalled = (owners: Ref.Ref<OwnerTrail>, owner: string) =>
  Ref.update(owners, (trail) => ({ ...trail, called: [...trail.called, owner] }));

/** The owner of the latest call is the one that ended the request, whatever the edge made of its answer. */
const noteOwnerFailed = (owners: Ref.Ref<OwnerTrail>, { code }: StorefrontProblemCause, capability?: string) =>
  Ref.update(owners, (trail) => ownerFailureOf(trail, code, capability));

/** The delay an owner stated for the limit or outage it answered, kept for the response header. */
const noteOwnerDelay = (retryAfter: Ref.Ref<number | null> | undefined, { retryAfterSeconds }: OwnerCause) =>
  retryAfter === undefined || retryAfterSeconds === undefined ? Effect.void : Ref.set(retryAfter, retryAfterSeconds);

/** Notes on the record of the request this effect runs for, or of the work begun beside it (`beginOwnerWork`). */
const onRequestState = (note: (state: typeof ChannelRequestState.Service) => Effect.Effect<void>) =>
  Effect.serviceOption(ChannelRequestState).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: note })),
  );

/** A refusal that an owner's answer caused: the owner is named before the refusal is made. */
export const refuseOwnerFailure = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  cause: OwnerCause,
  capability?: string,
) =>
  onRequestState(({ owners, retryAfter }) =>
    noteOwnerFailed(owners, cause, capability).pipe(Effect.andThen(noteOwnerDelay(retryAfter, cause))),
  ).pipe(Effect.andThen(channel.refuse(cause)));

/**
 * Marks the answer of a repeat of a change its owner had already recorded, success or refusal alike: the boundary
 * answers it with `Idempotent-Replayed: true`, so the storefront learns that this request changed nothing more.
 */
export const markIdempotentReplay = Effect.serviceOption(ChannelRequestState).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () => Effect.void,
      onSome: ({ replayed }) => (replayed === undefined ? Effect.void : Ref.set(replayed, true)),
    }),
  ),
);

/** States, for the operator only, why the answer the handler is about to give is partial. */
export const notePartialReason = (reason: StorefrontPartialReason) =>
  Effect.serviceOption(ChannelRequestState).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ partialReason }) => (partialReason === undefined ? Effect.void : Ref.set(partialReason, reason)),
      }),
    ),
  );

const noteAnswer = <Answer>(answer: Answer) =>
  Effect.serviceOption(ChannelRequestState).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ answered }) => Ref.set(answered, answeredOutcome(answer)),
      }),
    ),
  );

/**
 * A public read: no Action. Only an explicit Retail Product question also requires a proven customer. The declaration
 * names the route and exactly the Channels its definition admits. A question (ADR-0037, decision 8, proposed) is a
 * public read sent as a `POST`.
 */
export const publicRead = <const Key extends QuestionRouteKey | ReadRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  load: (
    request: Request,
    channel: StorefrontChannelRequestContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('publicRead', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) => load(request, channel)),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.publicRead', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/** A read of the proven customer: its owner calls carry the customer's own single-use credential, never the client's. */
export const customerRead = <const Key extends ReadRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  load: (
    request: Request,
    channel: StorefrontCustomerChannelContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('customerRead', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) =>
        channel.customer === undefined
          ? channel.refuse({ code: 'CUSTOMER_SESSION_REQUIRED' })
          : load(request, { ...channel, customer: channel.customer }),
      ),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.customerRead', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/** One change of the proven customer, forwarded once through the owner's Action endpoint. */
export const customerAction = <const Key extends ChangeRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  change: (
    request: Request,
    channel: StorefrontChangeChannelContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('customerAction', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) =>
        channel.customer === undefined || channel.change === undefined
          ? channel.refuse({ code: 'ACTION_AUTHENTICATION_REQUIRED' })
          : change(request, { ...channel, change: channel.change, customer: channel.customer }),
      ),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.customerAction', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/**
 * One change of a visitor, made with the storefront's own credential and forwarded once with its idempotency key. No
 * customer session is read; a presented one is neither verified nor refused.
 */
export const publicAction = <const Key extends ChangeRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  change: (
    request: Request,
    channel: StorefrontPublicChangeChannelContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('publicAction', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) =>
        channel.change === undefined
          ? channel.refuse({ code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' })
          : change(request, { ...channel, change: channel.change }),
      ),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.publicAction', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/**
 * A read of a caller who is a signed-in customer or a visitor (ADR-0037, amendment of 19 December 2026). The customer
 * is present exactly when a session was presented and proven: an unusable one was refused at admission and never
 * becomes a Guest. Without one, the visitor's own Guest session, when it presented one, is on the request.
 */
export const guestOrCustomerRead = <const Key extends ReadRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  load: (
    request: Request,
    channel: StorefrontChannelRequestContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('guestOrCustomerRead', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) => load(request, channel)),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.guestOrCustomerRead', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/**
 * One change of a caller who is a signed-in customer or a visitor, forwarded once with its idempotency key. Its owner
 * calls carry the customer's own credential when `customer` is present and the storefront's own workload credential
 * otherwise; a visitor is identified only by the continuity Customer Context issues or verifies inside the request.
 */
export const guestOrCustomerAction = <const Key extends ChangeRouteKey, Request, Success, Requirements>(
  declaration: RouteDeclaration<Key>,
  change: (
    request: Request,
    channel: StorefrontPublicChangeChannelContext,
  ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
) => {
  declaredRoute('guestOrCustomerAction', declaration);
  return (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) =>
        channel.change === undefined
          ? channel.refuse({ code: 'ACTION_IDEMPOTENCY_KEY_REQUIRED' })
          : change(request, { ...channel, change: channel.change }),
      ),
      Effect.tap(noteAnswer),
      Effect.withSpan('ChannelIngress.guestOrCustomerAction', { attributes: { routeKey: declaration.routeKey } }),
    );
};

/** Shell and owner calls follow no redirect and use no cache: a credential reaches only the named service. */
export const channelOutboundTransport = Context.make(FetchHttpClient.RequestInit, {
  cache: 'no-store',
  redirect: 'manual',
});

/** The edge calls the Shell as this module, with the credential its host handed over (never an environment key). */
const STOREFRONT_API_APP_ID = 'commerce-storefront-api';

/** Capture the request's host context at the HTTP-to-transport adapter seam. */
export const boundedOwnerFetch = Effect.fn('Storefront.boundOwnerResponses')(function* boundedOwnerFetch(
  fetch: typeof globalThis.fetch,
  limits: { readonly perResponse: number; readonly total: number } = ownerResponseLimits,
  deadlineMillis?: number,
) {
  const run = Effect.runPromiseWith(yield* Effect.context());
  return ownerResponseTransport(run, fetch, limits, deadlineMillis ?? 60_000);
});

/** A refusal decided by the edge, as the declared public problem of this request. */
type Refuse = (cause: StorefrontProblemCause) => Effect.Effect<never, StorefrontProblem>;

const authenticationFailed: StorefrontProblemCause = { code: 'STOREFRONT_AUTHENTICATION_FAILED' };
const authorizationUnavailable: StorefrontProblemCause = { code: 'AUTHORIZATION_UNAVAILABLE' };
/** A missing or unusable deployment setting: the edge is misconfigured, which no authority outage is. */
const configurationUnavailable: StorefrontProblemCause = { code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' };
const notPermitted: StorefrontProblemCause = { code: 'STOREFRONT_NOT_PERMITTED' };

const isStorefrontToken = ({
  actor,
  assertionVersion,
  principal,
  tokenUse,
  workload,
}: GatewayAssertionClaimsVerification) =>
  assertionVersion === EXTERNAL_GATEWAY_ASSERTION_VERSION &&
  actor === undefined &&
  workload === undefined &&
  tokenUse === STOREFRONT_ACCESS_TOKEN_USE &&
  principal.authMethod === 'api_key';

/** Only an actor-less version 2 storefront access token with its company and Storefront identifies a request. */
const verifyStorefrontToken = Effect.fn('ChannelGateway.verifyToken')(function* verifyToken(
  authorization: Redacted.Redacted<string | undefined>,
  refuse: Refuse,
) {
  const claims = yield* principalVerifier.readAssertionClaims(authorization).pipe(
    Effect.catchTags({
      ActionPrincipalConfigurationError: () => refuse(configurationUnavailable),
      ActionPrincipalExpiredError: () => refuse(authenticationFailed),
      ActionPrincipalInvalidError: () => refuse(authenticationFailed),
      ActionPrincipalMissingError: () => refuse(authenticationFailed),
      ActionPrincipalScopeError: () => refuse(authenticationFailed),
      ActionPrincipalUnavailableError: () => refuse(authorizationUnavailable),
    }),
  );
  // This edge has no database. Shell judges the token's time on the database clock at every exchange; an answer shared
  // from an earlier exchange is given only while the token holds at the latest second that exchange proves.
  const databaseSecond = yield* (yield* SearchReadShares).latestDatabaseSecond;
  if (Option.exists(databaseSecond, (second) => !assertionTimeHolds(claims, second))) {
    return yield* refuse(authenticationFailed);
  }
  const { authContextRef, legalEntityId, principalId, tenantId, trustedStorefrontId } = claims.principal;
  if (!isStorefrontToken(claims) || legalEntityId === undefined || trustedStorefrontId === undefined) {
    return yield* refuse(authenticationFailed);
  }
  return {
    clientPrincipalId: principalId,
    compositionRevision: claims.compositionRevision,
    credentialRef: authContextRef,
    expiresAtEpochSeconds: claims.expiresAtEpochSeconds,
    sellingLegalEntityId: legalEntityId,
    storefrontAppId: trustedStorefrontId,
    tenantId,
    token: (Redacted.value(authorization) ?? '').replace(/^Bearer /iu, ''),
  };
});

type VerifiedToken = Effect.Success<ReturnType<typeof verifyStorefrontToken>>;

type ChannelEntrypoint = TenantModuleEntrypoint<'api', 'read' | 'write'>;

/**
 * The tenant state of this module, evaluated for the route before its implementation runs. A Guest search route
 * shares an admitting answer for five seconds (`SearchReadShares`).
 */
const requireModuleState = Effect.fn('ChannelGateway.moduleState')(function* moduleState(
  entrypoint: ChannelEntrypoint,
  tenantId: string,
  refuse: Refuse,
  searchRead: boolean,
) {
  const gate = yield* ModuleStateGate;
  const check = gate.prepareSnapshot(tenantId, [entrypoint]).pipe(
    Effect.flatMap((snapshot) => gate.check(snapshot, entrypoint)),
    Effect.catchTags({
      ModuleStateCheckUnavailableError: () => refuse(authorizationUnavailable),
      ModuleStateDeniedError: () => refuse(notPermitted),
    }),
  );
  if (!searchRead) {
    return yield* check;
  }
  const shares = yield* SearchReadShares;
  return yield* shares.moduleState(tenantId, entrypoint.entrypointKey, yield* Clock.currentTimeMillis, check);
});

const exchangeCause = Match.type<{ readonly _tag: string }>().pipe(
  Match.withReturnType<StorefrontProblemCause>(),
  Match.when({ _tag: 'GatewayAuthenticationRequiredProblem' }, () => authenticationFailed),
  Match.when({ _tag: 'GatewayForbiddenProblem' }, () => notPermitted),
  Match.when({ _tag: 'GatewayRateLimitedProblem' }, () => ({ code: 'REQUEST_LIMIT_EXCEEDED' })),
  Match.orElse(() => authorizationUnavailable),
);

/** The owner attempt budget of one route, shared by every credential the request takes. */
const makeAttemptBudget = (maxOwnerAttempts: number, refuse: Refuse) =>
  Ref.make(0).pipe(
    Effect.map((attempts) =>
      Ref.updateAndGet(attempts, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count > maxOwnerAttempts ? refuse({ code: 'REQUEST_LIMIT_EXCEEDED' }) : Effect.void,
        ),
      ),
    ),
  );

interface DelegationInput {
  readonly claimAttempt: Effect.Effect<void, StorefrontProblem>;
  /**
   * Only Guest discovery may share a binding read or a storefront search read assertion across requests. Retail and a
   * business buyer (`b2b`) are customers: each request asks every owner itself, under the customer's own session.
   */
  readonly discovery: 'guest' | 'retail' | 'b2b' | undefined;
  readonly refuse: Refuse;
  /** Runs the renewal of a shared search answer as work of its own, never under this request's identity. */
  readonly renewal: OwnWork;
  /**
   * A read may share the storefront's own admission (its Current application and its client binding) with the reads of
   * the last five seconds. A change, and a customer's search, prove both themselves.
   */
  readonly sharesAdmission: boolean;
  readonly token: VerifiedToken;
}

/**
 * Decide whether sharing is allowed before even the module-state lookup. The B2B Channel searches only for a
 * company: its request is a customer's from the Channel header alone, so it neither uses nor fills a Guest share
 * whatever its body says, and that header is admitted strictly with the others. On B2C every question inspects the
 * presence of the Retail selector in the bounded body, after token and client admission. A listing refuses an
 * unreadable body here; on Full Search and suggestions an unreadable body names no Retail selector and is refused when
 * the question is decoded, after the storefront and its origin, so a Guest's refusals keep their order. HttpApi still
 * decodes the whole question strictly from those same buffered bytes. A header alone never selects a customer
 * (ADR-0034): a B2B question names its company, a Retail question its profile.
 */
const discoveryOf = (
  routeKey: ChannelRouteKey,
  request: HttpServerRequest.HttpServerRequest,
  refuse: Refuse,
): Effect.Effect<DelegationInput['discovery'], StorefrontProblem> => {
  if (
    routeKey !== 'search.list' &&
    routeKey !== 'search.full' &&
    routeKey !== 'search.suggestions' &&
    routeKey !== 'search.preview'
  ) {
    return Effect.undefined;
  }
  if (routeKey === 'search.preview') {
    // Guest previews must never share a search read. A channel header alone cannot select a buyer.
    const selector = request.headers['ontos-channel'] === 'B2B' ? 'b2b' : 'retail';
    return request.json.pipe(
      Effect.map((body) => (Predicate.isObject(body) && Object.hasOwn(body, selector) ? selector : undefined)),
      Effect.catchTag('HttpServerError', () => Effect.undefined),
    );
  }
  if (request.headers['ontos-channel'] === 'B2B') {
    return Effect.succeed('b2b');
  }
  const selected = request.json.pipe(
    Effect.map((body) =>
      Predicate.isObject(body) && Object.hasOwn(body, 'retail') ? ('retail' as const) : ('guest' as const),
    ),
  );
  if (routeKey !== 'search.list') {
    return selected.pipe(Effect.catchTag('HttpServerError', () => Effect.succeed('guest' as const)));
  }
  return selected.pipe(
    Effect.catchTag('HttpServerError', (failure) =>
      refuse({ code: isBodyTooLarge(failure) ? 'REQUEST_TOO_LARGE' : 'REQUEST_INVALID' }),
    ),
  );
};

/**
 * A failed session or Shell transport can quote the cookie or exchange payload in its HTTP exception span before the
 * client maps it. Keep the enclosing verification/delegation span and the request trace, not that raw client span.
 */
const discoveryCredentialTransport = Context.add(channelOutboundTransport, HttpClient.TracerDisabledWhen, () => true);
/** A customer's discovery: a Retail shopper or a business buyer, proven by Customer Context under its own session. */
const isCustomerDiscovery = (discovery: DelegationInput['discovery']) => discovery === 'retail' || discovery === 'b2b';
const credentialTransport = ({ discovery }: DelegationInput) =>
  isCustomerDiscovery(discovery) ? discoveryCredentialTransport : channelOutboundTransport;

/** The owner a storefront search read assertion is for. */
const SEARCH_AUDIENCE = 'commerce-search';

/**
 * One Storefront Client by one of its credentials, for one selling company and Storefront, in the release its token
 * names. What Shell admitted for this key is shared under it alone: a token of another company or another (perhaps
 * revoked) credential of the same client is admitted by Shell itself.
 */
const admittedClientKey = (token: VerifiedToken) =>
  [
    token.tenantId,
    token.clientPrincipalId,
    token.credentialRef ?? '',
    token.sellingLegalEntityId,
    token.storefrontAppId,
    token.compositionRevision,
  ].join('\u0000');

/** Shell could not issue the credential an owner is called with: that owner could not be reached. */
const refuseUnreachableOwner = ({ refuse }: DelegationInput, cause: StorefrontProblemCause) =>
  (cause.code === 'AUTHORIZATION_UNAVAILABLE'
    ? onRequestState(({ owners }) => noteOwnerFailed(owners, cause))
    : Effect.void
  ).pipe(Effect.andThen(refuse(cause)));

const refuseExchange = (input: DelegationInput, failure: { readonly _tag: string }) => {
  const cause = exchangeCause(failure);
  // The delay a Shell throttle stated, for the refusal to state in its turn.
  const retryAfterSeconds = cause.code === 'REQUEST_LIMIT_EXCEEDED' ? retryAfterSecondsOf(failure) : undefined;
  return (
    retryAfterSeconds === undefined
      ? Effect.void
      : onRequestState(({ retryAfter }) => noteOwnerDelay(retryAfter, { ...cause, retryAfterSeconds }))
  ).pipe(Effect.andThen(refuseUnreachableOwner(input, cause)));
};

const ownerDelegation = (
  issued: { readonly apiBaseUrl: string; readonly compositionRevision: string; readonly token: string },
  shellBaseUrl: URL,
  input: DelegationInput,
): Effect.Effect<StorefrontOwnerDelegation, StorefrontProblem> => {
  // The customer proof and its use by Search must both name the release admitted by the storefront token.
  if (isCustomerDiscovery(input.discovery) && issued.compositionRevision !== input.token.compositionRevision) {
    return refuseUnreachableOwner(input, authorizationUnavailable);
  }
  return Effect.succeed({
    apiBaseUrl: new URL(issued.apiBaseUrl, shellBaseUrl),
    authorization: Redacted.make(`Bearer ${issued.token}`),
    compositionRevision: issued.compositionRevision,
  });
};

/**
 * The delegation input of the renewal of a shared search answer, which runs in the background and may outlive the
 * request that started it: one owner attempt of its own and a record of its own, so nothing of it is charged to or
 * stated in the answer of that request. It runs as `renewal`, so nothing of it is named on that request either.
 */
const detachedFrom = Effect.fnUntraced(function* detachedFrom(input: DelegationInput) {
  const delegation: DelegationInput = { ...input, claimAttempt: yield* makeAttemptBudget(1, input.refuse) };
  const state = ChannelRequestState.of({
    answered: yield* Ref.make<Outcome>({ outcomeCode: 'SUCCESS', status: 200 }),
    owners: yield* Ref.make<OwnerTrail>({ called: [] }),
    retryAfter: yield* Ref.make<number | null>(null),
  });
  return { delegation, state };
});

/**
 * The delegated credential of the storefront workload: this deployment's module credential and the access token as
 * the subject. Every owner attempt takes its own single-use assertion, within the route's attempt budget.
 */
const makeDelegate = Effect.fnUntraced(function* makeDelegate(input: DelegationInput, storefrontRequest: string) {
  const crypto = yield* SecureRandom.SecureRandom;
  // This request's identity, for its own exchanges; a renewal it starts exchanges under one of its own (`renewal`).
  const identity = Context.make(ChannelRequestIdentity, yield* ChannelRequestIdentity);
  const shares = yield* SearchReadShares;
  return Effect.fn('ChannelGateway.delegate')(function* delegate(
    audience: string,
    legalEntityScope: StorefrontDelegationScope = 'subject',
  ) {
    const { claimAttempt, token } = input;
    const searchRead = input.discovery === 'guest';
    yield* claimAttempt;
    yield* onRequestState(({ owners }) => noteOwnerCalled(owners, audience));
    const issue = Effect.fnUntraced(function* issueDelegation(issuing: DelegationInput, shellRequest: string) {
      const { correlationId } = yield* ChannelRequestIdentity;
      const exchangeId = yield* crypto.uuidV4();
      const askedAtNanos = yield* Clock.monotonicTimeNanos;
      const decline = (error: { readonly _tag: string }) => refuseExchange(issuing, error);
      const [issued, baseUrl] = yield* withOwnModuleCredential(
        { callingAppId: STOREFRONT_API_APP_ID, requestCorrelation: correlationId },
        (transport) =>
          issueDelegatedGatewayContext(
            {
              audience,
              compositionRevision: token.compositionRevision,
              exchangeId,
              legalEntityScope,
              subject: { _tag: 'Assertion', sourceAssertion: token.token },
            },
            { ...transport, storefrontRequest: shellRequest, storefrontSearchRead: searchRead },
          ).pipe(Effect.catch(decline), Effect.zip(Effect.succeed(transport.baseUrl))),
      ).pipe(
        Effect.provideContext(credentialTransport(issuing)),
        Effect.catchTag('GatewayDelegationSourceError', () => issuing.refuse(configurationUnavailable)),
      );
      return { askedAtNanos, delegation: yield* ownerDelegation(issued, baseUrl, issuing), endsAt: issued.expiresAt };
    });
    /**
     * Shell issues a storefront search read for exactly `STOREFRONT_SEARCH_READ_TTL_SECONDS` from its database's current
     * second, unless the access token ends earlier: such a last one is used, never shared.
     */
    const issueSearchRead = Effect.fnUntraced(function* issueSearchRead(
      issuing: DelegationInput,
      shellRequest: string,
    ) {
      const { askedAtNanos, delegation, endsAt } = yield* issue(issuing, shellRequest);
      const whole = endsAt < token.expiresAtEpochSeconds;
      const lifeSeconds = whole ? STOREFRONT_SEARCH_READ_TTL_SECONDS : 0;
      yield* shares.observeDatabaseSecond({ askedAtNanos, latestSecond: endsAt - lifeSeconds + 1 });
      return { delegation, lifeSeconds };
    });
    // A Guest search route reads Commerce Search with the client's storefront search read assertion, which Shell mints for
    // the client and selling company at most once per its short life in this process, renewed off the request path.
    if (searchRead && audience === SEARCH_AUDIENCE && legalEntityScope === 'subject') {
      return yield* shares.searchDelegation(
        admittedClientKey(token),
        yield* Clock.currentTimeMillis,
        issueSearchRead(input, storefrontRequest).pipe(Effect.provideContext(identity)),
        input.renewal(
          Effect.gen(function* renewSearchDelegation() {
            const { delegation, state } = yield* detachedFrom(input);
            return yield* issueSearchRead(delegation, yield* crypto.uuidV4()).pipe(
              Effect.provideContext(Context.make(ChannelRequestState, state)),
            );
          }),
        ),
      );
    }
    return (yield* issue(input, storefrontRequest).pipe(Effect.provideContext(identity))).delegation;
  });
});

const PORTAL_REALM = 'commerce-customer-context';
const MERCHANDISE = 'merchandise';

/** The owner each of these routes asks first, or whatever else it asks, with the storefront workload's credential. */
const certainOwners = new Map<ChannelRouteKey, string>([
  ['portal-account.prices', PORTAL_REALM],
  ['portal-account.session', PORTAL_REALM],
  ['storefront-catalog-reads.market-catalog', 'commerce-market-catalog'],
  ['storefront-merchandise.customer-carts', PORTAL_REALM],
  ['storefront-merchandise.customer-orders-currency', PORTAL_REALM],
  ['storefront-merchandise.homepage-sections', MERCHANDISE],
  ['storefront-merchandise.records-currency', MERCHANDISE],
  ['storefront-orders.place-currency', MERCHANDISE],
  ['storefront-orders.save-carts', PORTAL_REALM],
]);

/**
 * A `delegate` whose credential for `owner` can be asked (`begin`) while Storefront Registry decides the Current
 * application. It is the same single-use credential, issued by Shell under its own admission; the owner is called with
 * it only once the application is admitted, and one never taken ends with `scope`.
 */
const delegateAhead = (
  delegate: StorefrontChannelRequestContext['delegate'],
  owner: string | undefined,
  scope: Scope.Scope,
) =>
  Ref.make(Option.none<ReturnType<typeof delegate>>()).pipe(
    Effect.map((begun) => ({
      begin:
        owner === undefined
          ? Effect.void
          : beginOwnerWork(delegate(owner)).pipe(
              Effect.flatMap(({ answer }) => Ref.set(begun, Option.some(answer))),
              Scope.provide(scope),
            ),
      delegate: (audience: string, legalEntityScope: StorefrontDelegationScope = 'subject') =>
        audience === owner && legalEntityScope === 'subject'
          ? Ref.getAndSet(begun, Option.none()).pipe(
              Effect.flatMap(Option.getOrElse(() => delegate(audience, legalEntityScope))),
            )
          : delegate(audience, legalEntityScope),
    })),
  );

/**
 * The credential of the proven customer: Shell verifies possession of the portal session again, maps it to the
 * Current Principal of the token's Tenant and issues a customer assertion for the token's company, with this edge
 * and the access token as the channel client. There is no workload or Guest fallback.
 */
const makeCustomerDelegate = Effect.fnUntraced(function* makeCustomerDelegate(
  input: DelegationInput & { readonly change: boolean; readonly session: VerifiedCustomerSession },
) {
  const { correlationId } = yield* ChannelRequestIdentity;
  return Effect.fn('ChannelGateway.delegateCustomer')(function* delegateCustomer(
    audience: string,
    operation?: GatewayOperation,
  ) {
    const { change, claimAttempt, refuse, session, token } = input;
    yield* claimAttempt;
    yield* onRequestState(({ owners }) => noteOwnerCalled(owners, audience));
    const customerRequest = {
      audience,
      authenticationNamespaceId: COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
      authenticationRef: session.sessionRef,
      channelClient: Redacted.make(token.token),
      compositionRevision: token.compositionRevision,
      legalEntityId: token.sellingLegalEntityId,
      providerSubjectId: session.providerSubjectId,
      sessionCredential: session.credential,
      subjectType: 'user',
    };
    const request = operation === undefined ? customerRequest : { ...customerRequest, operation };
    const payload = yield* Schema.decodeUnknownEffect(ExternalGatewayContextRequestSchema)(request).pipe(
      Effect.catchTag('SchemaError', () => refuse(authorizationUnavailable)),
    );
    // Map transport failures inside the credential span: a cause may quote the entire session exchange.
    const [issued, baseUrl] = yield* withOwnModuleCredential(
      { callingAppId: STOREFRONT_API_APP_ID, requestCorrelation: correlationId },
      (transport) =>
        issueExternalGatewayContext(payload, transport).pipe(
          Effect.catch((error) => refuseUnreachableOwner(input, customerGatewayRefusal(error, change))),
          Effect.zip(Effect.succeed(transport.baseUrl)),
        ),
    ).pipe(
      Effect.provideContext(credentialTransport(input)),
      Effect.catchTag('GatewayDelegationSourceError', () => refuse(configurationUnavailable)),
    );
    return yield* ownerDelegation(issued, baseUrl, input);
  });
});

/** An owner's declared refusal of the workload is final; anything else leaves the fact unknown. */
const ownerCause = <Failure>(failure: Failure): StorefrontProblemCause =>
  Predicate.hasProperty(failure, 'status') && failure.status === 403 ? notPermitted : authorizationUnavailable;

/**
 * One owner call through its published client, without redirects or cache; every failure is a public refusal, by the
 * route's own mapping where the default does not state what the owner decides.
 */
export const callStorefrontOwner = Effect.fnUntraced(function* callOwner<Value, Failure, Requirements>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  call: Effect.Effect<Value, Failure, Requirements>,
  causeOf: (failure: Failure) => StorefrontProblemCause = ownerCause,
) {
  return yield* call.pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) => refuseOwnerFailure(channel, causeOf(error))),
  );
});

/** One read of the customer at its owner; a refusal or hidden record keeps its declared meaning. */
export const callCustomerOwner = Effect.fnUntraced(function* callCustomer<Value, Failure, Requirements>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  call: Effect.Effect<Value, Failure, Requirements>,
  capability?: string,
) {
  return yield* call.pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) => refuseOwnerFailure(channel, mapOwnerReadFailure(error), capability)),
  );
});

/**
 * The one forward of a customer change: sent once, never retried. Only the owner's typed answer proves what happened;
 * anything else after this point leaves the commit unconfirmed.
 */
export const forwardCustomerChange = Effect.fnUntraced(function* forwardChange<Value, Failure, Requirements>(
  channel: Pick<StorefrontChangeChannelContext, 'change' | 'refuse'>,
  call: Effect.Effect<Value, Failure, Requirements>,
  causeOf: (failure: Failure) => OwnerCause = mapOwnerChangeFailure,
) {
  yield* channel.change.forwarding;
  return yield* call.pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) => refuseOwnerFailure(channel, causeOf(error))),
  );
});

const applicationAnswers = {
  CHANNEL_NOT_ALLOWED: { code: 'STOREFRONT_CHANNEL_FORBIDDEN' },
  NOT_FOUND: { code: 'STOREFRONT_NOT_CURRENT' },
  STALE: authorizationUnavailable,
  UNAVAILABLE: authorizationUnavailable,
  UNVERIFIABLE: authorizationUnavailable,
} as const satisfies Record<
  Exclude<CurrentStorefrontApplicationResponse['outcome'], 'CURRENT' | 'NOT_CURRENT'>,
  StorefrontProblemCause
>;

const askCurrentApplication = Effect.fn('ChannelGateway.askCurrentApplication')(function* askCurrentApplication(
  channel: StorefrontChannelRequestContext,
) {
  const payload = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)({
    effectiveAt: DateTime.formatIso(yield* DateTime.now),
    requestedChannel: channel.channel,
    storefrontAppId: channel.storefrontAppId,
    tenantId: channel.tenantId,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'STOREFRONT_NOT_CURRENT' })));
  const delegation = yield* channel.delegate('storefront-registry');
  const answer = yield* callStorefrontOwner(
    channel,
    executeCurrentStorefrontApplicationWithAuthorization(
      payload,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
  );
  if (answer.outcome === 'NOT_CURRENT') {
    return yield* channel.refuse({ code: 'STOREFRONT_NOT_CURRENT', storefrontLifecycle: answer.lifecycle });
  }
  if (answer.outcome !== 'CURRENT') {
    return yield* channel.refuse(applicationAnswers[answer.outcome]);
  }
  return answer;
});

/**
 * The Current application asked again for a read's shared answer, in the background: with a credential, a
 * record and an identity of its own (`detachedFrom`, `renewal`), so its owner calls, its correlation and any refusal
 * stay off the request that started it.
 */
const renewCurrentApplication = (channel: StorefrontChannelRequestContext, delegation: DelegationInput) =>
  delegation.renewal(
    Effect.gen(function* renewApplication() {
      const { correlationId } = yield* ChannelRequestIdentity;
      const [detached, storefrontRequest] = yield* Effect.all(
        [detachedFrom(delegation), (yield* SecureRandom.SecureRandom).uuidV4()],
        { concurrency: 2 },
      );
      const registration = yield* askCurrentApplication({
        ...channel,
        correlationId,
        delegate: yield* makeDelegate(detached.delegation, storefrontRequest),
      }).pipe(Effect.provideContext(Context.make(ChannelRequestState, detached.state)));
      return { ...registration, storefrontRequest };
    }),
  );

/**
 * Storefront Registry's Current registration and Channel. A read shares a Current answer for at most five seconds
 * (`SearchReadShares`) with the reads of the same client, credential and selling company, renewed off the request path
 * while it is held: it is a fact of the storefront, no customer's, and asking it is also where Shell first admits the
 * token's company. Shell still admits the client itself before every owner. A change, and a customer's search, ask it
 * every time. Only a request that asks it itself runs `beside`, what it can begin meanwhile.
 */
const requireCurrentApplication = Effect.fn('ChannelGateway.currentApplication')(function* currentApplication(
  channel: StorefrontChannelRequestContext,
  delegation: DelegationInput,
  storefrontRequest: string,
  beside: Effect.Effect<void>,
) {
  const ask = beside.pipe(
    Effect.andThen(askCurrentApplication(channel)),
    Effect.map((registration) => ({ ...registration, storefrontRequest })),
  );
  if (!delegation.sharesAdmission) {
    return yield* ask;
  }
  const shares = yield* SearchReadShares;
  const key = [admittedClientKey(delegation.token), channel.channel].join('\u0000');
  const now = yield* Clock.currentTimeMillis;
  const renew = renewCurrentApplication(channel, delegation);
  if (delegation.discovery === 'guest') {
    const registration = yield* shares.currentApplication(key, now, ask, renew);
    return { ...registration, storefrontRequest };
  }
  return yield* shares.admission(key, now, ask, renew);
});

const challengeOf = (problem: StorefrontProblem): string =>
  problem.code.startsWith('CUSTOMER_SESSION') || problem.code === 'ACTION_AUTHENTICATION_REQUIRED'
    ? 'OntosCustomerSession'
    : 'Bearer';

const addResponseHeader = (name: string, value: string) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    response.pipe(HttpServerResponse.setHeader(name, value), Effect.succeed),
  );

/**
 * A request that carries `Origin` is admitted only from an origin the Current application's registration lists, and its
 * answer then names that origin (ADR-0039). It need not come from a browser: a storefront backend relays its shopper's
 * `Origin` where an operation needs one. The `Origin` only narrows what the token's client binding already admits. A
 * request without one skips this check only; every other admission check still applies. A refused origin gets no CORS headers, so a
 * browser would read nothing.
 */
const admitOrigin = (origin: string | undefined, allowedOrigins: readonly string[], refuse: Refuse) => {
  if (origin === undefined) {
    return Effect.void;
  }
  if (!allowedOrigins.includes(origin)) {
    return refuse({ code: 'ORIGIN_NOT_ALLOWED' });
  }
  return Effect.forEach(
    Object.entries(storefrontCorsHeaders(origin)),
    ([name, value]) => addResponseHeader(name, value),
    { concurrency: 3, discard: true },
  );
};

const isStorefrontProblem = Schema.is(StorefrontProblemSchema);

const outcomeOf = (problem: StorefrontProblem): Outcome => {
  const outcome = { outcomeCode: problem.code, status: problem.status };
  return 'invocationId' in problem && problem.invocationId !== undefined
    ? { ...outcome, invocationId: problem.invocationId }
    : outcome;
};

/** Records a declared refusal and names the challenge of an authentication one. */
const answeredProblem = <Failure, Requirements>(
  failure: Failure,
  record: (outcome: Outcome) => Effect.Effect<void, never, Requirements>,
  retryAfter: number | null,
) => {
  if (!isStorefrontProblem(failure)) {
    return Effect.void;
  }
  const challenge = failure.status === 401 ? addResponseHeader('www-authenticate', challengeOf(failure)) : Effect.void;
  // A limit states its delay; an outage only where the answer marks it retryable.
  const waitable = failure.status === 429 || (Predicate.hasProperty(failure, 'retryable') && failure.retryable);
  const delay = waitable && retryAfter !== null ? addResponseHeader('retry-after', String(retryAfter)) : Effect.void;
  return record(outcomeOf(failure)).pipe(Effect.andThen(challenge), Effect.andThen(delay));
};

type RequestFacts = Pick<
  ChannelRequestRecord,
  'actorKind' | 'channel' | 'clientPrincipalId' | 'compositionRevision' | 'storefrontAppId' | 'tenantId'
>;

/** A client over one of its limits: the retryable limit, with the delay after which it can be admitted again. */
const refuseLimitedClient = (refuse: Refuse, reached: string, retryAfterSeconds: number) =>
  addResponseHeader('retry-after', String(retryAfterSeconds)).pipe(
    Effect.andThen(annotateWithRequestIdentity(Effect.logWarning(reached))),
    Effect.andThen(refuse({ code: 'REQUEST_LIMIT_EXCEEDED' })),
  );

/** The endpoint the boundary wraps: its handler needs the admitted request; its own errors stay opaque. */
type Operation = Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled, StorefrontChannelRequest>;

const decodeRouteKey = Schema.decodeUnknownOption(Schema.Literals(channelRouteKeys));

type CustomerContext = Pick<StorefrontChannelRequestContext, 'change' | 'customer'>;

const notStaffs = (routeKey: ChannelRouteKey): StorefrontProblemCause => ({
  code: isChangeForm(channelRoutes[routeKey].form) ? 'ACTION_PERMISSION_DENIED' : 'PROFILE_ACCESS_DENIED',
});

/** The public meaning of a session the realm refused; a visitor's route knows no customer session to refuse. */
const sessionRefusal = (routeKey: ChannelRouteKey, code: CustomerSessionRefused['code']): StorefrontProblemCause => {
  if (code === 'STAFF_OPERATION_REFUSED') {
    return notStaffs(routeKey);
  }
  return channelRoutes[routeKey].form === 'publicAction' && code.startsWith('CUSTOMER_SESSION_')
    ? notStaffs(routeKey)
    : { code };
};

/**
 * The session a request presents, proven at the pinned realm. For a staff member acting as the customer the realm also
 * asks which shop it is and what the route does, and records the browser: that proof is this workload's own credential,
 * taken only for such a session and outside the route's owner budget.
 */
const provenSession = Effect.fnUntraced(function* provenSession(
  input: DelegationInput & {
    readonly headers: HttpServerRequest.HttpServerRequest['headers'];
    readonly routeKey: ChannelRouteKey;
  },
  presented: string,
) {
  const { correlationId } = yield* ChannelRequestIdentity;
  const shopProof = Effect.gen(function* shopProof() {
    const shopRequest = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const delegate = yield* makeDelegate({ ...input, claimAttempt: Effect.void }, shopRequest);
    return (yield* delegate(PORTAL_REALM)).authorization;
  });
  return yield* verifyCustomerSession(Redacted.make(presented), correlationId, {
    client: shopperClientHeadersOf(input.headers),
    operation: input.routeKey,
    shopProof,
  }).pipe(
    Effect.provideContext(credentialTransport(input)),
    Effect.catchTag('CustomerSessionRefused', ({ code }) => input.refuse(sessionRefusal(input.routeKey, code))),
  );
});

/** The visitor's changes whose own handler proves a presented session at the realm, or never takes one. */
const HANDLER_PROVEN_CHANGES: ReadonlySet<ChannelRouteKey> = new Set([
  'customer-enrollments.start',
  'storefront-orders.place',
  'storefront-orders.place-currency',
  'storefront-orders.save-carts',
]);

/**
 * A visitor's change neither verifies nor refuses a presented session, but a staff member acting as a customer makes no
 * change off the record: such a session is proven for the route, so the realm admits and records it, or refuses.
 */
const admitStaffChange = (
  input: DelegationInput & {
    readonly headers: HttpServerRequest.HttpServerRequest['headers'];
    readonly routeKey: ChannelRouteKey;
  },
  presented: string | undefined,
) =>
  presented !== undefined &&
  presentsStaffSession(presented) &&
  isChangeForm(channelRoutes[input.routeKey].form) &&
  !HANDLER_PROVEN_CHANGES.has(input.routeKey) &&
  !input.routeKey.startsWith('portal-account-changes.')
    ? provenSession(input, presented)
    : Effect.void;

/**
 * The customer half of a customer route: a presented portal session, proven at the pinned realm before any owner is
 * asked for the customer. A missing or unusable session is refused; the request never continues as a Guest.
 */
const admitCustomer = Effect.fn('ChannelGateway.admitCustomer')(function* admitCustomerSession(
  input: DelegationInput & {
    readonly expectedRevision: number | undefined;
    readonly headers: HttpServerRequest.HttpServerRequest['headers'];
    readonly idempotencyKey: string | undefined;
    readonly presented: string | undefined;
    readonly routeKey: ChannelRouteKey;
    readonly sent: Ref.Ref<boolean>;
  },
) {
  const { expectedRevision, idempotencyKey, presented, refuse, routeKey, sent } = input;
  const change = isChangeForm(channelRoutes[routeKey].form);
  if (presented === undefined) {
    return yield* refuse({ code: change ? 'ACTION_AUTHENTICATION_REQUIRED' : 'CUSTOMER_SESSION_REQUIRED' });
  }
  const session = yield* provenSession(input, presented);
  const customer = { delegate: yield* makeCustomerDelegate({ ...input, change, session }) };
  if (idempotencyKey === undefined) {
    return { customer } satisfies CustomerContext;
  }
  const forwarding = Ref.set(sent, true);
  const customerChange: StorefrontCustomerChange =
    expectedRevision === undefined ? { forwarding, idempotencyKey } : { expectedRevision, forwarding, idempotencyKey };
  return { change: customerChange, customer } satisfies CustomerContext;
});

/** After a change was forwarded, an elapsed deadline proves neither a commit nor a rollback. */
const deadlineCause = Effect.fnUntraced(function* deadlineCause(routeKey: ChannelRouteKey, sent: Ref.Ref<boolean>) {
  if (!isChangeForm(channelRoutes[routeKey].form)) {
    return mapOwnerDeadline('read');
  }
  return mapOwnerDeadline((yield* Ref.get(sent)) ? 'action_sent' : 'action_not_sent');
});

/** A known response-budget exhaustion is an operational failure, never an internal defect. */
export const oversizedResponseCause = (routeKey: ChannelRouteKey): StorefrontProblemCause => {
  const { form } = channelRoutes[routeKey];
  if (isChangeForm(form)) {
    return { code: 'ACTION_COMMIT_UNCONFIRMED' };
  }
  if (routeKey.startsWith('products.')) {
    return { code: 'PRODUCT_DATA_UNAVAILABLE' };
  }
  if (routeKey.startsWith('contents.')) {
    return { code: 'CONTENT_UNAVAILABLE' };
  }
  if (routeKey.startsWith('search.')) {
    return { code: 'SEARCH_UNAVAILABLE' };
  }
  return {
    code:
      form === 'customerRead' || form === 'guestOrCustomerRead'
        ? 'CUSTOMER_DATA_UNAVAILABLE'
        : 'AUTHORIZATION_UNAVAILABLE',
  };
};

const customerActorKind = { B2B: 'b2b', B2C: 'retail' } as const;

/** A visitor's change: its idempotency key, admitted with the headers, and the moment it is forwarded. */
const publicChangeOf = (
  idempotencyKey: string | undefined,
  sent: Ref.Ref<boolean>,
  expectedRevision?: number,
): CustomerContext => {
  if (idempotencyKey === undefined) {
    return {};
  }
  const forwarding = Ref.set(sent, true);
  return {
    change:
      expectedRevision === undefined
        ? { forwarding, idempotencyKey }
        : { expectedRevision, forwarding, idempotencyKey },
  };
};

const isQuestionRoute = (routeKey: ChannelRouteKey | undefined) =>
  routeKey !== undefined && channelRouteBody(routeKey) === 'question';

/** The route of one request and the identity it was given before any of its spans started. */
interface AdmittedRoute {
  readonly identity: typeof ChannelRequestIdentity.Service;
  readonly routeKey: ChannelRouteKey | undefined;
}

/**
 * Admission of one route in the design's order: size and token before anything is decoded, the client's request rate
 * and in-flight limit, module state, Channel, Current application, and the customer session of a customer route.
 */
const applyBoundary = Effect.fn('StorefrontChannelBoundary.apply')(function* applyBoundary(
  entrypoint: ChannelEntrypoint,
  operation: Operation,
  { identity, routeKey }: AdmittedRoute,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // The platform's request log carries the URL path, which holds profile and Counterparty identifiers; the request
  // record below names the route key instead.
  yield* HttpMiddleware.withLoggerDisabled(Effect.void);
  const startedAt = yield* Clock.currentTimeMillis;
  // The host's transport, before this request's trace is put on it: a renewal it starts traces on its own.
  const renewal = asOwnWork(yield* FetchHttpClient.Fetch, yield* SecureRandom.SecureRandom);
  const question = isQuestionRoute(routeKey)
    ? { start: yield* Clock.monotonicTimeNanos, timings: yield* Ref.make<SearchTimings>({}) }
    : undefined;
  const { correlationId } = identity;
  const propagation = yield* channelTracePropagation;
  yield* addResponseHeader('cache-control', 'no-store');
  yield* addResponseHeader('x-correlation-id', correlationId);

  const fail: Refuse = (cause) =>
    makeStorefrontProblem(cause, correlationId).pipe(Effect.flatMap((problem) => Effect.fail(problem)));
  const facts = yield* Ref.make<RequestFacts>({ actorKind: 'application' });
  const retryAfter = yield* Ref.make<number | null>(null);
  const answered = yield* Ref.make<Outcome>({ outcomeCode: 'SUCCESS', status: 200 });
  const owners = yield* Ref.make<OwnerTrail>({ called: [] });
  const replayed = yield* Ref.make(false);
  const configurationReason = yield* Ref.make<StorefrontConfigurationReason | null>(null);
  const partialReason = yield* Ref.make<StorefrontPartialReason | null>(null);
  const state = { answered, owners, partialReason, replayed, retryAfter };
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Ref.get(replayed).pipe(
      Effect.map((repeat) =>
        repeat ? HttpServerResponse.setHeader(response, 'idempotent-replayed', 'true') : response,
      ),
    ),
  );

  const admitted = Effect.gen(function* admitAndAnswer() {
    if (routeKey === undefined) {
      return yield* fail({ code: 'INTERNAL_ERROR' });
    }
    const limits = yield* channelRouteLimits(routeKey).pipe(
      Effect.catchTag('ConfigError', () =>
        Ref.set(configurationReason, 'route_limits').pipe(Effect.andThen(fail(configurationUnavailable))),
      ),
    );
    const route = channelRoutes[routeKey];
    const transport = yield* boundedOwnerFetch(
      Context.get(propagation, FetchHttpClient.Fetch),
      ownerResponseLimits,
      limits.deadlineMillis,
    );
    const sent = yield* Ref.make(false);
    const bodyLimit = channelBodyLimit(limits.maxBodyBytes);

    const [inFlightLimit, requestRate, namedLimits] = yield* Config.all([
      clientInFlightLimit,
      clientRequestRate,
      clientLimitEntries,
    ]).pipe(Effect.catchTag('ConfigError', () => fail(configurationUnavailable)));
    const slots = yield* ChannelClientSlots;

    const prepareApplication = Effect.fnUntraced(function* prepareApplication(
      token: VerifiedToken,
      discovery: DelegationInput['discovery'],
      scope: Scope.Scope,
    ) {
      yield* requireModuleState(entrypoint, token.tenantId, fail, discovery === 'guest');
      const admittedHeaders = yield* admitChannelRequestHeaders(routeKey, request.headers);
      const { channel } = admittedHeaders;
      yield* Ref.update(facts, (current) => ({ ...current, channel }));
      const claimAttempt = yield* makeAttemptBudget(requestOwnerAttempts(routeKey, limits.maxOwnerAttempts), fail);
      const sharesAdmission = !isChangeForm(route.form) && !isCustomerDiscovery(discovery);
      const delegation = { claimAttempt, discovery, refuse: fail, renewal, sharesAdmission, token };
      const storefrontRequest = yield* (yield* SecureRandom.SecureRandom).uuidV4();
      const { begin, delegate } = yield* delegateAhead(
        yield* makeDelegate(delegation, storefrontRequest),
        certainOwners.get(routeKey),
        scope,
      );
      const application = {
        channel,
        correlationId,
        delegate,
        refuse: fail,
        sellingLegalEntityId: token.sellingLegalEntityId,
        startedAtMillis: startedAt,
        storefrontAppId: token.storefrontAppId,
        tenantId: token.tenantId,
      };
      return { admittedHeaders, application, begin, channel, delegation, storefrontRequest };
    });

    /** What costs more than verifying the token, so it runs in a slot of the verified application. */
    const serve = Effect.fnUntraced(function* serveClient(token: VerifiedToken, scope: Scope.Scope) {
      const discovery = yield* discoveryOf(routeKey, request, fail).pipe(Effect.provideContext(bodyLimit));
      const searchRead = discovery === 'guest';
      const search = searchRead ? question : undefined;
      const prepare = prepareApplication(token, discovery, scope);
      const { admittedHeaders, application, begin, channel, delegation, storefrontRequest } = yield* search ===
      undefined
        ? prepare
        : timeSearchPhase(search.timings, 'searchPreRegistryMillis', prepare, search.start);
      const checkApplication = requireCurrentApplication(application, delegation, storefrontRequest, begin);
      const registration = yield* search === undefined
        ? checkApplication
        : timeSearchPhase(search.timings, 'searchRegistryMillis', checkApplication);
      if (
        PUBLISHED_CHANNEL_ROUTES.has(routeKey) &&
        registration.publicPublicationChannels?.includes(channel) !== true
      ) {
        return yield* fail({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
      }
      yield* admitOrigin(request.headers['origin'], registration.allowedOrigins, fail);
      const idempotencyKey = 'idempotencyKey' in admittedHeaders ? admittedHeaders.idempotencyKey : undefined;
      const visitor = !isCustomerDiscovery(discovery) && (route.form === 'publicRead' || route.form === 'publicAction');
      const expectedRevision = 'expectedRevision' in admittedHeaders ? admittedHeaders.expectedRevision : undefined;
      const presentedSession = request.headers['ontos-customer-session'];
      // A visitor has no customer: a presented session is neither verified nor refused. A Guest-or-customer route
      // proves a presented session and refuses an unusable one; only a request that presented none is the visitor's.
      const guest = visitor || (isGuestOrCustomerForm(route.form) && presentedSession === undefined);
      if (guest) {
        yield* admitStaffChange({ ...delegation, headers: request.headers, routeKey }, presentedSession);
      }
      const customer: CustomerContext = guest
        ? publicChangeOf(idempotencyKey, sent, expectedRevision)
        : yield* admitCustomer({
            ...delegation,
            expectedRevision,
            headers: request.headers,
            idempotencyKey,
            presented: presentedSession,
            routeKey,
            sent,
          });
      yield* Ref.update(facts, (current) =>
        guest ? { ...current, actorKind: 'guest' as const } : { ...current, actorKind: customerActorKind[channel] },
      );
      const admittedContext = Context.add(bodyLimit, AdmittedRouteDeadline, {
        deadlineMillis: limits.deadlineMillis,
        maxOwnerAttempts: limits.maxOwnerAttempts,
        routeKey,
      });
      return yield* operation.pipe(
        Effect.provideContext(
          Context.make(
            StorefrontChannelRequest,
            StorefrontChannelRequest.of({
              ...application,
              delegate:
                registration.storefrontRequest === storefrontRequest
                  ? application.delegate
                  : yield* makeDelegate(delegation, registration.storefrontRequest),
              ...customer,
              ...('guestSessionRef' in admittedHeaders
                ? { guestSessionRef: admittedHeaders.guestSessionRef }
                : undefined),
              storefrontApplicationId: registration.storefrontApplicationId,
            }),
          ),
        ),
        Effect.catch((error): Effect.Effect<never, StorefrontProblem | Types.unhandled> =>
          HttpApiError.HttpApiSchemaError.is(error) ? fail({ code: 'REQUEST_INVALID' }) : Effect.fail(error),
        ),
        Effect.provideContext(
          search === undefined
            ? admittedContext
            : Context.add(admittedContext, ChannelRequestState, { ...state, searchTimings: search.timings }),
        ),
      );
    });

    const run = Effect.gen(function* runRoute() {
      yield* admitChannelBodyLength(limits.maxBodyBytes, request.headers);
      const token = yield* verifyStorefrontToken(Redacted.make(request.headers['authorization']), fail);
      yield* Ref.update(facts, (current) => ({
        ...current,
        clientPrincipalId: token.clientPrincipalId,
        compositionRevision: token.compositionRevision,
        storefrontAppId: token.storefrontAppId,
        tenantId: token.tenantId,
      }));
      const clientLimits = clientLimitsOf(token, { inFlight: inFlightLimit, requestRate }, namedLimits);
      yield* slots.withinRate({
        client: token,
        rate: clientLimits.requestRate,
        refused: (retryAfterSeconds) =>
          refuseLimitedClient(fail, 'Commerce storefront client request rate reached', retryAfterSeconds),
      });
      // A saturated client frees a slot at no stated time, so the shortest delay a response can state is answered.
      return yield* Effect.scopedWith((scope) => serve(token, scope)).pipe(
        slots.withSlot({
          client: token,
          limit: clientLimits.inFlight,
          refused: refuseLimitedClient(fail, 'Commerce storefront client limit reached', 1),
        }),
      );
    });

    return yield* run.pipe(
      Effect.provideContext(
        Context.add(
          Context.make(FetchHttpClient.Fetch, transport),
          ChannelRelayTransport,
          ChannelRelayTransport.of({ fetch: Context.get(propagation, FetchHttpClient.Fetch) }),
        ),
      ),
      Effect.flatMap((response) =>
        Predicate.isTagged(response.body, 'Uint8Array') && response.body.body.byteLength > STOREFRONT_RESPONSE_BYTES
          ? fail(oversizedResponseCause(routeKey))
          : Effect.succeed(response),
      ),
      Effect.catchTag('ChannelAdmissionRejected', ({ code }) => fail({ code })),
      Effect.timeoutOrElse({
        duration: Duration.millis(limits.deadlineMillis),
        orElse: () => deadlineCause(routeKey, sent).pipe(Effect.flatMap(fail)),
      }),
      // The instant this request stops being awaited, which each owner exchange is bounded by and states onward.
      Effect.updateService(RequestDeadline, () => Option.some(startedAt + limits.deadlineMillis)),
    );
  });

  const recorded = Effect.fnUntraced(function* record(outcome: Outcome) {
    const latencyMillis =
      question === undefined
        ? (yield* Clock.currentTimeMillis) - startedAt
        : elapsedMillis(question.start, yield* Clock.monotonicTimeNanos);
    const reason = yield* Ref.get(configurationReason);
    const partial = outcome.outcomeCode === 'PARTIAL' ? yield* Ref.get(partialReason) : null;
    yield* recordChannelRequest({
      ...(yield* Ref.get(facts)),
      ...(reason === null ? undefined : { configurationReason: reason }),
      ...(partial === null ? undefined : { partialReason: partial }),
      ...(question === undefined ? undefined : yield* Ref.get(question.timings)),
      ...outcome,
      ...ownerFactsOf(yield* Ref.get(owners), { outcomeCode: outcome.outcomeCode, routeKey: routeKey ?? 'unmatched' }),
      correlationId,
      latencyMillis,
      routeKey: routeKey ?? 'unmatched',
    });
  });

  return yield* admitted.pipe(
    Effect.provideContext(Context.make(ChannelRequestState, state)),
    sanitizeChannelDefect(routeKey ?? 'unmatched'),
    // The record states the status the response carries, which the definition chose for the answer: a create is `201`,
    // and `200` where it answers one that already existed.
    Effect.tap((response) =>
      Ref.get(answered).pipe(Effect.flatMap((outcome) => recorded({ ...outcome, status: response.status }))),
    ),
    Effect.tapError((failure) =>
      Ref.get(retryAfter).pipe(Effect.flatMap((delay) => answeredProblem(failure, recorded, delay))),
    ),
    Effect.provideContext(
      Context.merge(propagation, Context.add(channelHeaderRedaction, ChannelRequestIdentity, identity)),
    ),
  );
});

/**
 * Where the server span of a route starts. A question starts a new root trace, whatever the caller states: its trace
 * context is caller text that would otherwise travel on in every span, record and outbound trace header. Any other
 * route continues a valid inbound trace.
 */
const routeTraceStart = (
  routeKey: ChannelRouteKey | undefined,
  headers: HttpServerRequest.HttpServerRequest['headers'],
) =>
  isQuestionRoute(routeKey) ? { root: true } : { parent: Option.getOrUndefined(HttpTraceContext.fromHeaders(headers)) };

/**
 * One route of the boundary. Its identity, a generated correlation for a question, is resolved before any span of the
 * request starts; the server span then names the route template and key, never the URL path, which holds profile and
 * Counterparty identifiers.
 */
const routeRequest = (
  entrypoint: ChannelEntrypoint,
  operation: Operation,
  route: { readonly operationName: string; readonly template: string },
) =>
  HttpServerRequest.HttpServerRequest.pipe(
    Effect.flatMap((request) => {
      const routeKey = Option.getOrUndefined(decodeRouteKey(route.operationName));
      return resolveChannelRequestIdentity(request.headers, isQuestionRoute(routeKey) ? 'question' : undefined).pipe(
        Effect.orDie,
        Effect.flatMap((identity) =>
          applyBoundary(entrypoint, operation, { identity, routeKey }).pipe(
            Effect.withSpan('StorefrontChannelBoundary.request', {
              attributes: {
                'http.request.method': request.method,
                'http.route': route.template,
                routeKey: routeKey ?? 'unmatched',
              },
              kind: 'server',
              ...routeTraceStart(routeKey, request.headers),
            }),
          ),
        ),
      );
    }),
  );

/** The boundary holds what its host composed, so a route's handler needs nothing but the admitted request. */
export const storefrontChannelBoundaryLive = (entrypoint: ChannelEntrypoint) =>
  Layer.effect(
    StorefrontChannelBoundary,
    Effect.gen(function* storefrontChannelBoundary() {
      const gate = yield* ModuleStateGate;
      const composition = yield* ActiveApplicationCompositionService;
      const verification = yield* GatewayPrincipalVerifierConfiguration;
      const crypto = yield* SecureRandom.SecureRandom;
      const slots = yield* ChannelClientSlots;
      const searchShares = yield* SearchReadShares;
      const host = Context.make(ModuleStateGate, gate).pipe(
        Context.add(ChannelClientSlots, slots),
        Context.add(SearchReadShares, searchShares),
        Context.add(ActiveApplicationCompositionService, composition),
        Context.add(GatewayPrincipalVerifierConfiguration, verification),
        Context.add(SecureRandom.SecureRandom, crypto),
      );
      return StorefrontChannelBoundary.of((operation, { endpoint, group }) =>
        routeRequest(entrypoint, operation, {
          operationName: `${group.identifier}.${endpoint.identifier}`,
          template: endpoint.path,
        }).pipe(Effect.provideContext(host)),
      );
    }),
  );
