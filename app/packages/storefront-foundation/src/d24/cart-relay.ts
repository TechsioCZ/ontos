import './server-only.ts';
import {
  StorefrontCartAddRequestSchema,
  StorefrontCartChangeResponseSchema,
  StorefrontCartCheckoutEntrySchema,
  StorefrontCartChoiceRequestSchema,
  StorefrontCartLineChangeRequestSchema,
  StorefrontCartPriceConfirmationRequestSchema,
  StorefrontCartReadResponseSchema,
  StorefrontCartTransferRequestSchema,
  StorefrontCartTransferResponseSchema,
  StorefrontCartRepeatOrderRequestSchema,
  StorefrontCartRepeatOrderResponseSchema,
} from '@app/commerce-storefront-api-contracts/carts';
import { StorefrontMeReadResponseSchema } from '@app/commerce-storefront-api-contracts/me';
import { StorefrontProblemSchema } from '@app/commerce-storefront-api-contracts/problems';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts/problems';
import { StorefrontIdempotencyKeySchema } from '@app/commerce-storefront-api-contracts/request-headers';
import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import type { StorefrontSellingLegalEntityId } from '@app/storefront-url-contracts';
import { Context, Duration, Effect, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { Headers, HttpClient, HttpClientRequest } from 'effect/http';

import { StorefrontConnection } from '../host/deployment.ts';
import type { ConnectionValue } from '../host/deployment.ts';
import { withOptional } from '../optional-key.ts';
import { CallLimits } from './call-limits.ts';
import { DECLARED_CODES } from './outcomes.ts';
import { StorefrontTokenProvider } from './token-provider.ts';

/*
 * The relay of the Cart routes of the Storefront API for the application's own backend (E29 #1906, #1974; ADR-0037,
 * ADR-0041). One browser request is one request of the API: this module composes nothing and reads nothing else. It holds
 * the application's token and sends it, the visitor's session or Guest reference as the API's own headers, the Market
 * and the subject as its query, and the revision and the idempotency key exactly as the browser stated them. What comes
 * back is the API's own declared answer, checked against the published contract; an answer the contract does not
 * declare is never passed on. No business decision is made here.
 */

type Json = Schema.Codec<unknown, unknown>;
const MethodSchema = Schema.Literals(['DELETE', 'GET', 'PATCH', 'POST']);

interface RouteFacts {
  readonly method: typeof MethodSchema.Type;
  /** The operation as the OpenAPI document names it: the codes it declares are the only refusals passed on. */
  readonly operation: string;
  readonly path: (lineId: string) => string;
  /** The contract of the request body; none for a route that has no body. */
  readonly request: Option.Option<Json>;
  /** The contract of the success body; none for a `204`. */
  readonly success: Option.Option<Json>;
}

const lineAddress = (lineId: string) => `/carts/current/lines/${encodeURIComponent(lineId)}`;

/** The relayed routes. */
export const CART_RELAY_ROUTES = {
  add: {
    method: 'POST',
    operation: 'cart-changes.add',
    path: () => '/carts/current/lines',
    request: Option.some(StorefrontCartAddRequestSchema),
    success: Option.some(StorefrontCartChangeResponseSchema),
  },
  change: {
    method: 'PATCH',
    operation: 'cart-changes.change',
    path: lineAddress,
    request: Option.some(StorefrontCartLineChangeRequestSchema),
    success: Option.some(StorefrontCartChangeResponseSchema),
  },
  'checkout-entry': {
    method: 'GET',
    operation: 'carts.checkout-entry',
    path: () => '/carts/current/checkout-entry',
    request: Option.none(),
    success: Option.some(StorefrontCartCheckoutEntrySchema),
  },
  choice: {
    method: 'POST',
    operation: 'cart-changes.set-choice',
    path: () => '/carts/current/choices',
    request: Option.some(StorefrontCartChoiceRequestSchema),
    success: Option.some(StorefrontCartChangeResponseSchema),
  },
  'confirm-price': {
    method: 'POST',
    operation: 'cart-changes.confirm-price',
    path: () => '/carts/current/price-confirmation',
    request: Option.some(StorefrontCartPriceConfirmationRequestSchema),
    success: Option.some(StorefrontCartChangeResponseSchema),
  },
  me: {
    method: 'GET',
    operation: 'me.read',
    path: () => '/me',
    request: Option.none(),
    success: Option.some(StorefrontMeReadResponseSchema),
  },
  read: {
    method: 'GET',
    operation: 'carts.read',
    path: () => '/carts/current',
    request: Option.none(),
    success: Option.some(StorefrontCartReadResponseSchema),
  },
  remove: {
    method: 'DELETE',
    operation: 'cart-changes.remove',
    path: lineAddress,
    request: Option.none(),
    success: Option.none(),
  },
  'repeat-order': {
    method: 'POST',
    operation: 'cart-changes.repeat-order',
    path: () => '/carts/current/repeat-order',
    request: Option.some(StorefrontCartRepeatOrderRequestSchema),
    success: Option.some(StorefrontCartRepeatOrderResponseSchema),
  },
  transfer: {
    method: 'POST',
    operation: 'cart-changes.transfer',
    path: () => '/carts/current/transfer',
    request: Option.some(StorefrontCartTransferRequestSchema),
    success: Option.some(StorefrontCartTransferResponseSchema),
  },
} as const satisfies Record<string, RouteFacts>;

export type CartRelayRoute = keyof typeof CART_RELAY_ROUTES;

/** What the browser asked for, in the application's own terms; the relay judges its shape and nothing else of it. */
export interface CartRelayInput {
  /** The request body as text, for the routes that have one. */
  readonly body?: string | undefined;
  /** The id the backend states to the API for this request, so both can be read together. */
  readonly correlation?: string | undefined;
  readonly customerSession?: Redacted.Redacted | undefined;
  /** The Guest session reference the visitor's HttpOnly cookie holds; never sent beside a customer session. */
  readonly guestSession?: Redacted.Redacted | undefined;
  /** `Idempotency-Key`, as the browser stated it. */
  readonly idempotencyKey?: string | undefined;
  /** `If-Match`, as the browser stated it. */
  readonly ifMatch?: string | undefined;
  readonly lineId?: string | undefined;
  /** The Market of the visitor's own selection, never a value the page's script chose. */
  readonly marketId?: string | undefined;
  readonly route: CartRelayRoute;
  readonly sellingLegalEntityId?: StorefrontSellingLegalEntityId | undefined;
  /** The subject a person with several of them chose. */
  readonly subject?: string | undefined;
}

/** What a request the relay did not send was refused for: nothing reached the API. */
const CartRelayRefusalSchema = Schema.Literals([
  'BODY_INVALID',
  'HEADER_INVALID',
  'LINE_REQUIRED',
  'MARKET_REQUIRED',
  'PARAMETER_INVALID',
]);
export type CartRelayRefusal = typeof CartRelayRefusalSchema.Type;

export interface CartRelayAnswered {
  /** The API's own answer, checked against its contract and put into JSON; none for `204`. */
  readonly body?: string;
  readonly entityTag?: string;
  readonly outcome: 'ANSWERED';
  readonly problem?: StorefrontProblem;
  readonly replayed: boolean;
  readonly retryAfter?: string;
  readonly status: number;
}

/**
 * What one relay came to. `NOT_SENT`: no request left, so nothing happened. `LOST`: the request was sent and no usable
 * answer came back, so a change may or may not have happened; the browser repeats it with the same key. `OFF_CONTRACT`:
 * the API answered something its contract does not declare, which is never shown as an answer of the owner.
 */
export type CartRelayResult =
  | CartRelayAnswered
  | { readonly outcome: 'LOST' }
  | { readonly outcome: 'NOT_SENT'; readonly reason: 'LIMITED' | 'TOKEN' }
  | { readonly outcome: 'OFF_CONTRACT' }
  | { readonly outcome: 'REFUSED'; readonly reason: CartRelayRefusal };

export interface CartRelayService {
  readonly relay: (input: CartRelayInput) => Effect.Effect<CartRelayResult>;
}

const CALL_TIMEOUT = Duration.seconds(20);
const ENTITY_TAG = /^"(?:0|[1-9]\d{0,15})"$/u;
const RETRY_AFTER = /^[1-9]\d{0,5}$/u;

const isSelector = Schema.is(StorefrontSelectorSchema);
const isIdempotencyKey = Schema.is(StorefrontIdempotencyKeySchema);

const decodeProblem = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontProblemSchema));
const decodeJson = (schema: Json) => Schema.decodeUnknownResult(Schema.fromJsonString(schema));
const encodeJson = (schema: Json) => Schema.encodeUnknownResult(Schema.fromJsonString(schema));
const decodeStrictJson = (schema: Json) =>
  Schema.decodeUnknownResult(Schema.fromJsonString(schema), { onExcessProperty: 'error' });

