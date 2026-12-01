import { PrivacyEligibilityEvidenceSchema } from '@app/privacy-contracts/domain/privacy-eligibility-evidence';
import {
  ProfileExportFieldSchema,
  SourceProcessingEligibilityRequestSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import { ConfigProvider, Effect, Layer, Logger, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import {
  readCustomerProfileExportFields,
  resolveCustomerProfileExportFields,
} from '../../src/services/customer-profile-export-coverage.service.ts';
import { privacyRelations } from '../../src/database/schema.ts';
import {
  applyProcessingActivityTransition,
  buildProcessingActivity,
} from '../../src/domain/processing-activity-registry.ts';
import { PrivacyApplicabilityScopeSchema } from '../../shared/domain/privacy-applicability.ts';
import { SourceProcessingContextSchema } from '../../shared/domain/source-processing-context.ts';
import { PrivacyResponsibilityAssignmentSchema } from '../../shared/domain/privacy-responsibility-assignment.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-repository.ts';
import { ProcessingActivitySchema } from '../../shared/domain/processing-activity.ts';
import {
  makeProfileExportActivity,
  makeProfileExportFixture,
  profileExportBasisAssignmentId,
} from '../support/customer-profile-export-coverage.fixture.ts';

const fixture = makeProfileExportFixture({
  authMethod: 'api_key',
  dataCategoryRefs: ['opaque-category-a'],
  legalEntityId: '10000000-0000-4000-8000-000000000002',
  operation: 'PROFILE_EXPORT',
  principalId: '10000000-0000-4000-8000-000000000003',
  tenantId: '10000000-0000-4000-8000-000000000001',
});
const evidence = Schema.decodeUnknownSync(PrivacyEligibilityEvidenceSchema)({
  authoritativeReferences: [
    {
      kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT',
      reference: profileExportBasisAssignmentId,
      revision: 'synthetic-basis:1',
    },
  ],
  currentnessConditions: [
    {
      authoritative: true,
      input: 'legalBasis',
      observedAt: fixture.from,
      revision: 'privacy.core.legal-basis-assignments',
      sourceRef: profileExportBasisAssignmentId,
      state: 'CURRENT',
      validUntil: fixture.until,
    },
  ],
  evaluatedScope: fixture.context.intendedScope,
  outcome: 'ALLOWED',
  policyRevisions: [],
  reasonCodes: ['synthetic-current-explicit-authority'],
  trustedDecisionTime: fixture.evaluatedAt,
});
const activity = makeProfileExportActivity(fixture, [{ categoryId: 'opaque-category-a', field: 'PERSON_NAME' }]);
const context = {
  ...fixture.context,
  request: Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
    consumerModuleId: 'party.registry',
    operation: 'PROFILE_EXPORT',
    source: null,
    target: { kind: 'PARTY', resourceId: 'synthetic-local-party' },
  }),
};
const resolve = (
  records: readonly (typeof ProcessingActivitySchema.Type)[],
  currentEvidence = evidence,
  responsibilities: readonly (typeof fixture.controller)[] = [fixture.controller],
  decision = fixture.decision,
) =>
  resolveCustomerProfileExportFields(
    records,
    context,
    currentEvidence,
    fixture.evaluatedAt,
    { decision, policies: [fixture.policy], purposeVersionEnd: fixture.until },
    responsibilities,
  ).pipe(Effect.map((covered) => covered.profileExportFields));

