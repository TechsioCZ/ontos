import { ConfigProvider, Effect, Redacted } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { customerGatewayRefusal, verifyCustomerSession } from '../../api/ingress/customer-session.ts';
import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';

/*
 * The edge proves a presented customer session at the pinned portal realm before anything else is done for the
 * customer. Anonymous, expired, revoked and unverifiable stay distinct, and a presented session is never downgraded.
 */

const base = 'https://customer-context.example.test/commerce-customer-context-api';
const token = 'secret-session-token-value';
const cookie = `commerce-portal.session_token=${token}`;

const session = {
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  providerSubjectId: 'portal-subject-1',
  sessionRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:session-1',
  subjectType: 'user',
};

const json = (status: number, body: Schema.JsonObject) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

const problem = (tag: string, status: number, code: string, extension: { readonly retryable?: true } = {}) =>
  json(status, {
    _tag: tag,
    code,
    detail: 'refused',
    status,
    title: 'refused',
    type: 'https://ontos.dev/problems/portal',
    ...extension,
  });

const refusalCode = (_tag: string, change = false) => customerGatewayRefusal({ _tag }, change).code;

interface Call {
  readonly cookie: string | null;
  readonly redirect: RequestRedirect | undefined;
  readonly staff: readonly (string | null)[];
  readonly url: string;
}

const ask = (presented: string, answer: () => Response, environment: Record<string, string> = {}) =>
  Effect.gen(function* askOwner() {
    const calls: Call[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push({
        cookie: request.headers.get('cookie'),
        redirect: init?.redirect,
        staff: ['authorization', 'ontos-shopper-address', 'x-ontos-customer-operation'].map((name) =>
          request.headers.get(name),
        ),
        url: request.url,
      });
      return answer();
    };
    const result = yield* verifyCustomerSession(Redacted.make(presented), 'support-42', {
      client: { 'ontos-shopper-address': '203.0.113.7' },
      operation: 'me.read',
      shopProof: Effect.succeed(Redacted.make('Bearer shop-proof')),
    }).pipe(
      Effect.match({
        onFailure: (refusal) => ({ refused: refusal.code, text: JSON.stringify(refusal) }),
        onSuccess: (verified) => ({ verified }),
      }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: base, ...environment }),
      ),
    );
    return { calls, result };
  });

const authenticated = () => json(200, { session, state: 'authenticated' });

