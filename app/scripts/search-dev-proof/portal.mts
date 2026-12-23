import {
  CommerceSessionReferenceSchema,
  ExternalUserSubjectSchema,
} from '../../verticals/commerce-customer-context/shared/portal-auth-contracts.ts';
import { CommercePortalAuthProviderSubjectIdSchema } from '../../verticals/commerce-customer-context/api/portal-auth/session/contracts.ts';
import { Context, Effect, Option, Redacted, Result, Schema } from 'effect';
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { PortalEndpoint, PortalPerson } from './customers.mts';
import { exchange } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { StorefrontRoute } from './storefront.mts';

/*
 * A signed-in customer on DEV, as a storefront backend holds one: the Commerce Portal's own email sign-in issues the
 * session cookie, the backend relays it to the storefront edge as `Ontos-Customer-Session` next to its Storefront
 * Client token, and the portal's sign-out revokes it. Nothing here retries, and no cookie, password or token is ever
 * printed: a check only ever reports statuses, problem codes and Product IDs.
 */

const noRedirect = (context: Context.Context<never>) =>
  Context.add(context, FetchHttpClient.RequestInit, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
const ROUTES = {
  full: '/storefront/v1/searches',
  listing: '/storefront/v1/product-searches',
  suggestions: '/storefront/v1/search-suggestions',
} as const satisfies Record<StorefrontRoute, string>;
const SESSION_COOKIE = /^(?:__Secure-)?commerce-portal\.session_token$/u;
const SignedInSchema = Schema.Struct({ outcome: Schema.Literal('SESSION_CREATED') });
const LoginSubject = Schema.fromJsonString(
  Schema.Struct({ session: Schema.Struct({ providerSubjectId: CommercePortalAuthProviderSubjectIdSchema }) }),
);
const loginReference = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.Struct({ ...ExternalUserSubjectSchema.fields, sessionRef: CommerceSessionReferenceSchema }),
    }),
  ),
);
const SignedOutSchema = Schema.Struct({ outcome: Schema.Literal('SESSION_REVOKED') });

const expiryReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.Struct({ expiresAt: Schema.DateTimeUtcFromString }),
    }),
  ),
);

export interface PortalSignIn {
  readonly authBaseUrl: string;
  readonly expiresAt: Option.Option<Redacted.Redacted<number>>;
  /** The one portal session cookie as a `Cookie` header value, only for a created session. */
  readonly session: Option.Option<Redacted.Redacted>;
  readonly sessionRef: Option.Option<Redacted.Redacted>;
  /** The portal's HTTP status, or null when no answer arrived. */
  readonly status: number | null;
  readonly subject: Option.Option<Redacted.Redacted>;
}

