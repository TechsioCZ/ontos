import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { NodeCrypto } from '@effect/platform-node';
import { ReadPermissionDenied } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import type { TestGateAnswer } from '@app/core-runtime/access/enforcement';
import { PrincipalIdSchema, RecordKeySchema } from '@app/core-runtime/access/ids';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { RecordsResponseSchema, SalesPipelineStateSchema } from '../../shared/apis/records.ts';
import type { RecordsRequest } from '../../shared/apis/records.ts';
import { salesPipelineRecordsGrants, finishSalesPipelineRecords } from '../../src/services/persistence.service.ts';
import { opportunityVisible } from '../../src/services/record-reach.ts';
import { recordsRead } from '../../src/api/records.read.ts';
import { salesPipelineRegistration } from '../../vertical.registration.ts';
import { OpportunityIdSchema } from '../../shared/outbox/sales-pipeline-opportunity-stage-changed-v1.ts';

const scope = {
  authContextRef: 'job:records:test',
  authMethod: 'system',
  correlationId: 'records-test',
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
} as const;

const principal = {
  ...scope,
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'session:pipeline-external',
  authMethod: 'session' as const,
};
const ownRef = { principalId: scope.principalId, tenantId: scope.tenantId };
const base = {
  amountMinor: 500,
  createdAt: '2026-11-01T00:00:00Z',
  currency: 'CZK',
  expectedCloseDate: '2026-12-31',
  lines: [],
  partyId: '50000000-0000-4000-8000-000000000001',
  probability: 10,
  stage: 'LEAD',
  stageHistory: [],
  updatedAt: '2026-11-01T00:00:00Z',
};
const encoded = {
  opportunities: [
    { ...base, entrustedPrincipalRef: ownRef, id: '60000000-0000-4000-8000-000000000001', title: 'Own entrusted' },
    {
      ...base,
      entrustedPrincipalRef: { ...ownRef, principalId: '30000000-0000-4000-8000-000000000099' },
      id: '60000000-0000-4000-8000-000000000002',
      title: 'Other partner',
    },
    { ...base, id: '60000000-0000-4000-8000-000000000003', title: 'Unbound' },
    {
      ...base,
      entrustedPrincipalRef: { ...ownRef, tenantId: '10000000-0000-4000-8000-000000000099' },
      id: '60000000-0000-4000-8000-000000000004',
      title: 'Foreign tenant',
    },
  ],
};
const predicate: ListAccessPredicate = {
  groups: [
    {
      clauses: [
        {
          conditions: [
            {
              _tag: 'EntrustedTo',
              holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(scope.principalId) },
            },
          ],
        },
      ],
    },
  ],
};
const recordsCapability = 'demo.sales-pipeline.api-records.read';
/** One gate for Core's own decision and for the owner's questions, as a deployment binds it. */
const gateAnswering = (answer: TestGateAnswer) => makeTestBoundAccessGate({ answers: { [recordsCapability]: answer } });
const gateFor = (p = predicate) => gateAnswering({ outcome: 'ALLOWED', predicate: p }).accessDecision;

/** The registered read through Core's runtime, with how often its owner SQL ran. */
const readThrough = Effect.fn('Test.readThrough')(function* readThrough(
  gate: ReturnType<typeof gateAnswering>,
  input: RecordsRequest = {},
) {
  let queries = 0;
  const harness = yield* makeReadTestHarness({
    accessDecision: gate.bound,
    executeOwnerQuery: () => {
      queries += 1;
      return Effect.succeed([{ revision: 3, state: encoded }]);
    },
    operationTime: new Date('2026-11-07T00:00:00Z'),
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: salesPipelineRegistration,
    scope: principal,
  });
  const outcome = yield* harness.runtime
    .runRead({
      input,
      principal,
      registration: recordsRead,
      transport: { correlationId: principal.correlationId },
    })
    .pipe(Effect.provideService(AccessDecisionGate, gate.accessDecision), Effect.result);
  return { outcome, queries };
});

const listedCapabilities = (gate: ReturnType<typeof gateAnswering>) =>
  gate.accessDecision.askedLists.map((question) => question.carrier.accessDeclaration?.key);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('a reader of every opportunity gets all rows from the one row decision of the request', () =>
    Effect.gen(function* everyRow() {
      const gate = gateAnswering({ outcome: 'ALLOWED', predicate: { groups: [] } });
      const { outcome } = yield* readThrough(gate);
      const answer = yield* Schema.decodeUnknownEffect(Schema.toType(RecordsResponseSchema))(
        Result.getOrThrow(outcome),
      );
      expect(answer.items.map((item) => item.title)).toEqual([
        'Own entrusted',
        'Other partner',
        'Unbound',
        'Foreign tenant',
      ]);
      expect(listedCapabilities(gate)).toEqual([recordsCapability]);
    }),
  );

  suite.effect('totals without the rows count only what the person may see, never the whole company', () =>
    Effect.gen(function* totalsOfOwnReach() {
      const own = yield* readThrough(gateAnswering({ outcome: 'ALLOWED', predicate }), { totalsOnly: true });
      expect(Result.getOrThrow(own.outcome)).toMatchObject({
        indicators: { openCount: 1, openValueMinor: 500 },
        items: [],
        recordCount: 1,
        revision: 3,
      });
      const denied = yield* readThrough(gateAnswering({ outcome: 'DENIED' }), { totalsOnly: true });
      expect(Result.isFailure(denied.outcome) && Schema.is(ReadPermissionDenied)(denied.outcome.failure)).toBe(true);
      expect(denied.queries).toBe(0);
    }),
  );

  suite.effect('a person without the records right is refused before any owner SQL', () =>
    Effect.gen(function* noRow() {
      const gate = gateAnswering({ outcome: 'DENIED' });
      const { outcome, queries } = yield* readThrough(gate);
      expect(Result.isFailure(outcome) && Schema.is(ReadPermissionDenied)(outcome.failure)).toBe(true);
      expect(queries).toBe(0);
      expect(listedCapabilities(gate)).toEqual([recordsCapability]);
    }),
  );
});

