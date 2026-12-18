import { Clock, Console, Effect, Exit, Match, Option, Redacted, Ref, Result, Schema, Scope } from 'effect';
import type { Duration } from 'effect';
import { Headers, HttpClient, HttpClientRequest } from 'effect/http';
import type { Cookies, HttpClientError, HttpClientResponse } from 'effect/http';

import {
  AuthenticatedSessionSchema,
  OntosSearchRequestSchema,
  ShellCompositionSchema,
  SignInResponseSchema,
  SignOutResponseSchema,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchSuggestionsRequestSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { GatewayContextResponseSchema } from '../../../packages/shared-contracts/src/gateway-context.ts';
import { SearchConfigurationCurrentRequestSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-current.ts';
import { SearchConfigurationRevisionsRequestSchema } from '../../../verticals/commerce-search/shared/apis/search-configuration-revisions.ts';
import {
  commerceStorefrontApiApiContract as edge,
  commerceStorefrontApiReadinessSchema,
} from '../../../verticals/commerce-storefront-api/shared/api.ts';
import type { OperatorOperation, StaffAccount, StaffRef } from './manifest.mts';
import type { AttemptOutcome, AttemptRecord, CapacityStop, MeasuredAttempt } from './measure.mts';
import { judgeAnswer } from './oracles.mts';
import { CAPACITY_FAILURE_STOP, CAPACITY_IN_FLIGHT } from './schedule.mts';
import type { ScheduledAttempt, ScheduleSegment } from './schedule.mts';

/*
 * The real entries the capacity job measures, to the last byte: the Commerce Storefront API edge (D24 identity: the
 * Storefront Registry managed key exchanged at the Shell token endpoint for a client access token) and the Shell's
 * staff entry (a signed-in session, OntOS Search in process). Setup work (sign-in, company selection, the composition
 * revision, token issuance) happens before or beside the schedule and is never timed. A Commerce Search operator read
 * includes its gateway mint, because a staff operator pays that mint on every read.
 */

export class CapacityTargetError extends Schema.TaggedError<CapacityTargetError>()('CapacityTargetError', {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** A storefront question as it travels: the encoded body of one of the three D24 Search routes. */
type StorefrontQuestionBody =
  | typeof StorefrontProductSearchRequestSchema.Encoded
  | typeof StorefrontSearchRequestSchema.Encoded
  | typeof StorefrontSearchSuggestionsRequestSchema.Encoded;
/** A Commerce Search operator read body: one of its read requests, or the empty projection-status request. */
type OperatorReadBody =
  | typeof SearchConfigurationCurrentRequestSchema.Encoded
  | typeof SearchConfigurationRevisionsRequestSchema.Encoded
  | Readonly<Record<string, never>>;

const shellApi = '/shell-super-app-api';
const storefrontApi = '/commerce-storefront-api-api';
/** The three D24 Search routes (M-4 REVISED): the question is the strict JSON body of a POST, never a URL. */
const storefrontRoutes = {
  'storefront.full': '/storefront/v1/searches',
  'storefront.listing': '/storefront/v1/product-searches',
  'storefront.suggestions': '/storefront/v1/search-suggestions',
} as const;
const COMMERCE_SEARCH_AUDIENCE = 'commerce-search';

/** Headers a shared cache sets when it answered instead of the origin. */
const cacheHitHeaders = ['age', 'cf-cache-status', 'x-cache', 'x-cache-status'] as const;
const cacheMiss = /^(?:0|miss|bypass|dynamic|expired)$/iu;

export interface CapacityTarget {
  readonly origin: URL;
  readonly timeout: Duration.Duration;
}

/** One signed-in staff caller: its own cookie jar and the composition revision its session currently has. */
export interface StaffSession {
  readonly account: StaffAccount;
  readonly client: HttpClient.HttpClient;
  readonly compositionRevision: string;
}

export interface CapacityClients {
  readonly http: HttpClient.HttpClient;
  readonly staff: ReadonlyMap<string, StaffSession>;
  /** The current storefront access token; renewed beside the schedule, never inside a timed attempt. */
  readonly storefrontToken: Ref.Ref<Redacted.Redacted>;
}

const urlOf = (target: CapacityTarget, path: string) => new URL(path, target.origin).toString();

const setupFailure = (what: string) => (error: { readonly _tag: string }) =>
  new CapacityTargetError({ reason: `${what} failed (${error._tag})` });

/** Reads a setup answer: 200 and the schema, or a typed failure naming the step and the status only. */
const setupAnswer =
  <A, I>(what: string, schema: Schema.Codec<A, I>) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    response.status === 200
      ? response.text.pipe(
          Effect.mapError(setupFailure(what)),
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
          Effect.mapError(() => new CapacityTargetError({ reason: `${what} answered outside its schema` })),
        )
      : Effect.fail(new CapacityTargetError({ reason: `${what} answered ${String(response.status)}` }));

const requireOk = (what: string) => (response: HttpClientResponse.HttpClientResponse) =>
  response.status === 200
    ? Effect.void
    : Effect.fail(new CapacityTargetError({ reason: `${what} answered ${String(response.status)}` }));

/** Verify the selected session on each run, not only when the fixture was prepared. */
export const verifyStaffSession = (
  http: HttpClient.HttpClient,
  origin: URL,
  email: string,
  legalEntityId: string | undefined,
  tenantId: string,
) =>
  Effect.gen(function* verifySession() {
    const step = 'staff session';
    const { identity } = yield* http
      .execute(HttpClientRequest.get(new URL(`${shellApi}/auth/session`, origin).toString()))
      .pipe(Effect.mapError(setupFailure(step)), Effect.flatMap(setupAnswer(step, AuthenticatedSessionSchema)));
    if (
      identity.email !== email ||
      (legalEntityId !== undefined && String(identity.legalEntityId) !== legalEntityId) ||
      String(identity.tenantId) !== tenantId ||
      identity.impersonating
    ) {
      return yield* new CapacityTargetError({ reason: 'staff identity or company does not match fixture' });
    }
    return identity.principalId;
  });

const availableRevision = (account: StaffAccount, composition: typeof ShellCompositionSchema.Type) =>
  composition.state === 'available'
    ? Effect.succeed(composition.compositionRevision)
    : Effect.fail(new CapacityTargetError({ reason: `composition of ${account.key} is ${composition.state}` }));

export type RegisterSignOut = (signOut: Effect.Effect<unknown, unknown>) => Effect.Effect<void>;

const closeSession = (failed: Ref.Ref<number>, signOut: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* close() {
    const result = yield* Effect.exit(signOut.pipe(Effect.timeout('10 seconds')));
    if (Exit.isFailure(result)) {
      yield* Ref.update(failed, (count) => count + 1);
      yield* Console.error('Search capacity: staff sign-out was not confirmed');
    }
  });

/** Close even partially authenticated sessions before publishing a successful manifest or verdict. */
export const withStaffSessions = <A, E, R>(use: (register: RegisterSignOut) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* staffSessions() {
    const failed = yield* Ref.make(0);
    const value = yield* Effect.scopedWith((scope) =>
      use((signOut) => Scope.addFinalizer(scope, closeSession(failed, signOut))),
    );
    return { failedSignOuts: yield* Ref.get(failed), value };
  });

/**
 * Signs one staff account in with its own cookie jar, selects its company when the manifest names one, and reads the
 * composition revision the Shell currently serves to it. The password is used only as the sign-in body.
 */
export const signInStaff = Effect.fn('SearchCapacity.signInStaff')(function* signIn(
  registerSignOut: RegisterSignOut,
  target: CapacityTarget,
  account: StaffAccount,
  password: Redacted.Redacted,
  tenantId: string,
) {
  const jar = yield* Ref.make<readonly Cookies.Cookie[]>([]);
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeaders({ origin: target.origin.origin })),
    HttpClient.withCookiesRef(jar),
  );
  const signOutStep = 'staff sign-out';
  yield* registerSignOut(
    client
      .execute(
        HttpClientRequest.post(urlOf(target, `${shellApi}/auth/sign-out`)).pipe(HttpClientRequest.bodyJsonUnsafe({})),
      )
      .pipe(
        Effect.mapError(setupFailure(signOutStep)),
        Effect.flatMap(setupAnswer(signOutStep, SignOutResponseSchema)),
      ),
  );
  const signInStep = `sign-in of ${account.key}`;
  const { identity } = yield* client
    .execute(
      HttpClientRequest.post(urlOf(target, `${shellApi}/auth/sign-in`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ email: account.email, password: Redacted.value(password) }),
      ),
    )
    .pipe(Effect.mapError(setupFailure(signInStep)), Effect.flatMap(setupAnswer(signInStep, SignInResponseSchema)));
  if (identity.email !== account.email || identity.tenantId !== tenantId || identity.impersonating) {
    return yield* new CapacityTargetError({ reason: 'staff sign-in does not match fixture' });
  }
  if (account.legalEntityId !== undefined) {
    const switchStep = `company selection of ${account.key}`;
    yield* client
      .execute(
        HttpClientRequest.post(urlOf(target, `${shellApi}/auth/legal-entity/switch`)).pipe(
          HttpClientRequest.bodyJsonUnsafe({ legalEntityId: account.legalEntityId }),
        ),
      )
      .pipe(Effect.mapError(setupFailure(switchStep)), Effect.flatMap(requireOk(switchStep)));
  }
  const principalId = yield* verifyStaffSession(client, target.origin, account.email, account.legalEntityId, tenantId);
  if (principalId !== identity.principalId) {
    return yield* new CapacityTargetError({ reason: 'staff principal changed after sign-in' });
  }
  const compositionStep = `composition of ${account.key}`;
  const composition = yield* client
    .execute(HttpClientRequest.get(urlOf(target, `${shellApi}/shell/composition`)))
    .pipe(
      Effect.mapError(setupFailure(compositionStep)),
      Effect.flatMap(setupAnswer(compositionStep, ShellCompositionSchema)),
    );
  const compositionRevision = yield* availableRevision(account, composition);
  return { account, client, compositionRevision } satisfies StaffSession;
});

const TokenSchema = Schema.Struct({ access_token: Schema.String.check(Schema.isMinLength(1)) });

export interface StorefrontClientCredentials {
  readonly clientId: string;
  readonly legalEntityId: string | null;
  readonly secret: Redacted.Redacted;
}

/**
 * One storefront client access token from the Shell token endpoint (OAuth 2.0 Client Credentials): the managed API key
 * of the client Principal authenticates with HTTP Basic, each part form-encoded (RFC 6749 2.3.1).
 */
export const issueStorefrontToken = Effect.fn('SearchCapacity.issueStorefrontToken')(function* issueToken(
  target: CapacityTarget,
  credentials: StorefrontClientCredentials,
) {
  const client = yield* HttpClient.HttpClient;
  const parameters =
    credentials.legalEntityId === null
      ? { grant_type: 'client_credentials' }
      : { grant_type: 'client_credentials', legal_entity_id: credentials.legalEntityId };
  const step = 'storefront token issuance';
  const issued = yield* client
    .execute(
      HttpClientRequest.post(urlOf(target, `${shellApi}/auth/oauth2/token`)).pipe(
        HttpClientRequest.basicAuth(
          encodeURIComponent(credentials.clientId),
          Redacted.make(encodeURIComponent(Redacted.value(credentials.secret))),
        ),
        HttpClientRequest.bodyUrlParams(parameters),
      ),
    )
    .pipe(Effect.mapError(setupFailure(step)), Effect.flatMap(setupAnswer(step, TokenSchema)));
  return Redacted.make(issued.access_token);
});

/** Elapsed milliseconds of an effect on the monotonic clock, with its result. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* measureElapsed() {
    const started = yield* Clock.monotonicTimeNanos;
    const result = yield* Effect.result(effect);
    const ended = yield* Clock.monotonicTimeNanos;
    return { elapsedMs: Number(ended - started) / 1_000_000, result };
  });

/** One raw HTTP exchange of an attempt: what the timed part of an attempt hands to the oracle. */
interface Exchange {
  readonly body: string;
  readonly cacheHeader: string | null;
  readonly status: number;
}

const cacheHeaderOf = (headers: Headers.Headers) =>
  cacheHitHeaders.find((name) =>
    Option.match(Headers.get(headers, name), { onNone: () => false, onSome: (value) => !cacheMiss.test(value) }),
  ) ?? null;

const exchange = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Exchange, HttpClientError.HttpClientError> =>
  client
    .execute(request.pipe(HttpClientRequest.setHeader('cache-control', 'no-store')))
    .pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((body) => ({ body, cacheHeader: cacheHeaderOf(response.headers), status: response.status })),
        ),
      ),
    );