it.effect(
  'each owner field group requires its own explicit current category/content-scope coverage, never label inference',
  () =>
    Effect.gen(function* separateFields() {
      for (const field of ProfileExportFieldSchema.literals) {
        const current = makeProfileExportActivity(fixture, [{ categoryId: 'opaque-category-a', field }]);
        expect(yield* resolve([current])).toEqual([field]);
      }
      const nameOnlyWithUncoveredEmail = makeProfileExportActivity(fixture, [
        { categoryId: 'opaque-category-a', field: 'PERSON_NAME' },
        { categoryId: 'not-in-authorized-category-set', field: 'EMAIL' },
      ]);
      expect(yield* resolve([nameOnlyWithUncoveredEmail])).toEqual(['PERSON_NAME']);
    }),
);
it.effect('absent, ambiguous, stale or non-effective Activity coverage is unavailable, not implicit ALL', () =>
  Effect.gen(function* activityCurrentness() {
    for (const records of [
      [],
      [activity, activity],
      [{ ...activity, currentLifecycle: 'SUSPENDED' }],
      [{ ...activity, updatedAt: '2030-01-01T00:00:00.000Z' }],
      [{ ...activity, lifecycle: activity.lifecycle.map((event) => ({ ...event, to: 'ENDED' })) }],
    ]) {
      const decoded = Schema.decodeUnknownSync(Schema.Array(ProcessingActivitySchema))(records);
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve(decoded)))).toBe(true);
    }
  }),
);
it.effect('does not let an Activity approved under expired assignment A borrow replacement B for the same use', () =>
  Effect.gen(function* exactAssignment() {
    const replacementId = '10000000-0000-4000-8000-000000000041';
    const replacementEvidence = Schema.decodeUnknownSync(PrivacyEligibilityEvidenceSchema)({
      ...evidence,
      authoritativeReferences: [
        { kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT', reference: replacementId, revision: 'synthetic-basis:2' },
      ],
      currentnessConditions: evidence.currentnessConditions.map((condition) => ({
        ...condition,
        sourceRef: replacementId,
      })),
    });
    const resolveReplacement = (record: typeof ProcessingActivitySchema.Type) => resolve([record], replacementEvidence);
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolveReplacement(activity)))).toBe(true);
    const reapproved = {
      ...activity,
      legalBasisAssignmentRefs: activity.legalBasisAssignmentRefs.map((ref) => ({ ...ref, resourceId: replacementId })),
    };
    expect(yield* resolveReplacement(reapproved)).toEqual(['PERSON_NAME']);
  }),
);
it.effect('cannot reuse the same assignment reference under a different evidenced controller', () =>
  Effect.gen(function* exactController() {
    const foreignControllerEvidence = Schema.decodeUnknownSync(PrivacyEligibilityEvidenceSchema)({
      ...evidence,
      evaluatedScope: { ...evidence.evaluatedScope, controllerRef: 'another-controller' },
    });
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([activity], foreignControllerEvidence)))).toBe(
      true,
    );
  }),
);
it.effect('requires a single current controller appointment even while basis, Activity and context stay current', () =>
  Effect.gen(function* controllerCurrentness() {
    const { controller } = fixture;
    const ended = { ...controller, effectiveTo: Option.some(fixture.evaluatedAt) };
    const replacement = { ...controller, assignmentRef: { ...controller.assignmentRef, resourceId: 'replacement' } };
    for (const responsibilities of [
      [],
      [ended],
      [ended, replacement],
      [controller, replacement],
      [{ ...controller, effectiveFrom: fixture.until }],
      [{ ...controller, provenance: { ...controller.provenance, recordedAt: fixture.until } }],
      [{ ...controller, scopeRef: { ...controller.scopeRef, scopeId: 'another-scope' } }],
      [{ ...controller, role: 'PROCESSOR' }],
      [
        {
          ...controller,
          holder: {
            holder: {
              moduleId: 'core.identity',
              resourceId: 'other-company',
              resourceType: 'core.identity.legal-entity',
              tenantId: context.tenantId,
            },
            holderKind: 'LEGAL_ENTITY',
          },
        },
      ],
    ] satisfies (typeof controller)[][]) {
      expect(
        Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([activity], evidence, responsibilities))),
      ).toBe(true);
    }
    const decision = { ...fixture.decision, responsibilityAssignmentRefs: [replacement.assignmentRef] };
    const approved = { ...activity, applicabilityDecisions: [decision] };
    const reappointed = { ...activity.processingScope, responsibilityAssignmentRefs: [replacement.assignmentRef] };
    // Updating only the decision or only the Activity's processing scope must not authorize the replacement.
    expect(
      Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([approved], evidence, [replacement], decision))),
    ).toBe(true);
    expect(
      Schema.is(ReadHandlerUnavailable)(
        yield* Effect.flip(resolve([{ ...activity, processingScope: reappointed }], evidence, [replacement])),
      ),
    ).toBe(true);
    expect(yield* resolve([{ ...approved, processingScope: reappointed }], evidence, [replacement], decision)).toEqual([
      'PERSON_NAME',
    ]);
  }),
);
it.effect('bounds disclosure at the earliest exclusive end of the facts actually authorizing the fields', () =>
  Effect.gen(function* disclosureWindows() {
    const earlier = '2026-11-07T12:00:00.001Z';
    const approval = { decision: fixture.decision, policies: [fixture.policy], purposeVersionEnd: fixture.until };
    const facts = { activity, approval, context, controller: fixture.controller, evidence };
    const ends = Schema.decodeUnknownSync(ProcessingActivitySchema)({
      ...activity,
      lifecycle: [
        ...activity.lifecycle,
        {
          ...activity.lifecycle[0],
          effectiveAt: earlier,
          from: 'EFFECTIVE',
          to: 'ENDED',
        },
      ],
    });
    for (const selected of [
      { ...facts, context: { ...context, validUntil: earlier } },
      {
        ...facts,
        context: { ...context, applicabilityAuthority: { ...context.applicabilityAuthority, validUntil: earlier } },
      },
      { ...facts, controller: { ...fixture.controller, effectiveTo: Option.some(earlier) } },
      { ...facts, activity: ends },
      { ...facts, approval: { ...approval, purposeVersionEnd: earlier } },
      { ...facts, approval: { ...approval, policies: [{ ...fixture.policy, effectiveTo: earlier }] } },
      {
        ...facts,
        evidence: {
          ...evidence,
          currentnessConditions: evidence.currentnessConditions.map((condition) => ({
            ...condition,
            validUntil: earlier,
          })),
        },
      },
    ]) {
      expect(
        yield* resolveCustomerProfileExportFields(
          [selected.activity],
          selected.context,
          selected.evidence,
          fixture.evaluatedAt,
          selected.approval,
          [selected.controller],
        ),
      ).toEqual({ profileExportFields: ['PERSON_NAME'], profileExportValidUntil: earlier });
    }
  }),
);
it.effect('rejects missing, ambiguous, stale, future and unbound current assignment evidence', () =>
  Effect.gen(function* currentAssignmentEvidence() {
    const [condition] = evidence.currentnessConditions;
    const alternatives = [
      { ...evidence, authoritativeReferences: [] },
      {
        ...evidence,
        authoritativeReferences: [...evidence.authoritativeReferences, ...evidence.authoritativeReferences],
      },
      { ...evidence, currentnessConditions: [] },
      { ...evidence, currentnessConditions: [condition, condition] },
      { ...evidence, currentnessConditions: [{ ...condition, state: 'STALE' }] },
      { ...evidence, currentnessConditions: [{ ...condition, authoritative: false }] },
      { ...evidence, currentnessConditions: [{ ...condition, sourceRef: 'another-assignment' }] },
      { ...evidence, currentnessConditions: [{ ...condition, observedAt: fixture.until }] },
      { ...evidence, currentnessConditions: [{ ...condition, validUntil: fixture.evaluatedAt }] },
    ];
    for (const alternative of alternatives) {
      const decoded = Schema.decodeUnknownSync(PrivacyEligibilityEvidenceSchema)(alternative);
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([activity], decoded)))).toBe(true);
    }
    const foreignAssignment = Schema.decodeUnknownSync(ProcessingActivitySchema)({
      ...activity,
      legalBasisAssignmentRefs: activity.legalBasisAssignmentRefs.map((ref) => ({
        ...ref,
        tenantId: '20000000-0000-4000-8000-000000000001',
      })),
    });
    expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([foreignAssignment])))).toBe(true);
  }),
);
it.effect(
  'requires exact controller/use, company, purpose version, recipient/category transfer and published owner capability',
  () =>
    Effect.gen(function* exactAuthority() {
      const alternatives = [
        { ...activity, legalEntityId: '20000000-0000-4000-8000-000000000002' },
        {
          ...activity,
          processingScope: { ...activity.processingScope, purposeVersionId: '20000000-0000-4000-8000-000000000011' },
        },
        {
          ...activity,
          recipientRefs: activity.recipientRefs.map((ref) => ({ ...ref, resourceId: 'another-recipient' })),
        },
        { ...activity, recipientTransfers: [] },
        {
          ...activity,
          dataCoverage: activity.dataCoverage.map((coverage) => ({
            ...coverage,
            ownerCapability: 'party.registry.source-profile-export.read',
          })),
        },
        {
          ...activity,
          dataCoverage: activity.dataCoverage.map((coverage) => ({
            ...coverage,
            recordContentScope: 'unrecognized-field-scope',
          })),
        },
        { ...activity, dataCategoryRefs: [] },
        {
          ...activity,
          applicabilityDecisions: activity.applicabilityDecisions.map((decision) => ({
            ...decision,
            authority: {
              ...fixture.context.applicabilityAuthority.authority,
              controllerRef: {
                ...fixture.context.applicabilityAuthority.authority.controllerRef,
                resourceId: 'another-controller',
              },
            },
          })),
        },
      ];
      for (const alternative of alternatives) {
        const decoded = Schema.decodeUnknownSync(ProcessingActivitySchema)(alternative);
        expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([decoded])))).toBe(true);
      }
    }),
);

