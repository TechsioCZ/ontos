import {
  StorefrontCheckoutChoicesSchema,
  StorefrontCheckoutReadResponseSchema,
  StorefrontCheckoutReviewRefSchema,
  StorefrontCheckoutReviewSchema,
  StorefrontCheckoutSubmissionSchema,
  StorefrontCheckoutSubmitRequestSchema,
  StorefrontCheckoutSubmitResponseSchema,
} from '@app/commerce-storefront-api-contracts/checkout';
import { StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import { StorefrontIdempotencyKeySchema } from '@app/commerce-storefront-api-contracts/request-headers';
import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { CallLimits, DECLARED_CODES, StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import type { ConnectionValue } from '@app/storefront-foundation/host/deployment';
import type { StorefrontSellingLegalEntityId } from '@app/storefront-url-contracts';
import { Context, Duration, Effect, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { Headers, HttpClient, HttpClientRequest } from 'effect/http';

import { withOptional } from '../cart/with-optional.ts';

/*
 * The relay of the Checkout routes of the Storefront API for the application's own backend (E33 #2171; ADR-0037,
 * ADR-0041). One browser request is one request of the API: this module composes nothing, reads nothing else and decides
 * nothing of the purchase. It holds the application's token, sends the visitor's session or Guest reference as the API's
 * own headers, the Market and subject as its query, and the revision and idempotency key exactly as the browser stated
 * them. What comes back is checked against the published contract (`checkout.ts`, `checkout-changes.ts`); an answer the
 * contract does not declare is never passed on. The foundation's Cart relay holds the same rules for the Cart routes.
 */

type Json = Schema.Codec<unknown, unknown>;

interface RouteFacts {
  readonly method: 'GET' | 'POST' | 'PUT';
  /** The operation as the OpenAPI document names it: the codes it declares are the only refusals passed on. */
  readonly operation: string;
  readonly request: Option.Option<Json>;
  readonly success: Json;
}

/** The relayed routes. */
export const CHECKOUT_RELAY_ROUTES = {
  'consent-price': {
    method: 'POST',
    operation: 'checkout-changes.consent-price',
    request: Option.some(StorefrontCheckoutReviewRefSchema),
    success: StorefrontCheckoutReviewSchema,
  },
  read: {
    method: 'GET',
    operation: 'checkout.read',
    request: Option.none(),
    success: StorefrontCheckoutReadResponseSchema,
  },
  review: {
    method: 'PUT',
    operation: 'checkout-changes.review',
    request: Option.some(StorefrontCheckoutChoicesSchema),
    success: StorefrontCheckoutReviewSchema,
  },
  submission: {
    method: 'GET',
    operation: 'checkout.submission',
    request: Option.none(),
    success: StorefrontCheckoutSubmissionSchema,
  },
  submit: {
    method: 'POST',
    operation: 'checkout-changes.submit',
    request: Option.some(StorefrontCheckoutSubmitRequestSchema),
    success: StorefrontCheckoutSubmitResponseSchema,
  },
} as const satisfies Record<string, RouteFacts>;

export type CheckoutRelayRoute = keyof typeof CHECKOUT_RELAY_ROUTES;

/** The submission whose outcome is read again: what the submission answer stated. */
export interface CheckoutSubmissionRef {
  readonly cartId: string;
  readonly revision: string;
  readonly submissionId: string;
}

export interface CheckoutRelayInput {
  readonly body?: string | undefined;
  readonly correlation?: string | undefined;
  readonly customerSession?: Redacted.Redacted | undefined;
  /** The Guest reference of the visitor's HttpOnly cookie; never sent beside a customer session. */
  readonly guestSession?: Redacted.Redacted | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly ifMatch?: string | undefined;
  readonly marketId?: string | undefined;
  readonly route: CheckoutRelayRoute;
  readonly sellingLegalEntityId?: StorefrontSellingLegalEntityId | undefined;
  readonly subject?: string | undefined;
  /** For the outcome of a submission only. */
  readonly submission?: CheckoutSubmissionRef | undefined;
}

/** Why the relay refused to send a request at all: the request was never the API's to see. */
export const CheckoutRelayRefusalSchema = Schema.Literals([
  'BODY_INVALID',
  'HEADER_INVALID',
  'MARKET_REQUIRED',
  'PARAMETER_INVALID',
  'SUBMISSION_REQUIRED',
]);
export type CheckoutRelayRefusal = typeof CheckoutRelayRefusalSchema.Type;

export interface CheckoutRelayAnswered {
  readonly body?: string;
  readonly entityTag?: string;
  readonly outcome: 'ANSWERED';
  readonly problem?: StorefrontProblem;
  readonly replayed: boolean;
  readonly retryAfter?: string;
  readonly status: number;
}

/**
 * What one relay came to. `NOT_SENT`: no request left. `LOST`: the request was sent and no usable answer came, so a change
 * may or may not have happened. `OFF_CONTRACT`: an answer the contract does not declare, never shown as the owner's.
 */
export type CheckoutRelayResult =
  | CheckoutRelayAnswered
  | { readonly outcome: 'LOST' }
  | { readonly outcome: 'NOT_SENT'; readonly reason: 'LIMITED' | 'TOKEN' }
  | { readonly outcome: 'OFF_CONTRACT' }
  | { readonly outcome: 'REFUSED'; readonly reason: CheckoutRelayRefusal };

export interface CheckoutRelayService {
  readonly relay: (input: CheckoutRelayInput) => Effect.Effect<CheckoutRelayResult>;
}

const CALL_TIMEOUT = Duration.seconds(20);
const ENTITY_TAG = /^"(?:0|[1-9]\d{0,15})"$/u;
const RETRY_AFTER = /^[1-9]\d{0,5}$/u;
const REVISION = /^[1-9]\d{0,9}$/u;

const isSelector = Schema.is(StorefrontSelectorSchema);
const isIdempotencyKey = Schema.is(StorefrontIdempotencyKeySchema);
const decodeProblem = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontProblemSchema));
const decodeJson = (schema: Json) => Schema.decodeUnknownResult(Schema.fromJsonString(schema));
const encodeJson = (schema: Json) => Schema.encodeUnknownResult(Schema.fromJsonString(schema));
const decodeStrictJson = (schema: Json) =>
  Schema.decodeUnknownResult(Schema.fromJsonString(schema), { onExcessProperty: 'error' });

const refused = (reason: CheckoutRelayRefusal): Result.Result<never, CheckoutRelayRefusal> => Result.fail(reason);

const requestBodyOf = (
  facts: RouteFacts,
  body: string | undefined,
): Result.Result<Option.Option<string>, CheckoutRelayRefusal> =>
  Option.match(facts.request, {
    onNone: () => (body === undefined || body === '' ? Result.succeed(Option.none<string>()) : refused('BODY_INVALID')),
    onSome: (schema) =>
      body === undefined
        ? refused('BODY_INVALID')
        : decodeStrictJson(schema)(body).pipe(
            Result.flatMap(encodeJson(schema)),
            Result.map(Option.some),
            Result.mapError((): CheckoutRelayRefusal => 'BODY_INVALID'),
          ),
  });

const submissionRefusal = (input: CheckoutRelayInput): Option.Option<CheckoutRelayRefusal> => {
  if (input.route !== 'submission') {
    return Option.none();
  }
  const { submission } = input;
  if (submission === undefined) {
    return Option.some('SUBMISSION_REQUIRED');
  }
  return isSelector(submission.cartId) && isSelector(submission.submissionId) && REVISION.test(submission.revision)
    ? Option.none()
    : Option.some('PARAMETER_INVALID');
};

/** Why a request is not sent, if it is not: the first thing in it that is not the contract's. */
const refusalOf = (input: CheckoutRelayInput): Option.Option<CheckoutRelayRefusal> => {
  if (
    (input.idempotencyKey !== undefined && !isIdempotencyKey(input.idempotencyKey)) ||
    (input.ifMatch !== undefined && !ENTITY_TAG.test(input.ifMatch))
  ) {
    return Option.some('HEADER_INVALID');
  }
  if (input.marketId === undefined) {
    return Option.some('MARKET_REQUIRED');
  }
  if (!isSelector(input.marketId) || (input.subject !== undefined && !isSelector(input.subject))) {
    return Option.some('PARAMETER_INVALID');
  }
  return submissionRefusal(input);
};

/** A customer's session, or else the Guest's, never both. */
const identityOf = (input: CheckoutRelayInput): readonly (readonly [string, string])[] =>
  Option.toArray(
    Option.fromUndefinedOr(input.customerSession).pipe(
      Option.map((session) => ['ontos-customer-session', Redacted.value(session)] as const),
      Option.orElse(() =>
        Option.fromUndefinedOr(input.guestSession).pipe(
          Option.map((session) => ['ontos-guest-session', Redacted.value(session)] as const),
        ),
      ),
    ),
  );

const ROUTE_PATHS = {
  'consent-price': '/checkouts/current/price-consent',
  read: '/checkouts/current',
  review: '/checkouts/current/choices',
  submit: '/checkouts/current/submissions',
} as const satisfies Record<Exclude<CheckoutRelayRoute, 'submission'>, string>;

/** The API's address of a route; the outcome of a submission is addressed by what its submission answer stated. */
const pathOf = ({ route, submission }: CheckoutRelayInput): string => {
  if (route !== 'submission') {
    return ROUTE_PATHS[route];
  }
  const { cartId = '', submissionId = '' } = submission ?? {};
  return `/checkouts/${encodeURIComponent(cartId)}/submissions/${encodeURIComponent(submissionId)}`;
};

const queryOf = ({ marketId, route, subject, submission }: CheckoutRelayInput): string => {
  const query = new URLSearchParams();
  if (marketId !== undefined) {
    query.set('marketId', marketId);
  }
  if (subject !== undefined) {
    query.set('subject', subject);
  }
  if (route === 'submission' && submission !== undefined) {
    query.set('revision', submission.revision);
  }
  return `?${query.toString()}`;
};

const withHeader = (request: HttpClientRequest.HttpClientRequest, name: string, value: string | undefined) =>
  value === undefined ? request : HttpClientRequest.setHeader(request, name, value);

const requestOf = (
  profile: ConnectionValue['profile'],
  input: CheckoutRelayInput,
  facts: RouteFacts,
  body: Option.Option<string>,
  bearer: Redacted.Redacted,
): HttpClientRequest.HttpClientRequest => {
  const address = `${profile.d24.apiBaseUrl.replace(/\/$/u, '')}/storefront/v1${pathOf(input)}${queryOf(input)}`;
  const base = HttpClientRequest.make(facts.method)(address).pipe(
    HttpClientRequest.setHeaders({
      accept: 'application/json, application/problem+json',
      authorization: `Bearer ${Redacted.value(bearer)}`,
      'ontos-channel': profile.d24.channel,
    }),
    HttpClientRequest.setHeaders(Object.fromEntries(identityOf(input))),
    (request) => withHeader(request, 'x-correlation-id', input.correlation),
    (request) => withHeader(request, 'idempotency-key', input.idempotencyKey),
    (request) => withHeader(request, 'if-match', input.ifMatch),
  );
  return Option.match(body, {
    onNone: () => base,
    onSome: (text) => HttpClientRequest.bodyText(base, text, 'application/json'),
  });
};

interface Exchanged {
  readonly headers: Headers.Headers;
  readonly status: number;
  readonly text: string;
}

const headerText = (headers: Headers.Headers, name: string, pattern: RegExp): string | undefined =>
  Headers.get(headers, name).pipe(
    Option.filter((value) => pattern.test(value)),
    Option.getOrUndefined,
  );

/** What the API's answer is to the browser: its declared answer, or nothing the contract allows to be passed on. */
const answerOf = (facts: RouteFacts, exchanged: Exchanged): CheckoutRelayResult => {
  const stated = withOptional(
    withOptional(
      {
        replayed: Headers.get(exchanged.headers, 'idempotent-replayed').pipe(Option.contains('true')),
        status: exchanged.status,
      },
      'retryAfter',
      headerText(exchanged.headers, 'retry-after', RETRY_AFTER),
    ),
    'entityTag',
    headerText(exchanged.headers, 'etag', ENTITY_TAG),
  );
  if (exchanged.status === 200) {
    return decodeJson(facts.success)(exchanged.text).pipe(
      Result.flatMap(encodeJson(facts.success)),
      Result.match({
        onFailure: (): CheckoutRelayResult => ({ outcome: 'OFF_CONTRACT' }),
        onSuccess: (body): CheckoutRelayResult => ({ ...stated, body, outcome: 'ANSWERED' }),
      }),
    );
  }
  return decodeProblem(exchanged.text).pipe(
    Result.getOrUndefined,
    Option.fromUndefinedOr,
    Option.filter(
      (problem) =>
        problem.status === exchanged.status && (DECLARED_CODES.get(facts.operation)?.has(problem.code) ?? false),
    ),
    Option.match({
      onNone: (): CheckoutRelayResult => ({ outcome: 'OFF_CONTRACT' }),
      onSome: (problem): CheckoutRelayResult => ({ ...stated, outcome: 'ANSWERED', problem }),
    }),
  );
};

/**
 * The relay of the Checkout routes. A change is sent once: one whose answer is lost is the browser's to repeat with its
 * own key, and a token the API refused is dropped so the next request asks the issuer again.
 */
export class CheckoutRelay extends Context.Service<CheckoutRelay, CheckoutRelayService>()(
  '@app/storefront-reference/bff/checkout-relay/CheckoutRelay',
) {
  static readonly connectionLayer = Layer.effect(
    CheckoutRelay,
    Effect.gen(function* makeRelay() {
      const { profile } = yield* StorefrontConnection;
      const tokens = yield* StorefrontTokenProvider;
      const http = yield* HttpClient.HttpClient;
      const limits = yield* CallLimits;

      const exchange = (request: HttpClientRequest.HttpClientRequest) =>
        limits
          .limited(
            Effect.gen(function* exchanging() {
              const response = yield* http.execute(request);
              return {
                headers: response.headers,
                status: response.status,
                text: yield* response.text,
              } satisfies Exchanged;
            }).pipe(Effect.timeout(CALL_TIMEOUT)),
          )
          .pipe(Effect.result);

      const relay = Effect.fn('CheckoutRelay.relay')(function* relayOnce(input: CheckoutRelayInput) {
        const facts: RouteFacts = CHECKOUT_RELAY_ROUTES[input.route];
        const prepared = Option.match(refusalOf(input), {
          onNone: () => requestBodyOf(facts, input.body),
          onSome: (reason) => refused(reason),
        });
        if (Result.isFailure(prepared)) {
          return { outcome: 'REFUSED', reason: prepared.failure } satisfies CheckoutRelayResult;
        }
        const seller = withOptional(
          {},
          'sellingLegalEntityId',
          input.sellingLegalEntityId ?? profile.d24.sellingLegalEntityId,
        );
        const token = yield* tokens.bearer(seller).pipe(Effect.option);
        if (Option.isNone(token)) {
          return { outcome: 'NOT_SENT', reason: 'TOKEN' } satisfies CheckoutRelayResult;
        }
        const sent = yield* exchange(requestOf(profile, input, facts, prepared.success, token.value));
        if (Result.isFailure(sent)) {
          return Predicate.isTagged(sent.failure, 'OwnerRateLimitedError')
            ? ({ outcome: 'NOT_SENT', reason: 'LIMITED' } satisfies CheckoutRelayResult)
            : ({ outcome: 'LOST' } satisfies CheckoutRelayResult);
        }
        const answered = answerOf(facts, sent.success);
        if (answered.outcome === 'ANSWERED' && answered.problem?.code === 'STOREFRONT_AUTHENTICATION_FAILED') {
          yield* tokens.forget(seller);
        }
        return answered;
      });
      return { relay } satisfies CheckoutRelayService;
    }),
  );
}