const decodeReadiness = Schema.decodeUnknownResult(Schema.fromJsonString(commerceStorefrontApiReadinessSchema));

export interface EdgePin {
  readonly buildMarker: string;
  readonly sourceRevision: string;
}

// A reusable edge confirms its own build, not the revision of the rest of the installed app.
export const observeEdge = Effect.fn('SearchCapacity.observeEdge')(function* observeEdge(
  target: CapacityTarget,
  expected: EdgePin,
) {
  const client = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(urlOf(target, edge.readinessPath));
  const { elapsedMs, result } = yield* timed(exchange(client, request).pipe(Effect.timeout(target.timeout)));
  if (Result.isFailure(result) || result.success.status !== 200 || result.success.cacheHeader !== null) {
    return yield* new CapacityTargetError({ reason: 'storefront readiness was unavailable or cached' });
  }
  const decoded = decodeReadiness(result.success.body);
  if (Result.isFailure(decoded)) {
    return yield* new CapacityTargetError({ reason: 'storefront did not confirm readiness' });
  }
  const { appId, build, buildMarker, packageName, sourceRevision, surface, unitId } = decoded.success.marker;
  if (
    appId !== edge.ownerId ||
    unitId !== `app/${edge.ownerId}` ||
    packageName !== `@app/${edge.ownerId}` ||
    surface !== 'api' ||
    !/^[a-f0-9]{40}$/u.test(sourceRevision) ||
    !/^[a-f0-9]{64}$/u.test(buildMarker) ||
    sourceRevision !== expected.sourceRevision ||
    build !== buildMarker ||
    buildMarker !== expected.buildMarker
  ) {
    return yield* new CapacityTargetError({
      reason: 'storefront edge identity, revision or build does not match the pin',
    });
  }
  return { elapsedMs, marker: { buildMarker, path: edge.readinessPath, sourceRevision } };
});