const observeCoverage = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
  enabled: boolean,
) =>
  Effect.gen(function* observeClosedCoverageTrace() {
    const logged: unknown[] = [];
    const result = yield* effect.pipe(
      Effect.match({ onFailure: (failure) => failure, onSuccess: (value) => value }),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(enabled ? { ONTOS_C14_TRACE_PROBLEMS: 'true' } : {}),
      ),
      Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => logged.push(message))])),
    );
    return { logged, result };
  });
const expectTrace = (logged: readonly unknown[], stages: readonly string[]) =>
  expect(logged).toEqual(stages.map((stage) => [{ boundary: 'privacy-source-processing', stage }]));
type CoverageArguments = Parameters<typeof resolveCustomerProfileExportFields>;
const coverageApproval = { decision: fixture.decision, policies: [fixture.policy], purposeVersionEnd: fixture.until };
const coverageArguments: CoverageArguments = [
  [activity],
  context,
  evidence,
  fixture.evaluatedAt,
  { decision: fixture.decision, policies: [fixture.policy], purposeVersionEnd: fixture.until },
  [fixture.controller],
];

it.effect(
  'coverage tracing stays closed, off by default, and reports simultaneous Activity predicate failures in one pass',
  () =>
    Effect.gen(function* simultaneousActivityFailures() {
      const broken = Schema.decodeUnknownSync(ProcessingActivitySchema)({
        ...activity,
        activityRef: { ...activity.activityRef, tenantId: '20000000-0000-4000-8000-000000000001' },
        applicabilityDecisions: [],
        currentLifecycle: 'SUSPENDED',
        legalBasisAssignmentRefs: [],
        legalEntityId: '20000000-0000-4000-8000-000000000002',
        lifecycle: activity.lifecycle.map((event) => ({ ...event, to: 'ENDED' })),
        processingScope: {
          ...activity.processingScope,
          applicabilityScope: { ...activity.processingScope.applicabilityScope, facts: [] },
          purposeRef: { ...activity.processingScope.purposeRef, resourceId: '20000000-0000-4000-8000-000000000010' },
          purposeVersionId: '20000000-0000-4000-8000-000000000011',
        },
        recipientRefs: activity.recipientRefs.map((ref) => ({
          ...ref,
          resourceId: 'private-test-recipient',
          tenantId: '20000000-0000-4000-8000-000000000001',
        })),
        updatedAt: fixture.until,
      });
      const args: CoverageArguments = [
        [broken],
        context,
        evidence,
        fixture.evaluatedAt,
        coverageArguments[4],
        [fixture.controller],
      ];
      const on = yield* observeCoverage(resolveCustomerProfileExportFields(...args), true);
      const off = yield* observeCoverage(resolveCustomerProfileExportFields(...args), false);
      expect(on.result).toEqual(off.result);
      expect(Schema.is(ReadHandlerUnavailable)(on.result)).toBe(true);
      expect(off.logged).toEqual([]);
      expectTrace(on.logged, [
        'coverage-activities-no-match',
        'coverage-basis-activity-binding',
        'coverage-activity-tenant',
        'coverage-activity-company',
        'coverage-activity-current-lifecycle',
        'coverage-activity-effective-lifecycle',
        'coverage-activity-updated-at',
        'coverage-activity-purpose',
        'coverage-activity-purpose-version',
        'coverage-activity-scope',
        'coverage-activity-recipients',
        'coverage-activity-recipient-tenant',
        'coverage-decision-activity-approval',
      ]);
      const approvedOn = yield* observeCoverage(resolveCustomerProfileExportFields(...coverageArguments), true);
      const approvedOff = yield* observeCoverage(resolveCustomerProfileExportFields(...coverageArguments), false);
      expect(approvedOn).toEqual(approvedOff);
      expect(approvedOn.logged).toEqual([]);
    }),
);

