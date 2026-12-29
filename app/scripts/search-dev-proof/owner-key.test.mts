import { Cause, Effect, Exit, Fiber, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../apps/shell-super-app/shared/browser-api.ts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { publishAssortment, withOwnerApiKey } from './storefront.mts';

const runId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const authBindingId = '2324e814-2274-41bc-92bf-10803cb30c8a';
const shellOrigin = 'https://shell.invalid';
const issue = '/auth/identity/api-keys/self';
const revoke = `${issue}/status`;
const defect = new Error(`publication failed: offline-only ${runId} ${authBindingId}`);

const expectWiped = (keys: readonly Redacted.Redacted[]) => {
  expect(keys).toHaveLength(1);
  for (const key of keys) {
    expect(() => Redacted.value(key)).toThrow();
  }
};

const lostReply = 'lost reply';
const issueTimeout = 'issue timeout';
const publishTimeout = 'publish timeout';
const revokeTimeout = 'revoke timeout';
const ruleThrow = 'rule throw';
const typedFailure = 'typed failure';
const Scenario = Schema.Literals([
  'defect',
  'construction',
  ruleThrow,
  typedFailure,
  'interrupt',
  'pending',
  'both',
  lostReply,
  issueTimeout,
  publishTimeout,
  revokeTimeout,
]);
const revokeStep = 'owner api key revoke';
const unconfirmed = 'cleanup unconfirmed';

const exercise = (scenario: typeof Scenario.Type) =>
  Effect.gen(function* exerciseLifecycle() {
    const calls: string[] = [];
    const keys: Redacted.Redacted[] = [];
    const bodies: Schema.JsonObject[] = [];
    const http = HttpClient.make((request, url) =>
      Effect.gen(function* serveRequest() {
        calls.push(url.pathname);
        if (
          (url.pathname === issue && scenario === issueTimeout) ||
          (url.pathname === revoke && scenario === revokeTimeout)
        ) {
          return yield* Effect.never;
        }
        if (Predicate.isTagged(request.body, 'Uint8Array')) {
          bodies.push(
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(
              new TextDecoder().decode(request.body.body),
            ).pipe(Effect.orDie),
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
            Response.json({
              ...lifecycle,
              cleanupPending: scenario === 'pending' || scenario === 'both',
              enabled: false,
            }),
          );
        }
        const response =
          scenario === lostReply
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
    const operation = yield* Effect.forkChild(
      withOwnerApiKey(runId, session, (key) => {
        keys.push(key);
        if (scenario === 'construction') {
          return Effect.succeed(Schema.decodeUnknownSync(Schema.String)(null));
        }
        return publishAssortment(
          () => {
            if (scenario === ruleThrow) {
              throw defect;
            }
            return Effect.succeed('revision');
          },
          (rule) => {
            expect(rule).toBe('revision');
            if (scenario === 'interrupt' || scenario === publishTimeout) {
              return Effect.never;
            }
            if (scenario === typedFailure || scenario === 'both') {
              return Effect.fail(defect);
            }
            return scenario === 'defect' ? Effect.die(defect) : Effect.succeed('published');
          },
        );
      }),
    );
    if (scenario === 'interrupt') {
      yield* TestClock.adjust('0 seconds');
      expect(keys).toHaveLength(1);
      yield* Fiber.interrupt(operation);
    } else if (scenario.endsWith('timeout')) {
      yield* TestClock.adjust(scenario === publishTimeout ? '45 seconds' : '15 seconds');
    }
    const exit = yield* Fiber.await(operation);
    const checks = yield* (yield* ProofRecorder).checks;
    return { bodies, calls, checks, exit, keys };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

it.effect('revokes the issued binding and wipes the key on a publication defect', () =>
  Effect.gen(function* revokeAfterDefect() {
    for (const [scenario, step] of [
      [ruleThrow, 'assortment create rule'],
      ['defect', 'assortment create binding'],
    ] as const) {
      const { bodies, calls, checks, exit, keys } = yield* exercise(scenario);
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      expect(checks).toEqual([{ fields: {}, phase: 'storefront', step, verdict: 'BLOCKED' }]);
      expect(calls).toEqual([issue, revoke]);
      expect(bodies[1]).toMatchObject({ authBindingId, expectedStatus: 'active', newStatus: 'revoked' });
      expectWiped(keys);
    }
  }),
);

it.effect('retains the complete publication cause even if recording the defect fails', () =>
  Effect.gen(function* recorderFailure() {
    const original = Cause.combine(Cause.die(defect), Cause.die(new Error('second defect')));
    const exit = yield* publishAssortment(
      () => Effect.succeed('revision'),
      () => Effect.failCause(original),
    ).pipe(
      Effect.updateService(ProofRecorder, (recorder) => ({
        ...recorder,
        add: () => Effect.die(new Error('recording failed')),
      })),
      Effect.exit,
    );
    expect(exit).toEqual(Exit.failCause(original));
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('preserves typed publication failures without recording a defect', () =>
  Effect.gen(function* typedPublicationFailure() {
    const { calls, checks, exit, keys } = yield* exercise(typedFailure);
    expect(exit).toEqual(Exit.fail(defect));
    expect(checks).toEqual([]);
    expect(calls).toEqual([issue, revoke]);
    expectWiped(keys);
  }),
);

it.effect('records failed cleanup when publication succeeds but revocation is pending', () =>
  Effect.gen(function* rejectPendingCleanup() {
    const { calls, checks, exit, keys } = yield* exercise('pending');
    expect(Exit.isFailure(exit)).toBe(true);
    expectWiped(keys);
    expect(calls).toEqual([issue, revoke]);
    expect(checks).toMatchObject([{ phase: 'cleanup', step: revokeStep, verdict: 'FAIL' }]);
    expect(checks[0]?.fields['problem']).toContain(unconfirmed);
  }),
);

it.effect('reports unconfirmed cleanup without issuing again after a lost acquisition reply', () =>
  Effect.gen(function* refuseLostReply() {
    const { calls, checks, exit, keys } = yield* exercise(lostReply);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([issue]);
    expect(keys).toHaveLength(0);
    expect(checks).toMatchObject([{ phase: 'cleanup', step: revokeStep, verdict: 'FAIL' }]);
    expect(checks[0]?.fields['problem']).toContain(unconfirmed);
  }),
);

it.effect('revokes and wipes even when building the publication effect throws synchronously', () =>
  Effect.gen(function* revokeOnConstructionFailure() {
    const { calls, exit, keys } = yield* exercise('construction');
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(calls).toEqual([issue, revoke]);
    expectWiped(keys);
  }),
);

it.effect('releases the binding on interruption or timeout of a stalled publication', () =>
  Effect.gen(function* releaseStalledPublication() {
    for (const scenario of ['interrupt', publishTimeout] as const) {
      const { calls, checks, exit, keys } = yield* exercise(scenario);
      expect(
        Exit.isFailure(exit) &&
          (scenario === 'interrupt' ? Cause.hasInterrupts(exit.cause) : Cause.hasFails(exit.cause)),
      ).toBe(true);
      expect(calls).toEqual([issue, revoke]);
      expect(checks).toEqual([]);
      expectWiped(keys);
    }
  }),
);

it.effect('times out a stalled issue or revoke inside the masked bracket and records unconfirmed cleanup', () =>
  Effect.gen(function* boundKeyCalls() {
    for (const scenario of [issueTimeout, revokeTimeout] as const) {
      const { calls, checks, exit, keys } = yield* exercise(scenario);
      expect(checks).toMatchObject([{ phase: 'cleanup', step: revokeStep, verdict: 'FAIL' }]);
      expect(checks[0]?.fields['problem']).toContain(unconfirmed);
      if (scenario === issueTimeout) {
        expect(calls).toEqual([issue]);
        expect(keys).toHaveLength(0);
        expect(Exit.isFailure(exit)).toBe(true);
      } else {
        expect(calls).toEqual([issue, revoke]);
        expect(Exit.isFailure(exit)).toBe(true);
        expectWiped(keys);
      }
    }
  }),
);

it.effect('retains the primary failure alongside a redacted cleanup failure', () =>
  Effect.gen(function* bothFailures() {
    const { checks, exit, keys } = yield* exercise('both');
    if (Exit.isSuccess(exit)) {
      throw new Error('unexpected success');
    }
    expect(exit.cause.reasons).toHaveLength(2);
    expect(Cause.squash(exit.cause)).toBe(defect);
    expect(JSON.stringify(checks)).not.toContain('offline-only');
    expect(checks).toMatchObject([{ phase: 'cleanup', step: revokeStep, verdict: 'FAIL' }]);
    expectWiped(keys);
  }),
);