const MarkerSchema = Schema.Struct({
  marker: Schema.Struct({ buildMarker: Schema.String, sourceRevision: Schema.String }),
});

/**
 * Demo route probe (`run.mts --probe-in-flight`): the source revision and build the storefront edge reports on its
 * readiness endpoint, read before any probe batch. A load run pins the edge with `observeEdge` instead.
 */
export const readDeployedMarker = Effect.fn('SearchCapacity.readDeployedMarker')(function* readMarker(
  target: CapacityTarget,
) {
  const client = yield* HttpClient.HttpClient;
  const step = edge.readinessPath;
  const answer = yield* client
    .execute(HttpClientRequest.get(urlOf(target, step)))
    .pipe(Effect.mapError(setupFailure(step)), Effect.flatMap(setupAnswer(step, MarkerSchema)));
  return { buildMarker: answer.marker.buildMarker, path: step, sourceRevision: answer.marker.sourceRevision };
});

/** Network floor: use only fresh observations of the pinned edge. Never subtract it from a timed attempt. */
export const measureNetworkFloor = Effect.fn('SearchCapacity.networkFloor')(function* networkFloor(
  target: CapacityTarget,
  pin: EdgePin,
) {
  const samples = yield* Effect.forEach(Array.from({ length: 20 }), () => observeEdge(target, pin));
  const sorted = samples.map(({ elapsedMs }) => elapsedMs).toSorted((left, right) => left - right);
  return {
    medianMs: sorted[Math.floor(sorted.length / 2)] ?? null,
    minMs: sorted[0] ?? null,
    samples: sorted.length,
  };
});