const refused = (reason: CartRelayRefusal): Result.Result<never, CartRelayRefusal> => Result.fail(reason);

/** The request body as the contract writes it, when it is valid against the route's request contract and holds no more. */
const requestBodyOf = (
  facts: RouteFacts,
  body: string | undefined,
): Result.Result<Option.Option<string>, CartRelayRefusal> =>
  Option.match(facts.request, {
    onNone: () => (body === undefined || body === '' ? Result.succeed(Option.none<string>()) : refused('BODY_INVALID')),
    onSome: (schema) =>
      body === undefined
        ? refused('BODY_INVALID')
        : decodeStrictJson(schema)(body).pipe(
            Result.flatMap(encodeJson(schema)),
            Result.map(Option.some),
            Result.mapError((): CartRelayRefusal => 'BODY_INVALID'),
          ),
  });

const headerRefusal = ({ idempotencyKey, ifMatch }: CartRelayInput): Option.Option<CartRelayRefusal> =>
  (idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey)) ||
  (ifMatch !== undefined && !ENTITY_TAG.test(ifMatch))
    ? Option.some('HEADER_INVALID')
    : Option.none();

const lineRefusal = (facts: RouteFacts, lineId: string | undefined): Option.Option<CartRelayRefusal> => {
  if (facts.method !== 'PATCH' && facts.method !== 'DELETE') {
    return Option.none();
  }
  if (lineId === undefined) {
    return Option.some('LINE_REQUIRED');
  }
  return isSelector(lineId) ? Option.none() : Option.some('PARAMETER_INVALID');
};