it.effect('reuses only the records read’s own row filter, never one decided for another read', () =>
  Effect.gen(function* otherRead() {
    const listAccess: ListAccessPredicate = { groups: [] };
    const own = gateFor();
    const reused = yield* salesPipelineRecordsGrants(principal, {
      listAccess,
      readKey: recordsRead.descriptor.readKey,
    }).pipe(Effect.provideService(AccessDecisionGate, own));
    expect(reused).toMatchObject({ predicate: listAccess, readAll: true });
    expect(own.askedLists).toHaveLength(0);
    const asked = yield* salesPipelineRecordsGrants(principal, {
      listAccess,
      readKey: 'demo.sales-pipeline.api.other-list',
    }).pipe(Effect.provideService(AccessDecisionGate, own));
    expect(asked).toMatchObject({ predicate, readAll: false });
    expect(own.askedLists).toHaveLength(1);
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'uses LIST, preserves entrusted predicate, narrows actual owner SQL and output without ALL or a write grant',
    () =>
      Effect.gen(function* entrustedRecords() {
        const { accessDecision: gate, bound } = gateAnswering({ outcome: 'ALLOWED', predicate });
        let queries = 0;
        const harness = yield* makeReadTestHarness({
          accessDecision: bound,
          executeOwnerQuery: ({ params, scope: sqlScope }) => {
            queries += 1;
            expect(sqlScope).toEqual({ legalEntityId: principal.legalEntityId, tenantId: principal.tenantId });
            expect(params).toContain(principal.tenantId);
            expect(params).toContain(principal.principalId);
            expect(params).toContain(principal.legalEntityId);
            // Deliberately supply extra rows to prove the final owner projection fails closed too.
            return Effect.succeed([{ revision: 3, state: encoded }]);
          },
          operationTime: new Date('2026-11-07T00:00:00Z'),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: salesPipelineRegistration,
          scope: principal,
        });
        const result = yield* harness.runtime
          .runRead({
            input: {},
            principal,
            registration: recordsRead,
            transport: { correlationId: principal.correlationId },
          })
          .pipe(
            Effect.provideService(AccessDecisionGate, gate),
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(RecordsResponseSchema))),
          );
        expect(result.items.map((item) => item.title)).toEqual(['Own entrusted']);
        expect(result.indicators.openCount).toBe(1);
        expect(result.canWrite).toBe(false);
        expect(result.aiChanges).toBeUndefined();
        expect(gate.askedDecisions.map((q) => q.carrier.accessDeclaration?.key)).not.toContain(
          'demo.sales-pipeline.api-records.read',
        );
        expect(gate.askedLists).toHaveLength(1);
        expect(queries).toBe(1);
      }),
  );
});

it.effect('explicit targets intersect entrusted reach rather than widening it, including direct lookup', () =>
  Effect.gen(function* intersection() {
    const narrow: ListAccessPredicate = {
      groups: [
        ...predicate.groups,
        {
          clauses: [
            {
              conditions: [
                { _tag: 'RecordKeyIn', recordKeys: [RecordKeySchema.make('60000000-0000-4000-8000-000000000002')] },
              ],
            },
          ],
        },
      ],
    };
    const grants = yield* salesPipelineRecordsGrants(principal).pipe(
      Effect.provideService(AccessDecisionGate, gateFor(narrow)),
    );
    const result = yield* finishSalesPipelineRecords(
      { ids: [OpportunityIdSchema.make('60000000-0000-4000-8000-000000000002')] },
      Option.some({ revision: 3, state: encoded }),
      grants,
      principal,
    );
    expect(result.items).toEqual([]);
    expect(result.indicators.openCount).toBe(0);
  }),
);

it('never substitutes the current reader for an unbound or foreign entrusted holder', () => {
  const state = Schema.decodeUnknownSync(SalesPipelineStateSchema)(encoded);
  expect(state.opportunities.map((row) => opportunityVisible(predicate, row, principal.tenantId))).toEqual([
    true,
    false,
    false,
    false,
  ]);
});
