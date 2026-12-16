import { Cause, Effect, Exit, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../apps/shell-super-app/shared/browser-api.ts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { withOwnerApiKey } from './storefront.mts';

const runId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const authBindingId = '2324e814-2274-41bc-92bf-10803cb30c8a';
const shellOrigin = 'https://shell.invalid';
const issue = '/auth/identity/api-keys/self';
const revoke = `${issue}/status`;
const defect = 'publication failed';

const exercise = (scenario: 'defect' | 'pending' | 'lost reply') =>
  Effect.gen(function* exerciseLifecycle() {
    const calls: string[] = [];
    const keys: Redacted.Redacted[] = [];
    const bodies: Schema.JsonObject[] = [];
    const http = HttpClient.make((request, url) =>
      Effect.sync(() => {
        calls.push(url.pathname);
        if (Predicate.isTagged(request.body, 'Uint8Array')) {
          bodies.push(
            Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
              new TextDecoder().decode(request.body.body),
            ),
          );
        }
        const lifecycle = {
          authBindingId,
          cleanupPending: false,
          createdAt: '2026-01-01T00:00:00Z',
          enabled: true,
          expiresAt: null,
          name: null,
          start: null,
        };
        if (url.pathname === revoke) {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ ...lifecycle, cleanupPending: scenario === 'pending', enabled: false }),
          );
        }
        const response =
          scenario === 'lost reply'
            ? new Response(null, { status: 503 })
            : Response.json({ ...lifecycle, secret: 'offline-only' });
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    const client = yield* HttpApiClient.make(ShellAuthenticationApi, { baseUrl: shellOrigin }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const session = {
      client,
      compositionRevision: 'offline',
      email: 'owner@example.invalid',
      principalId: 'owner',
      shellOrigin,
      tenantId: 'tenant',
    };
    const exit = yield* Effect.exit(
      withOwnerApiKey(runId, session, (key) => {
        keys.push(key);
        return scenario === 'defect' ? Effect.die(defect) : Effect.succeed('published');
      }),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return { bodies, calls, checks, exit, keys };
  }).pipe(Effect.provide(ProofRecorderLive));

it.effect('revokes the issued binding and wipes the key on a publication defect', () =>
  Effect.gen(function* revokeAfterDefect() {
    const { bodies, calls, exit, keys } = yield* exercise('defect');
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(calls).toEqual([issue, revoke]);
    expect(bodies[1]).toMatchObject({ authBindingId, expectedStatus: 'active', newStatus: 'revoked' });
    expect(keys).toHaveLength(1);
    for (const key of keys) {
      expect(() => Redacted.value(key)).toThrow();
    }
  }),
);

it.effect('records failed cleanup when publication succeeds but revocation is pending', () =>
  Effect.gen(function* rejectPendingCleanup() {
    const { calls, checks, exit, keys } = yield* exercise('pending');
    expect(exit).toEqual(Exit.succeed('published'));
    expect(keys).toHaveLength(1);
    expect(calls).toEqual([issue, revoke]);
    expect(checks).toMatchObject([{ phase: 'cleanup', step: 'owner api key revoke', verdict: 'FAIL' }]);
    expect(checks[0]?.fields['problem']).toContain('cleanup unconfirmed');
  }),
);

it.effect('reports unconfirmed cleanup without issuing again after a lost acquisition reply', () =>
  Effect.gen(function* refuseLostReply() {
    const { calls, checks, exit, keys } = yield* exercise('lost reply');
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([issue]);
    expect(keys).toHaveLength(0);
    expect(checks).toMatchObject([{ phase: 'cleanup', step: 'owner api key revoke', verdict: 'FAIL' }]);
    expect(checks[0]?.fields['problem']).toContain('cleanup unconfirmed');
  }),
);