const marketRefusal = (route: CartRelayRoute, marketId: string | undefined): Option.Option<CartRelayRefusal> => {
  if (route === 'me') {
    return Option.none();
  }
  if (marketId === undefined) {
    return Option.some('MARKET_REQUIRED');
  }
  return isSelector(marketId) ? Option.none() : Option.some('PARAMETER_INVALID');
};

const subjectRefusal = (subject: string | undefined): Option.Option<CartRelayRefusal> =>
  subject === undefined || isSelector(subject) ? Option.none() : Option.some('PARAMETER_INVALID');

/** Why a request is not sent, if it is not: the first thing in it that is not the contract's. */
const refusalOf = (input: CartRelayInput, facts: RouteFacts): Option.Option<CartRelayRefusal> =>
  headerRefusal(input).pipe(
    Option.orElse(() => lineRefusal(facts, input.lineId)),
    Option.orElse(() => marketRefusal(input.route, input.marketId)),
    Option.orElse(() => subjectRefusal(input.subject)),
  );

/**
 * The headers that say who the caller is: a customer's session, or else the Guest's, never both, except for the transfer
 * (#1934), whose two authorities are exactly the customer's session and the Guest session the visitor still holds.
 */
const identityOf = (input: CartRelayInput): readonly (readonly [string, string])[] => {
  const customer = Option.fromUndefinedOr(input.customerSession).pipe(
    Option.map((session) => ['ontos-customer-session', Redacted.value(session)] as const),
  );
  const guest = Option.fromUndefinedOr(input.guestSession).pipe(
    Option.map((session) => ['ontos-guest-session', Redacted.value(session)] as const),
  );
  if (input.route === 'transfer') {
    return [...Option.toArray(customer), ...Option.toArray(guest)];
  }
  return Option.toArray(customer.pipe(Option.orElse(() => guest)));
};

const withHeader = (
  request: HttpClientRequest.HttpClientRequest,
  name: string,
  value: string | undefined,
): HttpClientRequest.HttpClientRequest =>
  value === undefined ? request : HttpClientRequest.setHeader(request, name, value);

const queryOf = ({ marketId, subject }: CartRelayInput): string => {
  const query = new URLSearchParams();
  if (marketId !== undefined) {
    query.set('marketId', marketId);
  }
  if (subject !== undefined) {
    query.set('subject', subject);
  }
  return query.size === 0 ? '' : `?${query.toString()}`;
};

interface Prepared {
  readonly body: Option.Option<string>;
  readonly facts: RouteFacts;
  readonly input: CartRelayInput;
}