it.effect(
  'coverage diagnostics distinguish every remaining pure rejection family without changing decisions or leaking inputs',
  () =>
    Effect.gen(function* closedCoverageFailureFamilies() {
      const approval = coverageApproval;
      const brokenContext = Schema.decodeUnknownSync(SourceProcessingContextSchema)({
        ...context,
        applicabilityAuthority: {
          ...context.applicabilityAuthority,
          authority: {
            ...context.applicabilityAuthority.authority,
            legalEntityId: '20000000-0000-4000-8000-000000000002',
          },
          status: 'STALE',
          validUntil: fixture.from,
        },
        effectiveFrom: fixture.until,
        request: { ...context.request, consumerModuleId: 'commerce.customer-context' },
        validUntil: fixture.from,
      });
      const brokenEvidence = Schema.decodeUnknownSync(PrivacyEligibilityEvidenceSchema)({
        ...evidence,
        evaluatedScope: {
          ...context.intendedScope,
          controllerRef: 'private-test-controller',
          operation: 'CREATE',
          processingScopeRef: { scopeId: 'private-test-scope', scopeType: 'privacy.processing-scope' },
          purposeRef: 'private-test-purpose',
          purposeVersionId: 'private-test-version',
          recipientRefs: [],
        },
        outcome: 'NOT_ALLOWED',
        trustedDecisionTime: fixture.from,
      });
      const [condition] = evidence.currentnessConditions;
      const brokenBasis = {
        ...evidence,
        currentnessConditions: [
          {
            ...condition,
            authoritative: false,
            observedAt: fixture.until,
            sourceRef: 'private-test-unbound',
            state: 'STALE',
            validUntil: fixture.from,
          },
        ],
      } satisfies typeof evidence;
      const brokenDecision = {
        ...fixture.decision,
        authority: {
          ...context.applicabilityAuthority.authority,
          legalEntityId: '20000000-0000-4000-8000-000000000002',
        },
        evaluatedAt: fixture.evaluatedAt,
        evaluatedScope: { ...fixture.decision.evaluatedScope, facts: [] },
        outcome: 'UNRESOLVED',
      } satisfies typeof fixture.decision;
      const brokenController = Schema.decodeUnknownSync(Schema.toType(PrivacyResponsibilityAssignmentSchema))({
        ...fixture.controller,
        actor: { ...fixture.controller.actor, tenantId: '20000000-0000-4000-8000-000000000001' },
        assignmentRef: { ...fixture.controller.assignmentRef, tenantId: '20000000-0000-4000-8000-000000000001' },
        effectiveFrom: fixture.until,
        effectiveTo: Option.some(fixture.from),
        holder: {
          holder: {
            moduleId: 'core.identity',
            resourceId: '20000000-0000-4000-8000-000000000002',
            resourceType: 'core.identity.legal-entity',
            tenantId: '20000000-0000-4000-8000-000000000001',
          },
          holderKind: 'LEGAL_ENTITY',
        },
        provenance: { ...fixture.controller.provenance, recordedAt: fixture.until },
        role: 'PROCESSOR',
        scopeRef: { scopeId: 'private-test-scope', scopeType: 'privacy.processing-scope' },
      });
      const brokenMapping = Schema.decodeUnknownSync(ProcessingActivitySchema)({
        ...activity,
        dataCategoryRefs: [],
        dataCoverage: activity.dataCoverage.map((coverage) => ({
          ...coverage,
          dataCategoryRef: {
            ...coverage.dataCategoryRef,
            resourceId: 'private-test-category',
            tenantId: '20000000-0000-4000-8000-000000000001',
          },
          ownerCapability: 'private-test-capability',
          ownerModuleId: 'private-test-owner',
          recordContentScope: 'private-test-content',
          systemOfRecordRef: { ...coverage.systemOfRecordRef, tenantId: '20000000-0000-4000-8000-000000000001' },
        })),
        recipientTransfers: [],
        systemOfRecordRefs: [],
      });
      const cases: readonly { readonly args: CoverageArguments; readonly stages: readonly string[] }[] = [
        {
          args: [[activity], brokenContext, brokenEvidence, fixture.evaluatedAt, approval, [fixture.controller]],
          stages: [
            'coverage-context-decision-time',
            'coverage-context-effective-from',
            'coverage-context-valid-until',
            'coverage-context-authority-status',
            'coverage-context-authority-valid-until',
            'coverage-use-outcome',
            'coverage-use-operation',
            'coverage-use-intended-scope',
            'coverage-use-processing-scope',
            'coverage-use-recipients-empty',
            'coverage-use-request',
            'coverage-use-authority-company',
            'coverage-use-controller',
            'coverage-use-purpose',
            'coverage-use-purpose-version',
          ],
        },
        {
          args: [[], context, evidence, fixture.evaluatedAt, approval, [fixture.controller]],
          stages: ['coverage-activities-absent'],
        },
        {
          args: [[activity, activity], context, evidence, fixture.evaluatedAt, approval, [fixture.controller]],
          stages: ['coverage-activities-ambiguous'],
        },
        {
          args: [[activity], context, brokenBasis, fixture.evaluatedAt, approval, [fixture.controller]],
          stages: [
            'coverage-activities-no-match',
            'coverage-basis-currentness',
            'coverage-basis-authoritative',
            'coverage-basis-source-binding',
            'coverage-basis-observed-at',
            'coverage-basis-valid-until',
          ],
        },
        {
          args: [
            [activity],
            context,
            {
              ...evidence,
              authoritativeReferences: [...evidence.authoritativeReferences, ...evidence.authoritativeReferences],
              currentnessConditions: [...evidence.currentnessConditions, ...evidence.currentnessConditions],
            },
            fixture.evaluatedAt,
            approval,
            [fixture.controller],
          ],
          stages: [
            'coverage-activities-no-match',
            'coverage-basis-reference-cardinality',
            'coverage-basis-condition-cardinality',
          ],
        },
        {
          args: [
            [activity],
            context,
            evidence,
            fixture.evaluatedAt,
            { ...approval, decision: brokenDecision },
            [fixture.controller],
          ],
          stages: [
            'coverage-activities-no-match',
            'coverage-decision-outcome',
            'coverage-decision-authority',
            'coverage-decision-scope',
            'coverage-decision-time',
            'coverage-decision-activity-approval',
          ],
        },
        {
          args: [[activity], context, evidence, fixture.evaluatedAt, approval, []],
          stages: ['coverage-controller-absent'],
        },
        {
          args: [[activity], context, evidence, fixture.evaluatedAt, approval, [brokenController]],
          stages: [
            'coverage-controller-no-match',
            'coverage-controller-role',
            'coverage-controller-tenant',
            'coverage-controller-scope',
            'coverage-controller-holder',
            'coverage-controller-recorded-at',
            'coverage-controller-effective-from',
            'coverage-controller-effective-to',
          ],
        },
        {
          args: [
            [activity],
            context,
            evidence,
            fixture.evaluatedAt,
            approval,
            [fixture.controller, fixture.controller],
          ],
          stages: ['coverage-controller-ambiguous'],
        },
        {
          args: [
            [activity],
            context,
            evidence,
            fixture.evaluatedAt,
            approval,
            [
              {
                ...fixture.controller,
                assignmentRef: { ...fixture.controller.assignmentRef, resourceId: 'private-test-unapproved' },
              },
            ],
          ],
          stages: ['coverage-controller-decision-approval', 'coverage-controller-activity-approval'],
        },
        {
          args: [
            [{ ...activity, dataCoverage: [] }],
            context,
            evidence,
            fixture.evaluatedAt,
            approval,
            [fixture.controller],
          ],
          stages: ['coverage-fields-empty', 'coverage-mapping-absent'],
        },
        {
          args: [[brokenMapping], context, evidence, fixture.evaluatedAt, approval, [fixture.controller]],
          stages: [
            'coverage-fields-empty',
            'coverage-mapping-owner',
            'coverage-mapping-content-scope',
            'coverage-mapping-category-tenant',
            'coverage-mapping-system-tenant',
            'coverage-mapping-system-binding',
            'coverage-mapping-intended-category',
            'coverage-mapping-activity-category',
            'coverage-mapping-recipient-transfer',
          ],
        },
        {
          args: [
            [activity],
            context,
            evidence,
            fixture.evaluatedAt,
            { ...approval, purposeVersionEnd: fixture.from },
            [fixture.controller],
          ],
          stages: ['coverage-deadline-expired'],
        },
      ];
      for (const { args, stages } of cases) {
        const on = yield* observeCoverage(resolveCustomerProfileExportFields(...args), true);
        const off = yield* observeCoverage(resolveCustomerProfileExportFields(...args), false);
        expect(on.result).toEqual(off.result);
        expect(Schema.is(ReadHandlerUnavailable)(on.result)).toBe(true);
        expect(off.logged).toEqual([]);
        expectTrace(on.logged, stages);
      }
    }),
);

