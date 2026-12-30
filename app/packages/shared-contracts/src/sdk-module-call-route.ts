/**
 * `@app/shared-contracts/server/sdk-module-call-route`: the governed HTTP route of the Core SDK's `call`
 * to a vertical's operation. It replaces what a module assembled by hand before: the delegated gateway
 * credential for the selected caller, the provider deployment's base URL, the admitted composition
 * revision and the governed request headers. Every vertical host provides `ModuleCallRouteLive` to its
 * read runtime, with `SecureRandom` and its fetch client (no cache, no redirect) composed at its root.
 */
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { readVerifiedGatewayRouteScope } from '@app/core-runtime/auth/system-principal-context-provenance';
import { ModuleCallRoute, RouteAnswerSchema } from '@app/core-runtime/execution/module-call-route';
import { outboundExchangeBound, REQUEST_DEADLINE_HEADER } from '@app/core-runtime/execution/request-deadline';
import type { CallRouteRequest, RouteAnswer } from '@app/core-runtime/execution/module-call-route';
import { ModuleOperationRouteSchema, RequestExecutionSchema } from '@app/core-runtime/sdk';
import { Cause, Effect, Layer, Match, Option, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { acquireDelegatedGatewayContext } from './gateway-context-server.ts';
import type { GatewayDelegationRequest, GatewayDelegationSubject } from './gateway-context-server.ts';

type DelegationAttempt = ReturnType<typeof acquireDelegatedGatewayContext>;
type AcquiredDelegation = Pick<
  Effect.Success<DelegationAttempt>,
  'apiBaseUrl' | 'authorization' | 'compositionRevision'
>;

/** The gateway delegation of this deployment's own module credential (`acquireDelegatedGatewayContext`). */
export interface GatewayDelegation {
  readonly acquire: (
    request: GatewayDelegationRequest,
  ) => Effect.Effect<AcquiredDelegation, Effect.Error<DelegationAttempt>>;
}

const [answered, problemAnswer, unreachable] = RouteAnswerSchema.members;

const PROVIDER_ANSWER_TIMEOUT = '20 seconds';

const problem = (status: number, reason: string, code: string | undefined): RouteAnswer =>
  problemAnswer.make(code === undefined ? { reason, status } : { code, reason, status });

/**
 * The gateway delegation subject of the selected caller: the person relayed as an `Assertion` of the
 * execution's verified scope; the module registered for the principal as a `RegisteredAssertion` naming
 * the requirement, the pinned principal and the recovery request when present. A verified native Read
 * keeps its existing subject for an unpinned, subject-scoped registered call of the native system principal. A worker delivery
 * (`workload`) and an in-process caller never reach this route today.
 */
const delegationSubjectOf = (request: CallRouteRequest): Option.Option<GatewayDelegationSubject> => {
  const scope = request.execution.callerSource.principal;
  if (readVerifiedGatewayRouteScope(scope)?.nativeReadReceiver !== undefined) {
    const { caller } = request;
    const { identity } = request.execution.facts;
    return caller.kind === 'registered' &&
      caller.legalEntityScope === 'subject' &&
      caller.expectedPrincipalId === undefined &&
      caller.recoveryRequestHash === undefined &&
      Schema.is(RequestExecutionSchema)(identity) &&
      identity.via === 'system' &&
      request.operation.kind === 'read'
      ? Option.some<GatewayDelegationSubject>({
          _tag: 'NativeRouteRead',
          operationRequirementKey: request.requirement.requirementKey,
          requestHash: computeCanonicalValueHash(request.encodedInput),
          scope,
        })
      : Option.none();
  }
  return Match.value(request.caller).pipe(
    Match.discriminatorsExhaustive('kind')({
      in_process: () => Option.none(),
      person: () => Option.some<GatewayDelegationSubject>({ _tag: 'Assertion', scope }),
      registered: ({ declarationKey, expectedPrincipalId, recoveryRequestHash }) => {
        const base = {
          _tag: 'RegisteredAssertion' as const,
          declarationKey,
          operationRequirementKey: request.requirement.requirementKey,
          scope,
        };
        const pinned = expectedPrincipalId === undefined ? base : { ...base, expectedPrincipalId };
        return Option.some<GatewayDelegationSubject>(
          recoveryRequestHash === undefined ? pinned : { ...pinned, recoveryRequestHash },
        );
      },
      workload: () => Option.none(),
    }),
  );
};

/** The provider deployment's operation URL: the delegated API base path followed by the operation path. */
export const operationUrl = (apiBaseUrl: string, path: string): URL => {
  const base = new URL(apiBaseUrl);
  return new URL(`${base.pathname.replace(/(?<!\/)\/+$/u, '')}${path}`, base);
};

const ProblemBodySchema = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  reasonCode: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
});
type ProblemBody = typeof ProblemBodySchema.Type;

/** A received body read as JSON. */
const JsonBodySchema = Schema.fromJsonString(Schema.Unknown);

const problemOf = (status: number, body: Option.Option<ProblemBody>): RouteAnswer => {
  const parsed = Option.getOrUndefined(body);
  return problem(
    status,
    parsed?.detail ?? parsed?.title ?? `The provider answered HTTP ${String(status)}`,
    parsed?.reasonCode ?? parsed?.code ?? parsed?._tag,
  );
};

/** The headers the governed module client sends; absent values stay absent on the wire. */
const governedHeaders = (
  request: CallRouteRequest,
  credential: Redacted.Redacted,
  compositionRevision: string,
  boundMillis: number,
) => ({
  authorization: Redacted.value(credential),
  'idempotency-key': request.idempotencyKey,
  [REQUEST_DEADLINE_HEADER]: String(boundMillis),
  'x-correlation-id': request.execution.scope.correlationId,
  'x-ontos-composition-revision': compositionRevision,
  'x-trace-id': request.execution.scope.traceId,
});