const decodeProblemCode = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({ code: Schema.String })));

const refusal = ({ body, status }: Exchange): AttemptOutcome => {
  const result = decodeProblemCode(body);
  return Result.isSuccess(result) && Object.hasOwn(storefrontProblemCatalogue, result.success.code)
    ? { code: result.success.code, kind: 'refused', status }
    : { kind: 'refused', status };
};

/** The outcome of a completed exchange: a cache hit, a refusal with its status and code, or the oracle's verdict. */
const outcomeOf = (attempt: ScheduledAttempt, completed: Exchange): AttemptOutcome => {
  if (completed.cacheHeader !== null) {
    return { header: completed.cacheHeader, kind: 'cached' };
  }
  if (completed.status < 200 || completed.status > 299) {
    return refusal(completed);
  }
  if (completed.status !== 200) {
    return { kind: 'wrong-answer', reason: `expected HTTP 200, got ${String(completed.status)}` };
  }
  return judgeAnswer(attempt.question, completed.body);
};

const storefrontRequest = (
  target: CapacityTarget,
  route: keyof typeof storefrontRoutes,
  body: StorefrontQuestionBody,
  token: Redacted.Redacted,
) =>
  HttpClientRequest.post(urlOf(target, `${storefrontApi}${storefrontRoutes[route]}`)).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.setHeader('ontos-channel', 'B2C'),
    HttpClientRequest.bodyJsonUnsafe(body),
  );

