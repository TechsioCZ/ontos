import { Layer, DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { around, PERMIT, permitsOf, refusedBy, statesOf } from '../support/call-boundary-world.spec.ts';
import { decideOne, historyOf, ingest, intentIdAt, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, handoffDouble } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { attemptsOf, stepWith } from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import type { ObservationDetails } from '../support/step22-observation-double.ts';
import { binding } from '../unit/support/recipient-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1396 BR-10 D.5, BDD "Provider eviduje blokovaný kontakt"] A provider block of the ORIGINAL endpoint stops the message with its
 * own reason, read from the stored provider observations of an earlier message to the same endpoint. It is a provider fact and
 * never a Privacy one, an unrelated endpoint is unaffected, and a later proven delivery to the endpoint lifts it. The observations
 * come from the labelled step 22 double: no provider or bounce transport exists in this lane.
 */
const setup = (recipients: readonly string[]) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, { recipients })));

const OBSERVED_AT = DateTime.makeUnsafe(Date.UTC(2026, 10, 25, 12, 0));
const details = (key: string): ObservationDetails => ({ key, observedAt: OBSERVED_AT });

/** A message to `recipient` of one occurrence, handed off (accepted); its identities and the attempt it made. */
const handedOff = Effect.fn('ProviderSuppressionTest.handedOff')(function* send(
  world: World,
  recipient: string,
  occurrenceId: string,
  providerKey?: string,
) {
  const { intentId, requestId } = yield* decideOne(world, recipient, occurrenceId);
  const processing = yield* stepWith(world, handoffDouble(undefined, providerKey), intentId);
  expect(processing.kind).toBe('HANDED_OFF');
  const [attempt] = yield* attemptsOf(world, intentId);
  if (attempt === undefined) {
    return yield* Effect.die('the handed-off intent has no attempt');
  }
  return { intentId, requestId, target: targetOf(world, intentId, attempt.attemptId) };
});

const nextMessage = Effect.fn('ProviderSuppressionTest.nextMessage')(function* next(
  world: World,
  recipient: string,
  occurrenceId: string,
  providerKey?: string,
) {
  const handoff = handoffDouble(undefined, providerKey);
  const { intentId, requestId } = yield* decideOne(world, recipient, occurrenceId);
  return { handoff, intentId, processing: yield* stepWith(world, handoff, intentId), requestId };
});

/** One intent whose source evidenced the original contact so, and its handoff. */
const nextToEvidence = Effect.fn('ProviderSuppressionTest.nextToEvidence')(function* next(
  world: World,
  evidence: NonNullable<Parameters<typeof binding>[3]>['evidence'],
  occurrenceId: string,
) {
  const original = binding(
    'original-recipient',
    'customer-1',
    'contact-customer-1',
    evidence === undefined ? {} : { evidence },
  );
  const submitted = decided(
    yield* world.runner.submit(
      world.tenantId,
      communicationRequest({ bindings: [original], occurrenceId, tenantId: world.tenantId }),
    ),
  );
  const intentId = yield* intentIdAt(submitted.decision.kind === 'MESSAGE_INTENTS' ? submitted.decision.intents : []);
  const handoff = handoffDouble();
  return { handoff, intentId, processing: yield* stepWith(world, handoff, intentId) };
});

const nextToSnapshot = (world: World, snapshot: string, occurrenceId: string) =>
  nextToEvidence(
    world,
    {
      kind: 'HISTORICAL_SNAPSHOT',
      snapshotRef: { moduleId: 'fixture.party', resourceId: snapshot, resourceType: 'fixture.contact-snapshot' },
    },
    occurrenceId,
  );

const handedOffToSnapshot = Effect.fn('ProviderSuppressionTest.handedOffToSnapshot')(function* send(
  world: World,
  snapshot: string,
  occurrenceId: string,
) {
  const { intentId, processing } = yield* nextToSnapshot(world, snapshot, occurrenceId);
  expect(processing.kind).toBe('HANDED_OFF');
  const [attempt] = yield* attemptsOf(world, intentId);
  return { target: targetOf(world, intentId, attempt?.attemptId ?? '') };
});