/** One Commerce Portal email sign-in. Tracing is off: a span of the request would carry the password. */
export const signInPerson = (portal: PortalEndpoint, person: Pick<PortalPerson, 'email' | 'password'>) =>
  Effect.gen(function* signIn() {
    const http = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.post(`${portal.authBaseUrl}/sign-in/email`).pipe(
      HttpClientRequest.setHeaders({ 'cache-control': 'no-store', origin: portal.trustedOrigin }),
      HttpClientRequest.bodyJsonUnsafe({ email: person.email, password: Redacted.value(person.password) }),
    );
    const answered = yield* Effect.result(
      http
        .execute(request)
        .pipe(Effect.flatMap((response) => response.text.pipe(Effect.map((body) => ({ body, response }))))),
    ).pipe(Effect.withTracerEnabled(false), Effect.updateContext(noRedirect));
    if (Result.isFailure(answered)) {
      return {
        authBaseUrl: portal.authBaseUrl,
        expiresAt: Option.none(),
        session: Option.none(),
        sessionRef: Option.none(),
        status: null,
        subject: Option.none(),
      } satisfies PortalSignIn;
    }
    const { body, response } = answered.success;
    const [cookie, duplicate] = Object.values(response.cookies.cookies).filter(({ name }) => SESSION_COOKIE.test(name));
    const created = Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(SignedInSchema))(body));
    const session =
      response.status === 200 &&
      created &&
      cookie !== undefined &&
      cookie.valueEncoded !== '' &&
      duplicate === undefined
        ? Option.some(Redacted.make(Cookies.toCookieHeader(Cookies.fromIterable([cookie]))))
        : Option.none<Redacted.Redacted>();
    const expiresAt = session.pipe(
      Option.flatMap(() => expiryReceipt(body)),
      Option.map((receipt) => Redacted.make(receipt.session.expiresAt.epochMilliseconds)),
    );
    const subject = session.pipe(
      Option.flatMap(() =>
        Schema.decodeUnknownOption(LoginSubject)(body).pipe(
          Option.map(({ session: receipt }) => Redacted.make(String(receipt.providerSubjectId))),
        ),
      ),
    );
    const sessionRef = session.pipe(
      Option.flatMap(() => loginReference(body)),
      Option.map(({ session: receipt }) => Redacted.make(receipt.sessionRef)),
    );
    return {
      authBaseUrl: portal.authBaseUrl,
      expiresAt,
      session,
      sessionRef,
      status: response.status,
      subject,
    } satisfies PortalSignIn;
  });

/** The portal's sign-out of this session: it revokes the session itself, not only the browser's cookie. */
export const signOutPerson = (portal: PortalEndpoint, session: Redacted.Redacted) =>
  Effect.gen(function* signOut() {
    const http = yield* HttpClient.HttpClient;
    return yield* exchange(
      http,
      HttpClientRequest.post(`${portal.authBaseUrl}/sign-out`).pipe(
        HttpClientRequest.setHeaders({ cookie: Redacted.value(session), origin: portal.trustedOrigin }),
        HttpClientRequest.bodyJsonUnsafe({}),
      ),
    ).pipe(Effect.withTracerEnabled(false), Effect.updateContext(noRedirect));
  });

/** Whether the portal confirmed the revocation. */
export const signedOut = (answer: Exchange) =>
  answer.status === 200 &&
  Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(SignedOutSchema))(answer.body));

/**
 * The portal's verification of an e-mail by the token of its verification e-mail (the realm's `verify-email`). Tracing
 * is off: the token is a credential.
 */
export const verifyEmail = (portal: PortalEndpoint, token: Redacted.Redacted) =>
  Effect.gen(function* verify() {
    const http = yield* HttpClient.HttpClient;
    return yield* exchange(
      http,
      HttpClientRequest.get(`${portal.authBaseUrl}/verify-email`).pipe(
        HttpClientRequest.setUrlParam('token', Redacted.value(token)),
        HttpClientRequest.setHeader('origin', portal.trustedOrigin),
      ),
    ).pipe(Effect.withTracerEnabled(false), Effect.updateContext(noRedirect));
  });

/** Whether the portal verified the e-mail. */
export const emailVerified = (answer: Exchange) => answer.status === 200;

/** Who asks the storefront edge: the Storefront Client's token, the Channel, and a customer session when signed in. */
export interface EdgeCaller {
  readonly bearer: Redacted.Redacted;
  readonly channel: 'B2B' | 'B2C';
  readonly session: Option.Option<Redacted.Redacted>;
  readonly storefrontApi: string;
}

/** GET for published context and memberships; Search questions are POSTs. */
export const askEdge = (caller: EdgeCaller, path: string, body?: JsonBody) =>
  Effect.gen(function* ask() {
    const http = yield* HttpClient.HttpClient;
    const url = `${caller.storefrontApi}${path}`;
    const base = (body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)).pipe(
      HttpClientRequest.bearerToken(caller.bearer),
      HttpClientRequest.setHeader('ontos-channel', caller.channel),
    );
    const withSession = Option.match(caller.session, {
      onNone: () => base,
      onSome: (session) => base.pipe(HttpClientRequest.setHeader('ontos-customer-session', Redacted.value(session))),
    });
    const request = body === undefined ? withSession : withSession.pipe(HttpClientRequest.bodyJsonUnsafe(body));
    return yield* exchange(http, request).pipe(Effect.withTracerEnabled(false), Effect.updateContext(noRedirect));
  });