const correlationOf = (attempt: ScheduledAttempt) =>
  `search-capacity-${String(attempt.window)}-${String(attempt.sequence)}`;

const gatewayMintBody = (session: StaffSession) =>
  session.account.legalEntityId === undefined
    ? { audience: COMMERCE_SEARCH_AUDIENCE, compositionRevision: session.compositionRevision }
    : {
        audience: COMMERCE_SEARCH_AUDIENCE,
        compositionRevision: session.compositionRevision,
        legalEntityId: session.account.legalEntityId,
      };

/** A gateway mint that answered 200 with an unusable body: counted as a refusal of the operation. */
const unusableMint: Exchange = { body: '', cacheHeader: null, status: 502 };

interface GovernedRead {
  readonly body: OperatorReadBody;
  readonly path: string;
}

const readWithContext = (
  session: StaffSession,
  target: CapacityTarget,
  attempt: ScheduledAttempt,
  read: GovernedRead,
  context: typeof GatewayContextResponseSchema.Type,
) =>
  exchange(
    session.client,
    HttpClientRequest.post(urlOf(target, `${context.apiBaseUrl}${read.path}`)).pipe(
      HttpClientRequest.bearerToken(context.token),
      HttpClientRequest.setHeaders({
        'x-correlation-id': correlationOf(attempt),
        'x-ontos-composition-revision': context.compositionRevision,
      }),
      HttpClientRequest.bodyJsonUnsafe(read.body),
    ),
  );

const decodeGatewayContext = Schema.decodeUnknownResult(Schema.fromJsonString(GatewayContextResponseSchema));

