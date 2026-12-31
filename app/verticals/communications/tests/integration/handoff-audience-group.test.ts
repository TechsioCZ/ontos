import { Layer, DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';
import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import {
  FIXTURE_APPROVER_ROLE,
  FIXTURE_ORIGINAL_ROLE,
  FIXTURE_SECONDARY_ROLE,
  fixtureSlot,
  fixtureType,
} from '../unit/support/catalog-fixtures.ts';
import { privacyAllowed, privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { binding, unusable } from '../unit/support/recipient-fixtures.ts';
import { handoffDouble, communicationRequest } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { attemptsOf, kindOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { ingest, targetOf } from '../support/history-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1395 BR-07 AC-05, #1396 BR-09 AC-05, #1393 POL-05] An approved indivisible audience is judged at the LAST stoppable handoff
 * over the WHOLE audience, never over the one member a worker happens to process: nothing of the group leaves unless every
 * member is ready, whatever order the Core worker delivers the members in. The shipped catalog approves no indivisible type, so
 * every type here is a labelled test registration; nothing proves a production type.
 */
const GROUP_RULE = { approvalRuleKey: 'fixture.rule.indivisible', mode: 'INDIVISIBLE' } as const;
const ACCOUNT_X = 'resend:account-x:production';
const ACCOUNT_Y = 'resend:account-y:production';
/** A provider that accepts through the named account, so the answer is the one the message was bound to. */
const acceptedThrough = (providerKey: string) => (message: { readonly attemptId: string }) =>
  Effect.succeed({ kind: 'ACCEPTED' as const, providerKey, providerRef: `fixture-ref-${message.attemptId}` });
const OBSERVED_AT = DateTime.makeUnsafe(Date.UTC(2026, 10, 25, 12, 0));
const HELD = { category: 'AUDIENCE_GROUP_INCOMPLETE', cause: 'AUDIENCE_GROUP_INCOMPLETE', proven: true } as const;

/** Three single-recipient slots (a, b, c) in one required audience that is, or is not, indivisible. */
const threeSlotType = (indivisible: boolean) =>
  fixtureType({
    audience: indivisible ? { ...GROUP_RULE, slotKeys: ['primary', 'secondary', 'third'] } : { mode: 'INDIVIDUAL' },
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

/** One single-recipient slot and one slot with EACH of its (two) matching approvers, all in one indivisible group. */
const approverGroupType = () =>
  fixtureType({
    audience: { ...GROUP_RULE, slotKeys: ['primary', 'approvers'] },
    requiredness: 'REQUIRED',
    result: {
      kind: 'MESSAGE_INTENTS',
      slots: [
        fixtureSlot('primary', FIXTURE_ORIGINAL_ROLE, 'EXACTLY_ONE'),
        fixtureSlot('approvers', FIXTURE_APPROVER_ROLE, 'EACH_MATCHING'),
      ],
    },
  });

const setup = (type: ReturnType<typeof fixtureType>, recipients: readonly string[]) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, { recipients, types: [type] })));

type World = Effect.Success<ReturnType<typeof setup>>;

/** One request whose original recipients fill the given roles (`[role, recipientId]`), decided through the public handler. */
const decideAudience = Effect.fn('AudienceGroupTest.decide')(function* decideRoles(
  world: World,
  roles: readonly (readonly [string, string])[],
  occurrenceId = 'fixture-occurrence-1',
) {
  const request = communicationRequest({
    bindings: roles.map(([role, id]) => binding(role, id)),
    occurrenceId,
    tenantId: world.tenantId,
  });
  const result = decided(yield* world.runner.submit(world.tenantId, request));
  return {
    intents: result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [],
    requestId: CommunicationRequestIdSchema.make(result.requestId),
  };
});

const intentOf = (
  intents: readonly { readonly intentId: typeof MessageIntentIdSchema.Type; readonly slotKey: string }[],
  slotKey: string,
  index = 0,
) => {
  const found = intents.filter((intent) => intent.slotKey === slotKey)[index];
  return found === undefined ? Effect.die(`no intent decided for slot ${slotKey}`) : Effect.succeed(found.intentId);
};

const THREE = [
  [FIXTURE_ORIGINAL_ROLE, 'a'],
  [FIXTURE_SECONDARY_ROLE, 'b'],
  [FIXTURE_APPROVER_ROLE, 'c'],
] as const;

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the last stoppable handoff judges an indivisible audience as a whole (T2-01)',
  (suite) => {
    suite.effect('a complete group hands every member off, in any delivery order', () =>
      Effect.gen(function* completeGroup() {
        const world = yield* setup(threeSlotType(true), ['a', 'b', 'c']);
        const handoff = handoffDouble();
        const { intents } = yield* decideAudience(world, THREE);
        expect(intents).toHaveLength(3);
        for (const slot of ['third', 'primary', 'secondary']) {
          expect((yield* stepWith(world, handoff, yield* intentOf(intents, slot))).kind).toBe('HANDED_OFF');
        }
        expect(handoff.calls).toHaveLength(3);
      }),
    );

    suite.effect(
      'two of three members are ready and the third became ineligible: NOTHING leaves, each ready member stops as an incomplete group',
      () =>
        Effect.gen(function* partialAudience() {
          const world = yield* setup(threeSlotType(true), ['a', 'b', 'c']);
          const handoff = handoffDouble();
          const { intents } = yield* decideAudience(world, THREE);
          // between the decision and the last stoppable handoff the third recipient's contact ended
          world.recipientAuthority.answers.set('contact-c', unusable('PERMISSION_ABSENT'));
          for (const slot of ['primary', 'secondary']) {
            const intentId = yield* intentOf(intents, slot);
            expect(yield* stepWith(world, handoff, intentId)).toMatchObject({ kind: 'STOPPED', reasons: [HELD] });
            expect(yield* stopsOf(world, intentId)).toHaveLength(1);
          }
          // the ineligible member stops under its OWN reason, never as the group
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'third'))).toMatchObject({
            kind: 'STOPPED',
            reasons: [{ category: 'RECIPIENT_INVALID', proven: true }],
          });
          expect(handoff.calls).toHaveLength(0);
        }),
    );

    suite.effect(
      'a member that already left stays as it happened; the member that cannot complete the group is held',
      () =>
        Effect.gen(function* alreadyHandedOff() {
          const world = yield* setup(threeSlotType(true), ['a', 'b', 'c']);
          const handoff = handoffDouble();
          const { intents } = yield* decideAudience(world, THREE);
          // the first worker ran while the group was still complete
          expect((yield* stepWith(world, handoff, yield* intentOf(intents, 'primary'))).kind).toBe('HANDED_OFF');
          world.privacy.answers.set('c', privacyNotAllowed());
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'secondary'))).toMatchObject({
            kind: 'STOPPED',
            reasons: [HELD],
          });
          // nothing sends the accepted member again and nothing rewrites what happened to it
          expect(kindOf(yield* stepWith(world, handoff, yield* intentOf(intents, 'primary')))).toBe(
            'SKIPPED:ALREADY_FINISHED',
          );
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect(
      'a sibling that was stopped for good keeps the group incomplete even when its own gates would pass again',
      () =>
        Effect.gen(function* siblingStoppedForGood() {
          const world = yield* setup(threeSlotType(true), ['a', 'b', 'c']);
          const handoff = handoffDouble();
          const { intents } = yield* decideAudience(world, THREE);
          world.privacy.answers.set('c', privacyNotAllowed());
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'third'))).toMatchObject({
            kind: 'STOPPED',
            reasons: [{ category: 'PRIVACY_NOT_ALLOWED', proven: true }],
          });
          // the proven stop is final: a later ALLOWED does not reopen the sibling, so the group can never complete
          world.privacy.answers.set('c', privacyAllowed);
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'primary'))).toMatchObject({
            kind: 'STOPPED',
            reasons: [HELD],
          });
          expect(handoff.calls).toHaveLength(0);
        }),
    );

    suite.effect(
      'EACH_MATCHING in an indivisible group: one approver that became ineligible holds the single-recipient member and the other approver',
      () =>
        Effect.gen(function* eachMatching() {
          const world = yield* setup(approverGroupType(), ['a', 'b1', 'b2']);
          const handoff = handoffDouble();
          const { intents } = yield* decideAudience(world, [
            [FIXTURE_ORIGINAL_ROLE, 'a'],
            [FIXTURE_APPROVER_ROLE, 'b1'],
            [FIXTURE_APPROVER_ROLE, 'b2'],
          ]);
          expect(intents).toHaveLength(3);
          world.recipientAuthority.answers.set('contact-b2', unusable('PERMISSION_ABSENT'));
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'primary'))).toMatchObject({
            kind: 'STOPPED',
            reasons: [HELD],
          });
          expect(yield* stepWith(world, handoff, yield* intentOf(intents, 'approvers', 0))).toMatchObject({
            kind: 'STOPPED',
            reasons: [HELD],
          });
          expect(handoff.calls).toHaveLength(0);
        }),
    );

    suite.effect(
      'the same facts in the default INDIVIDUAL audience stay partial: nothing is atomic unless it is approved',
      () =>
        Effect.gen(function* individualIsNotAtomic() {
          const world = yield* setup(threeSlotType(false), ['a', 'b', 'c']);
          const handoff = handoffDouble();
          const { intents } = yield* decideAudience(world, THREE);
          world.recipientAuthority.answers.set('contact-c', unusable('PERMISSION_ABSENT'));
          expect((yield* stepWith(world, handoff, yield* intentOf(intents, 'primary'))).kind).toBe('HANDED_OFF');
          expect((yield* stepWith(world, handoff, yield* intentOf(intents, 'secondary'))).kind).toBe('HANDED_OFF');
          expect((yield* stepWith(world, handoff, yield* intentOf(intents, 'third'))).kind).toBe('STOPPED');
          expect(handoff.calls).toHaveLength(2);
        }),
    );

    suite.effect(
      'a member of an indivisible group whose sibling endpoint was bounced through the bound account holds the group; another account is clear (AD-4, T2-6)',
      () =>
        Effect.gen(function* siblingBlockedThroughBoundAccount() {
          const world = yield* setup(threeSlotType(true), ['a', 'b', 'c']);
          // the whole audience was delivered through account X once, and then the endpoint of member b bounced for good
          const earlier = yield* decideAudience(world, THREE, 'occurrence-1');
          const earlierIntent = yield* intentOf(earlier.intents, 'secondary');
          for (const slot of ['primary', 'secondary', 'third']) {
            const sent = yield* stepWith(
              world,
              handoffDouble(acceptedThrough(ACCOUNT_X), ACCOUNT_X),
              yield* intentOf(earlier.intents, slot),
            );
            expect(sent).toMatchObject({ kind: 'HANDED_OFF' });
          }
          const [attempt] = yield* attemptsOf(world, earlierIntent);
          yield* ingest(
            world,
            step22Double.bounced(targetOf(world, earlierIntent, attempt?.attemptId ?? ''), {
              key: 'bounce-b',
              observedAt: OBSERVED_AT,
              providerKey: ACCOUNT_X,
            }),
          );

          const { intents } = yield* decideAudience(world, THREE, 'occurrence-2');
          // bound to Y: the bounce of b through X is none of this account's, so the group is complete
          const throughY = handoffDouble(acceptedThrough(ACCOUNT_Y), ACCOUNT_Y);
          expect((yield* stepWith(world, throughY, yield* intentOf(intents, 'third'))).kind).toBe('HANDED_OFF');
          // bound to X: member a is itself clear, yet its sibling b is blocked through X, so a does not leave
          const throughX = handoffDouble(acceptedThrough(ACCOUNT_X), ACCOUNT_X);
          const held = yield* intentOf(intents, 'primary');
          expect(yield* stepWith(world, throughX, held)).toMatchObject({ kind: 'STOPPED', reasons: [HELD] });
          expect(throughX.calls).toHaveLength(0);
          expect(yield* stopsOf(world, held)).toHaveLength(1);
        }),
    );
  },
);