/**
 * Why a module call got no answer, before the route folds it into `Unreachable`: the provider and the tag
 * of each reason (a timeout, a transport failure, a refused delegation). Never headers, the credential,
 * the request or a message.
 */
const logRouteFailure = <Failure>(message: string, request: CallRouteRequest, cause: Cause.Cause<Failure>) =>
  Effect.logWarning(message, {
    causes: cause.reasons.map((reason) => {
      if (Cause.isFailReason(reason)) {
        const { error } = reason;
        return Predicate.hasProperty(error, '_tag') && Predicate.isString(error._tag) ? error._tag : 'Untagged';
      }
      return Cause.isDieReason(reason) ? 'Defect' : 'Interrupt';
    }),
    provider: request.requirement.providerAppId,
  });

/** The route over a given gateway delegation and the host's HTTP client. */
export const makeModuleCallRoute = Effect.fn('ModuleCallRoute.make')(function* makeModuleCallRoute(
  delegation: GatewayDelegation,
) {
  const http = yield* HttpClient.HttpClient;

  const post = Effect.fn('ModuleCallRoute.post')(function* post(
    request: CallRouteRequest,
    path: `/${string}`,
    issued: AcquiredDelegation,
  ) {
    const credential = Redacted.make(issued.authorization);
    // The read budget bounds the whole execution; one provider exchange (request, headers and the whole
    // body) may take at most this long, and never past the deadline of the request this execution serves.
    // The provider is told the same bound, so its own work ends with it. A body that could not be received,
    // like a stalled one, is unreachable; a body received whole that is not JSON is `None`.
    const boundMillis = yield* outboundExchangeBound(PROVIDER_ANSWER_TIMEOUT);
    const httpRequest = HttpClientRequest.post(operationUrl(issued.apiBaseUrl, path)).pipe(
      HttpClientRequest.setHeaders(governedHeaders(request, credential, issued.compositionRevision, boundMillis)),
      HttpClientRequest.bodyJsonUnsafe(request.encodedInput),
    );
    const exchanged = yield* http.execute(httpRequest).pipe(
      Effect.flatMap((response) => response.text.pipe(Effect.map((text) => ({ status: response.status, text })))),
      Effect.timeout(boundMillis),
      Effect.tapCause((cause) => logRouteFailure('A module call did not reach its provider', request, cause)),
      Effect.option,
    );
    if (Option.isNone(exchanged)) {
      return unreachable.make({ reason: 'The provider could not be reached' });
    }
    const { status, text } = exchanged.value;
    const body = Schema.decodeUnknownOption(JsonBodySchema)(text);
    if (status >= 200 && status < 300) {
      return Option.match(body, {
        onNone: () => problem(502, 'The provider answer is not JSON', 'provider_answer_unreadable'),
        onSome: (encoded) => answered.make({ encoded }),
      });
    }
    return problemOf(status, body.pipe(Option.flatMap((json) => Schema.decodeUnknownOption(ProblemBodySchema)(json))));
  });

  const send = Effect.fn('ModuleCallRoute.send')(function* send(request: CallRouteRequest) {
    const subject = delegationSubjectOf(request);
    const route = Option.liftPredicate(request.operation.route, Schema.is(ModuleOperationRouteSchema));
    if (Option.isNone(route) || Option.isNone(subject) || request.caller.kind === 'in_process') {
      return problem(500, 'This call cannot be sent over the module route', 'module_route_unsupported');
    }
    const delegated: GatewayDelegationRequest = {
      audience: request.requirement.providerAppId,
      // The calling module's own credential authenticates the delegation.
      callingAppId: request.requirement.consumerAppId,
      legalEntityScope: request.caller.legalEntityScope,
      requestCorrelation: request.execution.scope.correlationId,
      subject: subject.value,
    };
    const issued = yield* delegation
      .acquire(request.operation.kind === 'read' ? { ...delegated, repeatableRead: true } : delegated)
      .pipe(
        Effect.tapCause((cause) =>
          logRouteFailure('The gateway delegated no credential for a module call', request, cause),
        ),
        Effect.option,
      );
    if (Option.isNone(issued)) {
      return unreachable.make({ reason: 'The gateway did not delegate a credential for this call' });
    }
    if (issued.value.compositionRevision !== request.execution.facts.compositionRevision) {
      return problem(503, 'The gateway delegated under another composition revision', 'composition_revision_mismatch');
    }
    return yield* post(request, route.value.path, issued.value);
  });
  return ModuleCallRoute.of({ send });
});

/**
 * The governed module route of a vertical host: this deployment's own gateway delegation over the host's
 * HTTP client. Every host provides it to `makeReadRuntimeLive`, so a read that starts calling another
 * module needs no host change. The host's fetch client must neither cache nor follow redirects
 * (`FetchHttpClient.RequestInit` `{ cache: 'no-store', redirect: 'manual' }`), so the delegated
 * credential reaches only the provider deployment the gateway named.
 */
export const ModuleCallRouteLive: Layer.Layer<
  ModuleCallRoute,
  never,
  SecureRandom.SecureRandom | HttpClient.HttpClient
> = Layer.effect(
  ModuleCallRoute,
  SecureRandom.SecureRandom.pipe(
    Effect.flatMap((crypto) =>
      makeModuleCallRoute({ acquire: (request) => acquireDelegatedGatewayContext(request, crypto) }),
    ),
  ),
);
