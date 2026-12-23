import type { ConnectionValue } from '../host/deployment.ts';
import './server-only.ts';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts/error-catalogue';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontChannel } from '@app/commerce-storefront-api-contracts/request-headers';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import type { StorefrontRequestContext } from '@app/storefront-url-contracts';
import { Context, Duration, Effect, Layer, Match, Option, Redacted, Ref } from 'effect';
import type { Schema } from 'effect';
import { Headers, HttpClient, HttpClientRequest } from 'effect/http';
import type { HttpClientError, HttpClientResponse } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { StorefrontDeployment, StorefrontConnection } from '../host/deployment.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import type { OwnerFactsError, OwnerRefusal } from '../resolution/owner-answer.ts';
import { OwnerConfigurationError } from '../resolution/owner-configuration-error.ts';
import { OwnerRateLimitedError } from '../resolution/owner-rate-limited-error.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';
import { CallLimits } from './call-limits.ts';
import { D24PageScope, spendFrom } from './d24-page.ts';
import { dispositionOf, failureOf, refusalOf } from './outcomes.ts';
import type { ApiRefusal, D24Operation } from './outcomes.ts';
import { StorefrontTokenProvider } from './token-provider.ts';
import type { StorefrontTokenError } from './token-provider.ts';
import { withheldCause } from './withheld-cause.ts';

/** Everything a client call can fail with: a declared answer of the API, the transport, or an answer off the contract. */
export type ClientFailure = HttpClientError.HttpClientError | Schema.SchemaError | StorefrontProblem;

export type StorefrontApiClient = HttpApiClient.ForApi<typeof StorefrontApi>;

/** One bounded read of the Storefront API, made for one admitted request. */
export interface D24Read<Answer> {
  readonly call: (client: StorefrontApiClient) => Effect.Effect<Answer, ClientFailure>;
  readonly context: Pick<StorefrontRequestContext, 'application' | 'channel' | 'market'> &
    Partial<Pick<StorefrontRequestContext, 'host' | 'language'>>;
  /** Held server-side, and sent only by a read that is itself protected. A public read never carries one. */
  readonly customerSession?: Redacted.Redacted;
  readonly operation: D24Operation;
}

/** What a read came to. A refusal is an owner's answer; a refused session is the visitor's, and stays apart. */
export type D24Result<Answer> =
  | { readonly outcome: 'ANSWER'; readonly value: Answer }
  | { readonly outcome: 'REFUSED'; readonly refusal: OwnerRefusal }
  | { readonly code: StorefrontProblemCode; readonly outcome: 'SESSION_REFUSED'; readonly ownerCorrelation?: string };

/** What of the API's answer the page keeps: its HTTP status, its own request id and how long it asked to wait. */
interface Observed {
  readonly ownerCorrelation?: string;
  readonly retryAfterSeconds?: number;
  readonly status?: number;
}

/** What one attempt sends. Nothing of it comes from the browser's request: it is the deployment's and the context's. */
interface D24Call {
  readonly channel?: StorefrontChannel;
  readonly customerSession?: Redacted.Redacted;
  readonly observed?: Ref.Ref<Observed>;
  readonly token?: Redacted.Redacted;
}

const D24CallScope = Context.Reference<D24Call>('@app/storefront-foundation/d24/d24-reader/D24CallScope', {
  defaultValue: () => ({}),
});

export interface D24ReaderService {
  /** A context that is not this deployment's own application and Channel is never answered for. */
  readonly admit: (context: StorefrontRequestContext) => Effect.Effect<void, OwnerConfigurationError>;
  readonly read: <Answer>(request: D24Read<Answer>) => Effect.Effect<D24Result<Answer>, OwnerFactsError>;
}

const MAXIMUM_ATTEMPTS = 3;
/** A pause the API asks for is honoured only when it is short enough to hold a page; a longer one is the page's answer. */
const noPause = () => Duration.zero;
const LONGEST_PAUSE = Duration.seconds(2);

const retryAfterOf = (header: string | undefined): number | undefined => {
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
};

const observationOf = (headers: Headers.Headers): Observed =>
  withOptional(
    withOptional({}, 'ownerCorrelation', Option.getOrUndefined(Headers.get(headers, 'x-correlation-id'))),
    'retryAfterSeconds',
    Headers.get(headers, 'retry-after').pipe(Option.getOrUndefined, retryAfterOf),
  );

const refusalFrom = (failure: ClientFailure, observed: Observed): ApiRefusal | undefined => {
  if (!('code' in failure)) {
    return undefined;
  }
  const stated = withOptional(
    { code: failure.code satisfies StorefrontProblemCode },
    'ownerCorrelation',
    failure.correlationId ?? observed.ownerCorrelation,
  );
  return withOptional(
    withOptional(withOptional(stated, 'retryAfterSeconds', observed.retryAfterSeconds), 'status', observed.status),
    'storefrontLifecycle',
    'storefrontLifecycle' in failure ? failure.storefrontLifecycle : undefined,
  );
};

