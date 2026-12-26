import { Effect, Layer, Match, Option, Ref, Result, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';

import { cartBffPath } from '../cart/cart-bff-paths.ts';
import { CartPortEnvironment } from '../cart/cart-bff-port.ts';
import { ProblemWireSchema, TokenWireSchema } from '../cart/cart-wire.ts';
import { CheckoutAccessDenied } from './checkout-access-denied-error.ts';
import { checkoutBffPath } from './checkout-bff-paths.ts';
import { CheckoutConflict } from './checkout-conflict-error.ts';
import { CheckoutPort } from './checkout-model.ts';
import type {
  ChoicesChange,
  CheckoutFailure,
  CheckoutOpenAnswer,
  ReviewDecision,
  SubmissionAnswer,
  SubmissionRef,
  SubmitAnswer,
} from './checkout-model.ts';
import { CheckoutRejected } from './checkout-rejected-error.ts';
import { CheckoutSelectionRequired } from './checkout-selection-required-error.ts';
import { CheckoutUnavailable } from './checkout-unavailable-error.ts';
import { CheckoutUncertain } from './checkout-uncertain-error.ts';
import { ReadWireSchema, ReviewWireSchema, SubmissionWireSchema, SubmitWireSchema } from './checkout-wire.ts';
import type { SubmissionWire } from './checkout-wire.ts';

/*
 * The Checkout port over the application's own backend (E33 #2171, #2172). Every method is one request of the browser,
 * relayed by the backend as one request of the Storefront API (ADR-0041). Nothing here holds a token, a session or a
 * Guest reference: the cookies that carry them are the backend's own. It shares the page environment (origin, subject
 * and anti-forgery token) with the Cart port.
 */

const REQUEST_TIMEOUT = '20 seconds';
const SESSION_ENDED_CODES: ReadonlySet<string> = new Set(['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID']);

const lostOn = (write: boolean) => (): CheckoutFailure =>
  write ? new CheckoutUncertain({}) : new CheckoutUnavailable();

/** What a refused request is to the customer, by the owner's own answer as the backend relayed it. */
export const failureOfProblem = (status: number, code: string, write: boolean): CheckoutFailure => {
  if (status === 401 || status === 403) {
    if (code === 'ORIGIN_NOT_ALLOWED') {
      return new CheckoutUnavailable();
    }
    if (code === 'ACTION_PERMISSION_DENIED') {
      return new CheckoutRejected({ reason: 'DENIED' });
    }
    return SESSION_ENDED_CODES.has(code) ? new CheckoutAccessDenied({ expired: true }) : new CheckoutAccessDenied({});
  }
  if (code === 'SELECTION_REQUIRED') {
    return new CheckoutSelectionRequired();
  }
  // The key was committed and no answer was kept: the same submission is never sent anew.
  if (code === 'ACTION_ALREADY_COMMITTED') {
    return new CheckoutUncertain({ committed: true });
  }
  if (status === 404) {
    return new CheckoutRejected({ reason: 'NOT_FOUND' });
  }
  if (status === 409 || status === 412 || status === 428 || code === 'ACTION_IDEMPOTENCY_CONFLICT') {
    return new CheckoutConflict();
  }
  if (status === 422) {
    return new CheckoutRejected({ reason: 'INVALID' });
  }
  if (code === 'ACTION_COMMIT_UNCONFIRMED' || (write && (status === 500 || status === 504))) {
    return new CheckoutUncertain({});
  }
  return new CheckoutUnavailable();
};

const decodeProblem = Schema.decodeUnknownOption(ProblemWireSchema);

const decoded =
  <A>(schema: Schema.Codec<A, unknown>, write: boolean) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.mapError(lostOn(write)));

const refOf = (wire: SubmissionWire): SubmissionRef => ({
  cartId: wire.cartId,
  revision: String(wire.revision),
  submissionId: wire.submissionId,
});

export const submissionOf = (wire: SubmissionWire): SubmissionAnswer => ({
  outcome:
    wire.outcome === 'ACCEPTED' ? { orderNumber: wire.orderNumber, outcome: 'ACCEPTED' } : { outcome: wire.outcome },
  ref: refOf(wire),
});

interface Sent {
  readonly body?: unknown;
  readonly ifRevision?: string;
  readonly operationKey?: string;
  readonly query?: Readonly<Record<string, string>>;
}

