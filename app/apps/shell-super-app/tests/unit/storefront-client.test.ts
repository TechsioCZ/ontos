import { PrincipalBindingMissingError, PrincipalResolver } from '@app/core-runtime';
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Option, Redacted, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { parseBasicClientCredentials } from '../../api/auth/storefront-client/basic-credentials.ts';
import {
  StorefrontAdmissionRequest,
  StorefrontClientAdmission,
  StorefrontClientRefused,
  StorefrontClientUnavailable,
  storefrontClientAdmissionOf,
  storefrontRequestShare,
  storefrontSearchReadShare,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontBindingShare, StorefrontClientPorts } from '../../api/auth/storefront-client/admission.ts';
import {
  StorefrontClientTokenThrottle,
  loadStorefrontClientTokenLimits,
  makeStorefrontClientTokenThrottle,
  storefrontClientTokenSource,
} from '../../api/auth/storefront-client/limits.ts';
import { issueStorefrontClientToken } from '../../api/auth/storefront-client/token.ts';
import { ApiKeyService } from '../../api/auth/api-key-service.ts';
import type { ApiKeyServiceContract } from '../../api/auth/api-key-service.ts';
import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import { ShellInstalledModuleCatalog } from '../../api/modules/installed-module-catalog.ts';
import { makeApiKeyServiceDouble, makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { makeStorefrontClientAdmissionDouble } from '../support/storefront-client-admission-double.ts';
import { enrolledModuleCredentials } from '../support/module-credential-enrolment.ts';

const tenantId = '50000000-0000-4000-8000-000000000001';
const otherTenantId = '50000000-0000-4000-8000-000000000002';
const principalId = '40000000-0000-4000-8000-000000000001';
const otherPrincipalId = '40000000-0000-4000-8000-000000000002';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const secondLegalEntityId = '30000000-0000-4000-8000-000000000002';
const authBindingId = '10000000-0000-4000-8000-000000000001';

const storefrontApplicationId = '80000000-0000-4000-8000-000000000001';
const laterApplicationId = '80000000-0000-4000-8000-000000000002';

const binding = {
  principalId,
  sellingLegalEntityIds: [legalEntityId],
  storefrontAppId: 'storefront-a',
  storefrontApplicationId,
  tenantId,
};

type ClientBinding = typeof binding;

/** What Storefront Registry answers a client Principal about its own binding; `'unreadable'` is an outage. */
const registry = (bindings: readonly ClientBinding[] | 'unreadable'): Pick<StorefrontClientPorts, 'binding'> => ({
  binding: ({ principalId: asked, tenantId: tenant }) =>
    bindings === 'unreadable'
      ? Effect.fail(new StorefrontClientUnavailable({}))
      : Effect.succeed(
          Option.fromNullishOr(bindings.find((bound) => bound.principalId === asked && bound.tenantId === tenant)),
        ),
});

const ports = (
  overrides: Partial<StorefrontClientPorts> = {},
  bindings: readonly ClientBinding[] | 'unreadable' = [binding],
): StorefrontClientPorts => ({
  ...registry(bindings),
  companyActive: () => Effect.succeed(true),
  credential: () => Effect.succeed({ authBindingId, principalId, tenantId }),
  edgeModuleReadable: () => Effect.succeed(true),
  workload: () => Effect.succeed({ active: true, held: true }),
  workloadActive: () => Effect.succeed(true),
  ...overrides,
});

const refusalOf = <Value>(effect: Effect.Effect<Value, StorefrontClientRefused | StorefrontClientUnavailable>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) =>
      Schema.is(StorefrontClientRefused)(failure) ? failure.reason : 'StorefrontClientUnavailable',
    ),
  );

const current = { principalId, tenantId };

it.effect('admits the bound client for its application and the one company its binding lists', () =>
  Effect.gen(function* admitsClient() {
    expect(yield* storefrontClientAdmissionOf(ports()).requireCurrent(current)).toEqual({
      legalEntityId,
      storefrontAppId: 'storefront-a',
      storefrontApplicationId,
    });
    const twoCompanies = { ...binding, sellingLegalEntityIds: [legalEntityId, secondLegalEntityId] };
    const admission = storefrontClientAdmissionOf(ports({}, [twoCompanies]));
    expect(yield* admission.requireCurrent({ ...current, legalEntityId: secondLegalEntityId })).toEqual({
      legalEntityId: secondLegalEntityId,
      storefrontAppId: 'storefront-a',
      storefrontApplicationId,
    });
    expect(yield* refusalOf(admission.requireCurrent(current))).toBe('company_required');
  }),
);

