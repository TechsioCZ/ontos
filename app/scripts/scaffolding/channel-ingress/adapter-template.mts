/**
 * The gateway adapter of one channel edge, generated once and then owner-adaptable. It is the only place a request
 * is authenticated, gated, admitted and answered; handlers run behind it.
 */
import { channelIngressAdapterHeader } from './templates.mts';

export interface ChannelAdapterNames {
  readonly appId: string;
  readonly contractsPackage: string;
}

export const renderChannelGatewayAdapter = ({ appId, contractsPackage }: ChannelAdapterNames): string =>
  `${channelIngressAdapterHeader(appId)}import { makeStorefrontProblem, StorefrontProblemSchema } from '${contractsPackage}';
import type { StorefrontProblem, StorefrontProblemCause } from '${contractsPackage}';
import { StorefrontChannelBoundary } from '${contractsPackage}/channel-boundary';
import { StorefrontChannelRequest } from '${contractsPackage}/channel-request';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '${contractsPackage}/channel-request';
import { ModuleStateGate } from '@app/core-runtime';
import type { TenantModuleEntrypoint } from '@app/core-runtime';
import { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  GatewayPrincipalVerifierConfiguration,
  bindGatewayPrincipalVerifier,
} from '@app/gateway-principal-verifier/server';
import type { GatewayAssertionClaimsVerification } from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { issueDelegatedGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import {
  Clock,
  Config,
  Context,
  Crypto,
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
} from 'effect';
import type { Types } from 'effect';
import { FetchHttpClient, HttpEffect, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApiError } from 'effect/http-api';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { admitChannelBodyLength, admitChannelRequestHeaders, channelBodyLimit } from './channel-admission.ts';
import { ChannelRouteLimitsSchema, channelRouteKeys } from './channel-routes.ts';
import type { ChannelRouteKey, channelRoutes } from './channel-routes.ts';
import { recordChannelRequest } from './channel-telemetry.ts';
import type { ChannelRequestRecord } from './channel-telemetry.ts';
import { sanitizeChannelDefect } from './http-error-seam.ts';
import {
  ChannelRequestIdentity,
  channelHeaderRedaction,
  resolveChannelRequestIdentity,
} from './request-identity-seam.ts';

const AUDIENCE = '${appId}' as const;
const principalVerifier = bindGatewayPrincipalVerifier(AUDIENCE, ultramodernApiMarker);

type PublicReadRouteKey = {
  [Key in ChannelRouteKey]: (typeof channelRoutes)[Key]['form'] extends 'publicRead' ? Key : never;
}[ChannelRouteKey];

/**
 * A public read: no customer session and no Action. The declaration names the route and exactly the Channels the
 * route table admits, so a handler cannot be published without them.
 */
export const publicRead =
  <const Key extends PublicReadRouteKey, Request, Success, Requirements>(
    declaration: { readonly channels: (typeof channelRoutes)[Key]['channels']; readonly routeKey: Key },
    load: (
      request: Request,
      channel: StorefrontChannelRequestContext,
    ) => Effect.Effect<Success, StorefrontProblem, Requirements>,
  ) =>
  (request: Request) =>
    StorefrontChannelRequest.pipe(
      Effect.flatMap((channel) => load(request, channel)),
      Effect.withSpan('ChannelIngress.publicRead', { attributes: { routeKey: declaration.routeKey } }),
    );

/** Shell and owner calls follow no redirect and use no cache: a credential reaches only the named service. */
export const channelOutboundTransport = Context.make(FetchHttpClient.RequestInit, {
  cache: 'no-store',
  redirect: 'manual',
});

/** Required deployment configuration, read per request so that a missing value fails only that request. */
const routeLimits = Config.schema(Schema.fromJsonString(ChannelRouteLimitsSchema), 'ONTOS_STOREFRONT_ROUTE_LIMITS');
const ownerCallConfiguration = Config.all({
  apiKey: Config.Redacted('ONTOS_GATEWAY_MODULE_API_KEY'),
  shellBaseUrl: Config.schema(Schema.URLFromString, 'ONTOS_SHELL_GATEWAY_BASE_URL'),
});

/** A refusal decided by the edge, as the declared public problem of this request. */
type Refuse = (cause: StorefrontProblemCause) => Effect.Effect<never, StorefrontProblem>;

const authenticationFailed: StorefrontProblemCause = { code: 'STOREFRONT_AUTHENTICATION_FAILED' };
const authorizationUnavailable: StorefrontProblemCause = { code: 'AUTHORIZATION_UNAVAILABLE' };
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
  const claims = yield* principalVerifier.verifyAssertionClaims(authorization).pipe(
    Effect.catchTags({
      ActionPrincipalConfigurationError: () => refuse(authorizationUnavailable),
      ActionPrincipalExpiredError: () => refuse(authenticationFailed),
      ActionPrincipalInvalidError: () => refuse(authenticationFailed),
      ActionPrincipalMissingError: () => refuse(authenticationFailed),
      ActionPrincipalScopeError: () => refuse(authenticationFailed),
      ActionPrincipalUnavailableError: () => refuse(authorizationUnavailable),
    }),
  );
  const { legalEntityId, principalId, tenantId, trustedStorefrontId } = claims.principal;
  if (!isStorefrontToken(claims) || legalEntityId === undefined || trustedStorefrontId === undefined) {
    return yield* refuse(authenticationFailed);
  }
  return {
    clientPrincipalId: principalId,
    compositionRevision: claims.compositionRevision,
    sellingLegalEntityId: legalEntityId,
    storefrontAppId: trustedStorefrontId,
    tenantId,
    token: (Redacted.value(authorization) ?? '').replace(/^Bearer /iu, ''),
  };
});

type VerifiedToken = Effect.Success<ReturnType<typeof verifyStorefrontToken>>;

/** The tenant state of this module, evaluated for the route before its implementation runs. */
const requireModuleState = Effect.fn('ChannelGateway.moduleState')(function* moduleState(
  entrypoint: TenantModuleEntrypoint<'api', 'read'>,
  tenantId: string,
  refuse: Refuse,
) {
  const gate = yield* ModuleStateGate;
  yield* gate.prepareSnapshot(tenantId, [entrypoint]).pipe(
    Effect.flatMap((snapshot) => gate.check(snapshot, entrypoint)),
    Effect.catchTags({
      ModuleStateCheckUnavailableError: () => refuse(authorizationUnavailable),
      ModuleStateDeniedError: () => refuse(notPermitted),
    }),
  );
});

const exchangeCause = Match.type<{ readonly _tag: string }>().pipe(
  Match.withReturnType<StorefrontProblemCause>(),
  Match.when({ _tag: 'GatewayAuthenticationRequiredProblem' }, () => authenticationFailed),
  Match.when({ _tag: 'GatewayForbiddenProblem' }, () => notPermitted),
  Match.when({ _tag: 'GatewayRateLimitedProblem' }, () => ({ code: 'REQUEST_LIMIT_EXCEEDED' })),
  Match.orElse(() => authorizationUnavailable),
);

/**
 * The delegated credential of the storefront workload: this deployment's module credential and the access token as
 * the subject. Every owner attempt takes its own single-use assertion, within the route's attempt budget.
 */
const makeDelegate = Effect.fnUntraced(function* makeDelegate(input: {
  readonly maxOwnerAttempts: number;
  readonly refuse: Refuse;
  readonly token: VerifiedToken;
}) {
  const { correlationId } = yield* ChannelRequestIdentity;
  const crypto = yield* Crypto.Crypto;
  const attempts = yield* Ref.make(0);
  return Effect.fn('ChannelGateway.delegate')(function* delegate(audience: string) {
    const { maxOwnerAttempts, refuse, token } = input;
    if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) > maxOwnerAttempts) {
      return yield* refuse({ code: 'REQUEST_LIMIT_EXCEEDED' });
    }
    const configuration = yield* ownerCallConfiguration.pipe(
      Effect.catchTag('ConfigError', () => refuse(authorizationUnavailable)),
    );
    const exchangeId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
    const issued = yield* issueDelegatedGatewayContext(
      {
        audience,
        compositionRevision: token.compositionRevision,
        exchangeId,
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: token.token },
      },
      { apiKey: configuration.apiKey, baseUrl: configuration.shellBaseUrl, requestCorrelation: correlationId },
    ).pipe(
      Effect.provideContext(channelOutboundTransport),
      Effect.catch((error) => refuse(exchangeCause(error))),
    );
    return {
      apiBaseUrl: new URL(issued.apiBaseUrl, configuration.shellBaseUrl),
      authorization: Redacted.make(\`Bearer \${issued.token}\`),
      compositionRevision: issued.compositionRevision,
    } satisfies StorefrontOwnerDelegation;
  });
});

/** An owner's declared refusal of the workload is final; anything else leaves the fact unknown. */
const ownerCause = <Failure>(failure: Failure): StorefrontProblemCause =>
  Predicate.hasProperty(failure, 'status') && failure.status === 403 ? notPermitted : authorizationUnavailable;

/** One owner call through its published client, without redirects or cache; every failure is a public refusal. */
export const callStorefrontOwner = Effect.fnUntraced(function* callOwner<Value, Failure, Requirements>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  call: Effect.Effect<Value, Failure, Requirements>,
) {
  return yield* call.pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) => channel.refuse(ownerCause(error))),
  );
});

const applicationAnswers = {
  CHANNEL_NOT_ALLOWED: { code: 'STOREFRONT_CHANNEL_FORBIDDEN' },
  NOT_CURRENT: { code: 'STOREFRONT_NOT_CURRENT' },
  NOT_FOUND: { code: 'STOREFRONT_NOT_CURRENT' },
  STALE: authorizationUnavailable,
  UNAVAILABLE: authorizationUnavailable,
  UNVERIFIABLE: authorizationUnavailable,
} as const satisfies Record<
  Exclude<CurrentStorefrontApplicationResponse['outcome'], 'CURRENT'>,
  StorefrontProblemCause
>;

/** Storefront Registry's Current registration and Channel, asked on every request. Nothing is cached. */
const requireCurrentApplication = Effect.fn('ChannelGateway.currentApplication')(function* currentApplication(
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
  if (answer.outcome !== 'CURRENT') {
    return yield* channel.refuse(applicationAnswers[answer.outcome]);
  }
  return yield* Effect.void;
});

const challengeOf = (problem: StorefrontProblem): string =>
  problem.code.startsWith('CUSTOMER_SESSION') ? 'OntosCustomerSession' : 'Bearer';

const addResponseHeader = (name: string, value: string) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, name, value)),
  );

const isStorefrontProblem = Schema.is(StorefrontProblemSchema);

type Outcome = Pick<ChannelRequestRecord, 'outcomeCode' | 'status'>;

/** Records a declared refusal and names the challenge of an authentication one. */
const answeredProblem = <Failure, Requirements>(
  failure: Failure,
  record: (outcome: Outcome) => Effect.Effect<void, never, Requirements>,
) => {
  if (!isStorefrontProblem(failure)) {
    return Effect.void;
  }
  const challenge = failure.status === 401 ? addResponseHeader('www-authenticate', challengeOf(failure)) : Effect.void;
  return record({ outcomeCode: failure.code, status: failure.status }).pipe(Effect.andThen(challenge));
};

type RequestFacts = Pick<
  ChannelRequestRecord,
  'actorKind' | 'channel' | 'clientPrincipalId' | 'compositionRevision' | 'storefrontAppId' | 'tenantId'
>;

/** The endpoint the boundary wraps: its handler needs the admitted request; its own errors stay opaque. */
type Operation = Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled, StorefrontChannelRequest>;

const decodeRouteKey = Schema.decodeUnknownOption(Schema.Literals(channelRouteKeys));

/**
 * Admission of one route in the design's order: size and token before anything is decoded, module state, Channel,
 * Current application, and a refused customer session. A public read never continues with a presented session.
 */
const applyBoundary = Effect.fn('StorefrontChannelBoundary.apply')(function* applyBoundary(
  entrypoint: TenantModuleEntrypoint<'api', 'read'>,
  operation: Operation,
  operationName: string,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const startedAt = yield* Clock.currentTimeMillis;
  const identity = yield* resolveChannelRequestIdentity(request.headers).pipe(Effect.orDie);
  const { correlationId } = identity;
  const routeKey = Option.getOrUndefined(decodeRouteKey(operationName));
  yield* addResponseHeader('cache-control', 'no-store');
  yield* addResponseHeader('x-correlation-id', correlationId);

  const fail: Refuse = (cause) =>
    makeStorefrontProblem(cause, correlationId).pipe(Effect.flatMap((problem) => Effect.fail(problem)));
  const facts = yield* Ref.make<RequestFacts>({ actorKind: 'application' });

  const admitted = Effect.gen(function* admitAndAnswer() {
    if (routeKey === undefined) {
      return yield* fail({ code: 'INTERNAL_ERROR' });
    }
    const limits = (yield* routeLimits.pipe(Effect.catchTag('ConfigError', () => fail(authorizationUnavailable))))[
      routeKey
    ];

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
      yield* requireModuleState(entrypoint, token.tenantId, fail);
      const { channel } = yield* admitChannelRequestHeaders(routeKey, request.headers);
      yield* Ref.update(facts, (current) => ({ ...current, channel }));
      const delegate = yield* makeDelegate({ maxOwnerAttempts: limits.maxOwnerAttempts, refuse: fail, token });
      const context = StorefrontChannelRequest.of({
        channel,
        correlationId,
        delegate,
        refuse: fail,
        sellingLegalEntityId: token.sellingLegalEntityId,
        storefrontAppId: token.storefrontAppId,
        tenantId: token.tenantId,
      });
      yield* requireCurrentApplication(context);
      if (request.headers['ontos-customer-session'] !== undefined) {
        return yield* fail({ code: 'CUSTOMER_SESSION_INVALID' });
      }
      yield* Ref.update(facts, (current) => ({ ...current, actorKind: 'guest' as const }));
      return yield* operation.pipe(
        Effect.provideContext(Context.make(StorefrontChannelRequest, context)),
        Effect.catch((error): Effect.Effect<never, StorefrontProblem | Types.unhandled> =>
          HttpApiError.HttpApiSchemaError.is(error) ? fail({ code: 'REQUEST_INVALID' }) : Effect.fail(error),
        ),
        Effect.provideContext(channelBodyLimit(limits.maxBodyBytes)),
      );
    });

    return yield* run.pipe(
      Effect.catchTag('ChannelAdmissionRejected', ({ code }) => fail({ code })),
      Effect.timeoutOrElse({
        duration: Duration.millis(limits.deadlineMillis),
        orElse: () => fail({ code: 'OWNER_SERVICE_TIMEOUT' }),
      }),
    );
  });

  const recorded = Effect.fnUntraced(function* record(outcome: Outcome) {
    const latencyMillis = (yield* Clock.currentTimeMillis) - startedAt;
    yield* recordChannelRequest({
      ...(yield* Ref.get(facts)),
      ...outcome,
      correlationId,
      latencyMillis,
      routeKey: routeKey ?? 'unmatched',
    });
  });

  return yield* admitted.pipe(
    sanitizeChannelDefect(routeKey ?? 'unmatched'),
    Effect.tap(() => recorded({ outcomeCode: 'SUCCESS', status: 200 })),
    Effect.tapError((failure) => answeredProblem(failure, recorded)),
    Effect.provideContext(Context.add(channelHeaderRedaction, ChannelRequestIdentity, identity)),
  );
});

/** The boundary holds what its host composed, so a route's handler needs nothing but the admitted request. */
export const storefrontChannelBoundaryLive = (entrypoint: TenantModuleEntrypoint<'api', 'read'>) =>
  Layer.effect(
    StorefrontChannelBoundary,
    Effect.gen(function* storefrontChannelBoundary() {
      const gate = yield* ModuleStateGate;
      const composition = yield* ActiveApplicationCompositionService;
      const verification = yield* GatewayPrincipalVerifierConfiguration;
      const crypto = yield* Crypto.Crypto;
      const host = Context.make(ModuleStateGate, gate).pipe(
        Context.add(ActiveApplicationCompositionService, composition),
        Context.add(GatewayPrincipalVerifierConfiguration, verification),
        Context.add(Crypto.Crypto, crypto),
      );
      return StorefrontChannelBoundary.of((operation, { endpoint, group }) =>
        applyBoundary(entrypoint, operation, \`\${group.identifier}.\${endpoint.identifier}\`).pipe(
          Effect.provideContext(host),
        ),
      );
    }),
  );
`;
