import { CustomerEnrollmentDetailChannelApi } from '../../packages/commerce-storefront-api-contracts/src/customer-enrollment-detail.ts';
import { randomUUID } from 'node:crypto';
import { HttpApiClient } from 'effect/http-api';
import type { HttpClientResponse } from 'effect/http';
import { CustomerEnrollmentsChannelApi } from '../../packages/commerce-storefront-api-contracts/src/customer-enrollments.ts';
import {
  PortalAccountChannelApi,
  StorefrontPortalAccountSchema,
} from '../../packages/commerce-storefront-api-contracts/src/portal-account.ts';
import {
  PortalAccountChangesChannelApi,
  StorefrontPortalSignedInSchema,
  StorefrontPortalEmailVerifiedSchema,
} from '../../packages/commerce-storefront-api-contracts/src/portal-account-changes.ts';
import {
  PORTAL_SET_COOKIES_HEADER,
  PortalSetCookiesSchema,
} from '../../packages/commerce-storefront-api-contracts/src/portal-realm.ts';
import { COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH } from '../../verticals/commerce-customer-context/shared/deployment-paths.ts';
import { Clock, Context, Effect, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { PortalEndpoint, PortalPerson } from './customers.mts';
import { exchange } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { StorefrontRoute } from './storefront.mts';

const noRedirect = (context: Context.Context<never>) =>
  Context.add(context, FetchHttpClient.RequestInit, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
const ROUTES = {
  full: '/storefront/v1/searches',
  listing: '/storefront/v1/product-searches',
  suggestions: '/storefront/v1/search-suggestions',
} as const satisfies Record<StorefrontRoute, string>;
export interface PortalAccess extends PortalEndpoint {
  readonly bearer: Redacted.Redacted;
  readonly channel: 'B2B' | 'B2C';
  readonly tenantId: string;
}
export interface PortalSignIn {
  readonly authBaseUrl: string;
  /** Keep the exact cookie for cleanup even when the account read fails. */
  readonly session: Option.Option<Redacted.Redacted>;
  readonly status: number | null;
  readonly subject: Option.Option<Redacted.Redacted>;
}
const changes = 'portal-account-changes';
const responseOnly = 'response-only';
const unavailable: Exchange = { body: '', elapsedMs: 0, status: null };
const basePath = '/commerce-storefront-api-api';
const accountPath = `${basePath}/storefront/v1/portal-account`;
const realmCookies = Schema.decodeUnknownOption(Schema.fromJsonString(PortalSetCookiesSchema));
const sessionCookie = (value: string | undefined) => {
  const cookies = Option.getOrElse(realmCookies(value), () => []).filter((line) =>
    /^(?:__Secure-)?commerce-portal\.session_token=/u.test(line),
  );
  const [line] = cookies;
  const pair = line?.split(';')[0];
  return cookies.length === 1 &&
    pair !== undefined &&
    /^(?:__Secure-)?commerce-portal\.session_token=[\u0021\u0023-\u002B\u002D-\u003A\u003C-\u005B\u005D-\u007E]+$/u.test(
      pair,
    )
    ? Option.some(Redacted.make(pair))
    : Option.none<Redacted.Redacted>();
};

// DEV configuration pins the realm and approved storefront Origin before these operations.
// Derive the edge from that same Shell, never from a Location, a cookie or an override.
const send = <E,>(
  access: PortalAccess,
  operation: (options: {
    baseUrl: string;
    httpClient: HttpClient.HttpClient;
  }) => Effect.Effect<HttpClientResponse.HttpClientResponse, E>,
  session?: Redacted.Redacted,
  key?: string,
) =>
  Effect.gen(function* dispatch() {
    const { authBaseUrl, bearer, channel, trustedOrigin } = access;
    if (
      !URL.canParse(authBaseUrl) ||
      !URL.canParse(trustedOrigin) ||
      !authBaseUrl.startsWith('https://') ||
      !trustedOrigin.startsWith('https://') ||
      new URL(trustedOrigin).origin !== trustedOrigin ||
      authBaseUrl !== `${new URL(authBaseUrl).origin}${COMMERCE_PORTAL_AUTH_PUBLIC_BASE_PATH}`
    ) {
      return unavailable;
    }
    const httpClient = HttpClient.mapRequest(yield* HttpClient.HttpClient, (request) => {
      const admitted = request.pipe(
        HttpClientRequest.bearerToken(bearer),
        HttpClientRequest.setHeaders({
          'cache-control': 'no-store',
          'ontos-channel': channel,
          origin: trustedOrigin,
        }),
      );
      const identified =
        session === undefined
          ? admitted
          : HttpClientRequest.setHeader(admitted, 'ontos-customer-session', Redacted.value(session));
      return request.method === 'GET'
        ? identified
        : HttpClientRequest.setHeader(identified, 'idempotency-key', key ?? randomUUID());
    });
    const started = yield* Clock.monotonicTimeNanos;
    const response = yield* operation({ baseUrl: `${new URL(authBaseUrl).origin}${basePath}`, httpClient }).pipe(
      Effect.updateContext(noRedirect),
    );
    const body = yield* response.text;
    if (response.headers['cache-control'] !== 'no-store' || response.headers['set-cookie'] !== undefined) {
      return unavailable;
    }
    return {
      body,
      elapsedMs: Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000,
      headers: Object.entries(response.headers),
      status: response.status,
    } satisfies Exchange;
  }).pipe(
    Effect.match({ onFailure: () => unavailable, onSuccess: (answer) => answer }),
    Effect.withTracerEnabled(false),
  );
const header = (answer: Exchange, key: string) => answer.headers?.find(([name]) => name === key)?.[1];
const created = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontPortalSignedInSchema));
const readAccount = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontPortalAccountSchema));
export const signInPerson = (access: PortalAccess, person: Pick<PortalPerson, 'email' | 'password'>) =>
  Effect.gen(function* signIn() {
    const answer = yield* send(access, (options) =>
      HttpApiClient.makeWith(PortalAccountChangesChannelApi, options).pipe(
        Effect.flatMap((client) =>
          client[changes]['sign-in']({
            payload: { email: person.email, password: person.password },
            responseMode: responseOnly,
          }),
        ),
      ),
    );
    const session =
      answer.status === 201 &&
      header(answer, 'location') === accountPath &&
      Option.getOrUndefined(created(answer.body))?.outcome === 'SESSION_CREATED'
        ? sessionCookie(header(answer, PORTAL_SET_COOKIES_HEADER))
        : Option.none<Redacted.Redacted>();
    const login: PortalSignIn = {
      authBaseUrl: access.authBaseUrl,
      session,
      status: answer.status,
      subject: Option.none(),
    };
    if (Option.isNone(session)) {
      return login;
    }
    const account = yield* send(
      access,
      (options) =>
        HttpApiClient.makeWith(PortalAccountChannelApi, options).pipe(
          Effect.flatMap((client) => client['portal-account'].session({ responseMode: responseOnly })),
        ),
      session.value,
    );
    const receipt = Option.getOrUndefined(readAccount(account.body));
    return account.status === 200 && receipt?.state === 'authenticated' && receipt.account.tenantId === access.tenantId
      ? { ...login, subject: Option.some(Redacted.make(receipt.account.id)) }
      : login;
  });
