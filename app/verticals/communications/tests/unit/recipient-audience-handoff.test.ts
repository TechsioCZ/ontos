import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { assessRecipients, recipientFactOf } from '../../src/domain/recipient/assess-recipients.ts';
import type { RecipientEvaluationInput } from '../../src/domain/recipient/assess-recipients.ts';
import { handoffPinOf, recheckBeforeHandoff } from '../../src/domain/recipient/recheck-before-handoff.ts';
import type {
  HandoffCandidate,
  HandoffState,
  HandoffVerdictCase,
} from '../../src/domain/recipient/recheck-before-handoff.ts';
import {
  decideOrThrow,
  FIXTURE_APPROVER_ROLE,
  FIXTURE_ORIGINAL_ROLE,
  FIXTURE_SECONDARY_ROLE,
  fixtureContext,
  fixtureRegistry,
  fixtureSlot,
  fixtureType,
  fixtureTypeNamed,
  requiredTwoSlotTypeWith,
} from './support/catalog-fixtures.ts';
import {
  binding,
  evaluationInput,
  gateDouble,
  handoffCandidate,
  intentIdentity,
  NEW_ADDRESS,
  ORIGINAL_ADDRESS,
  unavailable,
  unusable,
  usable,
} from './support/recipient-fixtures.ts';
import type { OwnerAnswer } from './support/recipient-fixtures.ts';
import { feedOfDecision, feedSummary } from './support/required-feed.ts';
import { outcomeSummary, verdictSummaries } from './support/summaries.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const indivisible = {
  approvalRuleKey: 'fixture.rule.indivisible',
  mode: 'INDIVISIBLE',
  slotKeys: ['primary', 'secondary'],
};
const groupType = requiredTwoSlotTypeWith({ audience: indivisible });
const individualType = requiredTwoSlotTypeWith();
const forA = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-a');
const forB = binding(FIXTURE_SECONDARY_ROLE, 'recipient-b', 'contact-b');
const forC = binding(FIXTURE_APPROVER_ROLE, 'recipient-c', 'contact-c');

/** A group of two plus one individual third slot: the approved rule binds only the first two. */
const mixedType = fixtureTypeNamed('mixed', {
  audience: indivisible,
  requiredness: 'REQUIRED',
  result: {
    kind: 'MESSAGE_INTENTS',
    slots: [
      fixtureSlot('primary', FIXTURE_ORIGINAL_ROLE, 'EXACTLY_ONE'),
      fixtureSlot('secondary', FIXTURE_SECONDARY_ROLE, 'EXACTLY_ONE'),
      fixtureSlot('third', FIXTURE_APPROVER_ROLE, 'EXACTLY_ONE'),
    ],
  },
});

const decisionFor = (input: RecipientEvaluationInput, answers: Readonly<Record<string, OwnerAnswer>>) =>
  Effect.gen(function* decisionFromAssessments() {
    const evaluated = yield* assessRecipients(input).pipe(Effect.provideContext(gateDouble(answers).context));
    return decideOrThrow(
      fixtureRegistry(input.type),
      input.request,
      fixtureContext(evaluated.map(({ assessment }) => recipientFactOf(assessment, input.request, 'ALLOWED'))),
    );
  });

