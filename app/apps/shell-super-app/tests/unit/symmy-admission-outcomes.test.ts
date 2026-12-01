import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyCustomerGroupRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { SymmyClientIdempotencyKeySchema } from '../../api/symmy/contract.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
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
const dispatchWith = (owner: OwnerReply): Probe => {
  const admissions: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    admissions.push(path.split('/').at(-1) ?? path);
    return owner() ?? (await Promise.reject(new TypeError('socket closed after the request was sent')));
  };
  const admission: SymmyIngressAdmission = {
    acquireRouteAssertion: () =>
      Effect.succeed({
        apiBaseUrl: base,
        assertion: Redacted.make('scoped-assertion'),
        compositionRevision: 'b'.repeat(64),
        route,
      }),
    apiBaseUrl: base,
    assertion: Redacted.make('tenant-assertion'),
    compositionRevision: 'b'.repeat(64),
  };
  const dispatch = makeSymmyGovernedDispatch(Effect.succeed('outcome-correlation'));
  return {
    admissions,
    apply: dispatch
      .apply({ admission, request: { customerGroups, idempotencyKey: key, route: 'customerGroupsBatch' } })
      .pipe(Effect.asVoid, Effect.provideService(FetchHttpClient.Fetch, fakeFetch)),
    submit: dispatch
      .submit({ admission, request: { idempotencyKey: key, priceLists, route: 'priceListsBatchUpsert' } })
      .pipe(Effect.asVoid, Effect.provideService(FetchHttpClient.Fetch, fakeFetch)),
  };
};

const unresolved = {
  _tag: 'SymmyCommitUnresolvedProblem',
  resolution: 'RESOLVE_COMMIT',
  retryCommand: false,
  status: 503,
};
const committed = {
  _tag: 'SymmyAlreadyCommittedProblem',
  resolution: 'REFRESH_GOVERNED_READS',
  retryCommand: false,
  status: 409,
};
const unavailable = { _tag: 'SymmyUnavailableProblem', retryable: true, status: 503 };
const forbidden = { _tag: 'GatewayForbiddenProblem', status: 403 };
const unauthenticated = { _tag: 'GatewayAuthenticationRequiredProblem', status: 401 };
const conflict = { _tag: 'SymmyFixtureIntentConflictProblem', status: 409 };
const invalid = { _tag: 'SymmyInvalidProblem', status: 400 };

const unansweredCases: readonly (readonly [string, OwnerReply])[] = [
  ['a lost response', () => null],
  ['an undeclared gateway status', () => new Response('bad gateway', { status: 502 })],
  ['an undeclared body on a declared status', problem('GatewayUnavailableProblem', 503, { retryable: true })],
  ['an unreadable success body', reply({ unexpected: true }, 200)],
];

const sync = 'AdmitSymmySyncAction';
const syncCases: readonly (readonly [string, OwnerReply, object])[] = [
  ...unansweredCases.map(([name, owner]) => [name, owner, unresolved] as const),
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
  ['a needed approval', problem(`${sync}ForbiddenProblem`, 403, { code: 'action_approval_required' }), forbidden],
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
  ['a policy denial', problem(`${job}IneligibleProblem`, 422, { code: 'action_policy_denied' }), forbidden],
  ['authentication', problem(`${job}AuthenticationProblem`, 401), unauthenticated],
  [
    'an intent conflict',
    problem('AdmitSymmyJobIntentConflictProblem', 409, { code: 'symmy_job_intent_conflict' }),
    conflict,
  ],
  ['a plan limit', problem('AdmitSymmyJobPlanLimitProblem', 400, { code: 'symmy_job_plan_limit_exceeded' }), invalid],
  ['an invalid request', problem(`${job}InvalidProblem`, 400), unavailable],
  ['a Core conflict', problem(`${job}ConflictProblem`, 409, { code: 'action_request_hash_conflict' }), unavailable],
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
