import { TrustedPrincipalContextSchema, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { OwnerContributionSchema } from '../../shared/domain/owner-contribution.ts';
import type { OwnerContribution } from '../../shared/domain/owner-contribution.ts';
import {
  createDsrCase,
  DsrCaseSchema,
  DsrDeadlineSchema,
  DsrOwnerTaskSchema,
  DsrResolverAssignmentSchema,
  DsrResponseSchema,
  DsrSubstantiveDecisionSchema,
  DsrVerificationSchema,
  summarizeDsrCase,
} from '../../shared/domain/privacy-dsr.ts';
import type {
  DsrCase,
  DsrControllerObligation,
  DsrDeadline,
  DsrOwnerTask,
  DsrResolverAssignment,
  DsrResponse,
  DsrSubstantiveDecision,
  DsrVerification,
} from '../../shared/domain/privacy-dsr.ts';
import { dsrCasesRead } from '../../src/api/dsr-cases.read.ts';
import { DSR_READ_REFERENCE_BATCH_SIZE } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import { privacyRegistration } from '../../vertical.registration.ts';
import { privacySubjectsPartyProviderComposition } from '../support/party-provider-composition.fixture.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000004';
const now = DateTime.makeUnsafe('2026-11-09T12:00:00.000Z');
const receivedAt = DateTime.formatIso(now);
const identity = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '20000000-0000-4000-8000-000000000003',
  authContextRef: 'dsr-cases-read-statements',
  authMethod: 'session',
  legalEntityId,
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId,
});
const workflowTables = [
  'dsr_verifications',
  'dsr_resolver_assignments',
  'dsr_deadlines',
  'dsr_substantive_decisions',
  'dsr_owner_tasks',
  'dsr_responses',
] as const;

const dsrCaseWithObligations = (index: number, obligationRefs: readonly string[]): DsrCase => {
  const caseRef = `dsr:${index}`;
  const controllerObligations: DsrControllerObligation[] = obligationRefs.map((obligationRef) => ({
    caseRef,
    controllerRef: 'controller:acme',
    exactScopeRefs: ['scope:1'],
    obligationRef,
    receiptBasisRef: `receipt:${index}`,
    receivedAt,
    requestedRights: ['ACCESS'],
    status: 'OPEN',
  }));
  return createDsrCase({
    caseRef,
    controllerObligations,
    receivedAt,
    requestedRights: ['ACCESS'],
    requester: { kind: 'RESOLVED', subjectRef: `subject:${index}` },
    subjectRefs: [`subject:${index}`],
  });
};
const dsrCaseAt = (index: number) => dsrCaseWithObligations(index, [`obligation:${index}`]);

const verificationAt = (caseRef: string, verificationRef: string): DsrVerification =>
  Schema.decodeUnknownSync(DsrVerificationSchema)({
    caseRef,
    evidenceRefs: [`evidence:${verificationRef}`],
    expiresAt: null,
    method: 'method:identity',
    outcome: 'VERIFIED',
    scope: 'INTAKE',
    subjectRef: `subject:${caseRef}`,
    verificationRef,
    verifiedAt: receivedAt,
  });

const resolverAssignmentAt = (caseRef: string, assignmentRef: string): DsrResolverAssignment =>
  Schema.decodeUnknownSync(DsrResolverAssignmentSchema)({
    assignedAt: receivedAt,
    assignmentRef,
    caseRef,
    controllerRef: 'controller:acme',
    outage: false,
    resolverRef: 'resolver:default',
    supersedesAssignmentRef: null,
  });

const deadlineAt = (caseRef: string, obligationRef: string): DsrDeadline =>
  Schema.decodeUnknownSync(DsrDeadlineSchema)({
    calendar: 'UTC_CALENDAR_MONTH',
    caseRef,
    controllerRef: 'controller:acme',
    deadlineAt: '2026-12-09T12:00:00.000Z',
    months: 1,
    obligationRef,
    policyRef: 'policy:gdpr',
    policyVersion: '2026-01',
    receiptBasisRef: `receipt:${caseRef}`,
    receivedAt,
    version: 2,
  });