it.effect('refuses every client fact that is not Current, and never turns an outage into a refusal', () =>
  Effect.gen(function* refusesNotCurrent() {
    const cases: readonly (readonly [
      string,
      Partial<StorefrontClientPorts>,
      object,
      readonly ClientBinding[] | 'unreadable',
    ])[] = [
      ['unbound', {}, current, []],
      ['unbound', {}, { principalId, tenantId: otherTenantId }, [binding]],
      ['unbound', {}, { ...current, storefrontAppId: 'storefront-b' }, [binding]],
      ['company_not_allowed', {}, { ...current, legalEntityId: secondLegalEntityId }, [binding]],
      ['workload', { workloadActive: () => Effect.succeed(false) }, current, [binding]],
      ['company_inactive', { companyActive: () => Effect.succeed(false) }, current, [binding]],
      ['module_state', { edgeModuleReadable: () => Effect.succeed(false) }, current, [binding]],
      [
        'StorefrontClientUnavailable',
        { workloadActive: () => Effect.fail(new StorefrontClientUnavailable({})) },
        current,
        [binding],
      ],
      ['StorefrontClientUnavailable', {}, current, 'unreadable'],
    ];
    for (const [expected, overrides, input, bindings] of cases) {
      const admission = storefrontClientAdmissionOf(ports(overrides, bindings));
      expect(yield* refusalOf(admission.requireCurrent({ ...current, ...input })), expected).toBe(expected);
    }
  }),
);

it.effect('keeps a Principal that ever held the storefront workload token-only, bound or not', () =>
  Effect.gen(function* tokenOnly() {
    for (const held of [true, false]) {
      const admission = storefrontClientAdmissionOf(ports({ workload: () => Effect.succeed({ active: false, held }) }));
      // No configuration is read: removing a binding entry does not return direct use.
      expect(yield* admission.isStorefrontClient(current)).toBe(held);
    }
  }),
);

const accessTokenPrincipal = {
  authBindingId,
  authContextRef: 'better-auth-api-key:key-a',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'api_key' as const,
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: 'storefront-a',
  trustedStorefrontResourceId: storefrontApplicationId,
};

it.effect('rechecks the credential and the client of a presented access token', () =>
  Effect.gen(function* rechecksAccessToken() {
    const requested: string[] = [];
    const admission = storefrontClientAdmissionOf(
      ports({
        credential: (providerKeyId) => {
          requested.push(providerKeyId);
          return Effect.succeed({ authBindingId, principalId, tenantId });
        },
      }),
    );
    yield* admission.requireCurrentAccessToken(accessTokenPrincipal, 1);
    expect(requested).toEqual(['key-a']);
    expect(
      yield* refusalOf(
        admission.requireCurrentAccessToken({ ...accessTokenPrincipal, authBindingId: otherPrincipalId }, 1),
      ),
    ).toBe('credential');
    expect(
      yield* refusalOf(
        admission.requireCurrentAccessToken({ ...accessTokenPrincipal, authContextRef: 'better-auth-session:a' }, 1),
      ),
    ).toBe('credential');
    expect(
      yield* refusalOf(
        admission.requireCurrentAccessToken({ ...accessTokenPrincipal, trustedStorefrontId: 'storefront-b' }, 1),
      ),
    ).toBe('unbound');
    // The id registered again is another registration: a token of the earlier one, or one naming none, is refused.
    const reregistered = storefrontClientAdmissionOf(
      ports({}, [{ ...binding, storefrontApplicationId: laterApplicationId }]),
    );
    expect(yield* refusalOf(reregistered.requireCurrentAccessToken(accessTokenPrincipal, 1))).toBe('unbound');
    const { trustedStorefrontResourceId: _registration, ...unregistered } = accessTokenPrincipal;
    expect(yield* refusalOf(admission.requireCurrentAccessToken(unregistered, 1))).toBe('unbound');
    // A binding that no longer lists the token's company stops the token.
    const relisted = storefrontClientAdmissionOf(
      ports({}, [{ ...binding, sellingLegalEntityIds: [secondLegalEntityId] }]),
    );
    expect(yield* refusalOf(relisted.requireCurrentAccessToken(accessTokenPrincipal, 1))).toBe('company_not_allowed');
  }),
);

