import { PrincipalBindingMissingError, PrincipalResolver } from '@app/core-runtime';
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Option, Redacted, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { parseBasicClientCredentials } from '../../api/auth/storefront-client/basic-credentials.ts';
import { loadStorefrontClientBindings } from '../../api/auth/storefront-client/bindings.ts';
import {
  StorefrontClientAdmission,
  StorefrontClientRefused,
  StorefrontClientUnavailable,
  storefrontClientAdmissionOf,
} from '../../api/auth/storefront-client/admission.ts';
import type { StorefrontClientPorts } from '../../api/auth/storefront-client/admission.ts';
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

const tenantId = '50000000-0000-4000-8000-000000000001';
const otherTenantId = '50000000-0000-4000-8000-000000000002';
const principalId = '40000000-0000-4000-8000-000000000001';
const otherPrincipalId = '40000000-0000-4000-8000-000000000002';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const secondLegalEntityId = '30000000-0000-4000-8000-000000000002';
const authBindingId = '10000000-0000-4000-8000-000000000001';

const binding = { principalId, sellingLegalEntityIds: [legalEntityId], storefrontAppId: 'storefront-a', tenantId };

const configured = (bindings: Schema.Json) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({ ONTOS_STOREFRONT_CLIENT_BINDINGS: JSON.stringify(bindings) }),
  );

it.effect('reads the storefront client bindings, `[]` meaning no client is enrolled', () =>
  Effect.gen(function* readsBindings() {
    expect(yield* loadStorefrontClientBindings.pipe(configured([]))).toEqual([]);
    expect(yield* loadStorefrontClientBindings.pipe(configured([binding]))).toEqual([binding]);
  }),
);

it.effect('refuses an absent, malformed or ambiguous binding configuration', () =>
  Effect.gen(function* refusesBindings() {
    const secondApplication = { ...binding, principalId: otherPrincipalId, storefrontAppId: 'storefront-b' };
    const invalid: readonly Schema.Json[] = [
      {},
      [{ ...binding, principalId: 'not-a-uuid' }],
      [{ ...binding, tenantId: tenantId.toUpperCase().replace('5', 'A') }],
      [{ ...binding, sellingLegalEntityIds: [] }],
      [{ ...binding, sellingLegalEntityIds: [legalEntityId, legalEntityId] }],
      [{ ...binding, storefrontAppId: '' }],
      // A misspelt member is not silently ignored.
      [{ ...binding, channels: ['B2C'] }],
      // One Principal is one application.
      [binding, { ...secondApplication, principalId }],
      // One application of a Tenant has one client.
      [binding, { ...secondApplication, storefrontAppId: binding.storefrontAppId }],
    ];
    for (const value of invalid) {
      const outcome = yield* Effect.result(loadStorefrontClientBindings.pipe(configured(value)));
      expect(Result.isFailure(outcome), JSON.stringify(value)).toBe(true);
    }
    const absent = yield* Effect.result(
      loadStorefrontClientBindings.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
      ),
    );
    expect(Result.isFailure(absent)).toBe(true);
    // The same application identifier in another Tenant is another application.
    const twoTenants = [binding, { ...binding, principalId: otherPrincipalId, tenantId: otherTenantId }];
    expect(yield* loadStorefrontClientBindings.pipe(configured(twoTenants))).toEqual(twoTenants);
  }),
);

const ports = (overrides: Partial<StorefrontClientPorts> = {}): StorefrontClientPorts => ({
  companyActive: () => Effect.succeed(true),
  credential: () => Effect.succeed({ authBindingId, principalId, tenantId }),
  edgeModuleReadable: () => Effect.succeed(true),
  workload: () => Effect.succeed({ active: true, held: true }),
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
    const admission = storefrontClientAdmissionOf(ports());
    expect(yield* admission.requireCurrent(current).pipe(configured([binding]))).toEqual({
      legalEntityId,
      storefrontAppId: 'storefront-a',
    });
    const twoCompanies = { ...binding, sellingLegalEntityIds: [legalEntityId, secondLegalEntityId] };
    expect(
      yield* admission
        .requireCurrent({ ...current, legalEntityId: secondLegalEntityId })
        .pipe(configured([twoCompanies])),
    ).toEqual({ legalEntityId: secondLegalEntityId, storefrontAppId: 'storefront-a' });
    expect(yield* refusalOf(admission.requireCurrent(current).pipe(configured([twoCompanies])))).toBe(
      'company_required',
    );
  }),
);