/** The governed read of a Commerce Search operator endpoint with a freshly minted single-use assertion. */
const governedRead = (session: StaffSession, target: CapacityTarget, attempt: ScheduledAttempt, read: GovernedRead) =>
  exchange(
    session.client,
    HttpClientRequest.post(urlOf(target, `${shellApi}/auth/gateway-context`)).pipe(
      HttpClientRequest.bodyJsonUnsafe(gatewayMintBody(session)),
    ),
  ).pipe(
    Effect.flatMap((minted) => {
      if (minted.status !== 200 || minted.cacheHeader !== null) {
        return Effect.succeed(minted);
      }
      const context = decodeGatewayContext(minted.body);
      return Result.isSuccess(context)
        ? readWithContext(session, target, attempt, read, context.success)
        : Effect.succeed(unusableMint);
    }),
  );

const encoded = <A, I>(schema: Schema.Codec<A, I>, value: A) =>
  Schema.encodeEffect(schema)(value).pipe(
    Effect.mapError(() => new CapacityTargetError({ reason: 'a manifest request does not encode' })),
  );

const openHit = (session: StaffSession, target: CapacityTarget, ref: StaffRef) =>
  exchange(
    session.client,
    HttpClientRequest.post(urlOf(target, `${shellApi}/shell/resource`)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ ...ref, compositionRevision: session.compositionRevision }),
    ),
  );

/** The send of one operator operation, as the staff operator performs it. */
const operatorSend = (
  session: StaffSession,
  target: CapacityTarget,
  attempt: ScheduledAttempt,
  operation: OperatorOperation,
) =>
  Match.value(operation).pipe(
    Match.discriminatorsExhaustive('kind')({
      'configuration-current': ({ request }) =>
        encoded(SearchConfigurationCurrentRequestSchema, request).pipe(
          Effect.map((body) =>
            governedRead(session, target, attempt, { body, path: '/reads/search-configuration-current' }),
          ),
        ),
      'configuration-revisions': ({ request }) =>
        encoded(SearchConfigurationRevisionsRequestSchema, request).pipe(
          Effect.map((body) =>
            governedRead(session, target, attempt, { body, path: '/reads/search-configuration-revisions' }),
          ),
        ),
      'open-hit': ({ ref }) => Effect.succeed(openHit(session, target, ref)),
      'projection-status': () =>
        Effect.succeed(governedRead(session, target, attempt, { body: {}, path: '/reads/search-projection-status' })),
    }),
  );

const sessionOf = (clients: CapacityClients, key: string): Effect.Effect<StaffSession, CapacityTargetError> => {
  const session = clients.staff.get(key);
  return session === undefined
    ? Effect.fail(new CapacityTargetError({ reason: `account ${key} has no session` }))
    : Effect.succeed(session);
};

const staffSearchExchange = (
  session: StaffSession,
  target: CapacityTarget,
  body: typeof OntosSearchRequestSchema.Encoded,
) =>
  exchange(
    session.client,
    HttpClientRequest.post(urlOf(target, `${shellApi}/shell/search`)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ ...body, compositionRevision: session.compositionRevision }),
    ),
  );

const staffSearch = (
  clients: CapacityClients,
  target: CapacityTarget,
  account: string,
  request: typeof OntosSearchRequestSchema.Type,
) =>
  Effect.all([sessionOf(clients, account), encoded(OntosSearchRequestSchema, request)]).pipe(
    Effect.map(([session, body]) => staffSearchExchange(session, target, body)),
  );

/** One typeahead question of the Shell search bar: the query typed so far, under the session's composition. */
const staffSuggestions = (clients: CapacityClients, target: CapacityTarget, account: string, query: string) =>
  sessionOf(clients, account).pipe(
    Effect.map((session) =>
      exchange(
        session.client,
        HttpClientRequest.post(urlOf(target, `${shellApi}/shell/search-suggestions`)).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            compositionRevision: session.compositionRevision,
            purpose: 'suggestions',
            query,
          }),
        ),
      ),
    ),
  );

