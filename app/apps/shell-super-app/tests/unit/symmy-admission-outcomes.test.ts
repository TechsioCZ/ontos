import { ActiveApplicationCompositionUnavailableError } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import type { ActiveApplicationCompositionServiceContract } from '@app/core-runtime/modules/active-application-composition';
import {
  makeApplicationCompositionSnapshotFixture,
  sealApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { ModuleReleaseTransportError, moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyCustomerGroupRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Layer, Logger, ManagedRuntime, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { forwardSymmyOwnerRelease, makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import { SymmyPriceListsBatchRequestSchema } from '../../api/symmy/price-lists-batch-upsert-request-contract.ts';
import type { SymmyIngressAdmission, SymmyIngressDispatch } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const invocationId = '99999999-9999-4999-8999-999999999999';
const base = moduleReleaseApiBaseUrl('symmy-integration', 'fixture-build');
const key = Schema.decodeUnknownSync(SymmyClientIdempotencyKeySchema)('outcome-key');
/** A key that already has a saved admission needs no owner fact read, so each case makes one admission call. */
const route = Schema.decodeUnknownSync(SymmyRouteContextResponseSchema)({
  allowedOwnerOperations: [],
  issuerId: 'erp',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: 'v1',
  replayIdempotencyDigest: 'a'.repeat(64),
  routeId: '33333333-3333-4333-8333-333333333333',
  routeRevision: 'r1',
  sourceMappingVersion: 'v1',
  sourceNamespace: 'erp',
  sourceRouteId: '33333333-3333-4333-8333-333333333333',
  sourceRouteRevision: 'r1',
  tenantId,
});
const customerGroups = Schema.decodeUnknownSync(SymmyCustomerGroupRowsSchema)([
  {
    businessCode: 'WHOLESALE_BUYERS',
    code: 'wholesale',
    description: 'Wholesale buyers',
    meaningKey: 'symmy.wholesale-buyers',
    membershipCriteria: 'The source assigns each buyer',
    name: 'Wholesale buyers',
    purpose: 'Classification',
  },
]);
const { priceLists } = Schema.decodeUnknownSync(SymmyPriceListsBatchRequestSchema)({
  priceLists: [
    {
      businessCode: 'WHOLESALE_PRICES',
      code: 'wholesale',
      description: 'Wholesale prices',
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      name: 'Wholesale',
      purpose: 'Wholesale pricing',
    },
  ],
});

/** What the owner answers the admission call; no response at all is a reply lost after the request was sent. */
type OwnerReply = () => Response | null;
type Admission = Effect.Effect<
  void,
  Effect.Error<ReturnType<SymmyIngressDispatch['apply']>> | Effect.Error<ReturnType<SymmyIngressDispatch['submit']>>
>;
const reply =
  (body: Schema.Json, status: number): OwnerReply =>
  () =>
    Response.json(body, { headers: { 'content-type': 'application/problem+json' }, status });
const problem = (tag: string, status: number, extra: Record<string, Schema.Json> = {}): OwnerReply =>
  reply({ _tag: tag, detail: 'owner detail', status, title: 'owner title', type: 'about:blank', ...extra }, status);
const retryable = (tag: string, code: string): OwnerReply => problem(tag, 503, { code, retryable: true });
const commitFacts = (resolution: string) => ({ invocationId, resolution, retryCommand: false });

interface Probe {
  /** The owner operations the dispatch called, in order. */
  readonly admissions: readonly string[];
  readonly apply: Admission;
  readonly submit: Admission;
}
const dispatchOver = (relay: typeof fetch, compositionRevision = 'b'.repeat(64)): Probe => {
  const admissions: string[] = [];
  const observedFetch: typeof fetch = async (input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    admissions.push(path.split('/').at(-1) ?? path);
    return await relay(input, init);
  };
  const admission: SymmyIngressAdmission = {
    acquireRouteAssertion: () =>
      Effect.succeed({
        apiBaseUrl: base,
        assertion: Redacted.make('scoped-assertion'),
        compositionRevision,
        route,
      }),
    apiBaseUrl: base,
    assertion: Redacted.make('tenant-assertion'),
    compositionRevision,
  };
  const dispatch = makeSymmyGovernedDispatch(Effect.succeed('outcome-correlation'));
  return {
    admissions,
    apply: dispatch
      .apply({ admission, request: { customerGroups, idempotencyKey: key, route: 'customerGroupsBatch' } })
      .pipe(Effect.asVoid, Effect.provideService(FetchHttpClient.Fetch, observedFetch)),
    submit: dispatch
      .submit({ admission, request: { idempotencyKey: key, priceLists, route: 'priceListsBatchUpsert' } })
      .pipe(Effect.asVoid, Effect.provideService(FetchHttpClient.Fetch, observedFetch)),
  };
};

const dispatchWith = (owner: OwnerReply): Probe =>
  dispatchOver(
    async () => owner() ?? (await Promise.reject(new TypeError('socket closed after the request was sent'))),
  );

const unresolved = {
  _tag: 'SymmyCommitUnresolvedProblem',
  correlationId: 'outcome-correlation',
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: 503,
};
const committed = {
  _tag: 'SymmyAlreadyCommittedProblem',
  correlationId: 'outcome-correlation',
  resolution: 'REFRESH_GOVERNED_READS',
  retryCommand: false,
  status: 409,
};
const unavailable = { _tag: 'SymmyUnavailableProblem', retryable: true, status: 503 };
const forbidden = { _tag: 'GatewayForbiddenProblem', status: 403 };
const unauthenticated = { _tag: 'GatewayAuthenticationRequiredProblem', status: 401 };
const conflict = { _tag: 'SymmyFixtureIntentConflictProblem', status: 409 };
const invalid = { _tag: 'SymmyInvalidProblem', status: 400 };
const approvalRequired = { _tag: 'SymmyApprovalRequiredProblem', status: 403 };

const unansweredCases: readonly (readonly [string, OwnerReply])[] = [
  ['a lost response', () => null],
  ['an undeclared gateway status', () => new Response('bad gateway', { status: 502 })],
  ['an undeclared body on a declared status', problem('GatewayUnavailableProblem', 503, { retryable: true })],
  ['an unreadable success body', reply({ unexpected: true }, 200)],
];

const sync = 'AdmitSymmySyncAction';
const itemAnswer = (suffix: string) => ({
  effects: [
    { effectId: `20000000-0000-4000-8000-00000000000${suffix}`, owner: 'commerce.customer-context', status: 'stale' },
  ],
  itemId: `30000000-0000-4000-8000-00000000000${suffix}`,
});
const syncCases: readonly (readonly [string, OwnerReply, object])[] = [
  ...unansweredCases.map(([name, owner]) => [name, owner, unresolved] as const),
  ['an answer for more items than were sent', reply({ items: [itemAnswer('1'), itemAnswer('2')] }, 200), unresolved],
  [
    'commit indeterminate',
    problem(`${sync}CommitIndeterminateProblem`, 503, commitFacts('RESOLVE_COMMIT')),
    unresolved,
  ],
  [
    'already committed',
    problem(`${sync}AlreadyCommittedProblem`, 409, {
      ...commitFacts('REFRESH_GOVERNED_READS'),
      code: 'action_already_committed',
    }),
    committed,
  ],
  ['an owner internal failure', problem(`${sync}InternalProblem`, 500), unresolved],
  ['a route denial', problem(`${sync}IneligibleProblem`, 422, { code: 'symmy_sync_route_denied' }), forbidden],
  ['a policy denial', problem(`${sync}IneligibleProblem`, 422, { code: 'action_policy_denied' }), forbidden],
  [
    'a stock assertion denial',
    problem(`${sync}ForbiddenProblem`, 403, { code: 'symmy_sync_stock_assertion_denied' }),
    forbidden,
  ],
  [
    'a needed approval',
    problem(`${sync}ForbiddenProblem`, 403, { code: 'action_approval_required', reasons: ['owner detail'] }),
    approvalRequired,
  ],
  ['authentication', problem(`${sync}AuthenticationProblem`, 401), unauthenticated],
  ['an intent conflict', problem(`${sync}ConflictProblem`, 409, { code: 'symmy_sync_intent_conflict' }), conflict],
  ['an invalid request', problem(`${sync}InvalidProblem`, 400), invalid],
  [
    'a missing invocation',
    problem(`${sync}NotFoundProblem`, 404, { code: 'action_invocation_not_found' }),
    unavailable,
  ],
  ['a missing precondition', problem(`${sync}PreconditionProblem`, 428), unavailable],
  ['a rolled back transaction', retryable(`${sync}UnavailableProblem`, 'action_transaction_failed'), unavailable],
  ['an unavailable admission', retryable(`${sync}UnavailableProblem`, 'symmy_sync_unavailable'), unavailable],
];

const job = 'AdmitSymmyJobAction';
const jobCases: readonly (readonly [string, OwnerReply, object])[] = [
  ...unansweredCases.map(([name, owner]) => [name, owner, unresolved] as const),
  ['commit indeterminate', problem(`${job}CommitIndeterminateProblem`, 503, commitFacts('RESOLVE_COMMIT')), unresolved],
  [
    'already committed',
    problem(`${job}AlreadyCommittedProblem`, 409, {
      ...commitFacts('REFRESH_GOVERNED_READS'),
      code: 'action_already_committed',
    }),
    committed,
  ],
  ['an owner internal failure', problem(`${job}InternalProblem`, 500), unresolved],
  ['a route denial', problem('AdmitSymmyJobRouteDeniedProblem', 403, { code: 'symmy_job_route_denied' }), forbidden],
  ['a permission denial', problem(`${job}ForbiddenProblem`, 403, { code: 'action_permission_denied' }), forbidden],
  [
    'a needed approval',
    problem(`${job}ForbiddenProblem`, 403, { code: 'action_approval_required', reasons: ['owner detail'] }),
    approvalRequired,
  ],
  ['a policy denial', problem(`${job}IneligibleProblem`, 422, { code: 'action_policy_denied' }), forbidden],
  ['authentication', problem(`${job}AuthenticationProblem`, 401), unauthenticated],
  [
    'an intent conflict',
    problem('AdmitSymmyJobIntentConflictProblem', 409, { code: 'symmy_job_intent_conflict' }),
    conflict,
  ],
  ['a plan limit', problem('AdmitSymmyJobPlanLimitProblem', 400, { code: 'symmy_job_plan_limit_exceeded' }), invalid],
  ['an invalid request', problem(`${job}InvalidProblem`, 400), invalid],
  ['a Core conflict', problem(`${job}ConflictProblem`, 409, { code: 'action_request_hash_conflict' }), conflict],
  [
    'an unusable invocation',
    problem(`${job}ConflictProblem`, 409, { code: 'action_invocation_state_invalid' }),
    conflict,
  ],
  ['a missing invocation', problem(`${job}NotFoundProblem`, 404, { code: 'action_invocation_not_found' }), unavailable],
  ['a missing precondition', problem(`${job}PreconditionProblem`, 428), unavailable],
  ['a rolled back transaction', retryable(`${job}UnavailableProblem`, 'action_transaction_failed'), unavailable],
  [
    'unavailable persistence',
    retryable('AdmitSymmyJobPersistenceUnavailableProblem', 'symmy_job_persistence_unavailable'),
    unavailable,
  ],
];

describe('Symmy admission outcomes keep the original effect recoverable', () => {
  for (const [operation, cases, path] of [
    ['apply', syncCases, 'admit-symmy-sync'],
    ['submit', jobCases, 'admit-symmy-job'],
  ] as const) {
    for (const [name, owner, expected] of cases) {
      it.effect(`${operation} projects ${name} after exactly one admission call`, () =>
        Effect.gen(function* projected() {
          const current = dispatchWith(owner);
          const failure = yield* Effect.flip(current[operation]);
          expect(failure).toMatchObject(expected);
          expect(current.admissions).toEqual([path]);
          // No owner invocation reference or owner wording reaches the public problem.
          expect(JSON.stringify(failure)).not.toContain(invocationId);
          expect(JSON.stringify(failure)).not.toContain('invocationId');
          expect(JSON.stringify(failure)).not.toContain('owner detail');
        }),
      );
    }
  }
});

const ProblemDetailSchema = Schema.Struct({ detail: Schema.String });
const detailOf = Schema.decodeUnknownEffect(ProblemDetailSchema);

describe('Symmy unresolved and refused writes say what the caller can do', () => {
  it.effect('names resending the same Idempotency-Key and body as the recovery, and the correlation to quote', () =>
    Effect.gen(function* unresolvedText() {
      for (const operation of ['apply', 'submit'] as const) {
        const failure = yield* Effect.flip(dispatchWith(() => null)[operation]);
        expect(failure).toMatchObject({ correlationId: 'outcome-correlation', resolution: 'RESOLVE_COMMIT' });
        const { detail } = yield* detailOf(failure);
        expect(detail).toContain('Resend the same request with the same Idempotency-Key and body');
        expect(detail).not.toMatch(/resolve the original request first/iu);
        expect(detail).toContain('correlationId');
      }
    }),
  );
  it.effect('tells a refused write that an earlier call under the same key may have been committed', () =>
    Effect.gen(function* refusedText() {
      const refusals = [
        ['apply', problem(`${sync}IneligibleProblem`, 422, { code: 'symmy_sync_route_denied' })],
        ['apply', problem(`${sync}ForbiddenProblem`, 403, { code: 'action_permission_denied' })],
        ['submit', problem('AdmitSymmyJobRouteDeniedProblem', 403, { code: 'symmy_job_route_denied' })],
        ['submit', problem(`${job}ForbiddenProblem`, 403, { code: 'action_permission_denied' })],
        ['submit', problem(`${job}IneligibleProblem`, 422, { code: 'action_policy_denied' })],
      ] as const;
      for (const [operation, owner] of refusals) {
        const failure = yield* Effect.flip(dispatchWith(owner)[operation]);
        expect(failure).toMatchObject({ status: 403, type: 'https://ontos.dev/problems/gateway-forbidden' });
        const { detail } = yield* detailOf(failure);
        expect(detail).toContain('may already have been committed');
        expect(detail).toContain('same Idempotency-Key and body');
      }
      // An approval that is needed wrote nothing, and says so.
      const approval = yield* Effect.flip(
        dispatchWith(problem(`${job}ForbiddenProblem`, 403, { code: 'action_approval_required' })).submit,
      );
      expect(approval).toMatchObject({
        detail: expect.stringContaining('Nothing was committed'),
        type: 'https://ontos.dev/problems/symmy-approval-required',
      });
    }),
  );
});

const marker = 'fixture-build';
const composition = (appId: string, buildMarker = marker) =>
  makeApplicationCompositionSnapshotFixture([appId], buildMarker);

/** The in-process relay as the Shell runs it: a rejection it raises rejects the fetch of the generated client. */
const relayed = (
  authority: ActiveApplicationCompositionServiceContract,
  revision: string,
  observed: Layer.Layer<never> = Layer.empty,
): Probe => {
  const runtime = ManagedRuntime.make(
    Layer.merge(Layer.succeed(ActiveApplicationCompositionService, authority), observed),
  );
  return dispatchOver(async (input, init) => await runtime.runPromise(forwardSymmyOwnerRelease(input, init)), revision);
};
/** The two relay answers, told apart by what they claim rather than by tag. */
const retryableAnswer = { retryable: true, status: 503, type: 'https://ontos.dev/problems/symmy-unavailable' };
const unresolvedAnswer = {
  correlationId: 'outcome-correlation',
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: 503,
};

const notForwarded = Effect.gen(function* releaseRejections() {
  const current = yield* composition('symmy-integration');
  const unadmitted = yield* composition('catalog');
  const rebuilt = yield* composition('symmy-integration', 'another-build');
  const authority = (snapshot: typeof current) => makeActiveApplicationCompositionService(Effect.succeed(snapshot));
  return [
    ['a stale composition revision', relayed(authority(current), 'b'.repeat(64))],
    ['a module the release does not admit', relayed(authority(unadmitted), unadmitted.composition.revision)],
    ['a changed owner build', relayed(authority(rebuilt), rebuilt.composition.revision)],
    [
      'an unavailable composition',
      relayed(
        makeActiveApplicationCompositionService(
          Effect.fail(new ActiveApplicationCompositionUnavailableError({ reason: 'No active release' })),
        ),
        'b'.repeat(64),
      ),
    ],
  ] as const;
});

describe('Symmy admission through the owner release relay', () => {
  // Live: the relay reads the release on the live clock, and a fixture stamped by the test clock has expired on it.
  it.live('answers a release the relay refused before forwarding as retryable unavailable', () =>
    Effect.gen(function* refusedBeforeForwarding() {
      for (const [name, current] of yield* notForwarded) {
        expect(yield* Effect.flip(current.apply), name).toMatchObject(retryableAnswer);
        expect(yield* Effect.flip(current.submit), name).toMatchObject(retryableAnswer);
      }
    }),
  );
  it.effect('keeps a failure of the owner transport itself unresolved', () =>
    Effect.gen(function* afterForwarding() {
      const current = dispatchOver(
        async () => await Promise.reject(new ModuleReleaseTransportError({ reason: 'The owner response timed out' })),
      );
      expect(yield* Effect.flip(current.apply)).toMatchObject(unresolvedAnswer);
      expect(yield* Effect.flip(current.submit)).toMatchObject(unresolvedAnswer);
    }),
  );
});

describe('Symmy unavailability is logged by its cause', () => {
  const codesOf = Effect.fn('SymmyAdmissionOutcomes.unavailableCodes')(function* loggedCodes(
    authority: ActiveApplicationCompositionServiceContract,
    revision: string,
  ) {
    const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
    const observed = Logger.layer([
      Logger.make((options) => {
        logs.push(Logger.formatStructured.log(options));
      }),
    ]);
    expect(yield* Effect.flip(relayed(authority, revision, observed).apply)).toBeDefined();
    return logs.flatMap(({ annotations }) => (annotations['boundary'] === 'symmy-ingress' ? [annotations] : []));
  });

  it.live('names a release that does not admit the call apart from an admitted owner that cannot be reached', () =>
    Effect.gen(function* releaseAndDependency() {
      const current = yield* composition('symmy-integration');
      // The same release with its owner placed on a local port nothing listens on.
      const placed = sealApplicationCompositionFixture({
        ...current.composition,
        modules: current.composition.modules.map((module) => ({
          ...module,
          backend: { baseUrl: 'http://127.0.0.1:9/', transport: 'node-http' as const },
        })),
      });
      const admitted = makeActiveApplicationCompositionService(Effect.succeed({ ...current, composition: placed }));
      // The release admits the call, and nothing answers at the placement it approves.
      expect(yield* codesOf(admitted, placed.revision)).toEqual([
        { boundary: 'symmy-ingress', code: 'dependency_unavailable' },
      ]);
      expect(yield* codesOf(admitted, 'b'.repeat(64))).toEqual([
        { boundary: 'symmy-ingress', code: 'release_unavailable' },
      ]);
    }),
  );
});

describe('Symmy unresolved admissions are logged for reconciliation', () => {
  const loggedCases: readonly (readonly [string, OwnerReply, number])[] = [
    ['a typed uncertain commit', problem(`${job}CommitIndeterminateProblem`, 503, commitFacts('RESOLVE_COMMIT')), 1],
    ['a lost response', () => null, 1],
    ['an out of contract body', problem('GatewayUnavailableProblem', 503, { retryable: true }), 1],
    ['a rolled back transaction', retryable(`${job}UnavailableProblem`, 'action_transaction_failed'), 0],
  ];
  for (const [name, owner, entries] of loggedCases) {
    it.effect(`logs ${name} with its operation and correlation only`, () =>
      Effect.gen(function* logged() {
        const logs: ReturnType<typeof Logger.formatStructured.log>[] = [];
        yield* Effect.flip(dispatchWith(owner).submit).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                logs.push(Logger.formatStructured.log(options));
              }),
            ]),
          ),
        );
        expect(logs).toHaveLength(entries);
        for (const entry of logs) {
          expect(entry.annotations).toMatchObject({
            correlationId: 'outcome-correlation',
            operation: 'integration.symmy.admit-symmy-job',
          });
        }
        for (const secret of ['scoped-assertion', 'outcome-key', 'Wholesale', invocationId, 'owner detail']) {
          expect(JSON.stringify(logs)).not.toContain(secret);
        }
      }),
    );
  }
});