it.effect('refuses every client fact that is not Current, and never turns an outage into a refusal', () =>
  Effect.gen(function* refusesNotCurrent() {
    const cases: readonly (readonly [string, Partial<StorefrontClientPorts>, object, Schema.Json])[] = [
      ['unbound', {}, current, []],
      ['unbound', {}, { principalId, tenantId: otherTenantId }, [binding]],
      ['unbound', {}, { ...current, storefrontAppId: 'storefront-b' }, [binding]],
      ['company_not_allowed', {}, { ...current, legalEntityId: secondLegalEntityId }, [binding]],
      ['workload', { workload: () => Effect.succeed({ active: false, held: true }) }, current, [binding]],
      ['company_inactive', { companyActive: () => Effect.succeed(false) }, current, [binding]],
      ['module_state', { edgeModuleReadable: () => Effect.succeed(false) }, current, [binding]],
      [
        'StorefrontClientUnavailable',
        { workload: () => Effect.fail(new StorefrontClientUnavailable({})) },
        current,
        [binding],
      ],
      ['StorefrontClientUnavailable', {}, current, 'not-a-list'],
    ];
    for (const [expected, overrides, input, bindings] of cases) {
      const admission = storefrontClientAdmissionOf(ports(overrides));
      expect(
        yield* refusalOf(admission.requireCurrent({ ...current, ...input }).pipe(configured(bindings))),
        expected,
      ).toBe(expected);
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
    yield* admission.requireCurrentAccessToken(accessTokenPrincipal, 1).pipe(configured([binding]));
    expect(requested).toEqual(['key-a']);
    expect(
      yield* refusalOf(
        admission
          .requireCurrentAccessToken({ ...accessTokenPrincipal, authBindingId: otherPrincipalId }, 1)
          .pipe(configured([binding])),
      ),
    ).toBe('credential');
    expect(
      yield* refusalOf(
        admission
          .requireCurrentAccessToken({ ...accessTokenPrincipal, authContextRef: 'better-auth-session:a' }, 1)
          .pipe(configured([binding])),
      ),
    ).toBe('credential');
    expect(
      yield* refusalOf(
        admission
          .requireCurrentAccessToken({ ...accessTokenPrincipal, trustedStorefrontId: 'storefront-b' }, 1)
          .pipe(configured([binding])),
      ),
    ).toBe('unbound');
    // A binding that no longer lists the token's company stops the token.
    expect(
      yield* refusalOf(
        admission
          .requireCurrentAccessToken(accessTokenPrincipal, 1)
          .pipe(configured([{ ...binding, sellingLegalEntityIds: [secondLegalEntityId] }])),
      ),
    ).toBe('company_not_allowed');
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
    yield* throttle.reserveAttempt('source-a', limits);
    yield* throttle.reserveAttempt('source-a', limits);
    expect(Result.isFailure(yield* Effect.result(throttle.reserveAttempt('source-a', limits)))).toBe(true);
    yield* throttle.reserveAttempt('source-b', limits);
    yield* TestClock.adjust('61 seconds');
    yield* throttle.reserveAttempt('source-a', limits);
  }),
);

const oneFailedAttempt = { ...limits, failedAttemptsPerSource: 1 };

const basicCredentials = Buffer.from(`${principalId}:secret`).toString('base64');

/** One token request, of which only the throttle, the key check and the Principal lookup are reached. */
const tokenRequest = (verify: ApiKeyServiceContract['verify']) =>
  issueStorefrontClientToken({
    authorization: Redacted.make(`Basic ${basicCredentials}`),
    limits: oneFailedAttempt,
    payload: { grant_type: 'client_credentials' },
    source: 'source-a',
  }).pipe(
    Effect.provide(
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
        Layer.succeed(GatewayIssuer, { issue: () => Effect.die('No attempt reaches issuance') }),
      ),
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
