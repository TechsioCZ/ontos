import { Layer, DateTime, Effect, Fiber, Logger, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { RecipientAssessment } from '../../src/domain/recipient/recipient-assessment.ts';
import { assessRecipients, recipientFactOf } from '../../src/domain/recipient/assess-recipients.ts';
import type { RecipientEvaluationInput } from '../../src/domain/recipient/assess-recipients.ts';
import { unavailableRecipientCurrentGateLayer } from '../../src/domain/recipient/current-gate.ts';
import { handoffPinOf, recheckBeforeHandoff } from '../../src/domain/recipient/recheck-before-handoff.ts';
import { RecipientEvidenceSchema } from '../../src/domain/recipient/recipient-evidence.ts';
import type { PrivacyEvidence } from '../../src/domain/catalog/vocabulary.ts';
import {
  decideOrThrow,
  FIXTURE_APPROVER_ROLE,
  FIXTURE_ORIGINAL_ROLE,
  fixtureContext,
  fixtureRegistry,
  fixtureSlot,
  fixtureType,
  fixtureTypeNamed,
  nRecipientPolicyType,
} from './support/catalog-fixtures.ts';
import {
  binding,
  dying,
  evaluationInput,
  fixtureScope,
  gateDouble,
  handoffCandidate,
  hanging,
  intentIdentity,
  NEW_ADDRESS,
  ORIGINAL_ADDRESS,
  slotKeyOf,
  TEST_GATE_CHECK_TIMEOUT,
  throwing,
  unavailable,
  unusable,
  usable,
  usableForOtherContact,
  usableForOtherEvidence,
  usableWithoutEvidenceEcho,
  usableWithMask,
} from './support/recipient-fixtures.ts';
import type { OwnerAnswer } from './support/recipient-fixtures.ts';
import { feedOfDecision, feedSummary } from './support/required-feed.ts';
import { assessmentSummary, outcomeSummary, boundContacts, verdictSummaries } from './support/summaries.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const single = fixtureType();

const assess = (input: RecipientEvaluationInput, answers: Readonly<Record<string, OwnerAnswer>>) => {
  const gate = gateDouble(answers);
  return {
    gate,
    run: assessRecipients(input).pipe(Effect.provideContext(gate.context)),
  };
};

/** Decide the request exactly as the intake will: recipient facts from the assessments, Privacy from its own gate. */
const decisionOf = (
  input: RecipientEvaluationInput,
  evaluated: Effect.Success<ReturnType<typeof assessRecipients>>,
  privacy: PrivacyEvidence = 'ALLOWED',
) =>
  decideOrThrow(
    fixtureRegistry(input.type),
    input.request,
    fixtureContext(evaluated.map(({ assessment }) => recipientFactOf(assessment, input.request, privacy))),
  );

const unavailableFact = (privacy: PrivacyEvidence) =>
  recipientFactOf(
    RecipientAssessment.SourceUnavailable({
      authority: 'SOURCE_OWNER',
      subject: { binding: binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a'), slotKey: slotKeyOf('primary') },
    }),
    evaluationInput(single, []).request,
    privacy,
  );

const requiredApprovers = fixtureTypeNamed('approvers-required', {
  requiredness: 'REQUIRED',
  result: {
    kind: 'MESSAGE_INTENTS',
    slots: [fixtureSlot('approvers', FIXTURE_APPROVER_ROLE, 'EACH_MATCHING')],
  },
});

describe('#1395 Rule: the historical recipient is binding, but Current eligibility is required (BR-02, BR-03)', () => {
  it.effect('Scenario: a single recipient stays usable and is addressed at the original endpoint', () =>
    Effect.gen(function* singleRecipientUsable() {
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
      const { gate, run } = assess(input, { 'contact-original': usable() });
      const evaluated = yield* run;

      expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-allowed', recipient: 'recipient-a' },
      ]);
      const [first] = evaluated;
      expect(boundContacts(first === undefined ? [] : [first])).toEqual(['contact-original']);
      // The source context is evidenced: the occurrence, its revision, the type and the original contact.
      expect(first?.evidence).toMatchObject({
        authorization: 'RECIPIENT_ALLOWED',
        occurrence: { occurrenceId: 'fixture-occurrence-1', revision: 1 },
        originalContact: { contactRef: { resourceId: 'contact-original' } },
        recipientRef: { resourceId: 'recipient-a' },
        typeId: 'fixture.single-message',
        typeRevision: 1,
      });
      expect(gate.queries).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: the contact was changed after the event, the original is still usable: the original endpoint stays, no retarget',
    () =>
      Effect.gen(function* contactChangedAfterEvent() {
        const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        // The owner now holds a newer contact for the same profile; the original one is still usable.
        const { gate, run } = assess(input, {
          'contact-new': usable(NEW_ADDRESS),
          'contact-original': usable(ORIGINAL_ADDRESS),
        });
        const [first] = yield* run;

        expect(boundContacts(first === undefined ? [] : [first])).toEqual(['contact-original']);
        // The gate was only ever asked about the original contact; the newer one was never offered or read.
        expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-original']);
        expect(JSON.stringify(gate.queries)).not.toContain('contact-new');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'AC-02 Scenario: the original endpoint was ended: nothing is handed off, not to the new address either',
    () =>
      Effect.gen(function* originalEndpointEnded() {
        const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        const { gate, run } = assess(input, {
          'contact-new': usable(NEW_ADDRESS),
          'contact-original': unusable('ORIGINAL_ENDPOINT_UNUSABLE'),
        });
        const evaluated = yield* run;
        const decision = decisionOf(input, evaluated);

        expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { outcome: 'recipient-not-allowed', reason: 'ORIGINAL_ENDPOINT_UNUSABLE', recipient: 'recipient-a' },
        ]);
        expect(outcomeSummary(decision)).toMatchObject({
          candidates: [{ kind: 'Suppressed', reason: 'RECIPIENT_NOT_ELIGIBLE', resourceId: 'recipient-a' }],
          kind: 'Candidates',
        });
        expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-original']);
        expect(JSON.stringify(evaluated)).not.toContain(NEW_ADDRESS);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: the original historical contact cannot be proven: not guessed from the current profile', () =>
    Effect.gen(function* originalNotProvable() {
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', null)]);
      // The current profile has a usable contact, but nothing may ask for or use it.
      const { gate, run } = assess(input, { 'contact-current-profile': usable(NEW_ADDRESS) });
      const evaluated = yield* run;
      const decision = decisionOf(input, evaluated);

      expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-unresolved', reason: 'ORIGINAL_CONTACT_NOT_EVIDENCED', recipient: 'recipient-a' },
      ]);
      expect(outcomeSummary(decision)).toMatchObject({
        candidates: [{ kind: 'Suppressed', reason: 'RECIPIENT_BASIS_MISSING' }],
      });
      expect(gate.queries).toEqual([]);
      expect(evaluated[0]?.evidence.originalContact).toBeUndefined();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: the original recipient lost its Current authorization: not handed off, history untouched', () =>
    Effect.gen(function* currentAuthorizationLost() {
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
      const before = yield* assess(input, { 'contact-original': usable() }).run;
      const after = yield* assess(input, { 'contact-original': unusable('PERMISSION_ABSENT') }).run;

      expect(after.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-not-allowed', reason: 'PERMISSION_ABSENT', recipient: 'recipient-a' },
      ]);
      // The loss is a new, separate evidence value; the earlier evidence of the original decision is unchanged.
      expect(before[0]?.evidence.authorization).toBe('RECIPIENT_ALLOWED');
      expect(after[0]?.evidence).toMatchObject({ authorization: 'RECIPIENT_NOT_ALLOWED', reason: 'PERMISSION_ABSENT' });
      expect(after[0]?.evidence.recipientRef).toEqual(before[0]?.evidence.recipientRef);
      expect(after[0]?.evidence.originalContact).toEqual(before[0]?.evidence.originalContact);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['source occurrence', 'SOURCE_NO_LONGER_VALID'],
    ['visibility', 'VISIBILITY_DENIED'],
    ['ownership scope', 'OWNERSHIP_SCOPE_MISMATCH'],
  ] as const)('AC-08 %s that is no longer Current stops the recipient with its own reason', ([_label, reason]) =>
    Effect.gen(function* currentFactStops() {
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
      const evaluated = yield* assess(input, { 'contact-original': unusable(reason) }).run;

      expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-not-allowed', reason, recipient: 'recipient-a' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: every recipient of an approved audience is evaluated individually (BR-06, PO 2A)', () => {
  const approvers = [
    binding(FIXTURE_APPROVER_ROLE, 'approver-a', 'contact-a'),
    binding(FIXTURE_APPROVER_ROLE, 'approver-b', 'contact-b'),
    binding(FIXTURE_APPROVER_ROLE, 'approver-c', 'contact-c'),
  ];

  it.effect(
    'AC-04 Scenario: two of three recipients are allowed: two messages, one explained omission, partial result',
    () =>
      Effect.gen(function* twoOfThree() {
        const input = evaluationInput(requiredApprovers, approvers);
        const evaluated = yield* assess(input, {
          'contact-a': usable('a@example.test'),
          'contact-b': usable('b@example.test'),
          'contact-c': unusable('PERMISSION_ABSENT'),
        }).run;
        const decision = decisionOf(input, evaluated);

        expect(outcomeSummary(decision)).toMatchObject({
          candidates: [
            { kind: 'Eligible', resourceId: 'approver-a' },
            { kind: 'Eligible', resourceId: 'approver-b' },
            { kind: 'Suppressed', reason: 'RECIPIENT_NOT_ELIGIBLE', resourceId: 'approver-c' },
          ],
        });
        // The source learns the truthful partial result; no rollback and nothing for the omitted recipient.
        expect(feedSummary(feedOfDecision(decision))).toMatchObject({
          partial: true,
          requiredOutcome: 'FAILED',
          sourceImpact: 'SOURCE_OWNER_DECIDES',
        });
        // Each recipient has its own evidence and its own reason.
        expect(
          evaluated.map(({ evidence }) => [evidence.recipientRef.resourceId, evidence.authorization, evidence.reason]),
        ).toEqual([
          ['approver-a', 'RECIPIENT_ALLOWED', undefined],
          ['approver-b', 'RECIPIENT_ALLOWED', undefined],
          ['approver-c', 'RECIPIENT_NOT_ALLOWED', 'PERMISSION_ABSENT'],
        ]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('one recipient that fails never changes the outcome of the others, whatever the input order', () =>
    Effect.gen(function* independentRecipients() {
      const answers = {
        'contact-a': usable('a@example.test'),
        'contact-b': unavailable('PERMISSION'),
        'contact-c': unusable('VISIBILITY_DENIED'),
      };
      const forward = yield* assess(evaluationInput(nRecipientPolicyType, approvers), answers).run;
      const reversed = yield* assess(evaluationInput(nRecipientPolicyType, approvers.toReversed()), answers).run;

      expect(forward.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-allowed', recipient: 'approver-a' },
        { authority: 'PERMISSION', outcome: 'source-unavailable', recipient: 'approver-b' },
        { outcome: 'recipient-not-allowed', reason: 'VISIBILITY_DENIED', recipient: 'approver-c' },
      ]);
      expect(reversed.map(({ assessment }) => assessmentSummary(assessment))).toEqual(
        forward.map(({ assessment }) => assessmentSummary(assessment)),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'AC-11: there is no numeric cap on recipients, each is evaluated and the gate asked once per recipient',
    () =>
      Effect.gen(function* manyRecipients() {
        const many = Array.from({ length: 60 }, (_unused, index) =>
          binding(FIXTURE_APPROVER_ROLE, `approver-${index}`, `contact-${index}`),
        );
        const answers = Object.fromEntries(
          many.map((_unused, index) => [`contact-${index}`, usable(`p${index}@example.test`)]),
        );
        const { gate, run } = assess(evaluationInput(nRecipientPolicyType, many), answers);
        const evaluated = yield* run;

        expect(evaluated).toHaveLength(60);
        expect(gate.queries).toHaveLength(60);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: two profiles share one e-mail address: identity and permission never transfer to profile B',
    () =>
      Effect.gen(function* sharedAddress() {
        const profileA = fixtureScope({ profileId: 'profile-a' });
        const forB = binding(FIXTURE_APPROVER_ROLE, 'approver-b', 'contact-shared-b', {
          scope: fixtureScope({ profileId: 'profile-b' }),
        });
        const forA = binding(FIXTURE_APPROVER_ROLE, 'approver-a', 'contact-shared-a', { scope: profileA });
        const input = evaluationInput(nRecipientPolicyType, [forA, forB], { scope: profileA });
        // Both contacts hold the very same address; only profile A's event and purpose exist.
        const { gate, run } = assess(input, {
          'contact-shared-a': usable('shared@example.test'),
          'contact-shared-b': usable('shared@example.test'),
        });
        const evaluated = yield* run;

        expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { outcome: 'recipient-allowed', recipient: 'approver-a' },
          { outcome: 'recipient-not-allowed', reason: 'SCOPE_MISMATCH', recipient: 'approver-b' },
        ]);
        // Profile B was never asked about and nothing of B reaches the evidence.
        expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-shared-a']);
        expect(JSON.stringify(evaluated[1]?.evidence)).not.toMatch(/contact-shared-b|profile-b/u);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: several contacts without a recipient rule are no broadcast: nothing is chosen at random', () =>
    Effect.gen(function* noRecipientRule() {
      // The single-recipient slot needs exactly one recipient; two plausible ones are ambiguity, not an audience.
      const input = evaluationInput(single, [
        binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-a'),
        binding(FIXTURE_ORIGINAL_ROLE, 'recipient-b', 'contact-b'),
      ]);
      const evaluated = yield* assess(input, { 'contact-a': usable(), 'contact-b': usable() }).run;
      const decision = decisionOf(input, evaluated);

      expect(outcomeSummary(decision)).toMatchObject({
        kind: 'NoMessage',
        reason: 'RECIPIENT_AUTHORITY_MISSING',
        unresolvedSlots: [{ reason: 'RECIPIENT_AMBIGUOUS', slotKey: 'primary' }],
      });
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: two recipients may share one contact reference without sharing an outcome', () => {
  it.effect('each recipient is bound, asked and evidenced on its own even though the contactRef is the same', () =>
    Effect.gen(function* sharedContactRef() {
      const input = evaluationInput(nRecipientPolicyType, [
        binding(FIXTURE_APPROVER_ROLE, 'approver-a', 'contact-shared'),
        binding(FIXTURE_APPROVER_ROLE, 'approver-b', 'contact-shared'),
      ]);
      const { gate, run } = assess(input, { 'contact-shared': usable('shared@example.test') });
      const evaluated = yield* run;

      expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { outcome: 'recipient-allowed', recipient: 'approver-a' },
        { outcome: 'recipient-allowed', recipient: 'approver-b' },
      ]);
      expect(gate.queries.map(({ recipient }) => recipient.recipientRef.resourceId)).toEqual([
        'approver-a',
        'approver-b',
      ]);
      expect(evaluated.map(({ evidence }) => evidence.recipientRef.resourceId)).toEqual(['approver-a', 'approver-b']);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: nothing is handed off on error, unavailable authority or a forbidden scope (BR-08, BR-09, BR-12)', () => {
  it.effect(
    'AC-06 Scenario: the owner is unavailable: no stale permission, a truthful unavailable result, not a ban',
    () =>
      Effect.gen(function* ownerUnavailable() {
        const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        const evaluated = yield* assess(input, { 'contact-original': unavailable('OWNERSHIP_VISIBILITY') }).run;
        const decision = decisionOf(input, evaluated);

        expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { authority: 'OWNERSHIP_VISIBILITY', outcome: 'source-unavailable', recipient: 'recipient-a' },
        ]);
        expect(outcomeSummary(decision)).toMatchObject({
          candidates: [{ kind: 'Suppressed', reason: 'RECIPIENT_AUTHORITY_UNAVAILABLE' }],
        });
        expect(evaluated[0]?.evidence).toMatchObject({
          authority: 'OWNERSHIP_VISIBILITY',
          authorization: 'SOURCE_UNAVAILABLE',
          reason: 'AUTHORITY_UNAVAILABLE',
        });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('the production composition has no recipient authority yet, so it fails closed for every recipient', () =>
    Effect.gen(function* productionFailsClosed() {
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
      const evaluated = yield* assessRecipients(input).pipe(
        Effect.provideContext(
          yield* Layer.build(unavailableRecipientCurrentGateLayer({ checkTimeout: TEST_GATE_CHECK_TIMEOUT })),
        ),
      );

      expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
        { authority: 'SOURCE_OWNER', outcome: 'source-unavailable', recipient: 'recipient-a' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'an owner that answers for another contact or revision than the original is not allowed, never followed',
    () =>
      Effect.gen(function* ownerRetargets() {
        const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        const evaluated = yield* assess(input, {
          'contact-original': usableForOtherContact(NEW_ADDRESS, 'contact-new'),
        }).run;

        expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { outcome: 'recipient-not-allowed', reason: 'ENDPOINT_IDENTITY_CHANGED', recipient: 'recipient-a' },
        ]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['a versioned snapshot', { contactRevision: 2, kind: 'VERSIONED_SNAPSHOT' }],
    [
      'a historical snapshot (the Auth evidence)',
      {
        kind: 'HISTORICAL_SNAPSHOT',
        snapshotRef: { moduleId: 'fixture.party', resourceId: 'snapshot-1', resourceType: 'fixture.snapshot' },
      },
    ],
  ] as const)(
    'an owner that omits or changes the revision or snapshot it was asked about is not allowed for %s',
    ([, evidence]) =>
      Effect.gen(function* ownerDoesNotEchoEvidence() {
        const input = evaluationInput(single, [
          binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original', { evidence }),
        ]);
        const faithful = yield* assess(input, { 'contact-original': usable() }).run;
        const omitted = yield* assess(input, { 'contact-original': usableWithoutEvidenceEcho(ORIGINAL_ADDRESS) }).run;
        const changed = yield* assess(input, { 'contact-original': usableForOtherEvidence(ORIGINAL_ADDRESS) }).run;

        expect(faithful.map(({ assessment }) => assessmentSummary(assessment).outcome)).toEqual(['recipient-allowed']);
        for (const evaluated of [omitted, changed]) {
          expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
            { outcome: 'recipient-not-allowed', reason: 'ENDPOINT_IDENTITY_CHANGED', recipient: 'recipient-a' },
          ]);
        }
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'an authoritative reference names no revision or snapshot, so the contact reference alone identifies it',
    () =>
      Effect.gen(function* authoritativeReference() {
        const input = evaluationInput(single, [
          binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original', {
            evidence: { kind: 'AUTHORITATIVE_REFERENCE' },
          }),
        ]);
        const allowed = yield* assess(input, { 'contact-original': usableWithoutEvidenceEcho(ORIGINAL_ADDRESS) }).run;
        const other = yield* assess(input, {
          'contact-original': usableForOtherContact(ORIGINAL_ADDRESS, 'contact-new'),
        }).run;

        expect(allowed.map(({ assessment }) => assessmentSummary(assessment).outcome)).toEqual(['recipient-allowed']);
        expect(other.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { outcome: 'recipient-not-allowed', reason: 'ENDPOINT_IDENTITY_CHANGED', recipient: 'recipient-a' },
        ]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['NOT_ALLOWED', 'PRIVACY_NOT_ALLOWED'],
    ['INDETERMINATE', 'PRIVACY_INDETERMINATE'],
  ] as const)(
    'AC-08 Scenario: Privacy %s stops the message and stays distinct from a recipient stop',
    ([privacy, reason]) =>
      Effect.gen(function* privacyStops() {
        const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        const evaluated = yield* assess(input, { 'contact-original': usable() }).run;
        const decision = decisionOf(input, evaluated, privacy);

        // The recipient itself is allowed; only the separate Privacy fact stops the candidate, with its own reason.
        expect(evaluated.map(({ assessment }) => assessmentSummary(assessment))).toEqual([
          { outcome: 'recipient-allowed', recipient: 'recipient-a' },
        ]);
        expect(outcomeSummary(decision)).toMatchObject({ candidates: [{ kind: 'Suppressed', reason }] });
      }).pipe(withStandInDatabaseClock),
  );

  it('a recipient stop never hides a Privacy stop and an unavailable authority never reads as a prohibition', () => {
    expect(unavailableFact('ALLOWED').recipientStop).toBe('RECIPIENT_AUTHORITY_UNAVAILABLE');
    expect(unavailableFact('NOT_ALLOWED').privacy).toBe('NOT_ALLOWED');
  });
});

const summaries = (evaluated: Effect.Success<ReturnType<typeof assessRecipients>>) =>
  evaluated.map(({ assessment }) => assessmentSummary(assessment));

describe('#1395 Rule: one failing owner check never takes the other recipients down (BR-06, BR-08)', () => {
  const approvers = [
    binding(FIXTURE_APPROVER_ROLE, 'approver-a', 'contact-a'),
    binding(FIXTURE_APPROVER_ROLE, 'approver-b', 'contact-b'),
    binding(FIXTURE_APPROVER_ROLE, 'approver-c', 'contact-c'),
  ];
  const othersStillEvaluated = [
    { outcome: 'recipient-allowed', recipient: 'approver-a' },
    { authority: 'SOURCE_OWNER', outcome: 'source-unavailable', recipient: 'approver-b' },
    { outcome: 'recipient-allowed', recipient: 'approver-c' },
  ];

  it.effect.each([
    ['throws', throwing()],
    ['dies', dying()],
  ] as const)('a gate that %s fails closed for that recipient only', ([, answer]) =>
    Effect.gen(function* defectiveGate() {
      const evaluated = yield* assess(evaluationInput(nRecipientPolicyType, approvers), {
        'contact-a': usable('a@example.test'),
        'contact-b': answer,
        'contact-c': usable('c@example.test'),
      }).run;

      expect(summaries(evaluated)).toEqual(othersStillEvaluated);
      expect(evaluated[1]?.evidence).toMatchObject({
        authorization: 'SOURCE_UNAVAILABLE',
        reason: 'AUTHORITY_UNAVAILABLE',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a defect carrying a secret is logged by its safe kind only, never by its raw cause', () =>
    Effect.gen(function* secretBearingDefect() {
      const logged: string[] = [];
      const capture = Logger.make((options) => {
        logged.push(JSON.stringify([options.message, String(options.cause)]));
      });
      const secret = 'customer-secret-9@example.test Bearer-token-xyz';
      const leaking: OwnerAnswer = () => Effect.die(Object.assign(new Error(secret), { name: 'LeakyAdapterError' }));
      const evaluated = yield* assess(evaluationInput(nRecipientPolicyType, approvers), {
        'contact-a': usable('a@example.test'),
        'contact-b': leaking,
        'contact-c': usable('c@example.test'),
      }).run.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([capture])));

      expect(summaries(evaluated)).toEqual(othersStillEvaluated);
      const text = logged.join('\n');
      expect(logged).toHaveLength(1);
      expect(text).not.toContain('customer-secret-9');
      expect(text).not.toContain('Bearer-token-xyz');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a gate that never answers fails closed after its deadline for that recipient only', () =>
    Effect.gen(function* hangingGate() {
      const { run } = assess(evaluationInput(nRecipientPolicyType, approvers), {
        'contact-a': usable('a@example.test'),
        'contact-b': hanging(),
        'contact-c': usable('c@example.test'),
      });
      const fiber = yield* Effect.forkChild(run);
      yield* TestClock.adjust(TEST_GATE_CHECK_TIMEOUT);

      expect(summaries(yield* Fiber.join(fiber))).toEqual(othersStillEvaluated);
    }).pipe(withStandInDatabaseClock),
  );
});

const evaluateWithMask = (mask: string) =>
  assess(evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]), {
    'contact-original': usableWithMask(mask),
  }).run;

describe('#1395 Rule: a recorded endpoint mask never exposes the protected address (BR-11)', () => {
  it.effect.each([
    ['equals the address', ORIGINAL_ADDRESS],
    ['equals it in another case', ORIGINAL_ADDRESS.toUpperCase()],
    ['contains the address', `to: ${ORIGINAL_ADDRESS}`],
    ['reads as a whole address', 'someone@example.test'],
    // the gates never hold the address, so any word of a mask that reads as a whole address is refused (#1617)
    ['names a whole address after a label', 'to: a@b.example.test'],
    ['names a whole address in brackets', 'Holder <a@b.example.test>'],
    ['hides a whole address behind a mask in square brackets', '***[a@b.example.test]'],
    ['quotes a whole address', '"a@b.example.test"'],
    ['lists a whole address between separators', '***,a@b.example.test;***'],
    ['shows a whole address before mask characters', 'a@b.example.test***'],
  ] as const)('a mask that %s is not allowed and is never recorded', ([, mask]) =>
    Effect.gen(function* unsafeMask() {
      const [evaluated] = yield* evaluateWithMask(mask);

      expect(evaluated && assessmentSummary(evaluated.assessment)).toEqual({
        outcome: 'recipient-not-allowed',
        reason: 'ENDPOINT_MASK_UNSAFE',
        recipient: 'recipient-a',
      });
      expect(JSON.stringify(evaluated?.evidence)).not.toMatch(/example\.test/iu);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each(['p***@e***.test', 'j***n@example.test', 'Holder [p***@example.test]', '***n@example.test'])(
    'a genuinely masked address is recorded: %s',
    (mask) =>
      Effect.gen(function* safeMask() {
        const [evaluated] = yield* evaluateWithMask(mask);

        expect(evaluated?.evidence).toMatchObject({ authorization: 'RECIPIENT_ALLOWED', endpointMask: mask });
      }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: Auth and invitation owner bindings cannot be overwritten (BR-05, AC-07)', () => {
  const authType = fixtureTypeNamed('auth-reset', {
    result: {
      kind: 'MESSAGE_INTENTS',
      slots: [
        fixtureSlot('account', FIXTURE_ORIGINAL_ROLE, 'EXACTLY_ONE', {
          contactOwner: 'fixture.party',
          contactResourceType: 'fixture.contact-point',
          evidenceKinds: ['AUTHORITATIVE_REFERENCE'],
        }),
      ],
    },
  });
  const accountBinding = binding(FIXTURE_ORIGINAL_ROLE, 'account-a', 'contact-reset', {
    evidence: { kind: 'AUTHORITATIVE_REFERENCE' },
  });

  it.effect('Scenario: a password reset keeps its owner-issued recipient after the account got a new address', () =>
    Effect.gen(function* resetKeepsRecipient() {
      const input = evaluationInput(authType, [accountBinding]);
      const { gate, run } = assess(input, {
        'contact-account-new': usable(NEW_ADDRESS),
        'contact-reset': usable(ORIGINAL_ADDRESS),
      });
      const [first] = yield* run;

      expect(boundContacts(first === undefined ? [] : [first])).toEqual(['contact-reset']);
      expect(gate.queries).toHaveLength(1);
      expect(gate.queries[0]?.recipient.recipientRef.resourceId).toBe('account-a');
      expect(gate.queries[0]?.contact.contactRef.resourceId).toBe('contact-reset');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: an invitation revoked before handoff is not handed off and issues no new proof or recipient',
    () =>
      Effect.gen(function* invitationRevoked() {
        const input = evaluationInput(authType, [accountBinding]);
        const [first] = yield* assess(input, { 'contact-reset': unusable('OWNER_BINDING_INVALID') }).run;

        expect(first && assessmentSummary(first.assessment)).toEqual({
          outcome: 'recipient-not-allowed',
          reason: 'OWNER_BINDING_INVALID',
          recipient: 'account-a',
        });
        // A refusal carries no endpoint at all: there is nothing to retarget and nothing to resend.
        expect(boundContacts(first === undefined ? [] : [first])).toEqual([]);
        expect(first?.evidence.recipientRef.resourceId).toBe('account-a');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('no secret, proof, address or free personal copy is representable in a binding or in evidence', () =>
    Effect.gen(function* nothingSecretIsRepresentable() {
      const input = evaluationInput(authType, [accountBinding]);
      const evaluated = yield* assess(input, { 'contact-reset': usable() }).run;
      const strict = Schema.decodeUnknownResult(RecipientEvidenceSchema, { onExcessProperty: 'error' });
      const [encoded] = evaluated.map(({ evidence }) => Schema.encodeSync(RecipientEvidenceSchema)(evidence));

      expect(Result.isSuccess(strict(encoded))).toBe(true);
      for (const smuggled of ['otp', 'token', 'proof', 'address', 'endpoint', 'claimUrl']) {
        expect(Result.isFailure(strict({ ...encoded, [smuggled]: 'fixture-secret' }))).toBe(true);
      }
      expect(
        Object.keys(RecipientEvidenceSchema.fields).filter((field) =>
          /address|email|token|otp|secret|proof|url|value/iu.test(field),
        ),
      ).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: recipient evidence is minimal, safe and immutable (BR-10, BR-11, AC-09)', () => {
  it.effect('stores references, revision, audience policy, authorization, time and reason, never the endpoint', () =>
    Effect.gen(function* safeEvidence() {
      yield* TestClock.setTime(Date.parse('2026-11-19T10:00:00.000Z'));
      const input = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
      const evaluated = yield* assess(input, { 'contact-original': usable(ORIGINAL_ADDRESS) }).run;
      const encoded = JSON.stringify(
        evaluated.map(({ evidence }) => Schema.encodeSync(RecipientEvidenceSchema)(evidence)),
      );

      expect(evaluated.map(({ evidence }) => evidence)).toMatchObject([
        {
          audience: { mode: 'INDIVIDUAL' },
          endpointMask: 'p***@example.test',
          originalContact: { evidence: { contactRevision: 1, kind: 'VERSIONED_SNAPSHOT' } },
          scope: { tenantId: '11111111-1111-4111-8111-111111111111' },
          sourceModule: 'fixture.source',
        },
      ]);
      expect(evaluated.map(({ evidence }) => DateTime.toEpochMillis(evidence.evaluatedAt))).toEqual([
        Date.parse('2026-11-19T10:00:00.000Z'),
      ]);
      // The usable value exists only as a protected value on the allowed assessment; evidence holds only the mask.
      expect(encoded).not.toContain(ORIGINAL_ADDRESS);
      expect(encoded).not.toContain('puvodni');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'BR-10 Scenario: a retry rebuilt from a changed profile still hits the original recipient and endpoint',
    () =>
      Effect.gen(function* retryKeepsRecipient() {
        const original = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original');
        const input = evaluationInput(single, [original]);
        const first = yield* assess(input, { 'contact-original': usable(ORIGINAL_ADDRESS) }).run;
        // Between the attempts the profile got a new contact and the retry candidate was rebuilt from it.
        const rebuilt = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-new');
        const gate = gateDouble({ 'contact-new': usable(NEW_ADDRESS), 'contact-original': usable(ORIGINAL_ADDRESS) });
        const stoppedVerdicts = yield* recheckBeforeHandoff(input, [
          {
            binding: rebuilt,
            handoff: 'STOPPABLE',
            identity: intentIdentity(input, original, 'primary'),
            pin: handoffPinOf(single, rebuilt),
          },
        ]).pipe(Effect.provideContext(gate.context));
        const keptVerdicts = yield* recheckBeforeHandoff(input, [handoffCandidate(input, original, 'primary')]).pipe(
          Effect.provideContext(gate.context),
        );

        expect(verdictSummaries([...stoppedVerdicts, ...keptVerdicts])).toMatchObject([
          { assessment: { reason: 'ORIGINAL_CONTACT_CHANGED' }, kind: 'Stopped' },
          { contact: 'contact-original', kind: 'Proceed' },
        ]);
        // Only the original contact was ever asked about; the rebuilt one and its address never surfaced.
        expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-original']);
        expect(JSON.stringify(stoppedVerdicts)).not.toContain(NEW_ADDRESS);
        expect(first[0]?.evidence.originalContact).toEqual(original.originalContact);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'AC-03 Scenario: a new recipient needs a new source request: it is decided by its own context, the first is kept',
    () =>
      Effect.gen(function* newRecipientNewRequest() {
        const firstInput = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-original')]);
        const first = yield* assess(firstInput, { 'contact-original': unusable('ORIGINAL_ENDPOINT_UNUSABLE') }).run;
        // The source owner authorizes a NEW request (new occurrence, own correlation) for a new recipient and contact.
        const secondInput = evaluationInput(single, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-b', 'contact-new')], {
          occurrenceId: 'fixture-occurrence-2',
        });
        const second = yield* assess(secondInput, { 'contact-new': usable(NEW_ADDRESS) }).run;

        expect(second[0]?.evidence).toMatchObject({
          authorization: 'RECIPIENT_ALLOWED',
          occurrence: { occurrenceId: 'fixture-occurrence-2' },
          recipientRef: { resourceId: 'recipient-b' },
        });
        expect(first[0]?.evidence).toMatchObject({
          authorization: 'RECIPIENT_NOT_ALLOWED',
          occurrence: { occurrenceId: 'fixture-occurrence-1' },
          recipientRef: { resourceId: 'recipient-a' },
        });
      }).pipe(withStandInDatabaseClock),
  );
});