it.effect('reads the independent facts of a client at once and still refuses for the first reason', () =>
  Effect.gen(function* readsAtOnce() {
    const together = yield* Deferred.make<boolean>();
    let waiting = 0;
    // Each fact answers only once all three wait: read one after another they would never answer.
    const whenAllWait = <A>(answer: A) =>
      Effect.suspend(() => {
        waiting += 1;
        return waiting === 3 ? Deferred.succeed(together, true) : Deferred.await(together);
      }).pipe(Effect.as(answer));
    const companies: string[] = [];
    const admission = storefrontClientAdmissionOf(
      ports({
        companyActive: () => whenAllWait(false),
        edgeModuleReadable: () => whenAllWait(false),
        workloadActive: (_identity, company) => {
          companies.push(company);
          return whenAllWait(false);
        },
      }),
    );
    expect(yield* refusalOf(admission.requireCurrentAccessToken(accessTokenPrincipal, 1))).toBe('workload');
    // The registration is asked for the company the token acts for.
    expect(companies).toEqual([legalEntityId]);
    // A credential that ended is the reason, whatever else is refused beside it.
    const ended = storefrontClientAdmissionOf(
      ports({
        credential: () => Effect.fail(new StorefrontClientRefused({ reason: 'credential' })),
        workloadActive: () => Effect.succeed(false),
      }),
    );
    expect(yield* refusalOf(ended.requireCurrentAccessToken(accessTokenPrincipal, 1))).toBe('credential');
  }),
);

it.effect('reads the client binding once per storefront request, never across requests or callers', () =>
  Effect.gen(function* sharesBindingPerRequest() {
    let reads = 0;
    let unreadable = false;
    const admission = storefrontClientAdmissionOf(
      ports({
        binding: ({ principalId: asked, tenantId: tenant }) =>
          Effect.suspend(() => {
            reads += 1;
            return unreadable
              ? Effect.fail(new StorefrontClientUnavailable({}))
              : Effect.succeed(Option.some({ ...binding, principalId: asked, tenantId: tenant }));
          }),
      }),
    );
    const exchange = (share?: StorefrontBindingShare) =>
      admission
        .requireCurrentAccessToken(accessTokenPrincipal, 1)
        .pipe(Effect.provideService(StorefrontAdmissionRequest, Option.fromUndefinedOr(share)));
    // The Registry gate's and the served owner's exchange of one request: one read.
    yield* exchange(storefrontRequestShare('edge-key', 'request-1'));
    yield* exchange(storefrontRequestShare('edge-key', 'request-1'));
    expect(reads).toBe(1);
    // Another request, another caller and an exchange outside any request each read again.
    yield* exchange(storefrontRequestShare('edge-key', 'request-2'));
    yield* exchange(storefrontRequestShare('other-key', 'request-1'));
    yield* exchange();
    yield* exchange();
    expect(reads).toBe(5);
    // A failed read is not kept: the request's next exchange reads again.
    unreadable = true;
    expect(yield* refusalOf(exchange(storefrontRequestShare('edge-key', 'request-3')))).toBe(
      'StorefrontClientUnavailable',
    );
    unreadable = false;
    yield* exchange(storefrontRequestShare('edge-key', 'request-3'));
    expect(reads).toBe(7);
  }),
);

it.effect('serves a client bound again on its next exchange, within the same share', () =>
  Effect.gen(function* forgetsUnboundClient() {
    let bound = false;
    const admission = storefrontClientAdmissionOf(
      ports({
        binding: ({ principalId: asked, tenantId: tenant }) =>
          Effect.sync(() =>
            bound ? Option.some({ ...binding, principalId: asked, tenantId: tenant }) : Option.none(),
          ),
      }),
    );
    const exchange = admission
      .requireCurrentAccessToken(accessTokenPrincipal, 1)
      .pipe(
        Effect.provideService(StorefrontAdmissionRequest, Option.some(storefrontRequestShare('edge-key', 'reads-1'))),
      );
    expect(yield* refusalOf(exchange)).toBe('unbound');
    bound = true;
    yield* exchange;
  }),
);