const requestOf = (
  profile: ConnectionValue['profile'],
  { body, facts, input }: Prepared,
  bearer: Redacted.Redacted,
): HttpClientRequest.HttpClientRequest => {
  const address = `${profile.d24.apiBaseUrl.replace(/\/$/u, '')}/storefront/v1${facts.path(input.lineId ?? '')}${queryOf(input)}`;
  const identity = identityOf(input);
  const base = HttpClientRequest.make(facts.method)(address).pipe(
    HttpClientRequest.setHeaders({
      accept: 'application/json, application/problem+json',
      authorization: `Bearer ${Redacted.value(bearer)}`,
      'ontos-channel': profile.d24.channel,
    }),
    HttpClientRequest.setHeaders(Object.fromEntries(identity)),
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

/**
 * The declared success body of the route: `Some(None)` where none is declared and none came, `Some(Some(text))` for a body
 * of the contract written again as JSON, and `None` for anything else.
 */
const successBodyOf = (facts: RouteFacts, { status, text }: Exchanged): Option.Option<Option.Option<string>> => {
  if (status === 204) {
    return facts.method === 'DELETE' && Option.isNone(facts.success) && text === ''
      ? Option.some(Option.none())
      : Option.none();
  }
  if (facts.method === 'DELETE' || status !== 200) {
    return Option.none();
  }
  return facts.success.pipe(
    Option.flatMap((schema) =>
      decodeJson(schema)(text).pipe(Result.flatMap(encodeJson(schema)), Result.getOrUndefined, Option.fromUndefinedOr),
    ),
    Option.map(Option.some),
  );
};

/** The refusal of the API when it is one the route declares, as the contract words it. */
const problemOf = (facts: RouteFacts, { status, text }: Exchanged): Option.Option<StorefrontProblem> =>
  decodeProblem(text).pipe(
    Result.getOrUndefined,
    Option.fromUndefinedOr,
    Option.filter(
      (problem) => problem.status === status && (DECLARED_CODES.get(facts.operation)?.has(problem.code) ?? false),
    ),
  );

const statedOf = ({ headers, status }: Exchanged) => {
  const stated = {
    replayed: Headers.get(headers, 'idempotent-replayed').pipe(Option.contains('true')),
    status,
  };
  return withOptional(
    withOptional(stated, 'retryAfter', headerText(headers, 'retry-after', RETRY_AFTER)),
    'entityTag',
    headerText(headers, 'etag', ENTITY_TAG),
  );
};

/** What the API's answer is to the browser: its declared answer, or nothing the contract allows to be passed on. */
const answerOf = (facts: RouteFacts, exchanged: Exchanged): CartRelayResult => {
  const stated = statedOf(exchanged);
  if (exchanged.status >= 200 && exchanged.status < 300) {
    return successBodyOf(facts, exchanged).pipe(
      Option.match({
        onNone: (): CartRelayResult => ({ outcome: 'OFF_CONTRACT' }),
        onSome: (body): CartRelayResult => ({
          ...withOptional(stated, 'body', Option.getOrUndefined(body)),
          outcome: 'ANSWERED',
        }),
      }),
    );
  }
  return problemOf(facts, exchanged).pipe(
    Option.match({
      onNone: (): CartRelayResult => ({ outcome: 'OFF_CONTRACT' }),
      onSome: (problem): CartRelayResult => ({ ...stated, outcome: 'ANSWERED', problem }),
    }),
  );
};

/**
 * The relay of the Cart routes. A change is sent once: a change whose answer is lost is the browser's to repeat with its
 * own key, and a token the API refused is dropped so the next request asks the issuer again.
 */
export class CartRelay extends Context.Service<CartRelay, CartRelayService>()(
  '@app/storefront-foundation/d24/cart-relay/CartRelay',
) {
  static readonly connectionLayer = Layer.effect(
    CartRelay,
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

      const relay = Effect.fn('CartRelay.relay')(function* relayOnce(input: CartRelayInput) {
        const facts = CART_RELAY_ROUTES[input.route];
        const prepared = Option.match(refusalOf(input, facts), {
          onNone: () => requestBodyOf(facts, input.body).pipe(Result.map((body): Prepared => ({ body, facts, input }))),
          onSome: (reason) => refused(reason),
        });
        if (Result.isFailure(prepared)) {
          return { outcome: 'REFUSED', reason: prepared.failure } satisfies CartRelayResult;
        }
        const seller = withOptional(
          {},
          'sellingLegalEntityId',
          input.sellingLegalEntityId ?? profile.d24.sellingLegalEntityId,
        );
        const token = yield* tokens.bearer(seller).pipe(Effect.option);
        if (Option.isNone(token)) {
          return { outcome: 'NOT_SENT', reason: 'TOKEN' } satisfies CartRelayResult;
        }
        const sent = yield* exchange(requestOf(profile, prepared.success, token.value));
        if (Result.isFailure(sent)) {
          // A limit of this application's own is a request that never left; any other failure is an unknown outcome.
          return Predicate.isTagged(sent.failure, 'OwnerRateLimitedError')
            ? ({ outcome: 'NOT_SENT', reason: 'LIMITED' } satisfies CartRelayResult)
            : ({ outcome: 'LOST' } satisfies CartRelayResult);
        }
        const answered = answerOf(facts, sent.success);
        if (answered.outcome === 'ANSWERED' && answered.problem?.code === 'STOREFRONT_AUTHENTICATION_FAILED') {
          yield* tokens.forget(seller);
        }
        return answered;
      });
      return { relay } satisfies CartRelayService;
    }),
  );
}