const storefrontSend = (
  clients: CapacityClients,
  target: CapacityTarget,
  route: keyof typeof storefrontRoutes,
  body: Effect.Effect<StorefrontQuestionBody, CapacityTargetError>,
) =>
  Effect.all([Ref.get(clients.storefrontToken), body]).pipe(
    Effect.map(([token, encodedBody]) => exchange(clients.http, storefrontRequest(target, route, encodedBody, token))),
  );

type Send = Effect.Effect<Exchange, HttpClientError.HttpClientError>;

/** The timed send of one attempt; everything it needs (session, token, encoded body) is resolved before the clock. */
const prepareSend = (
  target: CapacityTarget,
  clients: CapacityClients,
  attempt: ScheduledAttempt,
): Effect.Effect<Send, CapacityTargetError> =>
  Match.value(attempt.question).pipe(
    Match.discriminatorsExhaustive('class')({
      operator: ({ account, operation }) =>
        sessionOf(clients, account).pipe(
          Effect.flatMap((session) => operatorSend(session, target, attempt, operation)),
        ),
      'staff.full': ({ account, request }) => staffSearch(clients, target, account, request),
      'staff.suggestions': ({ account, request }) => staffSuggestions(clients, target, account, request.query),
      'storefront.full': ({ request }) =>
        storefrontSend(clients, target, 'storefront.full', encoded(StorefrontSearchRequestSchema, request)),
      'storefront.listing': ({ request }) =>
        storefrontSend(clients, target, 'storefront.listing', encoded(StorefrontProductSearchRequestSchema, request)),
      'storefront.suggestions': ({ request }) =>
        storefrontSend(
          clients,
          target,
          'storefront.suggestions',
          encoded(StorefrontSearchSuggestionsRequestSchema, request),
        ),
    }),
  );

/** Error texts of a connection the server or a proxy closed mid-exchange: counted as resets, apart from other faults. */
const RESET = /ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed|socket hang up|connection reset/iu;

/** One link of an error's cause chain: what tells a reset apart, and where the chain goes on. */
const CauseLinkSchema = Schema.Struct({
  cause: Schema.optionalKey(Schema.Unknown),
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.Unknown),
});
const decodeCauseLink = Schema.decodeUnknownOption(CauseLinkSchema);

/** The messages and codes along a failure's cause chain (at most six links deep). */
const causeText = (error: HttpClientError.HttpClientError): string => {
  const parts: string[] = [];
  let links = [decodeCauseLink(error)];
  for (let depth = 0; depth < 6; depth += 1) {
    const present = links.flatMap((link) => Option.toArray(link));
    parts.push(...present.flatMap(({ code = '', message = '' }) => [message, code]));
    links = present.flatMap(({ cause, reason }) => [decodeCauseLink(cause), decodeCauseLink(reason)]);
  }
  return parts.join(' ');
};

export const transportOutcome = (error: HttpClientError.HttpClientError): AttemptOutcome =>
  RESET.test(causeText(error)) ? { kind: 'reset', reason: error._tag } : { kind: 'transport', reason: error._tag };

const finishedOutcome = (
  attempt: ScheduledAttempt,
  result: Result.Result<Option.Option<Exchange>, HttpClientError.HttpClientError>,
): AttemptOutcome => {
  if (Result.isFailure(result)) {
    return transportOutcome(result.failure);
  }
  return Option.isSome(result.success) ? outcomeOf(attempt, result.success.value) : { kind: 'timeout' };
};

/** The public route an attempt asks, as the report groups it. */
export const routeOf = (question: ScheduledAttempt['question']): string =>
  Match.value(question).pipe(
    Match.discriminatorsExhaustive('class')({
      operator: ({ operation }) =>
        operation.kind === 'open-hit'
          ? `${shellApi}/shell/resource`
          : `commerce-search /reads/search-${operation.kind}`,
      'staff.full': () => `${shellApi}/shell/search`,
      'staff.suggestions': () => `${shellApi}/shell/search-suggestions`,
      'storefront.full': () => `${storefrontApi}${storefrontRoutes['storefront.full']}`,
      'storefront.listing': () => `${storefrontApi}${storefrontRoutes['storefront.listing']}`,
      'storefront.suggestions': () => `${storefrontApi}${storefrontRoutes['storefront.suggestions']}`,
    }),
  );