describe('Commerce Storefront customer session', () => {
  it.effect('forwards only portal cookies to the pinned session read and keeps the credential redacted', () =>
    Effect.gen(function* forwardsPortalCookies() {
      const presented = `staff.session_token=staff; ${cookie}; __Secure-commerce-portal.session_data=data; other=1`;
      const { calls, result } = yield* ask(presented, authenticated);
      const kept = `${cookie}; __Secure-commerce-portal.session_data=data`;
      expect(calls).toStrictEqual([
        // A customer's own session is asked for nothing more, and nothing of their browser travels.
        { cookie: kept, redirect: 'manual', staff: [null, null, null], url: `${base}/api/portal-auth/get-session` },
      ]);
      expect(result).toMatchObject({
        verified: { providerSubjectId: 'portal-subject-1', sessionRef: session.sessionRef },
      });
      const verified = 'verified' in result ? result.verified : undefined;
      expect(verified === undefined ? '' : Redacted.value(verified.credential)).toBe(kept);
      expect(JSON.stringify(result)).not.toContain(token);
    }),
  );

  it.effect('sends a staff session with the proof of the shop, its route and the browser', () =>
    Effect.gen(function* staffSession() {
      for (const name of ['commerce-portal', '__Secure-commerce-portal']) {
        const { calls } = yield* ask(`${name}.session_token=staff-token.signature`, authenticated);
        expect(calls.map(({ staff }) => staff)).toStrictEqual([['Bearer shop-proof', '203.0.113.7', 'me.read']]);
      }
    }),
  );

  it.effect('sends each concurrent read only its own credential, so none survives for another', () =>
    Effect.gen(function* isolatedCredentials() {
      const presented = ['first', 'second', 'third'].map((value) => `commerce-portal.session_token=${value}`);
      const results = yield* Effect.forEach(presented, (value) => ask(value, authenticated), {
        concurrency: 'unbounded',
      });
      expect(results.map(({ calls }) => calls.map((call) => call.cookie))).toStrictEqual(
        presented.map((value) => [value]),
      );
    }),
  );

  it.effect('refuses a header without a portal cookie before asking anyone', () =>
    Effect.gen(function* noPortalCookie() {
      for (const presented of ['staff.session_token=staff', 'commerce-portal.session_token', '', 'a="é"']) {
        const { calls, result } = yield* ask(presented, authenticated);
        expect(result).toMatchObject({ refused: 'CUSTOMER_SESSION_INVALID' });
        expect(calls).toStrictEqual([]);
      }
    }),
  );

  it.effect('keeps anonymous, expired, revoked and refused sessions invalid and never a Guest', () =>
    Effect.gen(function* invalidSessions() {
      const authentication = 'CommercePortalAuthSessionAuthenticationProblem';
      const cases = [
        [() => json(200, { state: 'anonymous' }), 'CUSTOMER_SESSION_INVALID'],
        [() => problem(authentication, 401, 'session_expired'), 'CUSTOMER_SESSION_EXPIRED'],
        [() => problem(authentication, 401, 'session_revoked'), 'CUSTOMER_SESSION_INVALID'],
        [() => problem(authentication, 401, 'authentication_failed'), 'CUSTOMER_SESSION_INVALID'],
        [
          () => problem('CommercePortalAuthSessionForbiddenProblem', 403, 'account_disabled'),
          'CUSTOMER_SESSION_INVALID',
        ],
      ] as const;
      for (const [answer, code] of cases) {
        const { result } = yield* ask(cookie, answer);
        expect(result).toMatchObject({ refused: code });
        expect(JSON.stringify(result)).not.toContain(token);
      }
    }),
  );

  it.effect('answers an unverifiable session as unavailable, never as invalid or anonymous', () =>
    Effect.gen(function* unavailableVerifier() {
      const answers = [
        () =>
          problem('CommercePortalAuthSessionUnavailableProblem', 503, 'authentication_unavailable', {
            retryable: true,
          }),
        () => new Response('nope', { status: 500 }),
        () => new Response(null, { headers: { location: 'https://elsewhere.example.test' }, status: 302 }),
        () => json(200, { state: 'guessed' }),
      ];
      for (const answer of answers) {
        const { result } = yield* ask(cookie, answer);
        expect(result).toMatchObject({ refused: 'AUTHORIZATION_UNAVAILABLE' });
      }
      const unreachable = yield* ask(cookie, () => {
        throw new TypeError(`connect failed for ${token}`);
      });
      expect(unreachable.result).toMatchObject({ refused: 'AUTHORIZATION_UNAVAILABLE' });
      expect(JSON.stringify(unreachable.result)).not.toContain(token);
      const unconfigured = yield* ask(cookie, authenticated, { ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: '' });
      expect(unconfigured.result).toMatchObject({ refused: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
      expect(unconfigured.calls).toStrictEqual([]);
    }),
  );

  it('maps every Shell customer-context refusal to its own public meaning', () => {
    expect(refusalCode('ExternalIdentityUnauthorizedProblem')).toBe('STOREFRONT_AUTHENTICATION_FAILED');
    expect(refusalCode('ExternalIdentityNotFoundProblem')).toBe('PROFILE_ACCESS_DENIED');
    expect(refusalCode('ExternalIdentityNotFoundProblem', true)).toBe('PROFILE_ACCESS_DENIED');
    expect(refusalCode('ExternalIdentityIneligibleProblem')).toBe('PROFILE_ACCESS_DENIED');
    expect(refusalCode('ExternalIdentityForbiddenProblem')).toBe('PROFILE_ACCESS_DENIED');
    expect(refusalCode('ExternalIdentityForbiddenProblem', true)).toBe('ACTION_PERMISSION_DENIED');
    expect(refusalCode('ExternalIdentityThrottledProblem')).toBe('REQUEST_LIMIT_EXCEEDED');
    for (const tag of [
      'ExternalIdentityUnavailableProblem',
      'ExternalIdentityInternalProblem',
      'ExternalIdentityInvalidProblem',
      'ExternalIdentityConflictProblem',
      'GatewayReloadRequiredProblem',
      'HttpClientError',
      'SchemaError',
    ]) {
      expect(refusalCode(tag, true)).toBe('AUTHORIZATION_UNAVAILABLE');
    }
  });

  it('never reports a refusal of the calling workload or its deployment as a refusal of the customer', () => {
    const refusal = { _tag: 'ExternalIdentityForbiddenProblem', refusal: 'workload' } as const;
    for (const change of [false, true]) {
      expect(customerGatewayRefusal(refusal, change).code).toBe('AUTHORIZATION_UNAVAILABLE');
    }
  });
});
