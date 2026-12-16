import { expect, it } from 'effect-rstest';

import {
  HostAdmissionUnavailableError,
  approvedPublicUrl,
  hostResolutionFromRegistry,
} from '@app/storefront-foundation/host';
import { StorefrontApplicationHostsResponseSchema } from '@app/storefront-registry-contracts/storefront-application-hosts';
import type { StorefrontApplicationHostsResponse } from '@app/storefront-registry-contracts/storefront-application-hosts';
import {
  HostResolutionSchema,
  NormalizedHostSchema,
  NormalizedPathSchema,
  StorefrontApplicationIdentitySchema,
} from '@app/storefront-url-contracts';
import type { HostResolution } from '@app/storefront-url-contracts';
import { Result, Schema } from 'effect';

import { identity, multilingualProfile, otherApplicationUuid, otherTenantId } from './support/host-fixtures.ts';

const profile = multilingualProfile();
const application = Schema.decodeUnknownSync(StorefrontApplicationIdentitySchema)(identity);
const decodeHost = Schema.decodeSync(NormalizedHostSchema);
const decodePath = Schema.decodeSync(NormalizedPathSchema);
const decodeAnswer = Schema.decodeUnknownSync(StorefrontApplicationHostsResponseSchema);
const decodeResolution = Schema.decodeUnknownSync(HostResolutionSchema);

type Lifecycle = Extract<StorefrontApplicationHostsResponse, { readonly outcome: 'BOUND' }>['lifecycle'];
interface Listing {
  readonly host: string;
  readonly revision: number;
  readonly state: 'CURRENT' | 'RELEASED';
}
interface AnswerOptions {
  readonly lifecycle?: Lifecycle;
  readonly storefrontAppId?: string;
  readonly storefrontApplicationId?: string;
  readonly tenantId?: string;
}

const servedHost = 'obchod.example.test';
const answerAbout = (hosts: readonly Listing[], options: AnswerOptions = {}) =>
  decodeAnswer({
    hosts,
    lifecycle: options.lifecycle ?? 'ACTIVE',
    outcome: 'BOUND',
    storefrontAppId: options.storefrontAppId ?? identity.storefrontAppId,
    storefrontApplicationId: options.storefrontApplicationId ?? identity.storefrontApplicationId,
    tenantId: options.tenantId ?? identity.tenantId,
  });

const resolve = (answer: StorefrontApplicationHostsResponse, name = servedHost) =>
  hostResolutionFromRegistry({ answer, application, host: decodeHost(name) });
const resolution = (answer: StorefrontApplicationHostsResponse, name = servedHost): HostResolution =>
  Result.getOrThrow(resolve(answer, name));

const current: Listing = { host: servedHost, revision: 3, state: 'CURRENT' };
const bound = resolution(answerAbout([current]));

it('binds a current host of an active application to a current-only binding of the profile application', () => {
  expect(bound).toEqual({
    binding: { application, bindingRevision: 3, host: servedHost, state: 'CURRENT' },
    outcome: 'BOUND',
  });
});

it('reads a host the application does not list as unknown, whoever else may hold it', () => {
  expect(resolution(answerAbout([current]), 'jiny.example.test')).toEqual({ outcome: 'UNKNOWN_HOST' });
  expect(resolution(answerAbout([]))).toEqual({ outcome: 'UNKNOWN_HOST' });
});

it('does not admit a released host and does not free it', () => {
  expect(resolution(answerAbout([{ ...current, revision: 4, state: 'RELEASED' }]))).toEqual({
    outcome: 'NOT_CURRENT',
    reason: 'BINDING_RELEASED',
  });
});

it('does not admit any host of an application that is not active, and says which lifecycle it is', () => {
  expect(resolution(answerAbout([current], { lifecycle: 'SUSPENDED' }))).toEqual({
    outcome: 'NOT_CURRENT',
    reason: 'APPLICATION_SUSPENDED',
  });
  for (const lifecycle of ['DRAFT', 'RETIRED', 'NOT_EFFECTIVE'] as const) {
    expect(resolution(answerAbout([current], { lifecycle }))).toEqual({
      lifecycle,
      outcome: 'NOT_CURRENT',
      reason: 'APPLICATION_NOT_ACTIVE',
    });
  }
});

