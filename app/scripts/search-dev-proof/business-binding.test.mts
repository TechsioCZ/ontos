import { Layer, Effect, Redacted, Result } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { resolveBusinessBinding } from './business-binding.mts';
import { signInPerson } from './portal.mts';

const shellOrigin = 'https://shell.invalid';
const portal = {
  authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
  trustedOrigin: 'https://shop.invalid',
};
const tenantId = 'b0000000-0000-4000-8000-000000000001';
const compositionRevision = 'a'.repeat(64);
const authority = { apiKey: Redacted.make('resolve-secret'), compositionRevision, portal, shellOrigin, tenantId };
const authenticationNamespaceId = 'ontos.commerce.portal.better-auth.v1';
const session = {
  authenticationNamespaceId,
  expiresAt: '2099-01-01T00:00:00.000Z',
  providerSubjectId: 'private-person',
  sessionRef: `better-auth-session:${authenticationNamespaceId}:private-reference`,
  subjectType: 'user',
};
const binding = {
  authBindingId: 'b0000000-0000-4000-8000-000000000002',
  authenticationNamespaceId,
  bindingRevision: 1,
  bindingStatus: 'active',
  outcome: 'RESOLVED',
  principalId: 'b0000000-0000-4000-8000-000000000003',
  tenantId,
};
const cookie = '__Secure-commerce-portal.session_token=private-cookie';
interface Changes {
  readonly anonymous?: boolean;
  readonly auth?: Partial<typeof authority>;
  readonly login?: object;
  readonly missingCookie?: boolean;
  readonly read?: object;
  readonly resolved?: object;
  readonly status?: number;
}
const attempt = (changes: Changes = {}) =>
  Effect.gen(function* run() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      if (request.url === `${portal.authBaseUrl}/sign-in/email`) {
        return Response.json(
          { outcome: 'SESSION_CREATED', session: { ...session, ...changes.login } },
          { headers: changes.missingCookie === true ? {} : { 'set-cookie': `${cookie}; Secure; HttpOnly; Path=/` } },
        );
      }
      if (request.url === `${portal.authBaseUrl}/get-session`) {
        return Response.json(
          changes.anonymous === true
            ? { state: 'anonymous' }
            : { session: { ...session, ...changes.read }, state: 'authenticated' },
        );
      }
      return Response.json({ ...binding, ...changes.resolved }, { status: changes.status ?? 200 });
    };
    const result = yield* signInPerson(portal, {
      email: 'person@example.invalid',
      password: Redacted.make('private-password'),
    }).pipe(
      Effect.flatMap((login) => resolveBusinessBinding({ ...authority, ...changes.auth }, login)),
      Effect.result,
      Effect.provideContext(yield* Layer.build(FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    return { calls, result };
  });
it.effect('proves cookie possession at the portal and resolves only its exact subject at Shell', () =>
  Effect.gen(function* test() {
    const { calls, result } = yield* attempt();
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.recipient).toEqual({ principalId: binding.principalId, tenantId });
      expect(Redacted.value(result.success.subject)).toBe(session.providerSubjectId);
    }
    const [, read, resolve] = calls;
    expect(calls).toHaveLength(3);
    expect(read?.method).toBe('GET');
    expect(read?.headers.get('cookie')).toBe(cookie);
    expect(read?.headers.has('x-api-key')).toBe(false);
    expect(resolve?.url).toBe(`${shellOrigin}/shell-super-app-api/auth/identity/external/resolve`);
    expect(resolve?.headers.has('cookie')).toBe(false);
    expect(resolve?.headers.get('x-api-key')).toBe('resolve-secret');
    expect(resolve?.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
    expect([read?.redirect, resolve?.redirect]).toEqual(['error', 'manual']);
    if (resolve) {
      expect(yield* Effect.promise(() => resolve.json())).toEqual({
        authenticationNamespaceId,
        authenticationRef: session.sessionRef,
        compositionRevision,
        providerSubjectId: session.providerSubjectId,
        subjectType: 'user',
      });
    }
  }),
);
it.effect(
  'rejects missing authority, redirected destinations and absent or inconsistent session evidence before resolution',
  () =>
    Effect.gen(function* test() {
      for (const changes of [
        { auth: { shellOrigin: 'https://other.invalid' } },
        { auth: { apiKey: Redacted.make('') } },
        { auth: { shellOrigin: 'https://shell.invalid@other.invalid' } },
        { auth: { portal: { ...portal, authBaseUrl: 'https://other.invalid/api/portal-auth' } } },
        { auth: { compositionRevision: '' } },
        { anonymous: true },
        { missingCookie: true },
        { login: { sessionRef: null } },
        { login: { expiresAt: '1970-01-01T00:00:00.000Z' } },
        { read: { authenticationNamespaceId: 'foreign' } },
        { read: { subjectType: 'api_key' } },
        { read: { providerSubjectId: 'other' } },
        { read: { sessionRef: `${session.sessionRef}2` } },
        { read: { expiresAt: '2098-01-01T00:00:00.000Z' } },
      ]) {
        const { calls, result } = yield* attempt(changes);
        expect(Result.isFailure(result)).toBe(true);
        expect(calls.length).toBeLessThan(3);
      }
    }),
);
it.effect('rejects foreign, inactive, malformed and refused bindings without exposing private evidence', () =>
  Effect.gen(function* test() {
    for (const changes of [
      { resolved: { detail: 'resolve-secret private-person' }, status: 403 },
      { resolved: { tenantId: binding.principalId } },
      { resolved: { authenticationNamespaceId: 'foreign' } },
      { resolved: { bindingStatus: 'disabled' } },
      { resolved: { outcome: 'NOT_FOUND' } },
      { resolved: { bindingRevision: 0 } },
      { resolved: { authBindingId: 'bad' } },
      { resolved: { principalId: 'bad' } },
    ]) {
      const { calls, result } = yield* attempt(changes);
      expect(calls).toHaveLength(3);
      expect(Result.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/private-|resolve-secret|b0000000/u);
    }
  }),
);
