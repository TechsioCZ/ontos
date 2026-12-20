import { Effect, Option, Redacted, Result } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { resolveBusinessBinding } from './business-binding.mts';
import { verifiedSessionExpiry } from './private-session.mts';
import { NodeFileSystem } from '@effect/platform-node';
import { readHostedUnits } from '../zerops/hosted-units.mts';

const shellOrigin = 'https://shell.invalid';
const portal = {
  authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
  trustedOrigin: 'https://shop.invalid',
};
const tenantId = 'b0000000-0000-4000-8000-000000000001';
const compositionRevision = 'a'.repeat(64);
const authority = { apiKey: Redacted.make('resolve-secret'), compositionRevision, portal, shellOrigin, tenantId };
const authenticationNamespaceId = 'ontos.commerce.portal.better-auth.v1';
const timestamp = '2026-01-01T00:00:00.000Z';
const session = {
  authenticatedAt: timestamp,
  authenticationNamespaceId,
  createdAt: timestamp,
  expiresAt: '2099-01-01T00:00:00.000Z',
  policyVersion: '1',
  providerSubjectId: 'private-person',
  sessionRef: `better-auth-session:${authenticationNamespaceId}:private-reference`,
  subjectType: 'user',
  updatedAt: timestamp,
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
  readonly cookie?: string;
  readonly loginStatus?: number;
  readonly missingCookie?: boolean;
  readonly read?: object;
  readonly readStatus?: number;
  readonly resolved?: object;
  readonly status?: number;
}
const attempt = (changes: Changes = {}) =>
  Effect.gen(function* run() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      if (request.method === 'GET') {
        return Response.json(
          changes.anonymous === true
            ? { state: 'anonymous' }
            : {
                account: { email: 'private-email', name: 'private-name' },
                session: { ...session, ...changes.read },
                state: 'authenticated',
              },
          { status: changes.readStatus ?? 200 },
        );
      }
      return Response.json({ ...binding, ...changes.resolved }, { status: changes.status ?? 200 });
    };
    const result = yield* resolveBusinessBinding(
      { ...authority, ...changes.auth },
      {
        authBaseUrl: portal.authBaseUrl,
        session: changes.missingCookie === true ? Option.none() : Option.some(Redacted.make(changes.cookie ?? cookie)),
        status: changes.loginStatus ?? 201,
        subject: Option.some(Redacted.make(session.providerSubjectId)),
      },
    ).pipe(
      Effect.provide(NodeFileSystem.layer),
      Effect.result,
      Effect.provide(FetchHttpClient.layer),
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
    const [read, resolve] = calls;
    const units = yield* readHostedUnits.pipe(Effect.provide(NodeFileSystem.layer));
    const owner = units.find(({ id }) => id === 'commerce-customer-context');
    expect(read?.url).toBe(
      `http://127.0.0.1:${String(owner?.port)}/commerce-customer-context-api/api/portal-auth/get-session`,
    );
    expect(read?.headers.get('origin')).toBe(portal.trustedOrigin);
    expect(calls).toHaveLength(2);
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
        { cookie: `${cookie}; second=bad` },
        { loginStatus: 200 },
        { loginStatus: 202 },
        { readStatus: 201 },
        { readStatus: 307 },
        { readStatus: 403 },
        { read: { sessionRef: null } },
        { read: { expiresAt: '1970-01-01T00:00:00.000Z' } },
        { read: { authenticationNamespaceId: 'foreign' } },
        { read: { subjectType: 'api_key' } },
        { read: { providerSubjectId: 'other' } },
        { read: { sessionRef: 'foreign:session' } },
        { read: { expiresAt: null } },
      ]) {
        const { calls, result } = yield* attempt(changes);
        expect(Result.isFailure(result)).toBe(true);
        expect(calls.length).toBeLessThan(2);
      }
    }),
);
it.effect('rejects foreign, inactive, malformed and refused bindings without exposing private evidence', () =>
  Effect.gen(function* test() {
    for (const changes of [
      { status: 307 },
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
      expect(calls).toHaveLength(2);
      expect(Result.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/private-|resolve-secret|b0000000/u);
    }
  }),
);

it.effect('returns only redacted owner expiry for the matching signed-in customer', () =>
  Effect.gen(function* test() {
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.redirect).toBe('error');
      expect(request.headers.get('cookie')).toBe(cookie);
      expect(request.headers.get('origin')).toBe(portal.trustedOrigin);
      return Response.json({
        account: { email: 'private-email', name: 'private-name' },
        session,
        state: 'authenticated',
      });
    };
    const read = (subject: string) =>
      verifiedSessionExpiry(Redacted.make(cookie), Redacted.make(subject), portal.trustedOrigin).pipe(
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
    const expiry = yield* read(session.providerSubjectId);
    expect(Redacted.value(expiry)).toBe(Date.parse(session.expiresAt));
    const wrong = yield* Effect.result(read('private-other'));
    expect(Result.isFailure(wrong)).toBe(true);
    expect(JSON.stringify({ expiry, wrong })).not.toMatch(/private-|2099|better-auth-session/u);
  }),
);