const decisionAt = (caseRef: string, decisionRef: string): DsrSubstantiveDecision =>
  Schema.decodeUnknownSync(DsrSubstantiveDecisionSchema)({
    caseRef,
    controllerRef: 'controller:acme',
    decidedAt: receivedAt,
    decisionEvidenceRefs: [`evidence:${decisionRef}`],
    decisionRef,
    exactScopeRefs: ['scope:1'],
    outcome: 'GRANTED',
    ownerExecutionRequired: false,
    reasonRef: 'reason:access',
    right: 'ACCESS',
  });

const ownerTaskAt = (caseRef: string, taskRef: string): DsrOwnerTask =>
  Schema.decodeUnknownSync(DsrOwnerTaskSchema)({
    authorityProvenance: {
      authorityRef: 'owner-authority:1',
      evidenceRefs: ['owner-evidence:1'],
      receiptRef: null,
    },
    caseRef,
    controllerRef: 'controller:acme',
    exactScopeRefs: ['scope:1'],
    idempotencyKey: `idempotency:${taskRef}`,
    outcomeRef: null,
    ownerModuleId: 'party-registry',
    right: 'ACCESS',
    status: 'PENDING',
    taskRef,
  });

const responseAt = (caseRef: string, responseRef: string, decisionRef: string): DsrResponse =>
  Schema.decodeUnknownSync(DsrResponseSchema)({
    caseRef,
    createdAt: receivedAt,
    decisionRefs: [decisionRef],
    deliveryEvidenceRef: null,
    final: false,
    responseRef,
    scopeRefs: ['scope:1'],
  });

const contributionAt = (
  controllerObligationRef: string,
  contributionId: string,
  observationTime: string,
): OwnerContribution =>
  Schema.decodeUnknownSync(OwnerContributionSchema)({
    batches: [],
    captureTime: observationTime,
    completion: 'COMPLETE',
    contributionId,
    controllerObligationRef,
    coverageResult: 'NO_DATA',
    decisionScope: 'scope:1',
    exclusions: [],
    includedContentRefs: [],
    observationTime,
    ownerScope: ['scope:1'],
    owningCapability: 'party.registry',
    revision: 1,
    right: 'ACCESS',
    subjectRef: 'subject:0',
  });

interface DsrReadFixture {
  readonly cases: readonly DsrCase[];
  readonly contributions?: readonly OwnerContribution[];
  readonly deadlines?: readonly DsrDeadline[];
  readonly decisions?: readonly DsrSubstantiveDecision[];
  readonly ownerTasks?: readonly DsrOwnerTask[];
  readonly resolverAssignments?: readonly DsrResolverAssignment[];
  readonly responses?: readonly DsrResponse[];
  readonly verifications?: readonly DsrVerification[];
}