it.effect('shares one caller’s binding read between storefront searches for five seconds, never a failed one', () =>
  Effect.gen(function* sharesBindingBetweenSearches() {
    let reads = 0;
    let unreadable = false;
    const admission = storefrontClientAdmissionOf(
      ports({
        binding: ({ principalId: asked, tenantId: tenant }) =>
          Effect.suspend(() => {
            reads += 1;
            return unreadable
              ? Effect.fail(new StorefrontClientUnavailable({}))
              : Effect.succeed(Option.some({ ...binding, principalId: asked, tenantId: tenant }));
          }),
      }),
    );
    const search = (callerKeyId: string) =>
      admission
        .requireCurrentAccessToken(accessTokenPrincipal, 1)
        .pipe(Effect.provideService(StorefrontAdmissionRequest, Option.some(storefrontSearchReadShare(callerKeyId))));
    // Two searches of one caller: one read. Another caller reads its own.
    yield* search('edge-key');
    yield* search('edge-key');
    yield* search('other-key');
    expect(reads).toBe(2);
    // Five seconds later the answer has expired and the next search reads again.
    yield* TestClock.adjust('5001 millis');
    yield* search('edge-key');
    expect(reads).toBe(3);
    // A failed read is never kept.
    yield* TestClock.adjust('5001 millis');
    unreadable = true;
    expect(yield* refusalOf(search('edge-key'))).toBe('StorefrontClientUnavailable');
    unreadable = false;
    yield* search('edge-key');
    expect(reads).toBe(5);
  }),
);

const basic = (value: string) => `Basic ${Buffer.from(value, 'utf-8').toString('base64')}`;
const credentialsOf = (authorization: string | undefined) =>
  Option.map(
    parseBasicClientCredentials(authorization === undefined ? undefined : Redacted.make(authorization)),
    ({ clientId, secret }) => [clientId, Redacted.value(secret)],
  );

it('reads form-encoded Basic client credentials as RFC 6749 2.3.1 encodes them', () => {
  expect(Option.getOrUndefined(credentialsOf(basic('client:secret')))).toEqual(['client', 'secret']);
  expect(Option.getOrUndefined(credentialsOf(`basic ${Buffer.from('a+b%3A:s%25+t:u').toString('base64')}`))).toEqual([
    'a b:',
    's% t:u',
  ]);
  for (const invalid of [
    undefined,
    '',
    'Basic',
    'Bearer abc',
    'Basic !!!',
    basic('no-separator'),
    basic(':secret'),
    basic('client:'),
    basic('client:%zz'),
    basic(`client:${'s'.repeat(600)}`),
  ]) {
    expect(Option.isNone(credentialsOf(invalid)), String(invalid)).toBe(true);
  }
});

const limits = {
  failedAttemptsPerSource: 2,
  forwardedForHops: 1,
  maxBodyBytes: 1024,
  requestsPerSource: 3,
  requestsTotal: 5,
  windowSeconds: 60,
};

const limitsConfigured = (value: Schema.Json) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({ ONTOS_STOREFRONT_TOKEN_LIMITS: JSON.stringify(value) }),
  );

it.effect('has no unlimited default: every limit is required and positive', () =>
  Effect.gen(function* requiresLimits() {
    expect(yield* loadStorefrontClientTokenLimits.pipe(limitsConfigured(limits))).toEqual(limits);
    for (const key of Object.keys(limits)) {
      const missing = Object.fromEntries(Object.entries(limits).filter(([name]) => name !== key));
      const outcome = yield* Effect.result(loadStorefrontClientTokenLimits.pipe(limitsConfigured(missing)));
      expect(Result.isFailure(outcome), key).toBe(true);
    }
    const zero = yield* Effect.result(
      loadStorefrontClientTokenLimits.pipe(limitsConfigured({ ...limits, requestsPerSource: 0 })),
    );
    expect(Result.isFailure(zero)).toBe(true);
  }),
);

it('takes the source from the hop the trusted proxies appended, never from what the caller wrote', () => {
  const forged = '198.51.100.9, 203.0.113.1';
  expect(storefrontClientTokenSource(forged, limits)).toBe('203.0.113.1');
  expect(storefrontClientTokenSource(forged, { forwardedForHops: 2 })).toBe('198.51.100.9');
  expect(storefrontClientTokenSource('203.0.113.1', { forwardedForHops: 2 })).toBe('unattributed');
  expect(storefrontClientTokenSource(undefined, limits)).toBe('unattributed');
});

it.effect('requires a trusted proxy hop: the server runtime hands Shell no peer address', () =>
  Effect.gen(function* requiresHop() {
    const outcome = yield* Effect.result(
      loadStorefrontClientTokenLimits.pipe(limitsConfigured({ ...limits, forwardedForHops: 0 })),
    );
    expect(Result.isFailure(outcome)).toBe(true);
  }),
);

