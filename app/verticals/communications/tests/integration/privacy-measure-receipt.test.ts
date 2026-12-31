import {
  PrivacyMeasureHandoffSchema,
  validateOwnerExecutionAuthorityResult,
} from '@app/privacy-contracts/domain/privacy-measure-handoff';
import type { PrivacyMeasureHandoff } from '@app/privacy-contracts/domain/privacy-measure-handoff';
import type { OperationalScope } from '@app/core-runtime';
import { getTableName } from 'drizzle-orm';
import { Layer, DateTime, Effect, Array as EffectArray, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { RecordOwnerExecutionEvidencePayload } from '../../shared/owner-execution-evidence.ts';
import { PrivacyOwnerCoverageRequestSchema } from '@app/communications-contracts/privacy-owner-coverage';
import { categoryOfScopeRef, scopePartRefs } from '../../shared/privacy-owner/inventory.ts';
import type { SuppliedPrivacyReferences } from '../../shared/privacy-owner/inventory.ts';
import { COMMUNICATIONS_TABLES, communicationRequests } from '../../src/database/schema.ts';
import { ownerExecutionEvidenceFor } from '../../src/services/owner-execution-evidence.service.ts';
import { recordPrivacyMeasureHandoff } from '../../src/services/privacy-measure-handoff-record.ts';
import {
  failClosedOwnerExecutionFacts,
  privacyOwnerExecutionReceiptForScope,
} from '../../src/services/privacy-owner-execution-receipt.service.ts';
import type { OwnerExecutionFacts } from '../../src/services/privacy-owner-execution-receipt.service.ts';
import {
  defaultPrivacyOwnerCoverageOptions,
  privacyOwnerCoverageForScope,
} from '../../src/services/privacy-owner-coverage.service.ts';
import type { PrivacyOwnerCoverageOptions } from '../../src/services/privacy-owner-coverage.service.ts';
import { decideOne, step } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform, nextId } from '../support/persistence.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1410 AC-14 AC-15 AC-16] The owner receipt of a Privacy Measure on native PostgreSQL, as the runtime role, over REAL stored
 * requests, intents and attempts: the handoff record, the human-confirmed evidence Action service, the real coverage and the
 * existing outcome evaluator behind the receipt service. The Privacy side is the labelled handoff of the fixture. Nothing is
 * mocked between the Read and the tables, and no step changes any owner data.
 */

const decodeCoverageRequest = Schema.decodeUnknownSync(PrivacyOwnerCoverageRequestSchema);
const setup = () => makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, {})));
const operationalScope = (tenantId: string): OperationalScope => ({
  authContextRef: 'job:communications-privacy-receipt-tests:run:1',
  authMethod: 'system',
  correlationId: 'communications-privacy-receipt-tests',
  principalId: '00000000-0000-4000-8000-0000000000b1',
  tenantId,
});
const lookup = {
  _tag: 'SUBJECT_REFERENCE' as const,
  lookupRef: 'lookup-customer-1',
  moduleId: 'fixture.party',
  resourceId: 'customer-1',
  resourceType: 'fixture.recipient',
};
const baseScope = {
  controllerRef: 'FICTIONAL-controller',
  requestedScopePartRefs: [...scopePartRefs],
  requestedScopeRef: 'FICTIONAL-requested-scope',
  trustedLookups: [lookup],
};
/** Privacy's explicit statement that blocker applicability was assessed and found nothing: the fact a result needs. */
const assessment = (
  blockers: readonly { blockerRef: string; contentRefs: readonly string[]; kind: 'LEGAL_HOLD' }[] = [],
) => ({
  assessedByRef: 'FICTIONAL-privacy-assessment-1',
  blockers,
});
const ownerScope = { ...baseScope, blockerAssessment: assessment() };
/**
 * What Privacy and the owner supply at evaluation time. The production default is `failClosedOwnerExecutionFacts` (no current
 * blocker assessment, no enforcement signal); these tests supply a CURRENT clear assessment and, only where a test says so, a
 * FICTIONAL real enforcement signal, because the dispatched copy of the assessment is never the decision (T3-22) and a human
 * confirmation alone is never enforcement (R-D11).
 */
const currentAssessment =
  (blockers: Parameters<typeof assessment>[0] = []) =>
  () =>
    Effect.succeed(Option.some(assessment(blockers)));
const enforcedTargets: OwnerExecutionFacts['enforcement'] = (measure) =>
  Effect.succeed(
    Option.some({ enforcedContentRefs: measure.targetContentRefs, signalRef: 'FICTIONAL-enforcement-signal' }),
  );