export const signOutPerson = (access: PortalAccess, session: Redacted.Redacted) =>
  send(
    access,
    (options) =>
      HttpApiClient.makeWith(PortalAccountChangesChannelApi, options).pipe(
        Effect.flatMap((client) => client[changes]['sign-out']({ responseMode: responseOnly })),
      ),
    session,
  );
export const signedOut = (answer: Exchange) => answer.status === 204 && answer.body === '';
export const verifyEmail = (access: PortalAccess, token: Redacted.Redacted) =>
  access.channel === 'B2C'
    ? send(access, (options) =>
        HttpApiClient.makeWith(PortalAccountChangesChannelApi, options).pipe(
          Effect.flatMap((client) =>
            client[changes]['email-verification']({
              payload: { token },
              responseMode: responseOnly,
            }),
          ),
        ),
      )
    : Effect.succeed(unavailable);
const verified = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontPortalEmailVerifiedSchema));
export const emailVerified = (answer: Exchange) =>
  answer.status === 200 &&
  Option.getOrUndefined(verified(answer.body))?.outcome === 'EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT';
export const startPortalEnrollment = (
  access: PortalAccess,
  payload: { readonly displayName: string; readonly email: string; readonly password: Redacted.Redacted },
  key: string,
) =>
  access.channel === 'B2C'
    ? send(
        access,
        (options) =>
          HttpApiClient.makeWith(CustomerEnrollmentsChannelApi, options).pipe(
            Effect.flatMap((client) => client['customer-enrollments'].start({ payload, responseMode: responseOnly })),
          ),
        undefined,
        key,
      )
    : Effect.succeed(unavailable);

export const readPortalEnrollment = (access: PortalAccess, attemptId: string) =>
  access.channel === 'B2C'
    ? send(access, (options) =>
        HttpApiClient.makeWith(CustomerEnrollmentDetailChannelApi, options).pipe(
          Effect.flatMap((client) =>
            client['customer-enrollment-detail'].read({ params: { attemptId }, responseMode: responseOnly }),
          ),
        ),
      )
    : Effect.succeed(unavailable);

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
