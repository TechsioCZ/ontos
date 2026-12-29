import { PrivacyEligibilityEvidenceSchema } from '@app/privacy-contracts/domain/privacy-eligibility-evidence';
import {
  ProfileExportFieldSchema,
  SourceProcessingEligibilityRequestSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import { Effect, Option, Schema } from 'effect';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import { resolveCustomerProfileExportFields } from '../../src/services/customer-profile-export-coverage.service.ts';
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
// Match resolveEligibilityInputs: reference = assignment ID, reference revision = basis version,
// currentness revision = assignment ID, sourceRef = the authoritative owner collection.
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
      revision: profileExportBasisAssignmentId,
      sourceRef: 'privacy.core.legal-basis-assignments',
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

it.effect('binds native owner currentness to the exact assignment ID, not its basis version or source collection', () =>
  Effect.gen(function* persistedAssignmentBinding() {
    expect(evidence.authoritativeReferences).toEqual([
      {
        kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT',
        reference: profileExportBasisAssignmentId,
        revision: 'synthetic-basis:1',
      },
    ]);
    expect(evidence.currentnessConditions).toEqual([
      {
        authoritative: true,
        input: 'legalBasis',
        observedAt: fixture.from,
        revision: profileExportBasisAssignmentId,
        sourceRef: 'privacy.core.legal-basis-assignments',
        state: 'CURRENT',
        validUntil: fixture.until,
      },
    ]);
    expect(
      yield* resolveCustomerProfileExportFields(
        [activity],
        context,
        evidence,
        fixture.evaluatedAt,
        { decision: fixture.decision, policies: [fixture.policy], purposeVersionEnd: fixture.until },
        [fixture.controller],
      ),
    ).toEqual({ profileExportFields: ['PERSON_NAME'], profileExportValidUntil: fixture.until });
  }),
);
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
      const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(ProcessingActivitySchema))(records);
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve(decoded)))).toBe(true);
    }
  }),
);
it.effect('does not let an Activity approved under expired assignment A borrow replacement B for the same use', () =>
  Effect.gen(function* exactAssignment() {
    const replacementId = '10000000-0000-4000-8000-000000000041';
    const replacementEvidence = yield* Schema.decodeUnknownEffect(PrivacyEligibilityEvidenceSchema)({
      ...evidence,
      authoritativeReferences: [
        { kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT', reference: replacementId, revision: 'synthetic-basis:2' },
      ],
      currentnessConditions: evidence.currentnessConditions.map((condition) => ({
        ...condition,
        revision: replacementId,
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
    const foreignControllerEvidence = yield* Schema.decodeUnknownEffect(PrivacyEligibilityEvidenceSchema)({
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
    const ends = yield* Schema.decodeUnknownEffect(ProcessingActivitySchema)({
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
it.effect('rejects missing, duplicate, stale, future, expired and wrong-owner assignment evidence', () =>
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
      { ...evidence, currentnessConditions: [{ ...condition, revision: 'another-assignment' }] },
      { ...evidence, currentnessConditions: [{ ...condition, revision: 'synthetic-basis:1' }] },
      { ...evidence, currentnessConditions: [{ ...condition, sourceRef: 'privacy.core.consent-decisions' }] },
      { ...evidence, currentnessConditions: [{ ...condition, sourceRef: profileExportBasisAssignmentId }] },
      { ...evidence, currentnessConditions: [{ ...condition, observedAt: fixture.until }] },
      { ...evidence, currentnessConditions: [{ ...condition, validUntil: fixture.from }] },
      { ...evidence, currentnessConditions: [{ ...condition, validUntil: fixture.evaluatedAt }] },
    ];
    for (const alternative of alternatives) {
      const decoded = yield* Schema.decodeUnknownEffect(PrivacyEligibilityEvidenceSchema)(alternative);
      expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([activity], decoded)))).toBe(true);
    }
    const foreignAssignment = yield* Schema.decodeUnknownEffect(ProcessingActivitySchema)({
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
        const decoded = yield* Schema.decodeUnknownEffect(ProcessingActivitySchema)(alternative);
        expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(resolve([decoded])))).toBe(true);
      }
    }),
);