const ACCOUNT_X = 'resend:account-x:production';
const ACCOUNT_Y = 'resend:account-y:production';

const stoppedAsProviderBounce = {
  kind: 'STOPPED',
  reasons: [{ category: 'PROVIDER_SUPPRESSED', cause: 'PROVIDER_BOUNCED', proven: true }],
} as const;

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a provider block of the original endpoint is fed into the last stoppable handoff (T3-01)',
  (suite) => {
    suite.effect(
      'an earlier permanent bounce of the same endpoint stops the next message with the provider reason; an unrelated endpoint stays clear',
      () =>
        Effect.gen(function* blockedEndpoint() {
          const world = yield* setup(['customer-1', 'customer-2']);
          const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
          yield* ingest(world, step22Double.bounced(first.target, details('bounce-1')));

          const blocked = yield* nextMessage(world, 'customer-1', 'occurrence-2');
          expect(blocked.processing).toMatchObject(stoppedAsProviderBounce);
          expect(blocked.handoff.calls).toHaveLength(0);
          // a provider suppression is never a Privacy NOT_ALLOWED, and the source learns the concrete reason
          const { feed } = yield* historyOf(world, blocked.requestId);
          expect(feed.messages[0]).toMatchObject({ reason: 'PROVIDER_SUPPRESSED', status: 'SUPPRESSED' });

          const unrelated = yield* nextMessage(world, 'customer-2', 'occurrence-3');
          expect(unrelated.processing.kind).toBe('HANDED_OFF');
        }),
    );

    suite.effect(
      'only the LATEST conclusive evidence counts: a later proven delivery to the endpoint lifts an earlier bounce, a later bounce restores it',
      () =>
        Effect.gen(function* latestEvidenceWins() {
          const world = yield* setup(['customer-1']);
          const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
          const second = yield* handedOff(world, 'customer-1', 'occurrence-2');
          const third = yield* handedOff(world, 'customer-1', 'occurrence-3');
          // delivery first, bounce after: the latest conclusive fact is the bounce
          yield* ingest(world, step22Double.delivered(second.target, details('delivered-2')));
          yield* ingest(world, step22Double.bounced(first.target, details('bounce-1')));
          expect((yield* nextMessage(world, 'customer-1', 'occurrence-4')).processing).toMatchObject(
            stoppedAsProviderBounce,
          );
          // a delivery to the same endpoint after the bounce: the endpoint works, so nothing is held for it
          yield* ingest(world, step22Double.delivered(third.target, details('delivered-3')));
          expect((yield* nextMessage(world, 'customer-1', 'occurrence-5')).processing.kind).toBe('HANDED_OFF');
        }),
    );

    suite.effect('a transient bounce is no block: only a permanent bounce is read as provider suppression', () =>
      Effect.gen(function* transientBounce() {
        const world = yield* setup(['customer-1']);
        const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
        yield* ingest(world, step22Double.bounced(first.target, details('soft-bounce-1'), 'BOUNCED_TRANSIENT'));
        expect((yield* nextMessage(world, 'customer-1', 'occurrence-2')).processing.kind).toBe('HANDED_OFF');
      }),
    );

    suite.effect(
      'a bounce of one historical snapshot does not block another snapshot of the same contact reference (#1655 AC5)',
      () =>
        Effect.gen(function* distinctSnapshots() {
          const world = yield* setup(['customer-1']);
          const first = yield* handedOffToSnapshot(world, 'snapshot-a', 'occurrence-1');
          yield* ingest(world, step22Double.bounced(first.target, details('bounce-a')));

          const same = yield* nextToSnapshot(world, 'snapshot-a', 'occurrence-2');
          expect(same.processing).toMatchObject(stoppedAsProviderBounce);
          expect(same.handoff.calls).toHaveLength(0);
          // another snapshot is another original endpoint: no revision tells them apart, the evidence does
          const other = yield* nextToSnapshot(world, 'snapshot-b', 'occurrence-3');
          expect(other.processing.kind).toBe('HANDED_OFF');
        }),
    );

    suite.effect('a drop by one provider account blocks no later message, on that account or another (#1655 AC5)', () =>
      Effect.gen(function* accountLevelDrop() {
        const world = yield* setup(['customer-1']);
        const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
        yield* ingest(world, step22Double.bounced(first.target, details('suppressed-1'), 'DROPPED_BY_PROVIDER'));
        expect((yield* nextMessage(world, 'customer-1', 'occurrence-2')).processing.kind).toBe('HANDED_OFF');
      }),
    );

    suite.effect(
      'a delivery through account Y never lifts a bounce reported through account X; a later delivery through X does (AD-4, T2-6)',
      () =>
        Effect.gen(function* accountScopedLift() {
          const world = yield* setup(['customer-1']);
          const viaX = yield* handedOff(world, 'customer-1', 'occurrence-1', ACCOUNT_X);
          const viaY = yield* handedOff(world, 'customer-1', 'occurrence-2', ACCOUNT_Y);
          const laterViaX = yield* handedOff(world, 'customer-1', 'occurrence-3', ACCOUNT_X);
          yield* ingest(world, step22Double.bounced(viaX.target, { ...details('bounce-x'), providerKey: ACCOUNT_X }));
          // #1655 GOLD F9: an account-level block of X is not lifted automatically by a delivery through Y
          yield* ingest(
            world,
            step22Double.delivered(viaY.target, { ...details('delivered-y'), providerKey: ACCOUNT_Y }),
          );
          const stillBlocked = yield* nextMessage(world, 'customer-1', 'occurrence-4', ACCOUNT_X);
          expect(stillBlocked.processing).toMatchObject(stoppedAsProviderBounce);
          expect(stillBlocked.handoff.calls).toHaveLength(0);
          // the same account proving delivery later lifts its own block
          yield* ingest(
            world,
            step22Double.delivered(laterViaX.target, { ...details('delivered-x'), providerKey: ACCOUNT_X }),
          );
          expect((yield* nextMessage(world, 'customer-1', 'occurrence-5', ACCOUNT_X)).processing.kind).toBe(
            'HANDED_OFF',
          );
        }),
    );

    suite.effect('a bounce reported through account X never blocks a send through account Y (AD-4, T2-6)', () =>
      Effect.gen(function* otherAccountSends() {
        const world = yield* setup(['customer-1']);
        const viaX = yield* handedOff(world, 'customer-1', 'occurrence-1', ACCOUNT_X);
        yield* ingest(world, step22Double.bounced(viaX.target, { ...details('bounce-x'), providerKey: ACCOUNT_X }));
        const viaY = yield* nextMessage(world, 'customer-1', 'occurrence-2', ACCOUNT_Y);
        expect(viaY.processing.kind).toBe('HANDED_OFF');
        expect(viaY.handoff.calls).toHaveLength(1);
      }),
    );

    suite.effect(
      'a bounce reported through account X blocks the next send through X before any attempt or call permit (AD-4, T2-6)',
      () =>
        Effect.gen(function* sameAccountBlocked() {
          const world = yield* setup(['customer-1']);
          const viaX = yield* handedOff(world, 'customer-1', 'occurrence-1', ACCOUNT_X);
          yield* ingest(world, step22Double.bounced(viaX.target, { ...details('bounce-x'), providerKey: ACCOUNT_X }));
          const blocked = yield* nextMessage(world, 'customer-1', 'occurrence-2', ACCOUNT_X);
          expect(blocked.processing).toMatchObject(stoppedAsProviderBounce);
          expect(blocked.handoff.calls).toHaveLength(0);
          expect(yield* statesOf(world, blocked.intentId)).toEqual([]);
          expect(yield* permitsOf(world, blocked.intentId)).toEqual([]);
          const { feed } = yield* historyOf(world, blocked.requestId);
          expect(feed.messages[0]).toMatchObject({ reason: 'PROVIDER_SUPPRESSED', status: 'SUPPRESSED' });
        }),
    );

    suite.effect(
      'a bounce through the bound account recorded between the begin and the permit: no permit, no call, stopped as provider-suppressed',
      () =>
        Effect.gen(function* bounceBeforePermit() {
          const world = yield* setup(['customer-1']);
          const viaX = yield* handedOff(world, 'customer-1', 'occurrence-1', ACCOUNT_X);
          const handoff = handoffDouble(undefined, ACCOUNT_X);
          const { intentId, requestId } = yield* decideOne(world, 'customer-1', 'occurrence-2');
          const bounceFirst = around(world, PERMIT, (transaction) =>
            ingest(world, step22Double.bounced(viaX.target, { ...details('bounce-x'), providerKey: ACCOUNT_X })).pipe(
              Effect.orDie,
              Effect.andThen(transaction),
            ),
          );
          const processing = yield* stepWith(world, handoff, intentId, world.types, undefined, bounceFirst);
          expect(processing).toMatchObject(stoppedAsProviderBounce);
          expect(handoff.calls).toHaveLength(0);
          expect(yield* permitsOf(world, intentId)).toEqual([]);
          const [attempt] = yield* attemptsOf(world, intentId);
          expect(attempt).toMatchObject({ evidence: refusedBy('BLOCKED'), state: 'NOT_ATTEMPTED' });
          const { feed } = yield* historyOf(world, requestId);
          expect(feed.messages[0]).toMatchObject({ reason: 'PROVIDER_SUPPRESSED', status: 'SUPPRESSED' });
        }),
    );

    suite.effect(
      'a bounce through account Y recorded between the begin and the permit does not stop a send through X',
      () =>
        Effect.gen(function* otherAccountBeforePermit() {
          const world = yield* setup(['customer-1']);
          const viaY = yield* handedOff(world, 'customer-1', 'occurrence-1', ACCOUNT_Y);
          const handoff = handoffDouble(undefined, ACCOUNT_X);
          const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-2');
          const bounceFirst = around(world, PERMIT, (transaction) =>
            ingest(world, step22Double.bounced(viaY.target, { ...details('bounce-y'), providerKey: ACCOUNT_Y })).pipe(
              Effect.orDie,
              Effect.andThen(transaction),
            ),
          );
          expect((yield* stepWith(world, handoff, intentId, world.types, undefined, bounceFirst)).kind).toBe(
            'HANDED_OFF',
          );
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('a bounce in one Tenant blocks nothing in another that holds the same references', () =>
      Effect.gen(function* otherTenant() {
        const world = yield* setup(['customer-1']);
        const other = yield* setup(['customer-1']);
        const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
        yield* ingest(world, step22Double.bounced(first.target, details('bounce-1')));
        expect((yield* nextMessage(other, 'customer-1', 'occurrence-2')).processing.kind).toBe('HANDED_OFF');
      }),
    );

    suite.effect(
      'a bounce of one contact revision does not block a later revision of the same contact (#1655 AC5)',
      () =>
        Effect.gen(function* laterRevision() {
          const world = yield* setup(['customer-1']);
          const first = yield* handedOff(world, 'customer-1', 'occurrence-1');
          yield* ingest(world, step22Double.bounced(first.target, details('bounce-1')));
          const later = yield* nextToEvidence(
            world,
            { contactRevision: 2, kind: 'VERSIONED_SNAPSHOT' },
            'occurrence-2',
          );
          expect(later.processing.kind).toBe('HANDED_OFF');
        }),
    );
  },
);