describe('#1395 Rule: an indivisible audience group is an explicit per-type exception (BR-07, AC-05)', () => {
  it.effect(
    'Scenario: an approved indivisible group with one ineligible member prepares no message for the group',
    () =>
      Effect.gen(function* groupWithOneIneligible() {
        const input = evaluationInput(groupType, [forA, forB]);
        const decision = yield* decisionFor(input, {
          'contact-a': usable(),
          'contact-b': unusable('PERMISSION_ABSENT'),
        });

        expect(outcomeSummary(decision)).toMatchObject({
          candidates: [
            { kind: 'Suppressed', reason: 'AUDIENCE_GROUP_INCOMPLETE', resourceId: 'recipient-a' },
            { kind: 'Suppressed', reason: 'RECIPIENT_NOT_ELIGIBLE', resourceId: 'recipient-b' },
          ],
        });
        // The source learns the group obstacle: nothing prepared, so the failure is not partial.
        expect(feedSummary(feedOfDecision(decision))).toMatchObject({
          attentions: ['FAILURE', 'FAILURE'],
          partial: false,
          requiredOutcome: 'FAILED',
        });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('the same facts in the default individual audience stay partial: nothing is atomic unless approved', () =>
    Effect.gen(function* individualIsNotAtomic() {
      const input = evaluationInput(individualType, [forA, forB]);
      const decision = yield* decisionFor(input, { 'contact-a': usable(), 'contact-b': unusable('PERMISSION_ABSENT') });

      expect(outcomeSummary(decision)).toMatchObject({
        candidates: [
          { kind: 'Eligible', resourceId: 'recipient-a' },
          { kind: 'Suppressed', reason: 'RECIPIENT_NOT_ELIGIBLE', resourceId: 'recipient-b' },
        ],
      });
      expect(feedSummary(feedOfDecision(decision))).toMatchObject({ partial: true, requiredOutcome: 'FAILED' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a complete indivisible group prepares every member', () =>
    Effect.gen(function* completeGroup() {
      const decision = yield* decisionFor(evaluationInput(groupType, [forA, forB]), {
        'contact-a': usable(),
        'contact-b': usable('b@example.test'),
      });

      expect(feedSummary(feedOfDecision(decision))).toMatchObject({ partial: false, requiredOutcome: 'IN_PROGRESS' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a required member with no recipient at all holds the whole group back, not just its own slot', () =>
    Effect.gen(function* memberMissing() {
      const decision = yield* decisionFor(evaluationInput(groupType, [forA]), { 'contact-a': usable() });

      expect(outcomeSummary(decision)).toMatchObject({
        candidates: [{ kind: 'Suppressed', reason: 'AUDIENCE_GROUP_INCOMPLETE', resourceId: 'recipient-a' }],
        unresolvedSlots: [{ reason: 'RECIPIENT_AUTHORITY_MISSING', slotKey: 'secondary' }],
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a member keeps its own, more specific stop reason instead of the group reason', () =>
    Effect.gen(function* specificReasonWins() {
      const decision = yield* decisionFor(evaluationInput(groupType, [forA, forB]), {
        'contact-a': unavailable('PERMISSION'),
        'contact-b': usable(),
      });

      expect(outcomeSummary(decision)).toMatchObject({
        candidates: [
          { kind: 'Suppressed', reason: 'RECIPIENT_AUTHORITY_UNAVAILABLE', resourceId: 'recipient-a' },
          { kind: 'Suppressed', reason: 'AUDIENCE_GROUP_INCOMPLETE', resourceId: 'recipient-b' },
        ],
      });
    }).pipe(withStandInDatabaseClock),
  );
});

const gateFor = (answers: Readonly<Record<string, OwnerAnswer>>) => gateDouble(answers);

const candidatesOf = (
  input: RecipientEvaluationInput,
  members: readonly (readonly [ReturnType<typeof binding>, string, HandoffState?])[],
): readonly HandoffCandidate[] =>
  members.map(([memberBinding, slotKey, handoff]) => handoffCandidate(input, memberBinding, slotKey, handoff));

const kinds = (verdicts: readonly HandoffVerdictCase[]) => verdictSummaries(verdicts).map(({ kind }) => kind);

describe('#1395 Rule: the original recipient is re-checked before the last stoppable handoff (BR-03, AC-08)', () => {
  const single = fixtureType();

  it.effect(
    'Scenario: contact change race: the profile contact changes before handoff, the original is usable: it proceeds to the original endpoint',
    () =>
      Effect.gen(function* raceOriginalStillUsable() {
        const input = evaluationInput(single, [forA]);
        const gate = gateFor({ 'contact-a': usable(ORIGINAL_ADDRESS), 'contact-new': usable(NEW_ADDRESS) });
        const verdicts = yield* recheckBeforeHandoff(input, candidatesOf(input, [[forA, 'primary']])).pipe(
          Effect.provideContext(gate.context),
        );

        expect(verdictSummaries(verdicts)).toEqual([{ contact: 'contact-a', kind: 'Proceed' }]);
        expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-a']);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'AC-02 Scenario: contact change race: the original endpoint ended meanwhile: the message stops, the new address is never used',
    () =>
      Effect.gen(function* raceOriginalEnded() {
        const input = evaluationInput(single, [forA]);
        const gate = gateFor({
          'contact-a': unusable('ORIGINAL_ENDPOINT_UNUSABLE'),
          'contact-new': usable(NEW_ADDRESS),
        });
        const verdicts = yield* recheckBeforeHandoff(input, candidatesOf(input, [[forA, 'primary']])).pipe(
          Effect.provideContext(gate.context),
        );

        expect(kinds(verdicts)).toEqual(['Stopped']);
        expect(JSON.stringify(verdicts)).not.toContain(NEW_ADDRESS);
        expect(gate.queries).toHaveLength(1);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('AC-08 an unreachable authority stops the handoff: a stale earlier permission is never a substitute', () =>
    Effect.gen(function* unavailableAtHandoff() {
      const input = evaluationInput(single, [forA]);
      const verdicts = yield* recheckBeforeHandoff(input, candidatesOf(input, [[forA, 'primary']])).pipe(
        Effect.provideContext(gateFor({ 'contact-a': unavailable('SOURCE_OWNER') }).context),
      );

      expect(verdictSummaries(verdicts)).toEqual([
        {
          assessment: { authority: 'SOURCE_OWNER', outcome: 'source-unavailable', recipient: 'recipient-a' },
          kind: 'Stopped',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: a retry that carries a different recipient is stopped: a new address is not a technical retry',
    () =>
      Effect.gen(function* retryWithNewRecipient() {
        const input = evaluationInput(single, [forA]);
        const swapped = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-new', 'contact-new');
        const verdicts = yield* recheckBeforeHandoff(input, [
          {
            binding: swapped,
            handoff: 'STOPPABLE',
            identity: intentIdentity(input, forA, 'primary'),
            pin: handoffPinOf(input.type, swapped),
          },
        ]).pipe(Effect.provideContext(gateFor({ 'contact-new': usable(NEW_ADDRESS) }).context));

        expect(verdictSummaries(verdicts)).toEqual([
          {
            assessment: {
              outcome: 'recipient-not-allowed',
              reason: 'RECIPIENT_IDENTITY_CHANGED',
              recipient: 'recipient-new',
            },
            kind: 'Stopped',
          },
        ]);
        expect(JSON.stringify(verdicts)).not.toContain(NEW_ADDRESS);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('an intent of another occurrence, tenant or type is stopped, never re-addressed', () =>
    Effect.gen(function* foreignIntent() {
      const input = evaluationInput(single, [forA]);
      const other = evaluationInput(single, [forA], { occurrenceId: 'fixture-occurrence-9' });
      const gate = gateFor({ 'contact-a': usable() });
      const verdicts = yield* recheckBeforeHandoff(input, [
        { ...handoffCandidate(input, forA, 'primary'), identity: intentIdentity(other, forA, 'primary') },
      ]).pipe(Effect.provideContext(gate.context));

      expect(verdicts[0]).toMatchObject({
        assessment: { reason: 'RECIPIENT_IDENTITY_CHANGED' },
      });
      expect(gate.queries).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('an intent for a slot the pinned type does not have is stopped before any owner is asked', () =>
    Effect.gen(function* unknownSlot() {
      const input = evaluationInput(single, [forA]);
      const gate = gateFor({ 'contact-a': usable() });
      const verdicts = yield* recheckBeforeHandoff(input, candidatesOf(input, [[forA, 'removed-slot']])).pipe(
        Effect.provideContext(gate.context),
      );

      expect(kinds(verdicts)).toEqual(['Stopped']);
      expect(gate.queries).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: an indivisible group at handoff holds together and never undoes a proven effect (BR-07)', () => {
  const groupInput = evaluationInput(groupType, [forA, forB]);

  it.effect('Scenario: one member ineligible at handoff: no stoppable member of the group is handed off', () =>
    Effect.gen(function* groupStoppedAtHandoff() {
      const verdicts = yield* recheckBeforeHandoff(
        groupInput,
        candidatesOf(groupInput, [
          [forA, 'primary'],
          [forB, 'secondary'],
        ]),
      ).pipe(
        Effect.provideContext(
          gateFor({ 'contact-a': usable(), 'contact-b': unusable('OWNER_BINDING_INVALID') }).context,
        ),
      );

      expect(kinds(verdicts)).toEqual(['GroupStopped', 'Stopped']);
      expect(verdicts[0]).toMatchObject({
        evidence: { authorization: 'RECIPIENT_ALLOWED', reason: 'AUDIENCE_GROUP_INCOMPLETE' },
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: a member already proven handed off is preserved for reconciliation, nothing else proceeds', () =>
    Effect.gen(function* partialGroupKeepsEffect() {
      const gate = gateFor({ 'contact-a': usable(), 'contact-b': unusable('PERMISSION_ABSENT') });
      const verdicts = yield* recheckBeforeHandoff(
        groupInput,
        candidatesOf(groupInput, [
          [forA, 'primary', 'PROVEN_HANDED_OFF'],
          [forB, 'secondary'],
        ]),
      ).pipe(Effect.provideContext(gate.context));

      expect(verdictSummaries(verdicts)[0]).toEqual({ kind: 'AlreadyHandedOff', reconciliationRequired: true });
      expect(kinds(verdicts)).toEqual(['AlreadyHandedOff', 'Stopped']);
      // The effect that already happened is not asked about, re-evaluated or rewritten.
      expect(gate.queries.map(({ contact }) => contact.contactRef.resourceId)).toEqual(['contact-b']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a handed-off member of a complete group needs no reconciliation, and the rest proceed', () =>
    Effect.gen(function* completeGroupAfterHandoff() {
      const verdicts = yield* recheckBeforeHandoff(
        groupInput,
        candidatesOf(groupInput, [
          [forA, 'primary', 'PROVEN_HANDED_OFF'],
          [forB, 'secondary'],
        ]),
      ).pipe(Effect.provideContext(gateFor({ 'contact-b': usable('b@example.test') }).context));

      expect(verdictSummaries(verdicts)).toEqual([
        { kind: 'AlreadyHandedOff', reconciliationRequired: false },
        { contact: 'contact-b', kind: 'Proceed' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('PO 2A: the default individual audience hands off the allowed member and stops only the other', () =>
    Effect.gen(function* individualPartial() {
      const input = evaluationInput(individualType, [forA, forB]);
      const verdicts = yield* recheckBeforeHandoff(
        input,
        candidatesOf(input, [
          [forA, 'primary'],
          [forB, 'secondary'],
        ]),
      ).pipe(
        Effect.provideContext(gateFor({ 'contact-a': usable(), 'contact-b': unusable('PERMISSION_ABSENT') }).context),
      );

      expect(kinds(verdicts)).toEqual(['Proceed', 'Stopped']);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: only the members of an incomplete group are held back by it (BR-07)', () => {
  const mixedInput = evaluationInput(mixedType, [forA, forB, forC]);
  const mixedMembers = [
    [forA, 'primary'],
    [forB, 'secondary'],
    [forC, 'third'],
  ] as const;

  it.effect('decision: an incomplete group stops its members and leaves the individual third slot eligible', () =>
    Effect.gen(function* mixedDecision() {
      const decision = yield* decisionFor(mixedInput, {
        'contact-a': usable(),
        'contact-b': unusable('PERMISSION_ABSENT'),
        'contact-c': usable('c@example.test'),
      });

      expect(outcomeSummary(decision)).toMatchObject({
        candidates: [
          { kind: 'Suppressed', reason: 'AUDIENCE_GROUP_INCOMPLETE', resourceId: 'recipient-a' },
          { kind: 'Suppressed', reason: 'RECIPIENT_NOT_ELIGIBLE', resourceId: 'recipient-b' },
          { kind: 'Eligible', resourceId: 'recipient-c' },
        ],
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('recheck: the non-member third slot still proceeds while the group members are stopped', () =>
    Effect.gen(function* mixedRecheck() {
      const verdicts = yield* recheckBeforeHandoff(mixedInput, candidatesOf(mixedInput, mixedMembers)).pipe(
        Effect.provideContext(
          gateFor({
            'contact-a': usable(),
            'contact-b': unusable('PERMISSION_ABSENT'),
            'contact-c': usable('c@example.test'),
          }).context,
        ),
      );

      expect(kinds(verdicts)).toEqual(['GroupStopped', 'Stopped', 'Proceed']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('recheck: a non-member that is stopped on its own never holds the complete group back', () =>
    Effect.gen(function* nonMemberStopped() {
      const verdicts = yield* recheckBeforeHandoff(mixedInput, candidatesOf(mixedInput, mixedMembers)).pipe(
        Effect.provideContext(
          gateFor({
            'contact-a': usable(),
            'contact-b': usable('b@example.test'),
            'contact-c': unusable('PERMISSION_ABSENT'),
          }).context,
        ),
      );

      expect(kinds(verdicts)).toEqual(['Proceed', 'Proceed', 'Stopped']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('recheck: only a handed-off group member needs reconciliation, a handed-off non-member does not', () =>
    Effect.gen(function* reconciliationScope() {
      const verdicts = yield* recheckBeforeHandoff(
        mixedInput,
        candidatesOf(mixedInput, [
          [forA, 'primary', 'PROVEN_HANDED_OFF'],
          [forB, 'secondary'],
          [forC, 'third', 'PROVEN_HANDED_OFF'],
        ]),
      ).pipe(Effect.provideContext(gateFor({ 'contact-b': unusable('PERMISSION_ABSENT') }).context));

      expect(verdictSummaries(verdicts)).toMatchObject([
        { kind: 'AlreadyHandedOff', reconciliationRequired: true },
        { kind: 'Stopped' },
        { kind: 'AlreadyHandedOff', reconciliationRequired: false },
      ]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: a handoff candidate is judged against the original binding, never its own claim (BR-03, BR-10)', () => {
  const single = fixtureType();
  const input = evaluationInput(single, [forA]);

  const swappedContactVariants = [
    ['another contact', binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-swapped')],
    [
      'another contact revision',
      binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-a', {
        evidence: { contactRevision: 2, kind: 'VERSIONED_SNAPSHOT' },
      }),
    ],
    [
      'other evidence',
      binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-a', { evidence: { kind: 'AUTHORITATIVE_REFERENCE' } }),
    ],
  ] as const;

  it.effect.each(swappedContactVariants)(
    'the same recipient with %s is stopped, even when the candidate pins its own swapped contact',
    ([, swapped]) =>
      Effect.gen(function* sameRecipientOtherContact() {
        const gate = gateFor({
          'contact-a': usable(ORIGINAL_ADDRESS),
          'contact-swapped': usable(NEW_ADDRESS),
        });
        const verdicts = yield* recheckBeforeHandoff(input, [
          {
            binding: swapped,
            handoff: 'STOPPABLE',
            identity: intentIdentity(input, forA, 'primary'),
            pin: handoffPinOf(input.type, swapped),
          },
        ]).pipe(Effect.provideContext(gate.context));

        expect(verdictSummaries(verdicts)).toEqual([
          {
            assessment: {
              outcome: 'recipient-not-allowed',
              reason: 'ORIGINAL_CONTACT_CHANGED',
              recipient: 'recipient-a',
            },
            kind: 'Stopped',
          },
        ]);
        expect(gate.queries).toEqual([]);
        expect(JSON.stringify(verdicts)).not.toMatch(/contact-swapped|nova@/u);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'a candidate whose pinned contact differs from the original is stopped although its binding looks right',
    () =>
      Effect.gen(function* stalePin() {
        const swapped = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-swapped');
        const gate = gateFor({ 'contact-a': usable() });
        const verdicts = yield* recheckBeforeHandoff(input, [
          { ...handoffCandidate(input, forA, 'primary'), pin: handoffPinOf(input.type, swapped) },
        ]).pipe(Effect.provideContext(gate.context));

        expect(kinds(verdicts)).toEqual(['Stopped']);
        expect(gate.queries).toEqual([]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('an original ambiguity is never dropped by a retry that carries one of the contacts', () =>
    Effect.gen(function* ambiguityKept() {
      const ambiguous = evaluationInput(single, [forA, binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-other')]);
      const gate = gateFor({ 'contact-a': usable() });
      const verdicts = yield* recheckBeforeHandoff(ambiguous, candidatesOf(ambiguous, [[forA, 'primary']])).pipe(
        Effect.provideContext(gate.context),
      );

      expect(verdictSummaries(verdicts)).toMatchObject([
        { assessment: { outcome: 'recipient-unresolved', reason: 'ORIGINAL_CONTACT_AMBIGUOUS' }, kind: 'Stopped' },
      ]);
      expect(gate.queries).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a candidate for a recipient the source never bound is stopped as a changed identity', () =>
    Effect.gen(function* unknownRecipient() {
      const stranger = binding(FIXTURE_ORIGINAL_ROLE, 'recipient-z', 'contact-z');
      const verdicts = yield* recheckBeforeHandoff(input, candidatesOf(input, [[stranger, 'primary']])).pipe(
        Effect.provideContext(gateFor({ 'contact-z': usable() }).context),
      );

      expect(verdictSummaries(verdicts)).toMatchObject([
        { assessment: { reason: 'RECIPIENT_IDENTITY_CHANGED' }, kind: 'Stopped' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('an intent listed twice is stopped in every stoppable copy and the owner is never asked', () =>
    Effect.gen(function* duplicateCandidate() {
      const gate = gateFor({ 'contact-a': usable() });
      const verdicts = yield* recheckBeforeHandoff(
        input,
        candidatesOf(input, [
          [forA, 'primary'],
          [forA, 'primary'],
        ]),
      ).pipe(Effect.provideContext(gate.context));

      expect(verdictSummaries(verdicts)).toMatchObject([
        { assessment: { reason: 'DUPLICATE_CANDIDATE' }, kind: 'Stopped' },
        { assessment: { reason: 'DUPLICATE_CANDIDATE' }, kind: 'Stopped' },
      ]);
      expect(gate.queries).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('#1395 Rule: a change of the audience rule between decision and handoff cannot drop it (BR-07, BR-09)', () => {
  const revisedIndividual = requiredTwoSlotTypeWith({ revision: 2 });
  const decidedInput = evaluationInput(groupType, [forA, forB]);
  const currentInput = evaluationInput(revisedIndividual, [forA, forB]);

  it.effect(
    'an intent decided under an indivisible audience is stopped, with no member handed off and no owner asked, when revision 2 dissolved the group',
    () =>
      Effect.gen(function* revisionMoved() {
        const gate = gateFor({ 'contact-a': usable(), 'contact-b': unusable('PERMISSION_ABSENT') });
        const verdicts = yield* recheckBeforeHandoff(
          currentInput,
          candidatesOf(decidedInput, [
            [forA, 'primary'],
            [forB, 'secondary'],
          ]),
        ).pipe(Effect.provideContext(gate.context));

        // not a recipient fact: its own verdict, so it is never reported as an invalid recipient
        expect(verdictSummaries(verdicts)).toEqual([{ kind: 'RuleChanged' }, { kind: 'RuleChanged' }]);
        expect(gate.queries).toEqual([]);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('the same revision keeps proceeding', () =>
    Effect.gen(function* sameRevision() {
      const verdicts = yield* recheckBeforeHandoff(
        decidedInput,
        candidatesOf(decidedInput, [
          [forA, 'primary'],
          [forB, 'secondary'],
        ]),
      ).pipe(Effect.provideContext(gateFor({ 'contact-a': usable(), 'contact-b': usable('b@example.test') }).context));

      expect(kinds(verdicts)).toEqual(['Proceed', 'Proceed']);
    }).pipe(withStandInDatabaseClock),
  );
});