it.effect('bounds requests per source and in total within one window', () =>
  Effect.gen(function* boundsRequests() {
    const throttle = yield* makeStorefrontClientTokenThrottle;
    for (let index = 0; index < 3; index += 1) {
      yield* throttle.admitRequest('source-a', limits);
    }
    const perSource = yield* Effect.flip(throttle.admitRequest('source-a', limits));
    expect(perSource.retryAfterSeconds).toBe(60);
    yield* throttle.admitRequest('source-b', limits);
    yield* throttle.admitRequest('source-b', limits);
    expect(Result.isFailure(yield* Effect.result(throttle.admitRequest('source-c', limits)))).toBe(true);
    yield* TestClock.adjust('61 seconds');
    yield* throttle.admitRequest('source-a', limits);
  }),
);

it.effect('bounds failed attempts per source, counting an attempt before its outcome is known', () =>
  Effect.gen(function* boundsFailures() {
    const throttle = yield* makeStorefrontClientTokenThrottle;
    // A successful attempt gives its slot back.
    for (let index = 0; index < 5; index += 1) {
      yield* yield* throttle.reserveAttempt('source-a', limits);
    }
    // Failed attempts keep their slot. Do not execute the refund returned by reserveAttempt.
    yield* Effect.asVoid(throttle.reserveAttempt('source-a', limits));
    yield* Effect.asVoid(throttle.reserveAttempt('source-a', limits));
    expect(Result.isFailure(yield* Effect.result(throttle.reserveAttempt('source-a', limits)))).toBe(true);
    yield* Effect.asVoid(throttle.reserveAttempt('source-b', limits));
    yield* TestClock.adjust('61 seconds');
    yield* Effect.asVoid(throttle.reserveAttempt('source-a', limits));
  }),
);

const oneFailedAttempt = { ...limits, failedAttemptsPerSource: 1 };

const basicCredentials = Buffer.from(`${principalId}:secret`).toString('base64');

/** One token request, of which only the throttle, the key check and the Principal lookup are reached. */
const tokenRequest = (verify: ApiKeyServiceContract['verify']) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        Layer.succeed(ApiKeyService, makeApiKeyServiceDouble({ verify })),
        Layer.succeed(
          PrincipalResolver,
          makePrincipalResolverDouble({
            resolveBetterAuthApiKey: () => Effect.fail(new PrincipalBindingMissingError({})),
          }),
        ),
        Layer.succeed(StorefrontClientAdmission, makeStorefrontClientAdmissionDouble()),
        Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.die('No attempt reaches issuance') }),
        Layer.mock(GatewayIssuer, { issue: () => Effect.die('No attempt reaches issuance') }),
        enrolledModuleCredentials([]),
      ),
    ),
    (fixtureServices) =>
      Effect.provideContext(
        issueStorefrontClientToken({
          authorization: Redacted.make(`Basic ${basicCredentials}`),
          limits: oneFailedAttempt,
          payload: { grant_type: 'client_credentials' },
          source: 'source-a',
        }),
        fixtureServices,
      ),
  );

it.effect('gives the failed-attempt slot back when a token request is interrupted before its outcome', () =>
  Effect.gen(function* releasesInterrupted() {
    const throttle = yield* makeStorefrontClientTokenThrottle;
    const checking = yield* Deferred.make<boolean>();
    const attempt = yield* tokenRequest(() => Deferred.succeed(checking, true).pipe(Effect.andThen(Effect.never))).pipe(
      Effect.provideService(StorefrontClientTokenThrottle, throttle),
      Effect.forkChild,
    );
    yield* Deferred.await(checking);
    yield* Fiber.interrupt(attempt);
    expect(Result.isSuccess(yield* Effect.result(throttle.reserveAttempt('source-a', oneFailedAttempt)))).toBe(true);
  }),
);

it.effect('keeps the failed-attempt slot of an invalid_client refusal', () =>
  Effect.gen(function* keepsRefused() {
    const throttle = yield* makeStorefrontClientTokenThrottle;
    const refusal = yield* tokenRequest(() => Effect.succeed({ providerKeyId: 'unbound-key' })).pipe(
      Effect.provideService(StorefrontClientTokenThrottle, throttle),
      Effect.flip,
    );
    expect(refusal).toMatchObject({ error: 'invalid_client' });
    const next = throttle.reserveAttempt('source-a', oneFailedAttempt);
    expect(Result.isFailure(yield* Effect.result(next))).toBe(true);
  }),
);
