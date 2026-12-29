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
import { RecordExternalObligationPayloadSchema } from '../../shared/actions/record-external-obligation.ts';
import {
  handleRecordExternalObligation,
  recordExternalObligationAction,
} from '../../src/actions/record-external-obligation.action.ts';

const obligationOf = Schema.decodeUnknownSync(ExternalObligationSchema);
const at = '2026-09-14T10:00:00Z';
/** Typed evidence: only an EXECUTION_EFFECT of the role holder or responsible owner about its exact target is an effect. */
const effect = (ref: string, issuerRef = 'processor-a', targetRef = 'processor-a') =>
  ({ issuerRef, kind: 'EXECUTION_EFFECT', observedAt: at, ref, targetRef }) as const;
const ack = (ref: string) =>
  ({ issuerRef: 'processor-a', kind: 'ACKNOWLEDGEMENT', observedAt: at, ref, targetRef: 'processor-a' }) as const;
const base = obligationOf({
  affectedScopeRefs: ['scope-a'],
  createdAt: '2026-09-14T10:00:00Z',
  evidence: [effect('evidence-a')],
  executionStatus: 'ACHIEVED',
  forwardingStatus: 'ACKNOWLEDGED',
  measureId: 'measure-1',
  notificationStatus: 'ACKNOWLEDGED',
  obligationId: 'obligation-a',
  processingRelationshipRef: 'disclosure-a',
  provenanceRefs: ['activity-a', 'transfer-a'],
  reason: null,
  requiredResult: 'downstream deletion',
  responsibleOwnerRef: null,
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

/** Runs the protected Action's own handler over a repository that keeps what it was given. */
const actionRecorder = (principalId = '30000000-0000-4000-8000-000000000003') => {
  const recorded: ExternalObligation[] = [];
  const run = (obligation: ExternalObligation) => {
    const collector = createActionCollector(
      recordExternalObligationAction.descriptor.domainEvents,
      'privacy.core',
      recordExternalObligationAction.descriptor.accessEvidencePolicy,
      recordExternalObligationAction.descriptor.auditEvidenceSchema,
      'a'.repeat(64),
    );
    return handleRecordExternalObligation(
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
          principalId,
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
  };
  return { recorded, run };
};

describe('Privacy external recipient and processor obligations', () => {
  it.effect('keeps processor and known subprocessor obligations separate', () =>
    Effect.gen(function* separate() {
      const a = yield* createExternalObligation(base);
      const subprocessor = {
        ...base,
        obligationId: 'obligation-b',
        processingRelationshipRef: 'disclosure-b',
        roleHolder: { holderKnown: true, holderRef: 'subprocessor-b', role: 'PROCESSOR', unknownReason: null },
      } as const;
      // the processor's effect says nothing about its subprocessor's copy
      expect(yield* reasonOf(createExternalObligation(subprocessor))).toContain('execution effect evidence');
      const b = yield* createExternalObligation({
        ...subprocessor,
        evidence: [effect('evidence-b', 'subprocessor-b', 'subprocessor-b')],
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
        evidence: [],
        executionStatus: 'PENDING',
        forwardingStatus: 'ACKNOWLEDGED',
        notificationStatus: 'ACKNOWLEDGED',
      });
      expect(assessExternalObligations([pending]).complete).toBe(false);
      const receipt = updateExternalObligationDelivery(pending, {
        evidence: [ack('receipt')],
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
        const claimed = { ...base, evidence: [], executionStatus };
        expect(yield* reasonOf(createExternalObligation(claimed))).toContain('evidence');
        const pending = { ...base, evidence: [], executionStatus: 'PENDING' } as const;
        const revised = { ...pending, executionStatus, revision: 2 };
        expect(yield* reasonOf(reviseExternalObligation(pending, revised))).toContain('evidence');
        const evidenced = yield* reviseExternalObligation(pending, {
          ...revised,
          evidence: [effect('fictional-effect-evidence'), effect('fictional-effect-evidence')],
        });
        expect(evidenced.evidence).toEqual([effect('fictional-effect-evidence')]);
        // partial progress is never the whole obligation
        expect(assessExternalObligations([evidenced]).complete).toBe(executionStatus === 'ACHIEVED');
      }),
  );

  it.effect('an acknowledgement or a human claim alone never records an achieved first record or revision (T2-3)', () =>
    Effect.gen(function* acknowledgementOnly() {
      const ackOnly = { ...base, evidence: [ack('provider-ack-123')], executionStatus: 'ACHIEVED' } as const;
      expect(yield* reasonOf(createExternalObligation(ackOnly))).toContain('execution effect evidence');
      const approvalOnly = {
        ...base,
        evidence: [{ ...ack('privacy-approval-1'), kind: 'APPROVAL' }],
        executionStatus: 'PARTIAL',
      } as const;
      expect(yield* reasonOf(createExternalObligation(approvalOnly))).toContain('execution effect evidence');
      // a person who is neither the role holder nor the responsible owner states an effect: a claim, not an effect
      const claimOnly = {
        ...base,
        evidence: [effect('human-confirmation-1', 'privacy-operator-1')],
        executionStatus: 'ACHIEVED',
      } as const;
      expect(yield* reasonOf(createExternalObligation(claimOnly))).toContain('execution effect evidence');
      const pending = { ...base, evidence: [], executionStatus: 'PENDING' } as const;
      const acknowledged = {
        ...pending,
        evidence: [ack('provider-ack-123')],
        executionStatus: 'ACHIEVED',
        revision: 2,
      } as const;
      expect(yield* reasonOf(reviseExternalObligation(pending, acknowledged))).toContain('evidence');
      const claimed = { ...acknowledged, evidence: [effect('human-confirmation-1', 'privacy-operator-1')] };
      expect(yield* reasonOf(reviseExternalObligation(pending, claimed))).toContain('evidence');
    }),
  );

  it.effect('an effect counts only from the holder or responsible owner, about its exact target, with a time', () =>
    Effect.gen(function* typedEffect() {
      const foreignTarget = { ...base, evidence: [effect('effect-1', 'processor-a', 'processor-z')] };
      expect(yield* reasonOf(createExternalObligation(foreignTarget))).toContain('execution effect evidence');
      expect(
        yield* reasonOf(
          createExternalObligation({ ...base, evidence: [effect('effect-1', 'processor-a', 'scope-a')] }),
        ),
      ).toBe('ACCEPTED');
      const untimed = { ...base, evidence: [{ ...effect('effect-1'), observedAt: null }] };
      expect(yield* reasonOf(createExternalObligation(untimed))).toContain('issuer, target and observation time');
      // the owner Privacy handed the measure to may evidence it: the Communications module for provider-side copies
      const handed = { ...base, responsibleOwnerRef: 'communications.core' };
      expect(
        yield* reasonOf(createExternalObligation({ ...handed, evidence: [effect('effect-2', 'communications.core')] })),
      ).toBe('ACCEPTED');
      expect(
        yield* reasonOf(createExternalObligation({ ...base, evidence: [effect('effect-2', 'communications.core')] })),
      ).toContain('execution effect evidence');
      // the responsible owner is fixed: a revision cannot name a new one to make its own claim count
      const pending = { ...base, evidence: [], executionStatus: 'PENDING' } as const;
      const reassigned = {
        ...pending,
        evidence: [effect('effect-2', 'communications.core')],
        executionStatus: 'ACHIEVED',
        responsibleOwnerRef: 'communications.core',
        revision: 2,
      } as const;
      expect(yield* reasonOf(reviseExternalObligation(pending, reassigned))).toContain('identity');
    }),
  );

  it.effect('an effect on one of several affected scopes closes only that scope, never the obligation (#1790)', () =>
    Effect.gen(function* partialScopes() {
      const twoScopes = { ...base, affectedScopeRefs: ['scope-a', 'scope-b'] } as const;
      const onA = effect('effect-a', 'processor-a', 'scope-a');
      const onB = effect('effect-b', 'processor-a', 'scope-b');
      const achievedOnA = { ...twoScopes, evidence: [onA], executionStatus: 'ACHIEVED' } as const;
      expect(yield* reasonOf(createExternalObligation(achievedOnA))).toContain('every affected scope');
      // an acknowledgement or an approval about the other scope closes nothing there
      const ackOnB = { ...ack('ack-b'), targetRef: 'scope-b' } as const;
      expect(yield* reasonOf(createExternalObligation({ ...achievedOnA, evidence: [onA, ackOnB] }))).toContain(
        'every affected scope',
      );
      const partial = yield* createExternalObligation({ ...achievedOnA, executionStatus: 'PARTIAL' });
      expect(assessExternalObligations([partial]).complete).toBe(false);
      // the effect held from the partial result still counts for its own scope
      const achieved = yield* reviseExternalObligation(partial, {
        ...partial,
        evidence: [onA, onB],
        executionStatus: 'ACHIEVED',
        revision: 2,
      });
      expect(assessExternalObligations([achieved]).complete).toBe(true);
      // a record stored before this rule is not read as complete
      expect(assessExternalObligations([obligationOf(achievedOnA)])).toMatchObject({
        complete: false,
        unresolvedObligationIds: ['obligation-a'],
      });
    }),
  );

  it.effect(
    'closes on the evidence it already holds once partial results have shown an effect for every scope (#1790)',
    () =>
      Effect.gen(function* accumulated() {
        const twoScopes = { ...base, affectedScopeRefs: ['scope-a', 'scope-b'] } as const;
        const onA = effect('effect-a', 'processor-a', 'scope-a');
        const onB = effect('effect-b', 'processor-a', 'scope-b');
        const first = yield* createExternalObligation({ ...twoScopes, evidence: [onA], executionStatus: 'PARTIAL' });
        // the second scope is evidenced while the status still says partial
        const second = yield* reviseExternalObligation(first, {
          ...first,
          evidence: [onA, onB],
          executionStatus: 'PARTIAL',
          revision: 2,
        });
        // every scope is now evidenced by what was held: no further reference is needed to say so
        const achieved = yield* reviseExternalObligation(second, {
          ...second,
          executionStatus: 'ACHIEVED',
          revision: 3,
        });
        expect(assessExternalObligations([achieved]).complete).toBe(true);
        // and one scope short of that it is still refused
        expect(
          yield* reasonOf(reviseExternalObligation(first, { ...first, executionStatus: 'ACHIEVED', revision: 2 })),
        ).toContain('evidence');
      }),
  );

  it.effect('does not close on an entry that did not count before, however it is declared again (#1790)', () =>
    Effect.gen(function* notCountedBefore() {
      const twoScopes = { ...base, affectedScopeRefs: ['scope-a', 'scope-b'] } as const;
      const onA = effect('effect-a', 'processor-a', 'scope-a');
      // a provenance reference that later becomes an effect for the other scope
      const withProvenance = yield* createExternalObligation({
        ...twoScopes,
        evidence: [onA],
        executionStatus: 'PARTIAL',
        provenanceRefs: ['transfer-b'],
      });
      expect(
        yield* reasonOf(
          reviseExternalObligation(withProvenance, {
            ...withProvenance,
            evidence: [onA, effect('transfer-b', 'processor-a', 'scope-b')],
            executionStatus: 'ACHIEVED',
            provenanceRefs: [],
            revision: 2,
          }),
        ),
      ).toContain('evidence');
      // an effect of a foreign issuer that is declared again under a valid issuer
      const foreign = yield* createExternalObligation({
        ...twoScopes,
        evidence: [onA, effect('effect-b', 'attacker', 'scope-b')],
        executionStatus: 'PARTIAL',
      });
      expect(
        yield* reasonOf(
          reviseExternalObligation(foreign, {
            ...foreign,
            evidence: [...foreign.evidence, effect('effect-b', 'processor-a', 'scope-b')],
            executionStatus: 'ACHIEVED',
            revision: 2,
          }),
        ),
      ).toContain('evidence');
    }),
  );

  it.effect.each([
    ['an acknowledgement as an effect', { ...ack('held-b'), targetRef: 'scope-b' }, 'scope-b'],
    ["one scope's effect for the other", effect('held-b', 'processor-a', 'scope-a'), 'scope-b'],
    ['an effect about the holder for one scope', effect('held-b'), 'scope-b'],
  ] as const)('a held reference never closes a scope by being declared again: %s (#1790)', ([, held, targetRef]) =>
    Effect.gen(function* redeclared() {
      const partial = yield* createExternalObligation({
        ...base,
        affectedScopeRefs: ['scope-a', 'scope-b'],
        evidence: [effect('effect-a', 'processor-a', 'scope-a'), held],
        executionStatus: 'PARTIAL',
      });
      const relabelled = {
        ...partial,
        evidence: [
          ...partial.evidence,
          effect('held-b', 'processor-a', targetRef),
          effect('effect-new', 'processor-a', 'scope-a'),
        ],
        revision: 2,
      };
      // refused when it is appended, so a later revision cannot close on it either
      for (const executionStatus of ['ACHIEVED', 'PARTIAL'] as const) {
        expect(yield* reasonOf(reviseExternalObligation(partial, { ...relabelled, executionStatus }))).toContain(
          'declared again',
        );
      }
    }),
  );

  it.effect('an effect about the holder held from a partial result never closes the remaining scopes (#1790)', () =>
    Effect.gen(function* heldHolderEffect() {
      const partial = yield* createExternalObligation({
        ...base,
        affectedScopeRefs: ['scope-a', 'scope-b'],
        evidence: [effect('effect-holder-partial')],
        executionStatus: 'PARTIAL',
      });
      const next = { ...partial, executionStatus: 'ACHIEVED', revision: 2 } as const;
      const onA = effect('effect-a', 'processor-a', 'scope-a');
      expect(
        yield* reasonOf(reviseExternalObligation(partial, { ...next, evidence: [...partial.evidence, onA] })),
      ).toContain('every affected scope');
      // a new effect about the holder as a whole closes it
      expect(
        yield* reasonOf(
          reviseExternalObligation(partial, {
            ...next,
            evidence: [...partial.evidence, effect('effect-holder-final')],
          }),
        ),
      ).toBe('ACCEPTED');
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
      expect(yield* reasonOf(createExternalObligation({ ...base, evidence: [effect(ownRef)] }))).toContain('evidence');
      // beside real effect evidence the approval or other record may be carried: one receipt may hold both
      const carried = { ...base, evidence: [effect(ownRef), effect('fictional-effect')] };
      expect(yield* reasonOf(createExternalObligation(carried))).toBe('ACCEPTED');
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
      // a PARTIAL already holds its effect: a later ACHIEVED needs a new one
      const held = from === 'PARTIAL' ? effect('fictional-ack') : ack('fictional-ack');
      const current = { ...base, evidence: [held], executionStatus: from } as const;
      const next = { ...current, executionStatus: to, revision: 2 } as const;
      expect(yield* reasonOf(reviseExternalObligation(current, next))).toContain('evidence');
      const relabelled = { ...next, evidence: [held, effect('activity-a')] };
      expect(yield* reasonOf(reviseExternalObligation(current, relabelled))).toContain('evidence');
      const evidenced = { ...next, evidence: [held, effect('fictional-effect')] };
      expect(yield* reasonOf(reviseExternalObligation(current, evidenced))).toBe('ACCEPTED');
    }),
  );

  it.effect('keeps every earlier evidence reference, and lets a claim stay or shrink without a new one', () =>
    Effect.gen(function* kept() {
      const pending = { ...base, evidence: [ack('fictional-ack')], executionStatus: 'PENDING' } as const;
      const dropped = { ...pending, evidence: [], revision: 2 };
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
        evidence: [],
        executionStatus: 'PENDING',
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
        evidence: [ack('new-route-proof')],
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
      const { recorded, run } = actionRecorder();
      const refused = yield* Effect.flip(run({ ...base, evidence: [ack('provider-ack-123')] }));
      expect(refused).toMatchObject({ code: 'privacy_action_rejected' });
      expect(recorded).toEqual([]);
      yield* run(base);
      expect(recorded).toHaveLength(1);
    }),
  );

  // These are limits of the current validation. Privacy has yet to decide how origin is to be verified.
  it.effect('KNOWN LIMIT (#2382): the handler accepts equal v2 inputs from a fictional holder and a claimant', () =>
    Effect.gen(function* unverifiedOrigin() {
      const decode = Schema.decodeUnknownEffect(RecordExternalObligationPayloadSchema, { onExcessProperty: 'error' });
      const caller = '30000000-0000-4000-8000-0000000000ff';
      // Two independent submissions. The second caller has no holder result, only the same field values.
      const holder = yield* decode({
        obligation: { ...base, evidence: [effect('fictional-holder-result', 'processor-a', 'scope-a')] },
      });
      const claim = yield* decode({
        obligation: {
          ...base,
          evidence: [
            {
              issuerRef: 'processor-a',
              kind: 'EXECUTION_EFFECT',
              observedAt: at,
              ref: 'fictional-holder-result',
              targetRef: 'scope-a',
            },
          ],
        },
      });
      expect(claim).toStrictEqual(holder);
      const own = actionRecorder(caller);
      const inOwnName = {
        ...claim.obligation,
        evidence: claim.obligation.evidence.map((entry) => ({ ...entry, issuerRef: caller })),
      };
      expect(yield* Effect.flip(own.run(inOwnName))).toMatchObject({ code: 'privacy_action_rejected' });
      expect(own.recorded).toEqual([]);

      for (const [recorder, input] of [
        [actionRecorder(), holder],
        [actionRecorder(caller), claim],
      ] as const) {
        yield* recorder.run(input.obligation);
        expect(recorder.recorded).toEqual([holder.obligation]);
        expect(assessExternalObligations(recorder.recorded).complete).toBe(true);
      }
    }),
  );

  it.effect('KNOWN LIMIT (#2382): a timestamp can predate creation and a fresh reference can name two scopes', () =>
    Effect.gen(function* unverifiedFields() {
      const earlier = obligationOf({ ...base, evidence: [{ ...effect('early'), observedAt: '2026-09-13T10:00:00Z' }] });
      expect(yield* reasonOf(createExternalObligation(earlier))).toBe('ACCEPTED');
      const two = { ...base, affectedScopeRefs: ['scope-a', 'scope-b'] };
      const a = effect('shared-ref', 'processor-a', 'scope-a');
      expect(yield* reasonOf(createExternalObligation({ ...two, evidence: [a, a] }))).toContain('every affected scope');
      expect(yield* reasonOf(createExternalObligation({ ...two, evidence: [a, { ...a, targetRef: 'scope-b' }] }))).toBe(
        'ACCEPTED',
      );
    }),
  );

  it.effect.each([
    ['measure', { measureId: 'measure-2' }],
    ['source decision revision', { sourceDecisionRevision: 3 }],
  ] as const)(
    'KNOWN LIMIT (#2382): an effect entry does not say for which %s it was made, so another obligation accepts it too',
    ([, change]) =>
      Effect.gen(function* unboundEntry() {
        const other = obligationOf({ ...base, ...change, obligationId: 'obligation-b' });
        expect(other.evidence).toEqual(base.evidence);
        expect(yield* reasonOf(createExternalObligation(other))).toBe('ACCEPTED');
      }),
  );

  // The rule is given (#1677 addendum, section 2 item 4). Its encoding here, NOT_APPLICABLE execution beside the notification
  // status, is a reading of the current model that AWAITS PRIVACY'S CONFIRMATION (#2382).
  it.effect('AWAITS PRIVACY CONFIRMATION (#2382): a required notification alone is judged by its own result', () =>
    Effect.gen(function* notificationOnly() {
      const notification = {
        ...base,
        evidence: [ack('fictional-notification-receipt')],
        executionStatus: 'NOT_APPLICABLE',
        forwardingStatus: 'NOT_REQUIRED',
        requiredResult: 'downstream notification',
      } as const;
      expect(assessExternalObligations([yield* createExternalObligation(notification)]).complete).toBe(true);
      const sent = yield* createExternalObligation({ ...notification, evidence: [], notificationStatus: 'SENT' });
      const acknowledged = yield* reviseExternalObligation(
        sent,
        updateExternalObligationDelivery(sent, {
          evidence: notification.evidence,
          forwardingStatus: 'NOT_REQUIRED',
          notificationStatus: 'ACKNOWLEDGED',
          reason: null,
          updatedAt: '2026-09-14T10:01:00Z',
        }),
      );
      expect(acknowledged).toMatchObject({
        evidence: notification.evidence,
        executionStatus: 'NOT_APPLICABLE',
        revision: 2,
      });
      expect(assessExternalObligations([acknowledged]).complete).toBe(true);
      // sent, lost, failed or not yet sent is no acknowledged notification
      for (const notificationStatus of ['PENDING', 'SENT', 'FAILED', 'INDETERMINATE'] as const) {
        const open = yield* createExternalObligation({ ...notification, notificationStatus });
        expect(assessExternalObligations([open])).toMatchObject({
          complete: false,
          unresolvedObligationIds: ['obligation-a'],
        });
      }
      // the same receipt never shows that data was deleted, corrected or restricted
      for (const executionStatus of ['ACHIEVED', 'PARTIAL'] as const) {
        const mutation = { ...notification, executionStatus, requiredResult: 'downstream deletion' };
        expect(yield* reasonOf(createExternalObligation(mutation))).toContain('execution effect evidence');
      }
      const deletion = { ...notification, executionStatus: 'PENDING', requiredResult: 'downstream deletion' } as const;
      expect(assessExternalObligations([yield* createExternalObligation(deletion)]).complete).toBe(false);
    }),
  );

  it.effect('KNOWN LIMIT (#2382): the assessor also completes a deletion wrongly declared NOT_APPLICABLE', () =>
    Effect.gen(function* wronglyExempt() {
      const deletion = yield* createExternalObligation({ ...base, evidence: [], executionStatus: 'NOT_APPLICABLE' });
      expect(assessExternalObligations([deletion]).complete).toBe(true);
    }),
  );

  it('admits no module and no workload: a transport or its observations never write an obligation', () => {
    const { descriptor } = recordExternalObligationAction;
    expect(descriptor.accessActor).toBeUndefined();
    expect(descriptor.accessWorkload).toBeUndefined();
    expect(descriptor.legalEntityScope).toBe('required');
  });
});

/**
 * [AD-7, review #6] The payload changed incompatibly (`evidenceRefs` became typed `evidence`, `responsibleOwnerRef` was
 * added), so the Action is published as schema version 2 and a version 1 payload is refused, never read as version 2.
 */
describe('record-external-obligation schema version 2', () => {
  const decodePayload = Schema.decodeUnknownExit(RecordExternalObligationPayloadSchema, { onExcessProperty: 'error' });
  const encoded = Schema.encodeSync(ExternalObligationSchema)(base);

  it('publishes the Action as schema version 2', () => {
    expect(recordExternalObligationAction.descriptor.schemaVersion).toBe('2');
  });

  it('accepts the version 2 payload', () => {
    expect(Exit.isSuccess(decodePayload({ obligation: encoded }))).toBe(true);
  });

  it('refuses a version 1 payload: untyped evidence references and no responsible owner', () => {
    const { evidence: _typed, responsibleOwnerRef: _owner, ...rest } = encoded;
    const versionOne = { ...rest, evidenceRefs: ['evidence-a'] };
    expect(Exit.isFailure(decodePayload({ obligation: versionOne }))).toBe(true);
    // untyped references next to the typed ones are refused too, so a version 1 caller cannot slip them in
    expect(Exit.isFailure(decodePayload({ obligation: { ...encoded, evidenceRefs: ['evidence-a'] } }))).toBe(true);
  });
});