const withHeader = (
  request: HttpClientRequest.HttpClientRequest,
  name: string,
  value: string | undefined,
): HttpClientRequest.HttpClientRequest =>
  value === undefined ? request : HttpClientRequest.setHeader(request, name, value);

/** The headers of one call, set from the call's own scope, so the one typed client serves every read of the page. */
const callHeaders = Effect.fn('D24Reader.headers')(function* headersOfCall(
  request: HttpClientRequest.HttpClientRequest,
) {
  const { channel, customerSession, token } = yield* Effect.service(D24CallScope);
  const page = yield* Effect.service(D24PageScope);
  const base = HttpClientRequest.setHeaders(request, { accept: 'application/json, application/problem+json' });
  const correlation = page.pipe(
    Option.map(({ pageCorrelation }) => pageCorrelation),
    Option.getOrUndefined,
  );
  const bearer = token === undefined ? undefined : `Bearer ${Redacted.value(token)}`;
  const session = customerSession === undefined ? undefined : Redacted.value(customerSession);
  return withHeader(
    withHeader(
      withHeader(withHeader(base, 'authorization', bearer), 'ontos-channel', channel),
      'ontos-customer-session',
      session,
    ),
    'x-correlation-id',
    correlation,
  );
});

const recordObservation = (
  response: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
) =>
  Effect.tap(response, (received) =>
    D24CallScope.pipe(
      Effect.service,
      Effect.flatMap(({ observed }) =>
        observed === undefined
          ? Effect.void
          : Ref.set(observed, { ...observationOf(received.headers), status: received.status }),
      ),
    ),
  );

interface Position {
  readonly attempts: number;
  /** Whether the token has been renewed once for this read already: the issuer is asked once more, never twice. */
  readonly renewed: boolean;
}

/** One call of the page's budget; a read outside any page is refused. */
const spend: Effect.Effect<void, OwnerConfigurationError | OwnerUnavailableError> = D24PageScope.pipe(
  Effect.service,
  Effect.flatMap((page): Effect.Effect<void, OwnerConfigurationError | OwnerUnavailableError> =>
    Option.isNone(page)
      ? Effect.fail(new OwnerConfigurationError({ reason: 'A read of the Storefront API was made outside a page' }))
      : spendFrom(page.value),
  ),
);

/** The issuer's answers about the client itself; any other refusal is about the request the deployment sent. */
const REFUSED_CLIENT: ReadonlySet<string> = new Set(['invalid_client', 'unauthorized_client']);

const tokenFailure = (error: StorefrontTokenError): OwnerFactsError =>
  Match.value(error).pipe(
    Match.tag(
      'StorefrontCredentialRejectedError',
      ({ issuerError, reason }) =>
        new OwnerConfigurationError(
          issuerError !== undefined && REFUSED_CLIENT.has(issuerError)
            ? { ownerCode: 'STOREFRONT_AUTHENTICATION_FAILED', reason }
            : { reason },
        ),
    ),
    Match.tag('StorefrontTokenUnavailableError', ({ reason, retryAfterSeconds }) =>
      retryAfterSeconds === undefined
        ? new OwnerUnavailableError({ reason })
        : new OwnerRateLimitedError({ reason, retryAfterSeconds }),
    ),
    Match.exhaustive,
  );

/** A failure that is not one of the API's declared answers: the answer was off the contract, or never came. */
const unexpected = (failure: ClientFailure, observed: Observed): OwnerFactsError => {
  const evidence = withOptional(
    withOptional({ cause: withheldCause(failure) }, 'correlationId', observed.ownerCorrelation),
    'status',
    observed.status,
  );
  return Match.value(failure).pipe(
    Match.tag(
      'SchemaError',
      () =>
        new OwnerResponseMismatchError({
          ...evidence,
          reason: 'The Storefront API answer does not match its contract',
        }),
    ),
    Match.orElse(() => new OwnerUnavailableError({ ...evidence, reason: 'The Storefront API could not be reached' })),
  );
};

const attemptOnce = <Answer>(
  client: StorefrontApiClient,
  profile: Pick<StorefrontDeploymentProfile, 'd24'>,
  request: D24Read<Answer>,
  token: Redacted.Redacted,
  observed: Ref.Ref<Observed>,
) => {
  const scope = withOptional(
    { channel: profile.d24.channel, observed, token },
    'customerSession',
    request.customerSession,
  );
  return request.call(client).pipe(
    Effect.updateService(D24CallScope, () => scope),
    Effect.match({
      onFailure: (failure) => ({ failure, outcome: 'FAILED' as const }),
      onSuccess: (value) => ({ outcome: 'ANSWERED' as const, value }),
    }),
  );
};