const readFixture = (fixture: DsrReadFixture, caseRefs: readonly string[]) =>
  Effect.gen(function* readFixtureEffect() {
    const queried: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
    const { applicationComposition, expectedDeployment, snapshot } = yield* privacySubjectsPartyProviderComposition;
    const principal = trustVerifiedGatewayPrincipalContext(identity, snapshot.composition.revision);
    const harness = yield* makeReadTestHarness({
      access: 'allowed',
      applicationComposition,
      compositionRevision: snapshot.composition.revision,
      executeOwnerQuery: ({ params, sql }) => {
        queried.push({ params, sql });
        if (sql.includes('from "privacy"."dsr_cases"')) {
          return Effect.succeed(fixture.cases.map((record) => ({ record: Schema.encodeSync(DsrCaseSchema)(record) })));
        }
        if (params[0] !== tenantId || params[1] !== legalEntityId) {
          return Effect.succeed([]);
        }
        const asked = new Set(params.slice(2));
        if (sql.includes('from "privacy"."dsr_verifications"')) {
          return Effect.succeed(
            (fixture.verifications ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrVerificationSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."dsr_resolver_assignments"')) {
          return Effect.succeed(
            (fixture.resolverAssignments ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrResolverAssignmentSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."dsr_deadlines"')) {
          return Effect.succeed(
            (fixture.deadlines ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrDeadlineSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."dsr_substantive_decisions"')) {
          return Effect.succeed(
            (fixture.decisions ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrSubstantiveDecisionSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."dsr_owner_tasks"')) {
          return Effect.succeed(
            (fixture.ownerTasks ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrOwnerTaskSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."dsr_responses"')) {
          return Effect.succeed(
            (fixture.responses ?? [])
              .filter(({ caseRef }) => asked.has(caseRef))
              .map((record) => ({
                caseRef: record.caseRef,
                record: Schema.encodeSync(DsrResponseSchema)(record),
              })),
          );
        }
        if (sql.includes('from "privacy"."owner_contributions"')) {
          return Effect.succeed(
            (fixture.contributions ?? [])
              .filter(({ controllerObligationRef }) => asked.has(controllerObligationRef))
              .toSorted((left, right) => {
                const byObligation = left.controllerObligationRef.localeCompare(right.controllerObligationRef);
                return byObligation === 0 ? left.observationTime.localeCompare(right.observationTime) : byObligation;
              })
              .map((record) => ({ record: Schema.encodeSync(OwnerContributionSchema)(record) })),
          );
        }
        return Effect.die(`Unexpected DSR owner SQL: ${sql}`);
      },
      expectedDeployment,
      operationTime: DateTime.toDateUtc(now),
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration: privacyRegistration,
      scope: { ...principal, correlationId: 'dsr-cases-read-statements' },
    });
    const result = yield* harness.runtime.runRead({
      input: { caseRefs },
      principal,
      registration: dsrCasesRead,
      transport: { correlationId: 'dsr-cases-read-statements' },
    });
    return { queried, result };
  });

const readCases = (caseCount: number) =>
  Effect.gen(function* readCasesEffect() {
    const cases = Array.from({ length: caseCount }, (_, index) => dsrCaseAt(index));
    const queries: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
    const { applicationComposition, expectedDeployment, snapshot } = yield* privacySubjectsPartyProviderComposition;
    const principal = trustVerifiedGatewayPrincipalContext(identity, snapshot.composition.revision);
    const harness = yield* makeReadTestHarness({
      access: 'allowed',
      applicationComposition,
      compositionRevision: snapshot.composition.revision,
      executeOwnerQuery: ({ params, sql }) => {
        queries.push({ params, sql });
        if (sql.includes('from "privacy"."dsr_cases"')) {
          return Effect.succeed(cases.map((record) => ({ record: Schema.encodeSync(DsrCaseSchema)(record) })));
        }
        if (sql.includes('owner_contributions') || workflowTables.some((table) => sql.includes(table))) {
          return Effect.succeed([]);
        }
        return Effect.die(`Unexpected DSR owner SQL: ${sql}`);
      },
      expectedDeployment,
      operationTime: DateTime.toDateUtc(now),
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration: privacyRegistration,
      scope: { ...principal, correlationId: 'dsr-cases-read-statements' },
    });
    const result = yield* harness.runtime.runRead({
      input: { caseRefs: [] },
      principal,
      registration: dsrCasesRead,
      transport: { correlationId: 'dsr-cases-read-statements' },
    });
    return { queries, result };
  });

it.layer(NodeCrypto.layer)('DSR Cases read statement budget', (suite) => {
  suite.effect('reads workflow and Owner Contribution facts once regardless of the number of Cases', () =>
    Effect.gen(function* dsrCasesStatements() {
      const one = yield* readCases(1);
      const three = yield* readCases(3);

      expect(one.queries).toHaveLength(8);
      expect(three.queries).toHaveLength(one.queries.length);
      expect(one.queries.filter(({ sql }) => sql.includes('from "privacy"."dsr_cases"'))).toHaveLength(1);
      for (const table of workflowTables) {
        expect(one.queries.filter(({ sql }) => sql.includes(table))).toHaveLength(1);
      }
      expect(one.queries.filter(({ sql }) => sql.includes('owner_contributions'))).toHaveLength(1);
      expect(three.queries.find(({ sql }) => sql.includes('dsr_deadlines'))?.params).toEqual(
        expect.arrayContaining(['dsr:0', 'dsr:1', 'dsr:2']),
      );
      expect(three.queries.find(({ sql }) => sql.includes('owner_contributions'))?.params).toEqual(
        expect.arrayContaining(['obligation:0', 'obligation:1', 'obligation:2']),
      );
      expect(three.result.items).toHaveLength(3);
      expect(three.result.items.flatMap(({ ownerContributions }) => ownerContributions)).toEqual([]);
    }),
  );

  suite.effect('groups workflow facts and Owner Contributions per Case and obligation within the trusted scope', () =>
    Effect.gen(function* dsrBatchParity() {
      const firstCase = dsrCaseWithObligations(0, ['obligation:shared', 'obligation:a']);
      const secondCase = dsrCaseWithObligations(1, ['obligation:b', 'obligation:shared']);
      const firstDecision = decisionAt('dsr:0', 'decision:0');
      const secondDecision = decisionAt('dsr:1', 'decision:1');
      const firstTask = ownerTaskAt('dsr:0', 'task:0');
      const { queried, result } = yield* readFixture(
        {
          cases: [firstCase, secondCase],
          contributions: [
            contributionAt('obligation:shared', 'contribution:shared:late', '2026-11-09T11:30:00.000Z'),
            contributionAt('obligation:shared', 'contribution:shared:early', '2026-11-09T11:00:00.000Z'),
            contributionAt('obligation:a', 'contribution:a', '2026-11-09T11:10:00.000Z'),
            contributionAt('obligation:b', 'contribution:b', '2026-11-09T11:20:00.000Z'),
          ],
          deadlines: [deadlineAt('dsr:0', 'obligation:shared')],
          decisions: [firstDecision, secondDecision],
          ownerTasks: [firstTask],
          resolverAssignments: [
            resolverAssignmentAt('dsr:0', 'assignment:0'),
            resolverAssignmentAt('dsr:1', 'assignment:1'),
          ],
          responses: [responseAt('dsr:1', 'response:1', 'decision:1')],
          verifications: [verificationAt('dsr:1', 'verification:1')],
        },
        [],
      );

      expect(queried).toHaveLength(8);
      for (const table of workflowTables) {
        const query = queried.find(({ sql }) => sql.includes(`from "privacy"."${table}"`));
        assert(query !== undefined);
        expect(query.params).toEqual([tenantId, legalEntityId, 'dsr:0', 'dsr:1']);
        expect(query.sql).toContain('"tenant_id" = $1');
        expect(query.sql).toContain('"legal_entity_id" = $2');
        expect(query.sql).toContain('"case_ref" in ($3, $4)');
      }
      const contributionQuery = queried.find(({ sql }) => sql.includes('from "privacy"."owner_contributions"'));
      assert(contributionQuery !== undefined);
      expect(contributionQuery.params).toEqual([
        tenantId,
        legalEntityId,
        'obligation:a',
        'obligation:b',
        'obligation:shared',
      ]);
      expect(contributionQuery.sql).toContain('"tenant_id" = $1');
      expect(contributionQuery.sql).toContain('"legal_entity_id" = $2');
      expect(contributionQuery.sql).toContain('"controller_obligation_ref" in ($3, $4, $5)');
      expect(contributionQuery.sql).toMatch(/order by .*controller_obligation_ref.*observed_at/u);

      expect(result.metadata.observedAt).toBe(receivedAt);
      expect(result.items.map(({ caseRecord }) => caseRecord.caseRef)).toEqual(['dsr:0', 'dsr:1']);
      const [first, second] = result.items;
      assert(first !== undefined && second !== undefined);
      expect(first.caseRecord).toEqual(firstCase);
      expect(first.deadlines).toHaveLength(1);
      expect(first.deadlines[0]?.identityStatus).toBe('EXACT');
      expect(first.deadlines[0]?.deadlineAt).toBe('2026-12-09T12:00:00.000Z');
      expect(first.decisions).toEqual([firstDecision]);
      expect(first.resolverAssignments.map(({ assignmentRef }) => assignmentRef)).toEqual(['assignment:0']);
      expect(first.responses).toEqual([]);
      expect(first.tasks.map(({ taskRef }) => taskRef)).toEqual(['task:0']);
      expect(first.verifications).toEqual([]);
      expect(first.summary).toEqual(summarizeDsrCase(firstCase, [firstDecision], [firstTask]));
      expect(first.ownerContributions.map(({ contributionId }) => contributionId)).toEqual([
        'contribution:shared:early',
        'contribution:shared:late',
        'contribution:a',
      ]);

      expect(second.deadlines).toEqual([]);
      expect(second.decisions).toEqual([secondDecision]);
      expect(second.resolverAssignments.map(({ assignmentRef }) => assignmentRef)).toEqual(['assignment:1']);
      expect(second.responses.map(({ responseRef }) => responseRef)).toEqual(['response:1']);
      expect(second.tasks).toEqual([]);
      expect(second.verifications.map(({ verificationRef }) => verificationRef)).toEqual(['verification:1']);
      expect(second.summary).toEqual(summarizeDsrCase(secondCase, [secondDecision], []));
      expect(second.ownerContributions.map(({ contributionId }) => contributionId)).toEqual([
        'contribution:b',
        'contribution:shared:early',
        'contribution:shared:late',
      ]);
    }),
  );

  suite.effect('reads no Owner Contribution statement without obligations and skips unselected Cases', () =>
    Effect.gen(function* dsrEmptyAndFiltered() {
      const withoutObligations = yield* readFixture({ cases: [dsrCaseWithObligations(0, [])] }, []);
      expect(withoutObligations.queried).toHaveLength(7);
      expect(withoutObligations.queried.some(({ sql }) => sql.includes('owner_contributions'))).toBe(false);
      expect(withoutObligations.result.items).toHaveLength(1);
      const [item] = withoutObligations.result.items;
      assert(item !== undefined);
      expect(item.ownerContributions).toEqual([]);
      for (const field of [
        'deadlines',
        'decisions',
        'resolverAssignments',
        'responses',
        'tasks',
        'verifications',
      ] as const) {
        expect(item[field]).toEqual([]);
      }

      const filtered = yield* readFixture(
        { cases: [dsrCaseWithObligations(0, ['obligation:0']), dsrCaseWithObligations(1, ['obligation:1'])] },
        ['dsr:1'],
      );
      expect(filtered.queried).toHaveLength(8);
      for (const table of workflowTables) {
        const query = filtered.queried.find(({ sql }) => sql.includes(`from "privacy"."${table}"`));
        expect(query?.params).toEqual([tenantId, legalEntityId, 'dsr:1']);
      }
      expect(filtered.queried.find(({ sql }) => sql.includes('from "privacy"."owner_contributions"'))?.params).toEqual([
        tenantId,
        legalEntityId,
        'obligation:1',
      ]);
      expect(filtered.result.items.map(({ caseRecord }) => caseRecord.caseRef)).toEqual(['dsr:1']);

      const missing = yield* readFixture({ cases: [dsrCaseWithObligations(0, ['obligation:0'])] }, ['dsr:missing']);
      expect(missing.queried).toHaveLength(1);
      expect(missing.result.items).toEqual([]);
    }),
  );

  suite.effect('bounds every reference list and merges Cases across batches in selection order', () =>
    Effect.gen(function* dsrBatchBounds() {
      const caseCount = DSR_READ_REFERENCE_BATCH_SIZE + 1;
      const cases = Array.from({ length: caseCount }, (_, index) =>
        dsrCaseWithObligations(index, [`obligation:${index}`]),
      );
      const { queried, result } = yield* readFixture(
        {
          cases,
          contributions: cases.map((_, index) =>
            contributionAt(`obligation:${index}`, `contribution:${index}`, receivedAt),
          ),
          verifications: cases.map(({ caseRef }, index) => verificationAt(caseRef, `verification:${index}`)),
        },
        [],
      );

      expect(result.items).toHaveLength(caseCount);
      expect(result.items.map(({ caseRecord }) => caseRecord.caseRef)).toEqual(cases.map(({ caseRef }) => caseRef));
      for (const query of queried) {
        expect(query.params.length).toBeLessThanOrEqual(DSR_READ_REFERENCE_BATCH_SIZE + 2);
      }
      const verificationQueries = queried.filter(({ sql }) => sql.includes('from "privacy"."dsr_verifications"'));
      expect(verificationQueries.map(({ params }) => params.length)).toEqual([DSR_READ_REFERENCE_BATCH_SIZE + 2, 3]);
      const contributionQueries = queried.filter(({ sql }) => sql.includes('from "privacy"."owner_contributions"'));
      expect(contributionQueries.map(({ params }) => params.length)).toEqual([DSR_READ_REFERENCE_BATCH_SIZE + 2, 3]);
      expect(result.items.every(({ verifications }) => verifications.length === 1)).toBe(true);
      expect(result.items.every(({ ownerContributions }) => ownerContributions.length === 1)).toBe(true);
      expect(result.items[0]?.verifications.map(({ verificationRef }) => verificationRef)).toEqual(['verification:0']);
      expect(result.items[caseCount - 1]?.verifications.map(({ verificationRef }) => verificationRef)).toEqual([
        `verification:${caseCount - 1}`,
      ]);
      expect(result.items[caseCount - 1]?.ownerContributions.map(({ contributionId }) => contributionId)).toEqual([
        `contribution:${caseCount - 1}`,
      ]);
    }),
  );
});
