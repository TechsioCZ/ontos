import { Effect, Redacted, Result } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { signInPerson } from './portal.mts';
import { verifyBusinessBuyer, resolveBusinessPeople } from './business-provision.mts';

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const portal = {
  authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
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
      if (path.endsWith('/sign-in/email')) {
        index += 1;
      }
      const session = {
        authenticationNamespaceId,
        expiresAt: '2099-01-01T00:00:00.000Z',
        providerSubjectId: `private-${mode === 'subject' ? 1 : index}`,
        sessionRef: `better-auth-session:${authenticationNamespaceId}:${index}`,
        subjectType: 'user',
      };
      if (path.endsWith('/sign-in/email')) {
        return Response.json(
          { outcome: 'SESSION_CREATED', session },
          { headers: { 'set-cookie': `__Secure-commerce-portal.session_token=${index}; Secure; HttpOnly; Path=/` } },
        );
      }
      if (path.endsWith('/get-session')) {
        return Response.json({ session, state: 'authenticated' });
      }
      if (path.endsWith('/sign-out')) {
        closed.push(request.headers.get('cookie') ?? '');
        return Response.json({ outcome: mode === 'logout' ? 'FAILED' : 'SESSION_REVOKED' });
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
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    if (mode === 'rebound' || mode === 'same') {
      const { buyerA } = Result.getOrThrow(result);
      index = 1;
      const verified = yield* signInPerson(portal, person(2)).pipe(
        Effect.flatMap((login) => verifyBusinessBuyer(authority, buyerA, login)),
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