/** One Search route question as this caller. */
export const askSearch = (caller: EdgeCaller, route: StorefrontRoute, body: JsonBody) =>
  askEdge(caller, ROUTES[route], body);

// Only HTTP 200 with the route's strict shape counts as an answer; empty_query and disabled never do.
const strict = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema), { onExcessProperty: 'error' });
export const decodeListing = strict(StorefrontProductSearchResultsSchema);
export const decodeFull = strict(StorefrontSearchResultsSchema);
const decodeSuggestions = strict(StorefrontSearchSuggestionsSchema);

/** What one answered Search question says about Products, read through the route's own contract. */
export interface SearchReading {
  /** A listing with no next cursor and an explicit total equal to its items: only it can prove absence. */
  readonly complete: boolean;
  /** A facet value counting more Products than the complete answer holds would disclose hidden ones. */
  readonly facetOvercount: boolean;
  readonly nextCursor: Option.Option<string>;
  readonly productIds: readonly string[];
  readonly total: number | null;
}

export const readSearch = (route: StorefrontRoute, answer: Exchange): Option.Option<SearchReading> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === 'listing') {
    return decodeListing(answer.body).pipe(
      Option.map((page) => {
        const total = page.total ?? null;
        const counts =
          page.facets?.state === 'ready'
            ? page.facets.items.flatMap((facet) =>
                facet.kind === 'values' ? facet.values.map(({ count }) => count) : [],
              )
            : [];
        return {
          complete: page.nextCursor === undefined && total === page.items.length,
          facetOvercount: counts.some((count) => count > (total ?? page.items.length)),
          nextCursor: Option.fromUndefinedOr(page.nextCursor),
          productIds: page.items.map(({ productId }) => productId),
          total,
        };
      }),
    );
  }
  if (route === 'full') {
    return decodeFull(answer.body).pipe(
      Option.map((page) => ({
        complete: false,
        facetOvercount: false,
        nextCursor: Option.fromUndefinedOr(page.products.nextCursor),
        productIds: page.products.items.map(({ productId }) => productId),
        total: page.products.total ?? null,
      })),
    );
  }
  return decodeSuggestions(answer.body).pipe(
    Option.map((page) => ({
      complete: false,
      facetOvercount: false,
      nextCursor: Option.none(),
      productIds: page.groups.flatMap((group) =>
        group.group === 'PRODUCTS' ? group.items.map(({ productId }) => productId) : [],
      ),
      total: null,
    })),
  );
};

/** Headers that differ on every request by design: when it was sent and which request or trace it belongs to. */
const PER_REQUEST_HEADER = /^(?:date|traceparent|tracestate|b3|x-b3-[a-z]+|(?:x-)?(?:correlation|request|trace)-id)$/u;
const comparableBody = (answer: Exchange) =>
  answer.body.replaceAll(/"correlationId":"[^"]*"/gu, '"correlationId":"request"');
const comparableHeaders = (answer: Exchange) =>
  (answer.headers ?? [])
    .flatMap(([name, value]) =>
      PER_REQUEST_HEADER.test(name.toLowerCase()) ? [] : [`${name.toLowerCase()}: ${value ?? ''}`],
    )
    .toSorted();

/** Two answers that differ only in their per-request date, correlation and trace are the same answer. */
export const sameAnswer = (left: Exchange, right: Exchange) =>
  left.status === right.status &&
  comparableBody(left) === comparableBody(right) &&
  comparableHeaders(left).join('\n') === comparableHeaders(right).join('\n');