const noEnforcement: OwnerExecutionFacts['enforcement'] = failClosedOwnerExecutionFacts.enforcement;
const factsOf = (overrides: Partial<OwnerExecutionFacts> = {}): OwnerExecutionFacts => ({
  blockers: currentAssessment(),
  enforcement: enforcedTargets,
  ...overrides,
});
const receiptServiceOf = (
  transaction: Parameters<typeof privacyOwnerExecutionReceiptForScope>[0],
  tenantId: string,
  facts: OwnerExecutionFacts = factsOf(),
  options: PrivacyOwnerCoverageOptions = defaultPrivacyOwnerCoverageOptions,
) => privacyOwnerExecutionReceiptForScope(transaction, operationalScope(tenantId), options, facts);
const restriction = {
  dispositionDecision: 'RESTRICT',
  kind: 'RESTRICT',
  requestedResult: 'restrict message metadata',
} as const;
/**
 * A frozen picture of every owner table except the two append-only Privacy measure tables and the gateway assertion
 * redemption ledger, which is not Tenant-scoped and which other test files on the same database write concurrently.
 */
const ownerDataHash = (world: World) =>
  world.database.inTenant(world.tenantId, (transaction) =>
    Effect.all(
      COMMUNICATIONS_TABLES.filter(
        (table) =>
          !getTableName(table).startsWith('privacy_') && getTableName(table) !== 'gateway_assertion_redemptions',
      ).map((table) => transaction.select().from(table)),
    ).pipe(Effect.map((tables) => JSON.stringify(tables))),
  );

const handoffOf = (
  tenantId: string,
  resourceRefs: readonly string[],
  overrides: Partial<typeof PrivacyMeasureHandoffSchema.Encoded> = {},
) =>
  Schema.decodeUnknownSync(PrivacyMeasureHandoffSchema)({
    contentScopeRefs: ['communications.core.history'],
    controllerObligationRef: null,
    dispositionDecision: 'ANONYMIZE',
    expectedEvidenceRefs: [],
    idempotencyKey: 'FICTIONAL-idempotency-1',
    kind: 'ANONYMIZE',
    measureId: 'FICTIONAL-measure-1',
    ownerScope,
    owningCapability: 'communications.core',
    preconditionRefs: [],
    requestedAt: '2026-11-19T10:00:00.000Z',
    requestedResult: 'anonymize message metadata',
    resourceRefs,
    right: 'ERASURE',
    sourceDecisionRef: 'FICTIONAL-decision-1',
    sourceDecisionRevision: 1,
    subjectRef: 'FICTIONAL-subject-1',
    taskId: 'FICTIONAL-task-1',
    tenantId,
    ...overrides,
  });

const evidenceOf = (
  handoff: PrivacyMeasureHandoff,
  fingerprint: string,
  overrides: Partial<RecordOwnerExecutionEvidencePayload>,
): RecordOwnerExecutionEvidencePayload => ({
  evidenceRef: 'FICTIONAL-evidence-1',
  handoffFingerprint: fingerprint,
  idempotencyKey: handoff.idempotencyKey,
  phase: 'COMPLETED',
  results: [],
  ...overrides,
});

/** The owner's coverage of customer-1, under the Privacy references the caller supplies (the production default is none). */
const coverageOf = (
  world: World,
  options: PrivacyOwnerCoverageOptions = defaultPrivacyOwnerCoverageOptions,
  request: Pick<typeof PrivacyOwnerCoverageRequestSchema.Encoded, 'retentionEvaluation'> = {},
) =>
  world.database.inTenant(world.tenantId, (transaction) =>
    privacyOwnerCoverageForScope(transaction, operationalScope(world.tenantId), options)
      .coverage(
        decodeCoverageRequest({
          ...request,
          scope: {
            ...baseScope,
            ownerCapability: 'communications.core',
            subject: { _tag: 'RESOLVED_DATA_SUBJECT', subjectRef: 'FICTIONAL-subject-1' },
            tenantId: world.tenantId,
            trustedLookupRefs: [lookup.lookupRef],
          },
          trustedLookups: [lookup],
        }),
      )
      .pipe(Effect.map(Option.getOrThrow)),
  );

/** A world with real own data of customer-1, the refs the owner itself found for it and the measure over those refs. */
const measureWorld = Effect.gen(function* measureWorld() {
  const world = yield* setup();
  const { intentId, requestId } = yield* decideOne(world);
  yield* step(world, handoffDouble(), intentId);
  const found = yield* coverageOf(world);
  const refs = found.coverage.coverageParts.flatMap(({ foundContentRefs }) => foundContentRefs);
  const targets = [`communications.core.request:${requestId}`, `communications.core.intent:${intentId}`];
  expect(refs).toEqual(expect.arrayContaining(targets));
  return { targets, world };
});

