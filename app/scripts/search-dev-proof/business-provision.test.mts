import { NodeFileSystem } from '@effect/platform-node';
import {
  account as edgeAccount,
  accountPath as edgeAccountPath,
  created as edgeCreated,
  loginPath as edgeLoginPath,
  logoutPath as edgeLogoutPath,
  privateReceipt as edgePrivateReceipt,
  revoked as edgeRevoked,
} from './business-portal.fixture.mts';
import { Effect, Redacted, Result } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { signInPerson } from './portal.mts';
import { verifyBusinessBuyer, resolveBusinessPeople } from './business-provision.mts';

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const portal = {
  authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
  bearer: Redacted.make('business-client'),
  channel: 'B2B' as const,
  tenantId: id(1),
  trustedOrigin: 'https://shop.invalid',
};
const authority = {
  apiKey: Redacted.make('resolve-secret'),
  compositionRevision: 'a'.repeat(64),
  portal,
  shellOrigin: 'https://shell.invalid',
  tenantId: id(1),
};
const person = (n: number) => ({ email: `private-${n}@example.invalid`, password: Redacted.make('private') });
const authenticationNamespaceId = 'ontos.commerce.portal.better-auth.v1';
const exercise = (mode: string) =>
  Effect.gen(function* simulate() {
    let index = 0;
    const closed: string[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if ([edgeLoginPath, edgeAccountPath, edgeLogoutPath].includes(path)) {
        expect(request.headers.get('authorization')).toBe('Bearer business-client');
        expect(request.headers.get('ontos-channel')).toBe('B2B');
        expect(request.headers.has('x-api-key')).toBe(false);
      }
      if (path === edgeLoginPath) {
        index += 1;
      }
      const subject = `private-${mode === 'subject' ? 1 : index}`;
      if (path === edgeLoginPath) {
        return edgeCreated(`__Secure-commerce-portal.session_token=${index}`);
      }
      if (path === edgeAccountPath) {
        return edgeAccount(subject, mode === 'missing' ? id(99) : authority.tenantId);
      }
      if (path.endsWith('/get-session')) {
        return edgePrivateReceipt(subject);
      }
      if (path === edgeLogoutPath) {
        closed.push(request.headers.get('ontos-customer-session') ?? '');
        return mode === 'logout' ? new Response(null, { status: 503 }) : edgeRevoked();
      }
      if (mode === 'refusal' && index === 2) {
        return new Response(null, { status: 403 });
      }
      return Response.json({
        authBindingId: id(index + 10),
        authenticationNamespaceId,
        bindingRevision: 1,
        bindingStatus: 'active',
        outcome: 'RESOLVED',
        principalId:
          mode === 'owner'
            ? id(2)
            : id(mode === 'duplicate' || (mode === 'rebound' && closed.length === 3) ? 4 : index + 3),
        tenantId: authority.tenantId,
      });
    };
    const result = yield* resolveBusinessPeople(authority, [person(1), person(2), person(3)], id(2), id(3)).pipe(
      Effect.result,
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    if (mode === 'rebound' || mode === 'same') {
      const { buyerA } = Result.getOrThrow(result);
      index = 1;
      const verified = yield* signInPerson(portal, person(2)).pipe(
        Effect.flatMap((login) => verifyBusinessBuyer(authority, buyerA, login)),
        Effect.provide(NodeFileSystem.layer),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
      expect(verified).toBe(mode === 'same');
    }
    return { closed, result };
  });
it.effect('binds three independent people and revokes each identity session before continuing', () =>
  Effect.gen(function* test() {
    const { closed, result } = yield* exercise('ok');
    expect(closed).toEqual([1, 2, 3].map((n) => `__Secure-commerce-portal.session_token=${n}`));
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(Object.values(result.success).map((b) => b.recipient.principalId)).toEqual([id(4), id(5), id(6)]);
    }
  }),
);
it.effect('fails closed on aliasing, refusal or unconfirmed logout without exposing identities', () =>
  Effect.gen(function* test() {
    for (const [mode, count] of [
      ['owner', 3],
      ['duplicate', 3],
      ['subject', 3],
      ['missing', 1],
      ['refusal', 2],
      ['logout', 1],
    ] as const) {
      const { closed, result } = yield* exercise(mode);
      expect(closed).toHaveLength(count);
      expect(Result.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  }),
);

it.effect('rejects a changed Core principal even when the buyer portal subject is unchanged', () =>
  Effect.gen(function* checkBinding() {
    yield* exercise('same');
    yield* exercise('rebound');
  }),
);
