import { Duration, Effect, Option, Ref } from 'effect';
import { TestClock } from 'effect/testing';
import { pollSearch, scopedBearer, timedBearer } from './storefront.mts';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { summarizeTiming, timeKind } from './timing.mts';

const listingKind = 'storefront.listing';

it.effect('counts each sample once, retaining transport times and rejecting schema-valid non-200s', () =>
  Effect.gen(function* samples() {
    const statuses = [200, null, 201, 200];
    let calls = 0;
    yield* timeKind(
      'storefront.full',
      statuses.length,
      Effect.sync(() => {
        const status = statuses[calls] ?? null;
        calls += 1;
        return { answer: { body: '', elapsedMs: status === null ? 50 : calls, status }, ok: status !== null };
      }),
    );
    expect(calls).toBe(4);
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([
      {
        errors: 2,
        firstMs: 1,
        maxMs: 50,
        overBudget: 0,
        p50Ms: 3,
        p95Ms: 50,
        samples: 4,
        slowestIndex: 1,
        statuses: { '200': 2, '201': 1, transport: 1 },
        subsequentMaxMs: 50,
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('retains actual timings without inventing search samples when credential renewal fails', () =>
  Effect.gen(function* partialTiming() {
    const attempts = yield* Ref.make(0);
    yield* timeKind(
      'storefront.full',
      5,
      Ref.updateAndGet(attempts, (n) => n + 1).pipe(
        Effect.flatMap((attempt) =>
          attempt === 2
            ? Effect.fail({ body: '', elapsedMs: 99, status: 503 })
            : Effect.succeed({ answer: { body: '', elapsedMs: 7, status: 200 }, ok: true }),
        ),
      ),
    );
    const recorder = yield* ProofRecorder;
    expect(yield* Ref.get(attempts)).toBe(2);
    expect(yield* recorder.timings).toMatchObject([
      {
        firstMs: 7,
        maxMs: 7,
        samples: 1,
        slowestIndex: 0,
        statuses: { '200': 1 },
        verdict: 'BLOCKED',
      },
    ]);
    expect((yield* recorder.timings)[0]).not.toHaveProperty('subsequentMaxMs');
    expect(yield* recorder.checks).toMatchObject([{ httpStatus: 503, verdict: 'FAIL' }]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('keeps the first request in the verdict even when p95 meets the limit', () =>
  Effect.sync(() => {
    const samples = Array.from({ length: 20 }, (_, index) => ({
      elapsedMs: index === 0 ? 300.125 : 300,
      ok: true,
      status: 200,
    }));
    expect(summarizeTiming('staff.suggestions', samples)).toMatchObject({
      firstMs: 300.125,
      maxMs: 300.125,
      overBudget: 1,
      p95Ms: 300,
      slowestIndex: 0,
      subsequentMaxMs: 300,
      verdict: 'FAIL',
    });
  }),
);

it.effect('reports no durations if the first credential fails', () =>
  Effect.gen(function* blocked() {
    yield* timeKind(listingKind, 5, Effect.fail({ body: '', elapsedMs: 99, status: 503 }));
    expect(yield* (yield* ProofRecorder).timings).toEqual([
      {
        budgetMs: summarizeTiming(listingKind, []).budgetMs,
        errors: 0,
        kind: listingKind,
        overBudget: 0,
        samples: 0,
        statuses: {},
        verdict: 'BLOCKED',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

const unexpectedSearch = () => Effect.die('invalid token dispatched a search');

it.effect('admits only HTTP 200 storefront credentials bound to the entire timing pin on every issuance', () =>
  Effect.gen(function* binding() {
    const tenant = {
      legalEntityId: '00000000-0000-4000-8000-000000000002',
      tenantId: '00000000-0000-4000-8000-000000000001',
    };
    const client = {
      clientId: '00000000-0000-4000-8000-000000000003',
      sellingLegalEntityId: tenant.legalEntityId,
      storefrontAppId: 'offline',
    };
    const pin = { buildMarker: 'first', compositionRevision: 'a'.repeat(64) };
    yield* TestClock.adjust('600 seconds');
    const claims = {
      aud: 'commerce-storefront-api',
      compositionRevision: pin.compositionRevision,
      exp: 900,
      iat: 600,
      iss: 'offline',
      jti: client.clientId,
      principal: {
        ...tenant,
        authBindingId: client.clientId,
        authContextRef: 'offline',
        authenticationNamespaceId: 'offline',
        authMethod: 'api_key',
        principalId: client.clientId,
        trustedStorefrontId: client.storefrontAppId,
      },
      sub: client.clientId,
      targetBuildMarker: pin.buildMarker,
      tokenUse: 'storefront_client_access',
      ver: 2,
    };
    const issue = (status: number, overrides: Partial<typeof claims> = {}) =>
      Effect.succeed({
        answer: { body: 'private', elapsedMs: 1, status },
        token: Option.some({
          access_token: `e30.${Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString('base64url')}.offline`,
        }),
      });
    for (const overrides of [
      { exp: 901, iat: 601 },
      { exp: 600, iat: 300 },
      { exp: 840, iat: 540 },
      { principal: { ...claims.principal, authenticationNamespaceId: '' } },
      { aud: 'other' },
      { tokenUse: 'other' },
    ]) {
      const outcome = yield* pollSearch(
        'listing',
        () => true,
        Duration.seconds(1),
        timedBearer(issue(200, overrides), client, tenant, pin),
        unexpectedSearch,
      );
      expect(outcome.attempts).toBe(0);
    }
    for (const refused of [
      timedBearer(issue(200), client, tenant),
      timedBearer(issue(201), client, tenant, pin),
      timedBearer(issue(200), client, tenant, { ...pin, buildMarker: '' }),
      timedBearer(issue(200), client, tenant, { ...pin, buildMarker: 'second' }),
      timedBearer(issue(200), client, tenant, { ...pin, compositionRevision: 'b'.repeat(64) }),
      timedBearer(issue(200), client, { ...tenant, tenantId: client.clientId }, pin),
      timedBearer(issue(200), { ...client, clientId: tenant.tenantId }, tenant, pin),
      timedBearer(issue(200), { ...client, storefrontAppId: 'other' }, tenant, pin),
      timedBearer(issue(200), { ...client, sellingLegalEntityId: client.clientId }, tenant, pin),
    ]) {
      expect((yield* Effect.flip(refused)).body).toBe('');
    }
    let issued = 0;
    const next = yield* scopedBearer(
      timedBearer(
        Effect.suspend(() => {
          issued += 1;
          return issue(200, issued === 1 ? claims : { exp: 1140, iat: 840, targetBuildMarker: 'changed' });
        }),
        client,
        tenant,
        pin,
      ),
    );
    yield* next;
    yield* next;
    expect(issued).toBe(1);
    yield* TestClock.adjust('240 seconds');
    expect(yield* Effect.flip(next)).toEqual({ body: '', elapsedMs: 1, status: 200 });
    expect(issued).toBe(2);
  }).pipe(Effect.scoped),
);