it.effect(
  'uses the real Drizzle/Postgres statement and persisted Activity codec while separating read boundary failures',
  () =>
    Effect.gen(function* persistedCoverageReadFailures() {
      const proposed = buildProcessingActivity({
        actor: fixture.controller.actor,
        createdAt: fixture.from,
        legalEntityId: context.legalEntityId,
        request: activity,
        resourceId: activity.activityRef.resourceId,
        tenantId: context.tenantId,
      });
      const effective = applyProcessingActivityTransition(
        proposed,
        fixture.controller.actor,
        'EFFECTIVE',
        ['private-test-authority'],
        fixture.from,
        fixture.from,
      );
      const persisted = Schema.decodeUnknownSync(Schema.fromJsonString(ProcessingActivitySchema))(
        Schema.encodeSync(Schema.fromJsonString(ProcessingActivitySchema))(effective),
      );
      const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authContextRef: 'job:private-test:run:10000000-0000-4000-8000-000000000005',
        authMethod: 'system',
        principalId: context.principalId,
        tenantId: context.tenantId,
      });
      const tenantScope = { ...principal, correlationId: 'private-test-correlation' };
      const scope = { ...tenantScope, legalEntityId: context.legalEntityId };
      const statements: { readonly params: readonly unknown[]; readonly statement: string }[] = [];
      const queryFailure = new SqlError({ reason: new UnknownError({ cause: 'private-test-query' }) });
      const responsibilityFailure = new PrivacyOperationPersistenceError({
        code: 'privacy_operation_persistence_unavailable',
        reason: 'private-test-responsibility',
      });
      const scenarios: readonly ('allowed' | 'scope' | 'encoding' | 'query' | 'bound' | 'decode' | 'responsibility')[] =
        ['allowed', 'scope', 'encoding', 'query', 'bound', 'decode', 'responsibility'];
      for (const scenario of scenarios) {
        const connection = testSqlConnection((statement, params) => {
          statements.push({ params, statement });
          return scenario === 'query'
            ? Effect.fail(queryFailure)
            : Effect.succeed(
                scenario === 'bound'
                  ? Array.from({ length: 4097 }, () => ({ record: persisted }))
                  : [{ record: scenario === 'decode' ? { private: 'private-test-invalid-record' } : persisted }],
              );
        });
        const database = yield* makeWithDefaults({ relations: privacyRelations }).pipe(
          Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer))),
        );
        const read = readCustomerProfileExportFields(
          database,
          scenario === 'scope' ? tenantScope : scope,
          scenario === 'encoding'
            ? {
                ...context,
                applicabilityAuthority: {
                  ...context.applicabilityAuthority,
                  scope: { ...context.applicabilityAuthority.scope, facts: [{ dimension: 'CATEGORY', value: '' }] },
                },
              }
            : context,
          evidence,
          fixture.evaluatedAt,
          coverageArguments[4],
          {
            listResponsibilities: () =>
              scenario === 'responsibility' ? Effect.fail(responsibilityFailure) : Effect.succeed([fixture.controller]),
          },
        );
        const on = yield* observeCoverage(read, true);
        const off = yield* observeCoverage(read, false);
        expect(on.result).toEqual(off.result);
        expect(off.logged).toEqual([]);
        const stages = {
          allowed: [],
          bound: ['coverage-activity-row-bound-exceeded'],
          decode: ['coverage-activity-decoding-unavailable'],
          encoding: ['coverage-scope-encoding-unavailable'],
          query: ['coverage-activity-query-unavailable'],
          responsibility: ['coverage-responsibilities-unavailable'],
          scope: ['coverage-scope-mismatch'],
        };
        expectTrace(on.logged, stages[scenario]);
        expect(Schema.is(ReadHandlerUnavailable)(on.result)).toBe(scenario !== 'allowed');
      }
      expect(
        statements.every(
          ({ statement }) =>
            statement.includes('"privacy"."processing_activities"') &&
            statement.includes('"current_lifecycle"') &&
            statement.includes("->'processingScope'->'applicabilityScope'"),
        ),
      ).toBe(true);
      expect(
        statements.every(
          ({ params }) =>
            params[0] === context.tenantId &&
            params[1] === context.legalEntityId &&
            params[2] === 'EFFECTIVE' &&
            params[3] ===
              Schema.encodeSync(Schema.fromJsonString(PrivacyApplicabilityScopeSchema))(
                context.applicabilityAuthority.scope,
              ) &&
            params[4] === 4097,
        ),
      ).toBe(true);
    }),
);