it('keeps a permanently retired application apart from one that may serve again', () => {
  const kinds = (['SUSPENDED', 'DRAFT', 'RETIRED', 'NOT_EFFECTIVE'] as const).map((lifecycle) =>
    JSON.stringify(resolution(answerAbout([current], { lifecycle }))),
  );
  expect(new Set(kinds).size).toBe(4);
});

it('refuses to choose between two listings of one host', () => {
  expect(resolution(answerAbout([current, { ...current, revision: 4 }]))).toEqual({ outcome: 'CONFLICT' });
});

it('fails closed when the Registry cannot answer, has no binding, or answers about another application', () => {
  for (const answer of [
    decodeAnswer({ outcome: 'UNAVAILABLE', retryable: true }),
    decodeAnswer({ outcome: 'NOT_BOUND' }),
    answerAbout([current], { storefrontApplicationId: otherApplicationUuid }),
    answerAbout([current], { storefrontAppId: 'another-shop' }),
    answerAbout([current], { tenantId: otherTenantId }),
  ]) {
    const result = resolve(answer);
    expect(Result.isFailure(result) && Schema.is(HostAdmissionUnavailableError)(result.failure)).toBe(true);
  }
});

it('compares the Tenant, the declared application id and the Registry UUID, each on its own', () => {
  for (const [leg, options] of [
    ['Tenant', { tenantId: otherTenantId }],
    ['declared application id', { storefrontAppId: 'another-shop' }],
    ['Registry UUID', { storefrontApplicationId: otherApplicationUuid }],
  ] as const) {
    const result = resolve(answerAbout([current], options));
    expect(Result.isFailure(result), leg).toBe(true);
    expect(Result.isFailure(result) && result.failure.reason, leg).toContain('another Tenant or application');
  }
  expect(Result.isSuccess(resolve(answerAbout([current])))).toBe(true);
});

it('refuses an answer that does not state its Tenant, so the Tenant is never assumed from the profile', () => {
  const withoutTenant = {
    hosts: [current],
    lifecycle: 'ACTIVE',
    outcome: 'BOUND',
    storefrontAppId: identity.storefrontAppId,
    storefrontApplicationId: identity.storefrontApplicationId,
  };
  expect(() => decodeAnswer(withoutTenant)).toThrow();
});

const urlOf = (outcome: HostResolution, target = '/produkt/mleko') => {
  const result = approvedPublicUrl({ path: decodePath(target), profile, resolution: outcome });
  return Result.isSuccess(result) ? result.success : result.failure.reason;
};

it('builds an absolute URL only from a bound resolution, on the scheme and port the profile approved', () => {
  expect(urlOf(bound)).toBe('https://obchod.example.test/produkt/mleko');
  expect(urlOf(bound, '/')).toBe('https://obchod.example.test/');
});

it('builds no URL from an unknown, released, suspended or conflicting host', () => {
  for (const outcome of [
    { outcome: 'UNKNOWN_HOST' },
    { outcome: 'CONFLICT' },
    { outcome: 'NOT_CURRENT', reason: 'BINDING_RELEASED' },
    { outcome: 'NOT_CURRENT', reason: 'APPLICATION_SUSPENDED' },
    { lifecycle: 'RETIRED', outcome: 'NOT_CURRENT', reason: 'APPLICATION_NOT_ACTIVE' },
  ]) {
    expect(urlOf(decodeResolution(outcome))).toBe('HOST_NOT_BOUND');
  }
});

const boundTo = (binding: { readonly application?: object; readonly host?: string }) =>
  decodeResolution({
    binding: {
      application,
      bindingRevision: 3,
      host: servedHost,
      state: 'CURRENT',
      ...binding,
    },
    outcome: 'BOUND',
  });

it('builds no URL from a binding of another application or Tenant, or on a host the profile does not approve', () => {
  expect(urlOf(boundTo({ application: { ...application, tenantId: otherTenantId } }))).toBe('WRONG_APPLICATION');
  expect(urlOf(boundTo({ application: { ...application, storefrontApplicationId: otherApplicationUuid } }))).toBe(
    'WRONG_APPLICATION',
  );
  expect(urlOf(boundTo({ host: 'neschvaleny.example.test' }))).toBe('HOST_NOT_APPROVED');
});
