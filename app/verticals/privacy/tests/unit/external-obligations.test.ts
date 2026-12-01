import { Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';

import {
  assessExternalObligations,
  createExternalObligation,
  ExternalObligationSchema,
  reviseExternalObligation,
  updateExternalObligationDelivery,
} from '../../shared/domain/external-obligations.ts';
import type { ExternalObligation } from '../../shared/domain/external-obligations.ts';
import {
  handleRecordExternalObligation,
  recordExternalObligationAction,
} from '../../src/actions/record-external-obligation.action.ts';

const obligationOf = Schema.decodeUnknownSync(ExternalObligationSchema);
const base = obligationOf({
  affectedScopeRefs: ['scope-a'],
  createdAt: '2026-09-14T10:00:00Z',
  evidenceRefs: ['evidence-a'],
  executionStatus: 'ACHIEVED',
  forwardingStatus: 'ACKNOWLEDGED',
  measureId: 'measure-1',
  notificationStatus: 'ACKNOWLEDGED',
  obligationId: 'obligation-a',
  processingRelationshipRef: 'disclosure-a',
  provenanceRefs: ['activity-a', 'transfer-a'],
  reason: null,
  requiredResult: 'downstream deletion',
  revision: 1,
  roleHolder: { holderKnown: true, holderRef: 'processor-a', role: 'PROCESSOR', unknownReason: null },
  sourceDecisionRef: 'decision-1',
  sourceDecisionRevision: 2,
  subjectRef: 'subject-1',
  tenantId: 'tenant-1',
  updatedAt: '2026-09-14T10:00:00Z',
});

/** Why the obligation was refused; `ACCEPTED` when it was not. */
const reasonOf = (program: ReturnType<typeof createExternalObligation>) =>
  program.pipe(
    Effect.as('ACCEPTED'),
    Effect.catchTag('ExternalObligationInvariantError', ({ reason }) => Effect.succeed(reason)),
  );

describe('Privacy external recipient and processor obligations', () => {
  it.effect('keeps processor and known subprocessor obligations separate', () =>
    Effect.gen(function* separate() {
      const a = yield* createExternalObligation(base);
      const b = yield* createExternalObligation({
        ...base,
        obligationId: 'obligation-b',
        processingRelationshipRef: 'disclosure-b',
        roleHolder: { holderKnown: true, holderRef: 'subprocessor-b', role: 'PROCESSOR', unknownReason: null },
      });
      expect(assessExternalObligations([a, b]).complete).toBe(true);
      expect(a.roleHolder.holderRef).not.toBe(b.roleHolder.holderRef);
      // the first processor being done never completes the obligation of the known subprocessor
      const pending = { ...b, executionStatus: 'PENDING' } as const;
      expect(assessExternalObligations([a, pending])).toMatchObject({
        complete: false,
        unresolvedObligationIds: ['obligation-b'],
      });
    }),
  );

  it.effect('does not treat forwarding or notification, or an acknowledgement, as execution', () =>
    Effect.gen(function* acknowledgement() {
      const pending = yield* createExternalObligation({
        ...base,
        evidenceRefs: [],
        executionStatus: 'PENDING',
        forwardingStatus: 'ACKNOWLEDGED',
        notificationStatus: 'ACKNOWLEDGED',
      });
      expect(assessExternalObligations([pending]).complete).toBe(false);
      const receipt = updateExternalObligationDelivery(pending, {
        evidenceRefs: ['receipt'],
        forwardingStatus: 'SENT',
        notificationStatus: 'SENT',
        reason: null,
        updatedAt: '2026-09-14T10:01:00Z',
      });
      expect(receipt.executionStatus).toBe('PENDING');
    }),
  );

  it.effect.each(['ACHIEVED', 'PARTIAL'] as const)(
    '%s needs effect evidence: an acknowledgement or a claim without any evidence reference is refused',
    (executionStatus) =>
      Effect.gen(function* noEvidence() {
        const claimed = { ...base, evidenceRefs: [], executionStatus };
        expect(yield* reasonOf(createExternalObligation(claimed))).toContain('evidence');
        const pending = { ...base, evidenceRefs: [], executionStatus: 'PENDING' } as const;
        const revised = { ...pending, executionStatus, revision: 2 };
        expect(yield* reasonOf(reviseExternalObligation(pending, revised))).toContain('evidence');
        const evidenced = yield* reviseExternalObligation(pending, {
          ...revised,
          evidenceRefs: ['fictional-effect-evidence', 'fictional-effect-evidence'],
        });
        expect(evidenced.evidenceRefs).toEqual(['fictional-effect-evidence']);
        // partial progress is never the whole obligation
        expect(assessExternalObligations([evidenced]).complete).toBe(executionStatus === 'ACHIEVED');
      }),
  );

  it.effect.each([
    ['source decision', 'decision-1'],
    ['measure', 'measure-1'],
    ['obligation', 'obligation-a'],
    ['processing relationship', 'disclosure-a'],
    ['subject', 'subject-1'],
    ['role holder', 'processor-a'],
    ['affected scope', 'scope-a'],
    ['provenance', 'transfer-a'],
  ] as const)('never takes the %s reference of the obligation itself as evidence of its effect', ([, ownRef]) =>
    Effect.gen(function* ownRecord() {
      expect(yield* reasonOf(createExternalObligation({ ...base, evidenceRefs: [ownRef] }))).toContain('evidence');
      // beside real effect evidence the approval or other record may be carried: one receipt may hold both
      expect(yield* reasonOf(createExternalObligation({ ...base, evidenceRefs: [ownRef, 'fictional-effect'] }))).toBe(
        'ACCEPTED',
      );
    }),
  );

  it.effect.each([
    ['PENDING', 'ACHIEVED'],
    ['PENDING', 'PARTIAL'],
    ['INDETERMINATE', 'ACHIEVED'],
    ['PARTIAL', 'ACHIEVED'],
  ] as const)('from %s, states %s only on a reference the obligation did not already hold', ([from, to]) =>
    Effect.gen(function* newEvidence() {
      // what is already held may be the acknowledgement, or may have proven only a part
      const current = { ...base, evidenceRefs: ['fictional-ack'], executionStatus: from } as const;
      const next = { ...current, executionStatus: to, revision: 2 } as const;
      expect(yield* reasonOf(reviseExternalObligation(current, next))).toContain('evidence');
      const relabelled = { ...next, evidenceRefs: ['fictional-ack', 'activity-a'] };
      expect(yield* reasonOf(reviseExternalObligation(current, relabelled))).toContain('evidence');
      const evidenced = { ...next, evidenceRefs: ['fictional-ack', 'fictional-effect'] };
      expect(yield* reasonOf(reviseExternalObligation(current, evidenced))).toBe('ACCEPTED');
    }),
  );

  it.effect('keeps every earlier evidence reference, and lets a claim stay or shrink without a new one', () =>
    Effect.gen(function* kept() {
      const pending = { ...base, evidenceRefs: ['fictional-ack'], executionStatus: 'PENDING' } as const;
      const dropped = { ...pending, evidenceRefs: [], revision: 2 };
      expect(yield* reasonOf(reviseExternalObligation(pending, dropped))).toContain('earlier evidence');
      for (const executionStatus of ['ACHIEVED', 'PARTIAL', 'INDETERMINATE'] as const) {
        const next = { ...base, executionStatus, reason: 'fictional correction', revision: 2 };
        expect(yield* reasonOf(reviseExternalObligation(base, next))).toBe('ACCEPTED');
      }
    }),
  );

  it.effect.each([
    ['measure', { measureId: 'measure-2' }],
    ['role holder', { roleHolder: { ...base.roleHolder, holderRef: 'processor-b' } }],
    ['role', { roleHolder: { ...base.roleHolder, role: 'RECIPIENT' } }],
    ['affected scope', { affectedScopeRefs: ['scope-a', 'scope-b'] }],
    ['processing relationship', { processingRelationshipRef: 'disclosure-b' }],
    ['source decision', { sourceDecisionRef: 'decision-2' }],
    ['source decision revision', { sourceDecisionRevision: 3 }],
    ['required result', { requiredResult: 'downstream notification' }],
    ['subject', { subjectRef: 'subject-2' }],
    ['Tenant', { tenantId: 'tenant-2' }],
    ['creation time', { createdAt: '2026-09-15T10:00:00Z' }],
    ['obligation', { obligationId: 'obligation-b' }],
  ] as const)('never changes the %s of an obligation across revisions', ([, change]) =>
    Effect.gen(function* frozen() {
      const next = obligationOf({ ...base, ...change, revision: 2 });
      expect(yield* reasonOf(reviseExternalObligation(base, next))).toContain('identity');
    }),
  );

  it.effect('revises statuses, evidence and reason of the same obligation, whatever the scope order', () =>
    Effect.gen(function* revised() {
      const current = { ...base, affectedScopeRefs: ['scope-a', 'scope-b'], executionStatus: 'PENDING' } as const;
      const next = yield* reviseExternalObligation(current, {
        ...current,
        affectedScopeRefs: ['scope-b', 'scope-a'],
        executionStatus: 'INDETERMINATE',
        reason: 'the response was lost after a possible effect',
        revision: 2,
      });
      expect(next.executionStatus).toBe('INDETERMINATE');
      expect(assessExternalObligations([next]).complete).toBe(false);
    }),
  );

  it.effect('refuses a malformed role holder with a typed error, never a thrown one', () =>
    Effect.gen(function* typed() {
      const malformed: ExternalObligation = {
        ...base,
        roleHolder: { holderKnown: true, holderRef: null, role: 'RECIPIENT', unknownReason: null },
      };
      expect(yield* reasonOf(createExternalObligation(malformed))).toContain('Role-holder');
      expect(Exit.isFailure(yield* Effect.exit(createExternalObligation(malformed)))).toBe(true);
    }),
  );

  it.effect('fails closed for unknown role holders', () =>
    Effect.gen(function* unknownHolder() {
      const unknown = yield* createExternalObligation({
        ...base,
        obligationId: 'unknown',
        roleHolder: {
          holderKnown: false,
          holderRef: null,
          role: 'RECIPIENT',
          unknownReason: 'historical transfer has no reliable holder identity',
        },
      });
      expect(assessExternalObligations([unknown]).complete).toBe(false);
      expect(assessExternalObligations([unknown]).unresolvedObligationIds).toEqual(['unknown']);
    }),
  );

  it.effect('preserves the original relationship when delivery route changes', () =>
    Effect.gen(function* routeChange() {
      const original = yield* createExternalObligation(base);
      const updated = updateExternalObligationDelivery(original, {
        evidenceRefs: ['new-route-proof'],
        forwardingStatus: 'ACKNOWLEDGED',
        notificationStatus: 'ACKNOWLEDGED',
        reason: null,
        updatedAt: '2026-09-14T10:02:00Z',
      });
      expect(updated.processingRelationshipRef).toBe('disclosure-a');
      expect(updated.roleHolder).toEqual(original.roleHolder);
      expect(updated.revision).toBe(2);
    }),
  );

  it.effect('the protected Action records nothing for an effect claimed without evidence', () =>
    Effect.gen(function* actionRefuses() {
      const recorded: ExternalObligation[] = [];
      const collector = createActionCollector(
        recordExternalObligationAction.descriptor.domainEvents,
        'privacy.core',
        recordExternalObligationAction.descriptor.accessEvidencePolicy,
        recordExternalObligationAction.descriptor.auditEvidenceSchema,
        'a'.repeat(64),
      );
      const run = (obligation: ExternalObligation) =>
        handleRecordExternalObligation(
          { obligation },
          {
            actionInvocationId: '40000000-0000-4000-8000-000000000004',
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision: 'a'.repeat(64),
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope: {
              authMethod: 'session',
              correlationId: 'fictional-external-obligation',
              legalEntityId: '20000000-0000-4000-8000-000000000002',
              principalId: '30000000-0000-4000-8000-000000000003',
              tenantId: base.tenantId,
            },
            services: {
              recordExternalObligation: (_tenantId, _legalEntityId, _invocationId, value) =>
                Effect.sync(() => {
                  recorded.push(value);
                  return value;
                }),
            },
          },
        );
      const refused = yield* Effect.flip(run({ ...base, evidenceRefs: [] }));
      expect(refused).toMatchObject({ code: 'privacy_action_rejected' });
      expect(recorded).toEqual([]);
      yield* run(base);
      expect(recorded).toHaveLength(1);
    }),
  );

  it('admits no module and no workload: a transport or its observations never write an obligation', () => {
    const { descriptor } = recordExternalObligationAction;
    expect(descriptor.accessActor).toBeUndefined();
    expect(descriptor.accessWorkload).toBeUndefined();
    expect(descriptor.legalEntityScope).toBe('required');
  });
});
