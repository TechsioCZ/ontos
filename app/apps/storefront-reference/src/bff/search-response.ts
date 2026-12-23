import { searchSubjects } from './search-subjects.ts';
import {
  answer,
  applySafeHeaders,
  CUSTOMER_SESSION_COOKIE,
  readCookie,
  sessionOfCookie,
} from '@app/storefront-foundation/bff';
import { D24Reader } from '@app/storefront-foundation/d24';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { Effect, Match, Option, Predicate, Schema } from 'effect';
import { SEARCH_MEDIA_TYPE, SEARCH_PATH, SearchAnswerSchema, SearchQuestionSchema } from '../search/search-wire.ts';
import type { SearchAnswer, SearchIdentity, SearchRefusal } from '../search/search-wire.ts';
import { audienceOf } from './search-audience.ts';
import {
  answerOfResult,
  forbiddenListQuestion,
  refusalOfFailure,
  searchPayloadOf,
  seatOf,
} from './search-questions.ts';
import { StorefrontSecurity } from './storefront-security.ts';

export const SEARCH_CALL_BUDGET = 3;
const MAX_BYTES = 65_536;
export const asksForSearch = (request: Request): boolean =>
  request.method === 'POST' &&
  new URL(request.url).pathname === SEARCH_PATH &&
  request.headers.get('accept')?.includes(SEARCH_MEDIA_TYPE) === true &&
  request.headers.get('content-type')?.startsWith('application/json') === true;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SearchQuestionSchema));
const encode = Schema.encodeEffect(Schema.fromJsonString(SearchAnswerSchema));

const resolveSearch = Effect.fn('StorefrontBff.resolveSearch')(function* resolve(
  identity: SearchIdentity,
  cookie: string | null,
) {
  const { profile } = yield* StorefrontDeployment;
  const { audience, question } = identity;
  const refused = (reason: SearchRefusal): SearchAnswer => ({ identity, outcome: 'REFUSED', reason });
  if (!profile.languages.some(({ language }) => language === question.language)) {
    return refused('REQUEST_INVALID');
  }
  const reader = yield* D24Reader;
  const context = { application: profile.application, channel: profile.d24.channel };
  const session = sessionOfCookie(cookie);
  if (Option.isNone(session) && readCookie(cookie, CUSTOMER_SESSION_COOKIE).outcome !== 'ABSENT') {
    return refused('SIGN_IN_REQUIRED');
  }
  let retailProfileId: string | undefined;
  if (Option.isSome(session)) {
    const subjects = yield* searchSubjects(profile, session.value);
    if (Predicate.isString(subjects)) {
      return refused(subjects);
    }
    if (
      context.channel === 'B2B' &&
      Option.isSome(audience.company) &&
      !subjects.companies.includes(audience.company.value)
    ) {
      return refused('ACCESS_DENIED');
    }
    if ('retailProfileId' in subjects) {
      ({ retailProfileId } = subjects);
    }
  }
  const seat = seatOf(profile.d24.channel, audience, session, profile.d24.marketId, retailProfileId);
  if (seat.outcome === 'REFUSED') {
    return refused(seat.reason);
  }
  if (question.kind === 'list' && forbiddenListQuestion(seat, question)) {
    return refused('REQUEST_INVALID');
  }
  const common = seat.outcome === 'GUEST' ? { context } : { context, customerSession: seat.session };
  return yield* Match.value(question).pipe(
    Match.discriminatorsExhaustive('kind')({
      full: (asked) =>
        reader
          .read({
            ...common,
            call: (client) => client.search.full({ payload: searchPayloadOf<'full'>(asked, seat) }),
            operation: 'search.full',
          })
          .pipe(Effect.map((result) => answerOfResult<'full'>({ ...identity, question: asked }, result))),
      list: (asked) =>
        reader
          .read({
            ...common,
            call: (client) => client.search.list({ payload: searchPayloadOf<'list'>(asked, seat) }),
            operation: 'search.list',
          })
          .pipe(Effect.map((result) => answerOfResult<'list'>({ ...identity, question: asked }, result))),
      suggestions: (asked) =>
        reader
          .read({
            ...common,
            call: (client) => client.search.suggestions({ payload: searchPayloadOf<'suggestions'>(asked, seat) }),
            operation: 'search.suggestions',
          })
          .pipe(Effect.map((result) => answerOfResult<'suggestions'>({ ...identity, question: asked }, result))),
    }),
    Effect.catch((error) => {
      const reason = refusalOfFailure(`search.${question.kind}` as const, error);
      // The operator sees why, a misconfigured shop included; the browser gets the reason alone.
      return Effect.logWarning('A search was not answered', {
        correlationId: error.correlationId,
        failure: error._tag,
        ownerCode: error.ownerCode,
        reason,
        status: error.status,
      }).pipe(Effect.as(refused(reason)));
    }),
  );
});

export const readBody = Effect.fn('StorefrontBff.readSearchBody')(function* read(request: Request) {
  const { body } = request;
  if (body === null) {
    return new Uint8Array(0);
  }
  const reader = yield* Effect.acquireRelease(
    Effect.try(() => body.getReader()),
    (stream) =>
      Effect.sync(() => {
        void stream.cancel().catch(() => null);
        stream.releaseLock();
      }),
  );
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0;
  const tick = Effect.gen(function* next() {
    const chunk = yield* Effect.tryPromise(reader.read.bind(reader)).pipe(Effect.timeout('5 seconds'));
    if (chunk.done) {
      return bytes.subarray(0, size);
    }
    if (size + chunk.value.byteLength > MAX_BYTES) {
      return null;
    }
    bytes.set(chunk.value, size);
    size += chunk.value.byteLength;
    return false as const;
  });
  return yield* tick.pipe(Effect.repeat({ while: (result) => result === false }));
});

export const answerSearch = Effect.fn('StorefrontBff.answerSearch')(function* respond(request: Request) {
  const security = yield* StorefrontSecurity;
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') {
    return answer('POST', 403, {}, security);
  }
  if (Number(request.headers.get('content-length')) > MAX_BYTES) {
    return answer('POST', 413, {}, security);
  }
  const bytes = yield* readBody(request).pipe(Effect.scoped, Effect.timeout('5 seconds'), Effect.option);
  if (Option.isNone(bytes)) {
    return answer('POST', 400, {}, security);
  }
  if (bytes.value === null) {
    return answer('POST', 413, {}, security);
  }
  const payload = bytes.value;
  const text = yield* Effect.try(() => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload)).pipe(
    Effect.option,
  );
  const question = text.pipe(Option.flatMap(decode));
  if (Option.isNone(question)) {
    return answer('POST', 400, {}, security);
  }
  const result = yield* resolveSearch(
    { audience: audienceOf(request.headers), question: question.value },
    request.headers.get('cookie'),
  );
  const headers = applySafeHeaders(
    new Headers({
      'cache-control': 'no-store',
      'content-type': `${SEARCH_MEDIA_TYPE}; charset=utf-8`,
      vary: 'Accept, Cookie',
    }),
    security,
  );
  return new Response(yield* encode(result).pipe(Effect.orDie), { headers });
});