/**
 * The reader of the Storefront API for one page: it holds the application's token, builds every header from the
 * admitted request's own context and the deployment, and nothing of the visitor's browser request reaches the API.
 */
export class D24Reader extends Context.Service<D24Reader, D24ReaderService>()(
  '@app/storefront-foundation/d24/d24-reader/D24Reader',
) {
  private static readonly fromConnection = <R>(source: Effect.Effect<ConnectionValue, never, R>) =>
    Layer.effect(
      D24Reader,
      Effect.gen(function* makeReader() {
        const { profile } = yield* source;
        const tokens = yield* StorefrontTokenProvider;
        const http = yield* HttpClient.HttpClient;
        const limits = yield* CallLimits;
        const client = yield* HttpApiClient.makeWith(StorefrontApi, {
          baseUrl: profile.d24.apiBaseUrl,
          httpClient: http.pipe(
            HttpClient.mapRequestEffect(callHeaders),
            HttpClient.transformResponse(recordObservation),
          ),
        });

        /** One read, repeated while the API's own words make it worth repeating, and never past its bounds. */
        const run = <Answer>(request: D24Read<Answer>) => {
          const step: (position: Position) => Effect.Effect<D24Result<Answer>, OwnerFactsError> = Effect.fn(
            'D24Reader.read',
          )(function* readBounded(position: Position) {
            const seller = request.context.market?.sellingLegalEntityId ?? profile.d24.sellingLegalEntityId;
            const sellerQuery = withOptional({}, 'sellingLegalEntityId', seller);
            yield* spend;
            const token = yield* tokens.bearer(sellerQuery).pipe(Effect.mapError(tokenFailure));
            const observed = yield* Ref.make<Observed>({});
            const attempt = yield* limits.limited(attemptOnce(client, profile, request, token, observed));
            if (attempt.outcome === 'ANSWERED') {
              return { outcome: 'ANSWER', value: attempt.value } as const;
            }
            const seen = yield* Ref.get(observed);
            const refusal = refusalFrom(attempt.failure, seen);
            if (refusal === undefined) {
              return yield* unexpected(attempt.failure, seen);
            }
            if (refusal.code === 'STOREFRONT_AUTHENTICATION_FAILED' && !position.renewed) {
              // The token may have been revoked or have lapsed on the way: the issuer is asked once more, never twice.
              yield* tokens.forget(sellerQuery);
              return yield* step({ attempts: position.attempts, renewed: true });
            }
            const disposition = dispositionOf(request.operation, refusal.code);
            if (disposition.kind === 'REFUSAL') {
              return { outcome: 'REFUSED', refusal: refusalOf(disposition.outcome, refusal) } as const;
            }
            if (disposition.kind === 'SESSION_REFUSED') {
              return request.customerSession === undefined
                ? yield* failureOf('MISMATCH', refusal)
                : ({
                    ...withOptional({ code: refusal.code }, 'ownerCorrelation', refusal.ownerCorrelation),
                    outcome: 'SESSION_REFUSED',
                  } as const);
            }
            const pause = Option.map(Option.fromUndefinedOr(refusal.retryAfterSeconds), Duration.seconds);
            const worthRepeating =
              (disposition.failure === 'RATE_LIMITED' || disposition.failure === 'UNAVAILABLE') &&
              position.attempts < MAXIMUM_ATTEMPTS &&
              Option.exists(pause, Duration.isLessThanOrEqualTo(LONGEST_PAUSE));
            if (!worthRepeating) {
              return yield* failureOf(disposition.failure, refusal);
            }
            yield* pause.pipe(Option.getOrElse(noPause), Effect.sleep);
            return yield* step({ attempts: position.attempts + 1, renewed: position.renewed });
          });
          return step({ attempts: 1, renewed: false });
        };

        const service: D24ReaderService = {
          admit: (context) =>
            context.application.storefrontApplicationId === profile.application.storefrontApplicationId &&
            context.application.tenantId === profile.application.tenantId &&
            context.application.storefrontAppId === profile.application.storefrontAppId &&
            context.channel === profile.d24.channel
              ? Effect.void
              : Effect.fail(new OwnerConfigurationError({ reason: 'The request context is not this deployment’s' })),
          read: run,
        };
        return service;
      }),
    );
  static readonly layer = D24Reader.fromConnection(Effect.service(StorefrontDeployment));
  static readonly connectionLayer = D24Reader.fromConnection(Effect.service(StorefrontConnection));
}
