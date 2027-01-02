import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { CUSTOMER_OPERATION_HEADER } from '@app/commerce-customer-context-contracts/portal-session';
import { ByteSize, Context, Data, Duration, Effect, Match, Option, Record, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from 'effect/http';

import { mapOwnerChangeFailure } from './owner-outcome-mapping.ts';

/*
 * Demo divergence (demo/sales-crm only): the owners the demo storefronts reach that main does not have (Merchandise,
 * Work Tasks) and the demo reads of Catalog and the Market Catalog. Each governed route sends exactly one owner request
 * it states itself, with a typed body, and decodes the owner's answer into its own public schema; nothing a caller
 * sends chooses the owner, the path or the method.
 */

/** How long one owner may take to answer; the route's own deadline bounds the whole request. */
const OWNER_TIMEOUT = Duration.seconds(25);
/** The most bytes of an owner answer the edge reads; the AKROS navigation tree is about 230 kB. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const ownerAnswerLimit = Context.make(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ANSWER_BYTES));

/**
 * The owner answered, but not with the route's answer: `refused` for any non-2xx (its status and, when it sent JSON,
 * its problem), `invalid` for a success outside the route's public schema.
 */
export class OwnerJsonFailure extends Data.TaggedError('OwnerJsonFailure')<{
  readonly kind: 'invalid' | 'refused';
  readonly problem: unknown;
  readonly status: number;
}> {}

/** The part of an owner's Problem Details the edge maps: its declared tag and what it states about the change. */
const OwnerProblemSchema = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  invocationId: Schema.optionalKey(Schema.String.pipe(Schema.brand('OwnerActionInvocationId'))),
  retryable: Schema.optionalKey(Schema.Boolean),
  retryAfterSeconds: Schema.optionalKey(Schema.Finite),
  status: Schema.optionalKey(Schema.Int),
});
const parseProblem = Schema.decodeUnknownOption(Schema.fromJsonString(OwnerProblemSchema));

export interface OwnerJsonRequest<Answer> {
  readonly answer: Schema.Codec<Answer, unknown>;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly method: 'GET' | 'POST';
  readonly owner: string;
  readonly path: string;
  /** For the portal realm only: the shopper's portal cookies and the origin the boundary admitted. */
  readonly shopper?: {
    /** The shopper's browser as the storefront stated it, for the realm's record of a staff member. */
    readonly client: Readonly<Record<string, string>>;
    readonly cookie: Redacted.Redacted;
    /** What is about to be read or changed for this customer, by its operation name. */
    readonly operation: string;
    readonly origin: string | undefined;
  };
}

/**
 * One owner request through the Shell with a fresh credential of this edge relaying the Storefront client. Fails with
 * `OwnerJsonFailure`, `refused` for any non-2xx answer and `invalid` for an answer outside the public schema; a
 * transport failure keeps its own error. The caller maps each to its public problem.
 */
export const ownerJson = Effect.fnUntraced(function* ownerJson<Answer>(
  channel: Pick<StorefrontChannelRequestContext, 'correlationId' | 'delegate'>,
  call: OwnerJsonRequest<Answer>,
) {
  const delegation = yield* channel.delegate(call.owner);
  const base = HttpClientRequest.make(call.method)(`${delegation.apiBaseUrl.href}${call.path}`);
  const request = (call.body === undefined ? Effect.succeed(base) : HttpClientRequest.bodyJson(base, call.body)).pipe(
    Effect.map(
      HttpClientRequest.setHeaders(
        Record.getSomes({
          authorization: delegation.authorization.pipe(Redacted.value, Option.some),
          cookie: Option.map(Option.fromNullishOr(call.shopper), ({ cookie }) => Redacted.value(cookie)),
          [CUSTOMER_OPERATION_HEADER]: Option.map(Option.fromNullishOr(call.shopper), ({ operation }) => operation),
          'idempotency-key': Option.fromNullishOr(call.idempotencyKey),
          origin: Option.flatMap(Option.fromNullishOr(call.shopper), ({ origin }) => Option.fromNullishOr(origin)),
          'x-correlation-id': Option.some(channel.correlationId),
          'x-ontos-composition-revision': Option.some(delegation.compositionRevision),
        }),
      ),
    ),
    Effect.map(HttpClientRequest.setHeaders(call.shopper?.client ?? {})),
  );
  const response = yield* request.pipe(
    Effect.flatMap((sent) => HttpClient.execute(sent).pipe(Effect.timeout(OWNER_TIMEOUT))),
    Effect.provideContext(ownerAnswerLimit),
  );
  const text = yield* response.text.pipe(Effect.provideContext(ownerAnswerLimit));
  if (response.status < 200 || response.status >= 300) {
    return yield* new OwnerJsonFailure({
      kind: 'refused',
      problem: Option.getOrUndefined(parseProblem(text)),
      status: response.status,
    });
  }
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(call.answer))(text).pipe(
    Effect.mapError((cause) => new OwnerJsonFailure({ kind: 'invalid', problem: cause, status: response.status })),
  );
});

/**
 * The public meaning of a failed owner change: only the owner's own typed problem proves what happened; a transport
 * failure or an answer outside the route's schema leaves the commit unconfirmed.
 */
export const ownerChangeCause = <Failure extends { readonly _tag: string }>(failure: Failure) =>
  mapOwnerChangeFailure(
    Match.value<{ readonly _tag: string }>(failure).pipe(
      Match.tag('OwnerJsonFailure', (owner: OwnerJsonFailure) => (owner.kind === 'refused' ? owner.problem : owner)),
      Match.orElse((other) => other),
    ),
  );

const timedOut = { code: 'OWNER_SERVICE_TIMEOUT' } as const;

/** A read the owner refused, by its status: a record it does not serve keeps the route's `hidden` meaning. */
const refusedReadCause = (
  status: number,
  hidden: StorefrontProblemCause,
  unavailable: StorefrontProblemCause,
): StorefrontProblemCause =>
  Match.value(status).pipe(
    Match.when(400, (): StorefrontProblemCause => ({ code: 'REQUEST_INVALID' })),
    Match.when(403, () => hidden),
    Match.when(404, () => hidden),
    Match.when(429, (): StorefrontProblemCause => ({ code: 'REQUEST_LIMIT_EXCEEDED' })),
    Match.orElse(() => unavailable),
  );

/**
 * The public meaning of a failed owner read: a timeout is the owner's, a refused record keeps the route's `hidden`
 * meaning, and anything else (a transport failure, an answer outside the route's schema) leaves it `unavailable`.
 */
export const ownerReadCause =
  (hidden: StorefrontProblemCause, unavailable: StorefrontProblemCause) =>
  <Failure extends { readonly _tag: string }>(failure: Failure): StorefrontProblemCause =>
    Match.value<{ readonly _tag: string }>(failure).pipe(
      Match.tag('TimeoutError', (): StorefrontProblemCause => timedOut),
      Match.tag('OwnerJsonFailure', (owner: OwnerJsonFailure) =>
        owner.kind === 'refused' ? refusedReadCause(owner.status, hidden, unavailable) : unavailable,
      ),
      Match.orElse(() => unavailable),
    );