/**
 * Runs one scheduled attempt exactly once. The clock covers sending the request and reading the last byte of the
 * answer; decoding and the oracle run after it stops. A timeout ends the attempt as a failure at the timeout.
 */
const measureSend = (target: CapacityTarget, attempt: ScheduledAttempt, send: Send) =>
  Effect.gen(function* attemptOnce() {
    const { elapsedMs, result } = yield* timed(send.pipe(Effect.timeoutOption(target.timeout)));
    return {
      capacityClass: attempt.question.class,
      cohort: attempt.cohort,
      elapsedMs,
      outcome: finishedOutcome(attempt, result),
      phase: attempt.phase,
      questionId: attempt.question.id,
      route: routeOf(attempt.question),
      sequence: attempt.sequence,
      window: attempt.window,
    } satisfies AttemptRecord;
  });

export const runAttempt = (target: CapacityTarget, clients: CapacityClients, attempt: ScheduledAttempt) =>
  prepareSend(target, clients, attempt).pipe(Effect.flatMap((send) => measureSend(target, attempt, send)));

/** Bracket only the timed HTTP attempt (including a governed read's mint), never setup or the oracle. */
const observeAttempt = (
  target: CapacityTarget,
  attempt: ScheduledAttempt,
  send: Send,
  segment: { active: number; started: number },
) =>
  Effect.gen(function* observe() {
    let inFlightAtStart = 0;
    let startOrdinal = -1;
    let startsAtFinish = 0;
    const observed = Effect.suspend(() => {
      segment.active += 1;
      inFlightAtStart = segment.active;
      startOrdinal = segment.started;
      segment.started += 1;
      return send.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            startsAtFinish = segment.started;
            segment.active -= 1;
          }),
        ),
      );
    });
    const record = yield* measureSend(target, attempt, observed);
    return { ...record, inFlightAtStart, startOrdinal, startsAtFinish };
  });

/** One safety latch for the whole run, including failures separated by successes or segment boundaries. */
export const capacityDispatcher = (target: CapacityTarget, clients: CapacityClients) => {
  let failures = 0;
  let stop: CapacityStop | null = null;
  return (segment: ScheduleSegment) =>
    Effect.gen(function* dispatchSegment() {
      const records: MeasuredAttempt[] = [];
      let next = 0;
      const inFlight = { active: 0, started: 0 };
      const dispatch = Effect.gen(function* dispatchNext() {
        const attempt = segment.attempts[next];
        next += 1;
        if (attempt === undefined || stop !== null) {
          return null;
        }
        const send = yield* prepareSend(target, clients, attempt);
        // The worker may have been preparing a body when another request tripped the latch.
        return stop === null ? yield* observeAttempt(target, attempt, send, inFlight) : null;
      });
      // Stop pulling, not the workers already in HTTP. Their original deadlines still bound the drain.
      const worker = Effect.whileLoop({
        body: () => dispatch,
        step: (record) => {
          if (record === null) {
            return;
          }
          records.push(record);
          if (record.outcome.kind === 'answered') {
            return;
          }
          failures += 1;
          if (failures === CAPACITY_FAILURE_STOP) {
            stop = {
              failureCount: failures,
              label: segment.label,
              outcome: record.outcome.kind,
              sequence: record.sequence,
              window: segment.window,
            };
          }
        },
        while: () => stop === null && next < segment.attempts.length,
      });
      yield* Effect.forEach(segment.attempts.slice(0, CAPACITY_IN_FLIGHT), () => worker, {
        concurrency: CAPACITY_IN_FLIGHT,
        discard: true,
      });
      return { records: records.toSorted((a, b) => a.sequence - b.sequence), stop };
    });
};