/** The port as a layer over the page's HTTP client and the environment it shares with the Cart port. */
export const checkoutBffPortLayer = Layer.effect(
  CheckoutPort,
  Effect.gen(function* makePort() {
    const client = yield* HttpClient.HttpClient;
    const environment = yield* CartPortEnvironment;

    const answered = (response: HttpClientResponse.HttpClientResponse, write: boolean) =>
      response.status >= 200 && response.status < 300
        ? Effect.succeed(response)
        : response.json.pipe(
            Effect.map(decodeProblem),
            Effect.orElseSucceed(() => Option.none<typeof ProblemWireSchema.Type>()),
            Effect.flatMap((problem) =>
              Option.match(problem, {
                onNone: () => Effect.fail(failureOfProblem(response.status, '', write)),
                onSome: ({ code }) =>
                  (code === 'ORIGIN_NOT_ALLOWED' ? Ref.set(environment.token, Option.none()) : Effect.void).pipe(
                    Effect.andThen(Effect.fail(failureOfProblem(response.status, code, write))),
                  ),
              }),
            ),
          );

    const execute = (request: HttpClientRequest.HttpClientRequest, write: boolean) =>
      client.execute(request).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(lostOn(write)),
        Effect.flatMap((response) => answered(response, write)),
      );

    const tokenForChange = Effect.gen(function* tokenOfPage() {
      const kept = yield* Ref.get(environment.token);
      if (Option.isSome(kept)) {
        return kept.value;
      }
      const response = yield* execute(HttpClientRequest.get(`${environment.origin}${cartBffPath.token}`), false);
      const { token } = yield* decoded(TokenWireSchema, false)(response);
      yield* Ref.set(environment.token, Option.some(token));
      return token;
    });

    const sendOnce = Effect.fn('CheckoutBffPort.sendOnce')(function* sendRequest(
      method: 'GET' | 'POST' | 'PUT',
      path: string,
      options: Sent,
    ) {
      const changes = method !== 'GET';
      const subject = yield* Ref.get(environment.subject);
      const query = new URLSearchParams(options.query);
      if (Option.isSome(subject)) {
        query.set('subject', subject.value);
      }
      const suffix = query.size === 0 ? '' : `?${query.toString()}`;
      const token = changes ? yield* tokenForChange : undefined;
      const prepared = HttpClientRequest.make(method)(`${environment.origin}${path}${suffix}`).pipe(
        HttpClientRequest.setHeader('accept', 'application/json, application/problem+json'),
        (request) => (token === undefined ? request : HttpClientRequest.setHeader(request, 'x-csrf-token', token)),
        (request) =>
          options.operationKey === undefined
            ? request
            : HttpClientRequest.setHeader(request, 'idempotency-key', options.operationKey),
        (request) =>
          options.ifRevision === undefined
            ? request
            : HttpClientRequest.setHeader(request, 'if-match', `"${options.ifRevision}"`),
      );
      const request =
        options.body === undefined
          ? prepared
          : yield* HttpClientRequest.bodyJson(prepared, options.body).pipe(Effect.mapError(lostOn(changes)));
      return yield* execute(request, changes);
    });

    /**
     * One request, answered. A change refused for its anti-forgery token (another tab replaced the cookie) was refused
     * before anything was read or written, so it is repeated once with the current token and the same key.
     */
    const send = Effect.fn('CheckoutBffPort.send')(function* sendWithRepeat(
      method: 'GET' | 'POST' | 'PUT',
      path: string,
      options: Sent = {},
    ) {
      const first = yield* Effect.result(sendOnce(method, path, options));
      if (Result.isSuccess(first)) {
        return first.success;
      }
      const token = yield* Ref.get(environment.token);
      return method !== 'GET' && Option.isNone(token) ? yield* sendOnce(method, path, options) : yield* first.failure;
    });

    const port: (typeof CheckoutPort)['Service'] = {
      changeChoices: ({ choices, ifRevision, operationKey }: ChoicesChange) =>
        send('PUT', checkoutBffPath.choices, { body: choices, ifRevision, operationKey }).pipe(
          Effect.flatMap(decoded(ReviewWireSchema, true)),
        ),
      consentPrice: ({ ifRevision, operationKey, reviewId }: ReviewDecision) =>
        send('POST', checkoutBffPath.priceConsent, { body: { reviewId }, ifRevision, operationKey }).pipe(
          Effect.flatMap(decoded(ReviewWireSchema, true)),
        ),
      open: Effect.fn('CheckoutBffPort.open')(function* open() {
        const read = yield* decoded(ReadWireSchema, false)(yield* send('GET', checkoutBffPath.current));
        return Match.value(read).pipe(
          Match.discriminatorsExhaustive('state')({
            CART_EXPIRED: (): CheckoutOpenAnswer => ({ kind: 'EXPIRED' }),
            NO_OPEN_CART: (): CheckoutOpenAnswer => ({ kind: 'NO_CART' }),
            REVIEW: (review): CheckoutOpenAnswer => ({ kind: 'REVIEW', review }),
          }),
        );
      }),
      outcome: (ref: SubmissionRef) =>
        send('GET', checkoutBffPath.submission(ref.cartId, ref.submissionId), {
          query: { revision: ref.revision },
        }).pipe(Effect.flatMap(decoded(SubmissionWireSchema, false)), Effect.map(submissionOf)),
      submit: ({ cartId, ifRevision, operationKey, reviewId }: ReviewDecision) =>
        send('POST', checkoutBffPath.submissions, { body: { cartId, reviewId }, ifRevision, operationKey }).pipe(
          Effect.flatMap(decoded(SubmitWireSchema, true)),
          Effect.map((answer): SubmitAnswer =>
            'state' in answer
              ? { kind: 'REVIEW', review: answer }
              : { kind: 'SUBMISSION', submission: submissionOf(answer) },
          ),
        ),
    };
    return port;
  }),
);