/** A recorded handoff, its fingerprint and receipt/confirm helpers over one real world. */
const recordedMeasure = (overrides: Partial<typeof PrivacyMeasureHandoffSchema.Encoded> = {}) =>
  Effect.gen(function* recordMeasure() {
    const { targets, world } = yield* measureWorld;
    const handoff = handoffOf(world.tenantId, targets, overrides);
    const invocation = yield* nextId;
    const recorded = yield* world.database.inTenant(world.tenantId, (transaction) =>
      recordPrivacyMeasureHandoff(transaction, handoff, invocation),
    );
    const receipt = (
      attempt = 1,
      facts: OwnerExecutionFacts = factsOf(),
      options: PrivacyOwnerCoverageOptions = defaultPrivacyOwnerCoverageOptions,
    ) =>
      world.database
        .inTenant(world.tenantId, (transaction) =>
          receiptServiceOf(transaction, world.tenantId, facts, options).receipt({
            attempt,
            handoff,
          }),
        )
        .pipe(Effect.map((answer) => Option.getOrThrow(answer)));
    const confirm = (payload: Partial<RecordOwnerExecutionEvidencePayload>, confirmationInvocation = invocation) =>
      world.database
        .inTenant(world.tenantId, (transaction) =>
          ownerExecutionEvidenceFor(transaction).record(
            evidenceOf(handoff, recorded.fingerprint, payload),
            confirmationInvocation,
          ),
        )
        .pipe(Effect.catchTag('OwnerExecutionEvidenceRejected', (rejected) => Effect.succeed(rejected.refusal)));
    return { confirm, handoff, invocation, receipt, recorded, targets, world };
  });

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'Communications owner receipt of a Privacy Measure on native PostgreSQL (AC-14 AC-15 AC-16)',
  (suite) => {
    suite.effect(
      'is RECEIVED after the handoff, becomes PARTIAL then SUCCEEDED only through human-confirmed evidence AND a real enforcement signal, and changes no owner data',
      () =>
        Effect.gen(function* receiptLifecycle() {
          const { targets, world } = yield* measureWorld;
          // A restriction keeps the data, so the owner tables show no signal of it: the human-confirmed Action is its evidence.
          const handoff = handoffOf(world.tenantId, targets, restriction);
          const invocation = yield* nextId;
          const receiptOf = (current: PrivacyMeasureHandoff, attempt = 1, facts: OwnerExecutionFacts = factsOf()) =>
            world.database.inTenant(world.tenantId, (transaction) =>
              receiptServiceOf(transaction, world.tenantId, facts).receipt({
                attempt,
                handoff: current,
              }),
            );
          // nothing is recorded yet: the owner has no receipt, which Privacy reads as unavailable, never as a result
          expect(Option.isNone(yield* receiptOf(handoff))).toBe(true);
          const recorded = yield* world.database.inTenant(world.tenantId, (transaction) =>
            recordPrivacyMeasureHandoff(transaction, handoff, invocation),
          );
          expect(recorded.outcome).toBe('RECORDED');
          const dataBefore = yield* ownerDataHash(world);
          const received = Option.getOrThrow(yield* receiptOf(handoff));
          expect(received.handoffFingerprint).toBe(recorded.fingerprint);
          expect(received.outcome).toMatchObject({
            reason: 'AWAITING_HUMAN_CONFIRMED_OWNER_ACTION',
            status: 'RECEIVED',
          });
          expect(received.outcome.remainingResourceRefs).toEqual(targets);
          // the obligation is open and nobody was assigned: the receipt shows who is responsible and what happens next
          expect(received.openObligation).toMatchObject({
            destructiveActionPerformed: false,
            nextStep: 'ASSIGN_HUMAN_DISPOSITION_OWNER',
            responsibleOwner: { kind: 'UNASSIGNED_ESCALATE', missingInput: 'HUMAN_DISPOSITION_OWNER' },
          });
          expect(
            validateOwnerExecutionAuthorityResult(
              handoff,
              { attempt: 1, measureId: handoff.measureId, taskId: handoff.taskId },
              {
                authorityRef: 'communications.core.api.privacy-owner-execution-outcome',
                contentScopeRefs: handoff.contentScopeRefs,
                evidenceRefs: received.outcome.evidenceRefs,
                outcome: received.outcome,
                receiptRef: received.outcome.outcomeId,
                resourceRefs: handoff.resourceRefs,
                subjectRef: handoff.subjectRef,
                tenantId: handoff.tenantId,
              },
            ),
          ).toBeUndefined();
          // an idempotent redelivery records nothing new
          const again = yield* world.database.inTenant(world.tenantId, (transaction) =>
            recordPrivacyMeasureHandoff(transaction, handoff, invocation),
          );
          expect(again.outcome).toBe('EXISTS');
          const confirm = (payload: RecordOwnerExecutionEvidencePayload) =>
            world.database.inTenant(world.tenantId, (transaction) =>
              ownerExecutionEvidenceFor(transaction).record(payload, invocation),
            );
          const [first] = targets;
          yield* confirm(
            evidenceOf(handoff, recorded.fingerprint, { evidenceRef: 'FICTIONAL-evidence-0', phase: 'IN_PROGRESS' }),
          );
          expect(Option.getOrThrow(yield* receiptOf(handoff)).outcome.status).toBe('IN_PROGRESS');
          const partial = yield* confirm(
            evidenceOf(handoff, recorded.fingerprint, {
              evidenceRef: 'FICTIONAL-evidence-1',
              results: [{ contentRef: first ?? '', result: 'RESTRICTED' }],
            }),
          );
          expect(partial.result).toEqual({
            destructiveActionPerformed: false,
            evidenceRef: 'FICTIONAL-evidence-1',
            outcome: 'RECORDED',
          });
          // newly stored evidence continues the ORIGINAL dispatch with the next receipt attempt and carries no outcome:
          // the take-over report was attempt 1 and this is the second confirmation, so Privacy is asked for attempt 3
          expect(Option.getOrThrow(partial.continuation)).toEqual({
            attempt: 3,
            dispatchInvocationId: invocation,
            measureId: handoff.measureId,
            taskId: handoff.taskId,
          });
          // R-D11: a human confirmation alone enforces nothing, so without a real enforcement signal the claim is held
          const unenforced = Option.getOrThrow(
            yield* receiptOf(handoff, 1, factsOf({ enforcement: noEnforcement })),
          ).outcome;
          expect(unenforced).toMatchObject({
            reason: 'OWNER_RESTRICTION_ENFORCEMENT_NOT_VERIFIABLE',
            status: 'INDETERMINATE',
          });
          expect(unenforced.includedResourceRefs).toEqual([]);
          const partialReceipt = Option.getOrThrow(yield* receiptOf(handoff)).outcome;
          expect(partialReceipt.status).toBe('PARTIAL');
          expect(partialReceipt.includedResourceRefs).toEqual([first]);
          // a result for one part never closes the rest
          expect(partialReceipt.remainingResourceRefs).toEqual(targets.slice(1));
          yield* confirm(
            evidenceOf(handoff, recorded.fingerprint, {
              evidenceRef: 'FICTIONAL-evidence-2',
              results: targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })),
            }),
          );
          expect(
            Option.getOrThrow(yield* receiptOf(handoff, 1, factsOf({ enforcement: noEnforcement }))).outcome.status,
          ).toBe('INDETERMINATE');
          const finished = Option.getOrThrow(yield* receiptOf(handoff));
          const done = finished.outcome;
          expect(done.status).toBe('SUCCEEDED');
          expect(done.remainingResourceRefs).toEqual([]);
          expect(done.evidenceRefs).toContain('FICTIONAL-enforcement-signal');
          // nothing is open any more
          expect(finished.openObligation).toBeUndefined();
          // recording evidence and reading receipts never touched any owner business data
          expect(yield* ownerDataHash(world)).toBe(dataBefore);
        }),
    );

    suite.effect('refuses a forged, foreign or contradicting confirmation and never lets it reach a result', () =>
      Effect.gen(function* forgedEvidence() {
        const { targets, world } = yield* measureWorld;
        const handoff = handoffOf(world.tenantId, targets, { dispositionDecision: 'DELETE', kind: 'DELETE' });
        const invocation = yield* nextId;
        const recorded = yield* world.database.inTenant(world.tenantId, (transaction) =>
          recordPrivacyMeasureHandoff(transaction, handoff, invocation),
        );
        const confirm = (payload: RecordOwnerExecutionEvidencePayload) =>
          world.database
            .inTenant(world.tenantId, (transaction) =>
              ownerExecutionEvidenceFor(transaction).record(payload, invocation),
            )
            .pipe(
              Effect.map(() => 'RECORDED' as const),
              Effect.catchTag('OwnerExecutionEvidenceRejected', (rejected) => Effect.succeed(rejected.refusal)),
            );
        const [first] = targets;
        const removed = [{ contentRef: first ?? '', result: 'REMOVED' as const }];
        // another handoff than the recorded one, a target outside the approval and another measure are all refused by name
        expect(yield* confirm(evidenceOf(handoff, 'b'.repeat(64), { results: removed }))).toBe(
          'HANDOFF_FINGERPRINT_DOES_NOT_MATCH_THE_RECORDED_HANDOFF',
        );
        expect(
          yield* confirm(
            evidenceOf(handoff, recorded.fingerprint, {
              results: [{ contentRef: 'communications.core.intent:foreign', result: 'REMOVED' }],
            }),
          ),
        ).toBe('RESULT_NAMES_CONTENT_OUTSIDE_THE_APPROVED_TARGETS');
        expect(
          yield* confirm(
            evidenceOf(handoff, recorded.fingerprint, {
              idempotencyKey: 'FICTIONAL-unknown-measure',
              results: removed,
            }),
          ),
        ).toBe('NO_HANDOFF_RECORDED_FOR_THIS_MEASURE');
        // a claimed removal while the owner still FINDS the data is a contradiction only reconciliation settles, never a result
        yield* world.database.inTenant(world.tenantId, (transaction) =>
          ownerExecutionEvidenceFor(transaction).record(
            evidenceOf(handoff, recorded.fingerprint, { results: removed }),
            invocation,
          ),
        );
        const receipt = Option.getOrThrow(
          yield* world.database.inTenant(world.tenantId, (transaction) =>
            receiptServiceOf(transaction, world.tenantId).receipt({
              attempt: 1,
              handoff,
            }),
          ),
        );
        expect(receipt.outcome).toMatchObject({
          reason: 'CLAIMED_REMOVAL_CONTRADICTED_BY_CURRENT_COVERAGE',
          status: 'INDETERMINATE',
        });
        expect(receipt.outcome.includedResourceRefs).toEqual([]);
        // the same measure identity with another scope is a conflict, answered as a rejection that Privacy sees as a mismatch
        const rescoped = handoffOf(world.tenantId, targets, {
          dispositionDecision: 'DELETE',
          kind: 'DELETE',
          ownerScope: { ...ownerScope, controllerRef: 'another-controller' },
        });
        const conflict = Option.getOrThrow(
          yield* world.database.inTenant(world.tenantId, (transaction) =>
            receiptServiceOf(transaction, world.tenantId).receipt({
              attempt: 1,
              handoff: rescoped,
            }),
          ),
        );
        expect(conflict.handoffFingerprint).toBe(recorded.fingerprint);
        expect(conflict.outcome).toMatchObject({
          reason: 'HANDOFF_DOES_NOT_MATCH_THE_RECORDED_HANDOFF',
          status: 'BUSINESS_REJECTED',
        });
        // a handoff of another Tenant is never answered
        const foreign = handoffOf('00000000-0000-4000-8000-0000000000ff', targets);
        expect(
          Option.isNone(
            yield* world.database.inTenant(world.tenantId, (transaction) =>
              receiptServiceOf(transaction, world.tenantId).receipt({
                attempt: 1,
                handoff: foreign,
              }),
            ),
          ),
        ).toBe(true);
      }),
    );

    suite.effect(
      'reports a failure before any mutation as TECHNICAL_FAILED and a handoff of the same identity with another scope as a conflict',
      () =>
        Effect.gen(function* technicalFailure() {
          const { targets, world } = yield* measureWorld;
          const handoff = handoffOf(world.tenantId, targets);
          const invocation = yield* nextId;
          const recorded = yield* world.database.inTenant(world.tenantId, (transaction) =>
            recordPrivacyMeasureHandoff(transaction, handoff, invocation),
          );
          yield* world.database.inTenant(world.tenantId, (transaction) =>
            ownerExecutionEvidenceFor(transaction).record(
              evidenceOf(handoff, recorded.fingerprint, {
                results: targets.map((contentRef) => ({ contentRef, result: 'FAILED_BEFORE_ANY_MUTATION' as const })),
              }),
              invocation,
            ),
          );
          const receipt = Option.getOrThrow(
            yield* world.database.inTenant(world.tenantId, (transaction) =>
              receiptServiceOf(transaction, world.tenantId).receipt({
                attempt: 1,
                handoff,
              }),
            ),
          );
          expect(receipt.outcome.status).toBe('TECHNICAL_FAILED');
          const conflicting = yield* world.database.inTenant(world.tenantId, (transaction) =>
            recordPrivacyMeasureHandoff(
              transaction,
              handoffOf(world.tenantId, targets, {
                ownerScope: { ...ownerScope, controllerRef: 'another-controller' },
              }),
              invocation,
            ),
          );
          expect(conflicting.outcome).toBe('CONFLICT');
        }),
    );

    suite.effect(
      'never reports a human claim of ANONYMIZED as achieved while the owner data still holds the target',
      () =>
        Effect.gen(function* anonymizeClaim() {
          const { confirm, receipt, targets, world } = yield* recordedMeasure();
          const dataBefore = yield* ownerDataHash(world);
          yield* confirm({ results: targets.map((contentRef) => ({ contentRef, result: 'ANONYMIZED' as const })) });
          const answer = (yield* receipt()).outcome;
          expect(answer).toMatchObject({
            reason: 'CLAIMED_ANONYMIZATION_CONTRADICTED_BY_CURRENT_COVERAGE',
            status: 'INDETERMINATE',
          });
          expect(answer.includedResourceRefs).toEqual([]);
          expect(yield* ownerDataHash(world)).toBe(dataBefore);
        }),
    );

    suite.effect('is never SUCCEEDED while Privacy assessed no blocker applicability, and says why', () =>
      Effect.gen(function* unassessed() {
        const { confirm, receipt, targets } = yield* recordedMeasure({
          ...restriction,
          ownerScope: baseScope,
        });
        // no CURRENT assessment can be asked (the production default): the dispatched copy is never the decision
        const readUnassessed = () => receipt(1, factsOf({ blockers: failClosedOwnerExecutionFacts.blockers }));
        expect((yield* readUnassessed()).outcome).toMatchObject({
          reason: 'HOLD_APPLICABILITY_NOT_ASSESSED',
          status: 'RECEIVED',
        });
        yield* confirm({ results: targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })) });
        const answer = (yield* readUnassessed()).outcome;
        expect(answer).toMatchObject({ reason: 'HOLD_APPLICABILITY_NOT_ASSESSED', status: 'BLOCKED' });
        expect(answer.includedResourceRefs).toEqual([]);
        expect(answer.remainingResourceRefs).toEqual(targets);
      }),
    );

    suite.effect(
      'keeps a target held AFTER the dispatch out of the achieved part, whatever the dispatched copy said',
      () =>
        Effect.gen(function* heldTarget() {
          const { targets, world } = yield* measureWorld;
          const [held] = targets;
          // the dispatched assessment is clear; the hold appears only in Privacy's CURRENT assessment asked at evaluation time
          const handoff = handoffOf(world.tenantId, targets, restriction);
          const invocation = yield* nextId;
          const recorded = yield* world.database.inTenant(world.tenantId, (transaction) =>
            recordPrivacyMeasureHandoff(transaction, handoff, invocation),
          );
          const holdNow = factsOf({
            blockers: currentAssessment([
              { blockerRef: 'FICTIONAL-legal-hold-1', contentRefs: [held ?? ''], kind: 'LEGAL_HOLD' },
            ]),
          });
          const read = (facts: OwnerExecutionFacts) =>
            world.database
              .inTenant(world.tenantId, (transaction) =>
                receiptServiceOf(transaction, world.tenantId, facts).receipt({
                  attempt: 1,
                  handoff,
                }),
              )
              .pipe(Effect.map((answer) => Option.getOrThrow(answer).outcome));
          expect(yield* read(factsOf())).toMatchObject({
            reason: 'AWAITING_HUMAN_CONFIRMED_OWNER_ACTION',
            status: 'RECEIVED',
          });
          expect(yield* read(holdNow)).toMatchObject({
            reason: 'LEGAL_HOLD_OR_RETENTION_OBLIGATION_IS_CURRENT',
            status: 'BLOCKED',
          });
          yield* world.database.inTenant(world.tenantId, (transaction) =>
            ownerExecutionEvidenceFor(transaction).record(
              evidenceOf(handoff, recorded.fingerprint, {
                results: targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })),
              }),
              invocation,
            ),
          );
          const answer = yield* read(holdNow);
          expect(answer).toMatchObject({ status: 'PARTIAL' });
          expect(answer.includedResourceRefs).toEqual(targets.slice(1));
          expect(answer.remainingResourceRefs).toEqual([held]);
        }),
    );

    suite.effect(
      'replays an identical confirmation as a no-op even with a fresh invocation, and refuses other content',
      () =>
        Effect.gen(function* replay() {
          const { confirm, handoff, invocation, recorded, targets, world } = yield* recordedMeasure(restriction);
          const results = targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const }));
          const record = (payload: Partial<RecordOwnerExecutionEvidencePayload>, confirmation = invocation) =>
            world.database.inTenant(world.tenantId, (transaction) =>
              ownerExecutionEvidenceFor(transaction).record(
                evidenceOf(handoff, recorded.fingerprint, payload),
                confirmation,
              ),
            );
          const first = yield* record({ results });
          expect(first.result.outcome).toBe('RECORDED');
          expect(Option.getOrThrow(first.continuation).attempt).toBe(2);
          const fresh = yield* nextId;
          const replayed = yield* record({ results: [...results].toReversed() }, fresh);
          expect(replayed.result.outcome).toBe('EXISTS');
          // a replay stores nothing new, so it continues nothing: no second report for the same evidence
          expect(Option.isNone(replayed.continuation)).toBe(true);
          expect(yield* confirm({ results: results.slice(1) }, fresh)).toBe(
            'EVIDENCE_REF_ALREADY_RECORDED_WITH_OTHER_CONTENT',
          );
        }),
    );

    suite.effect('settles a possible mutation only through an explicit reconciliation of the same target', () =>
      Effect.gen(function* reconcile() {
        const { confirm, receipt, targets } = yield* recordedMeasure(restriction);
        const [first] = targets;
        yield* confirm({
          evidenceRef: 'FICTIONAL-evidence-failed',
          results: targets.map((contentRef) => ({ contentRef, result: 'FAILED_AFTER_POSSIBLE_MUTATION' as const })),
        });
        expect((yield* receipt()).outcome).toMatchObject({
          reason: 'OWNER_ACTION_FAILED_AFTER_POSSIBLE_MUTATION',
          status: 'INDETERMINATE',
        });
        // a reconciliation naming no recorded failure, or another target's failure, is refused by name
        for (const reconcilesEvidenceRef of ['FICTIONAL-never-recorded']) {
          expect(
            yield* confirm({
              evidenceRef: 'FICTIONAL-evidence-bad',
              results: [{ contentRef: first ?? '', reconcilesEvidenceRef, result: 'RESTRICTED' }],
            }),
          ).toBe('RECONCILIATION_DOES_NOT_NAME_A_POSSIBLE_MUTATION_FAILURE_OF_THE_SAME_TARGET');
        }
        // a later success without it resolves nothing
        yield* confirm({
          evidenceRef: 'FICTIONAL-evidence-later',
          results: targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })),
        });
        expect((yield* receipt()).outcome.status).toBe('INDETERMINATE');
        yield* confirm({
          evidenceRef: 'FICTIONAL-evidence-reconciled',
          results: targets.map((contentRef) => ({
            contentRef,
            reconcilesEvidenceRef: 'FICTIONAL-evidence-failed',
            result: 'RESTRICTED' as const,
          })),
        });
        expect((yield* receipt()).outcome.status).toBe('SUCCEEDED');
      }),
    );

    suite.effect(
      'answers a later attempt with the current state under its own outcome identity, the same one on every repeat',
      () =>
        Effect.gen(function* laterAttempt() {
          const { confirm, receipt, targets } = yield* recordedMeasure(restriction);
          const first = (yield* receipt(1)).outcome;
          expect(first.status).toBe('RECEIVED');
          yield* confirm({ results: targets.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })) });
          const second = (yield* receipt(2)).outcome;
          expect(second).toMatchObject({ attempt: 2, status: 'SUCCEEDED' });
          expect(second.outcomeId).not.toBe(first.outcomeId);
          expect((yield* receipt(2)).outcome.outcomeId).toBe(second.outcomeId);
        }),
    );

    // [#2351] Service snapshots over the same records. The receipt does not evaluate retention, and the production
    // input source used by both HTTP Reads supplies no rule.
    suite.effect(
      '[FICTIONAL inputs] matches the due instant by rule version and checks alternative measure receipts for the same records',
      () =>
        Effect.gen(function* ruleToResult() {
          const { confirm, handoff, invocation, receipt, targets, world } = yield* recordedMeasure(restriction);
          const [first, second] = targets;
          const category = 'REQUEST_DECISION_INTENT';
          const rule = {
            applicabilityDecisionRef: 'FICTIONAL-applicability',
            ruleRef: 'FICTIONAL-rule',
            ruleVersion: 3,
          };
          // no reference below is an approved Privacy value
          const supplied = {
            [category]: {
              businessStartConfirmationRef: 'FICTIONAL-start-confirmation',
              controllerRef: 'FICTIONAL-controller',
              controllerRole: 'CONTROLLER',
              dataCategoryRefs: ['FICTIONAL-data-category'],
              humanDispositionOwnerRef: 'FICTIONAL-disposition-owner',
              legalHoldApplicabilityRef: 'FICTIONAL-hold-applicability',
              processingScopeRef: 'FICTIONAL-processing-scope',
              purposeRef: 'FICTIONAL-purpose',
              purposeVersion: 1,
              retentionRules: [rule],
            },
          } as const satisfies SuppliedPrivacyReferences;
          const withRule: PrivacyOwnerCoverageOptions = { ...defaultPrivacyOwnerCoverageOptions, supplied };
          const dataBefore = yield* ownerDataHash(world);
          // Retention takes the earliest start across the Tenant. This Tenant has just the targeted request.
          const requests = yield* world.read((tx) =>
            tx
              .select({ id: communicationRequests.requestId, receivedAt: communicationRequests.receivedAt })
              .from(communicationRequests),
          );
          expect(requests.map(({ id }) => `communications.core.request:${id}`)).toEqual([first]);
          const earliestBusinessStartAt = DateTime.fromDateUnsafe(
            Option.getOrThrow(EffectArray.head(requests)).receivedAt,
          );
          const dueAt = yield* DateTime.now;
          const evaluationFor = (ruleVersion: number) => ({
            retentionEvaluation: {
              privacyEvaluatedDue: [
                {
                  dueAt: DateTime.formatIso(dueAt),
                  evaluationRef: 'FICTIONAL-evaluation',
                  ruleRef: rule.ruleRef,
                  ruleVersion,
                },
              ],
            },
          });

          const unsupplied = yield* coverageOf(world, defaultPrivacyOwnerCoverageOptions, evaluationFor(3));
          expect(unsupplied.retention?.findings.find((finding) => finding.category === category)).toMatchObject({
            kind: 'CONFIGURATION_GAP',
            nextStep: 'SUPPLY_MISSING_PRIVACY_INPUTS',
          });

          // Only the due entry changes. The same rule's v2 decision cannot settle v3.
          const mismatched = yield* coverageOf(world, withRule, evaluationFor(2));
          expect(mismatched.retention?.findings.filter((finding) => finding.category === category)).toMatchObject([
            { earliestBusinessStartAt, kind: 'HANDED_TO_PRIVACY_EVALUATION', rule },
          ]);
          const covered = yield* coverageOf(world, withRule, evaluationFor(3));
          expect(covered.retention?.findings.filter((finding) => finding.category === category)).toMatchObject([
            { dueAt, earliestBusinessStartAt, kind: 'OBLIGATION_OPEN', rule },
          ]);
          expect(covered.configuration.filter(({ state }) => state === 'CONFIGURED')).toMatchObject([{ category }]);
          const part = covered.coverage.coverageParts.find(({ scopeRef }) => categoryOfScopeRef(scopeRef) === category);
          expect(part?.foundContentRefs).toEqual(expect.arrayContaining(targets));
          // backups were not evaluated and a provider may hold a copy: the overview is incomplete and claims no absence
          expect(covered.coverage.coverageStatus).not.toBe('COMPLETE');
          expect(covered.coverage.contentStatus).toBe('FOUND');
          expect(covered.externalCopies).toHaveLength(1);

          // taken over: open, and answered for by the supplied human owner instead of an escalation
          const received = yield* receipt(1, factsOf({ enforcement: noEnforcement }), withRule);
          expect(received.outcome).toMatchObject({ remainingResourceRefs: targets, status: 'RECEIVED' });
          expect(received.openObligation).toMatchObject({
            nextStep: 'CONFIRM_EXACT_OWNER_ACTION_BY_AUTHORIZED_HUMAN',
            responsibleOwner: { kind: 'ASSIGNED_HUMAN_OWNER', ownerRef: 'FICTIONAL-disposition-owner' },
          });

          const confirmation = yield* confirm({ results: [{ contentRef: first ?? '', result: 'RESTRICTED' }] });
          expect(confirmation).toMatchObject({
            continuation: Option.some({
              attempt: 2,
              dispatchInvocationId: invocation,
              measureId: handoff.measureId,
              taskId: handoff.taskId,
            }),
            result: { outcome: 'RECORDED' },
          });
          // Alternative observations of this continuation, never two reports persisted for the same attempt.
          const receiptWith = (enforcement: OwnerExecutionFacts['enforcement']) =>
            receipt(2, factsOf({ enforcement }), withRule);
          const confirmed = yield* receiptWith(noEnforcement);
          expect(confirmed.outcome).toMatchObject({
            attempt: 2,
            includedResourceRefs: [],
            remainingResourceRefs: targets,
            status: 'INDETERMINATE',
          });
          expect(confirmed.openObligation).toMatchObject({ remainingContentRefs: targets });

          // the effect is shown for exactly that target: its part closes and the other one stays open
          const partial = yield* receiptWith(() =>
            Effect.succeed(
              Option.some({
                enforcedContentRefs: [first ?? ''],
                signalRef: 'FICTIONAL-enforcement-signal-first-target',
              }),
            ),
          );
          expect(partial.outcome).toMatchObject({
            attempt: 2,
            includedResourceRefs: [first],
            remainingResourceRefs: [second],
            status: 'PARTIAL',
          });
          expect(partial.openObligation).toMatchObject({
            nextStep: 'COMPLETE_REMAINING_TARGETS',
            remainingContentRefs: [second],
          });

          // the provider's copy is another holder: a result on the owner's records says nothing about it
          const after = yield* coverageOf(world, withRule);
          expect(after.externalCopies).toEqual(covered.externalCopies);
          expect(after.externalCopies).toMatchObject([
            {
              providerSideDispositionEvidence: 'NOT_HELD_BY_COMMUNICATIONS',
              providerSideObligation: { statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER' },
            },
          ]);
          expect(yield* ownerDataHash(world)).toBe(dataBefore);
        }),
    );
  },
);
