import { openNativeClient, nativePlatform } from '../support/persistence.fixture.ts';
import type { MessageTransport } from '@app/communications-contracts/prepared-submission';

import { sql } from 'drizzle-orm';
import { DateTime, Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { MessageHandoff, unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import { recoveryPolicyOf } from '../../src/domain/catalog/message-type.ts';
import { makeCoreDeliveryWorld, MAX_DELIVERIES } from '../support/core-delivery-world.spec.ts';
import { accessReads, visibilityDouble } from '../support/access-reads.ts';
import { communicationRequest, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import type { ProviderEvidenceCase } from '../support/intake-fixtures.ts';
import { decided, intakeWorld, requestFor } from '../support/intake-world.ts';
import { historyOf, intentIdAt } from '../support/history-world.ts';
import { fixtureRecovery, fixtureType } from '../unit/support/catalog-fixtures.ts';
import { attemptsOf, recoverableType, resendableType, resendLinksOf, retryLinksOf } from '../support/recovery-world.ts';
import { compositionSnapshot } from '../support/production-composition.fixture.ts';
import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';
import { UNRESOLVED_PERMITTED_NEXT_STEP } from '../../shared/message-history-read.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1616] Neither Core redelivering a message nor an operator redriving a dead delivery turns an unknown outcome into a
 * second submission. This is the REAL pre-handoff worker under Core's own outbox runtime (claim, retry,
 * dead letter, redrive; `core-delivery-world.spec.ts`), with the type's recovery rule APPROVED, so only the unknown effect holds
 * the message back.
 *
 * LABELLED doubles: the Messaging Adapter (`handoffDouble`, which counts every call that reaches it), the other owners,
 * and an injected fault that loses the worker's Tenant scope. Nothing here is provider evidence.
 */

const makeHarness = Effect.fn('UnknownOutcomeRedelivery.harness')(function* harness() {
  const core = yield* makeCoreDeliveryWorld(yield* DateTime.now);

  /** One Tenant with one decided intent whose real self-outbox message Core has matched to the real worker. */
  const tenant = Effect.fn('UnknownOutcomeRedelivery.tenant')(function* tenant(
    answer: () => Effect.Effect<ProviderEvidenceCase>,
    transport: (handoff: ReturnType<typeof handoffDouble>) => Layer.Layer<MessageHandoff> = ({ layer }) => layer,
    type = recoverableType(MAX_DELIVERIES),
  ) {
    const tenantId = yield* core.newTenant();
    const world = yield* intakeWorld(core.database, { tenantId, types: [type] });
    const submitted = yield* world.runner.submit(tenantId, requestFor(tenantId));
    const outboxMessageId = yield* core.publish(tenantId, submitted);
    const handoff = handoffDouble(answer);
    const bound = transport(handoff);
    const result = decided(submitted);
    const requestId = CommunicationRequestIdSchema.make(result.requestId);
    const intentId = yield* intentIdAt(result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : []);

    const deliver = (fault?: Parameters<typeof core.cycle>[1]) =>
      core.cycle(Layer.merge(world.portsFor(world.types), bound), fault);
    const delivery = core.delivery(outboxMessageId);
    const redrive = core.redrive(tenantId, outboxMessageId);
    const attempts = attemptsOf(world, intentId).pipe(
      Effect.map((rows) => rows.map(({ attemptNumber, evidence, state }) => ({ attemptNumber, evidence, state }))),
    );
    return {
      attempts,
      deliver,
      delivery,
      handoff,
      history: historyOf(world, requestId).pipe(Effect.map(({ feed }) => feed.messages)),
      intentId,
      redrive,
      releases: world.release.requests,
      retryLinks: retryLinksOf(world, intentId),
      tenantId,
      world,
    };
  });

  /** Fails the delivery until Core gives it up, then redrives it. */
  const deadThenRedriven = Effect.fn('UnknownOutcomeRedelivery.deadThenRedriven')(function* deadThenRedriven(
    one: Effect.Success<ReturnType<typeof tenant>>,
  ) {
    for (let delivery = 2; delivery <= MAX_DELIVERIES; delivery += 1) {
      yield* one.deliver('STORE_UNREACHABLE');
    }
    expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
    expect(yield* one.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
  });

  return { core, deadThenRedriven, tenant };
});

const accepted = () =>
  Effect.succeed({ kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-repaired' } as const);

const providerUnavailable = () => Effect.succeed({ kind: 'UNAVAILABLE', reason: 'provider_unavailable' } as const);

const unknownAnswers: readonly {
  readonly answer: () => Effect.Effect<ProviderEvidenceCase>;
  readonly name: string;
  readonly stored: { readonly kind: string; readonly reason: string };
}[] = [
  ...(
    [
      { kind: 'UNAVAILABLE', reason: 'provider_unavailable' },
      { kind: 'INDETERMINATE', reason: 'transport' },
      { kind: 'INDETERMINATE', reason: 'response_invalid' },
      { kind: 'INDETERMINATE', reason: 'timeout' },
    ] as const
  ).map((outcome) => ({ answer: () => Effect.succeed(outcome), name: outcome.reason, stored: outcome })),
  {
    answer: () => Effect.die('the adapter broke after it may have submitted'),
    name: 'adapter defect',
    stored: { kind: 'INDETERMINATE', reason: 'transport' },
  },
];

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'Core redelivery and operator redrive after an unknown submission outcome (#1616)',
  (suite) => {
    suite.effect(
      'never reach the adapter a second time, whether or not the answer was stored',
      () =>
        Effect.gen(function* neverResent() {
          const harness = yield* makeHarness();
          for (const { answer, name, stored } of unknownAnswers) {
            // the answer is stored, Core never learns it and delivers the message again
            const redelivered = yield* harness.tenant(answer);
            expect(yield* redelivered.deliver('ANSWER_STORED_ACK_LOST')).toMatchObject({ claimed: 1, retried: 1 });
            expect(yield* redelivered.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
            expect([name, redelivered.handoff.calls.length]).toEqual([name, 1]);
            expect(yield* redelivered.delivery).toEqual([{ attemptsCount: 2, status: 'done' }]);
            expect(yield* redelivered.attempts).toMatchObject([
              { attemptNumber: 1, evidence: stored, state: stored.kind },
            ]);
            expect(yield* redelivered.retryLinks).toEqual([]);
            // D21 keeps the doubt: never a failure, which would claim a proven non-acceptance
            expect(yield* redelivered.history).toMatchObject([{ attention: 'UNKNOWN', status: 'INDETERMINATE' }]);
            // a settled delivery is not even redrivable
            expect(yield* Effect.flip(redelivered.redrive)).toMatchObject({ code: 'outbox_delivery_not_dead' });

            const redriven = yield* harness.tenant(answer);
            yield* redriven.deliver('ANSWER_STORED_ACK_LOST');
            yield* harness.deadThenRedriven(redriven);
            expect(yield* redriven.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
            expect([name, redriven.handoff.calls.length]).toEqual([name, 1]);
            expect(yield* redriven.attempts).toMatchObject([{ attemptNumber: 1, state: stored.kind }]);
            expect(yield* redriven.retryLinks).toEqual([]);
          }

          // the worker lost the answer altogether: the attempt stays PREPARED, which is just as unknown and never done (#1656):
          // the delivery ends dead and visible, and a redrive finds it just so
          const unrecorded = yield* harness.tenant(providerUnavailable);
          expect(yield* unrecorded.deliver('ANSWER_NOT_STORED')).toMatchObject({ claimed: 1, retried: 1 });
          for (let delivery = 2; delivery <= MAX_DELIVERIES; delivery += 1) {
            expect(yield* unrecorded.deliver()).toMatchObject({ claimed: 1, succeeded: 0 });
          }
          expect(yield* unrecorded.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
          expect(yield* unrecorded.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
          expect(yield* unrecorded.deliver()).toMatchObject({ claimed: 1, succeeded: 0 });
          expect(unrecorded.handoff.calls).toHaveLength(1);
          expect(yield* unrecorded.attempts).toMatchObject([{ attemptNumber: 1, state: 'PREPARED' }]);
          expect(yield* unrecorded.retryLinks).toEqual([]);
          expect(yield* unrecorded.history).toMatchObject([{ status: 'PROVIDER_SUBMITTED' }]);
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'control: the same harness does see the next attempt when D21 allows one',
      () =>
        Effect.gen(function* control() {
          const harness = yield* makeHarness();
          // nothing submitted continues with or without a recovery rule
          let unconfiguredAnswers = 2;
          const provenNoRequest = yield* harness.tenant(() => {
            unconfiguredAnswers -= 1;
            return unconfiguredAnswers < 0
              ? accepted()
              : Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const);
          });
          yield* provenNoRequest.deliver('ANSWER_STORED_ACK_LOST');
          // a broken configuration fails the delivery after it is recorded, so Core keeps it (#1634)
          expect(yield* provenNoRequest.deliver()).toMatchObject({ claimed: 1, retried: 1 });
          // repaired: the delivery finishes, so it claims no later cycle of this harness
          expect(yield* provenNoRequest.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(provenNoRequest.handoff.calls).toHaveLength(3);
          expect(yield* provenNoRequest.attempts).toMatchObject([
            { attemptNumber: 1, state: 'UNAVAILABLE' },
            { attemptNumber: 2, state: 'UNAVAILABLE' },
            { attemptNumber: 3, state: 'ACCEPTED' },
          ]);
          expect(yield* provenNoRequest.retryLinks).toMatchObject([
            { basisKind: 'PRIOR_NOT_ATTEMPTED' },
            { basisKind: 'PRIOR_NOT_ATTEMPTED' },
          ]);

          // last, because its delivery stays pending: a temporary refusal continues only under the type's approved recovery
          // rule, so the rule of the cases above is really in force
          const refused = yield* harness.tenant(() =>
            Effect.succeed({ kind: 'REJECTED', reason: 'rate_limited' } as const),
          );
          yield* refused.deliver('ANSWER_STORED_ACK_LOST');
          yield* refused.deliver();
          expect(refused.handoff.calls).toHaveLength(2);
          expect(yield* refused.retryLinks).toMatchObject([{ basisKind: 'PRIOR_REJECTED' }]);
        }),
      { timeout: 120_000 },
    );
  },
);

/**
 * [#1679, #1660 AC1] "Reconciliation exhausted without qualified evidence". Communications acquires no evidence and Resend
 * offers no lookup that proves non-acceptance, so what exhaustion looks like is: nothing qualified ever arrives, the
 * provider's 24 hour idempotency window is long past and the delivery was given up. The effect stays unresolved, is shown
 * as such with the one permitted next step, and nothing sends the message again.
 */
it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'an unknown outcome for which no evidence ever comes (#1679)',
  (suite) => {
    suite.effect(
      'past the 24 hour window, dead and redriven: no further call, unresolved in the history Read, Explicit Resend refused',
      () =>
        Effect.gen(function* exhausted() {
          const harness = yield* makeHarness();
          // the type approves BOTH an automatic recovery and a source's Explicit Resend: only the unknown effect holds it
          const one = yield* harness.tenant(
            providerUnavailable,
            undefined,
            resendableType({ recovery: fixtureRecovery(MAX_DELIVERIES) }),
          );
          yield* one.deliver('ANSWER_NOT_STORED');
          // TEST-ONLY owner-role rewrite of the isolated clone: the one attempt is now 25 hours old
          yield* harness.core.admin.executor.execute(
            sql`update communications.delivery_attempts set prepared_at = prepared_at - interval '25 hours'
              where tenant_id = ${one.tenantId}::uuid`,
            'objects',
          );
          const [aged] = yield* attemptsOf(one.world, one.intentId);
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - (aged?.preparedAt.getTime() ?? 0);
          expect(ageMs).toBeGreaterThan(24 * 60 * 60 * 1000);
          for (let delivery = 2; delivery <= MAX_DELIVERIES; delivery += 1) {
            expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 0 });
          }
          expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
          expect(yield* one.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 0 });
          expect(one.handoff.calls).toHaveLength(1);
          expect(yield* one.attempts).toMatchObject([{ attemptNumber: 1, state: 'PREPARED' }]);
          expect(yield* one.retryLinks).toEqual([]);

          const client = yield* openNativeClient(harness.core.connections.runtime);
          const reads = yield* accessReads(client, {
            access: {
              'communications.core.message-history-provider-correlation.read': 'allowed',
              'communications.core.message-history-recipient-mask.read': 'allowed',
              'communications.core.message-history.read': 'allowed',
            },
            composition: yield* compositionSnapshot(),
            tenantId: one.tenantId,
          });
          const visibility = visibilityDouble(() => 'VISIBLE');
          const { message } = yield* reads
            .detail({ intentId: one.intentId })
            .pipe(Effect.provideContext(visibility.context));
          expect(message.headline).toMatchObject({
            permittedNextStep: UNRESOLVED_PERMITTED_NEXT_STEP,
            reasonCodes: ['EFFECT_UNKNOWN_RECONCILIATION_REQUIRED'],
            responsibleCapability: 'MESSAGING_ADAPTER',
          });
          expect(message.providerCorrelation).toMatchObject([
            { attemptNumber: 1, unresolvedReason: 'EFFECT_UNKNOWN_RECONCILIATION_REQUIRED' },
          ]);

          const resend = yield* one.world.runner.submit(
            one.tenantId,
            communicationRequest({
              bindings: [originalRecipient('customer-1')],
              occurrenceId: 'fixture-occurrence-resend',
              resendOf: { originalIntentId: one.intentId, reason: 'RECIPIENT_NOT_RECEIVED' },
              tenantId: one.tenantId,
            }),
            '00000000-0000-4000-8000-0000000000ac',
          );
          expect(decided(resend).decision).toMatchObject({
            kind: 'NO_MESSAGE',
            reason: 'RESEND_ORIGINAL_EFFECT_UNKNOWN',
          });
          expect(yield* resendLinksOf(one.world)).toEqual([]);
          expect(one.handoff.calls).toHaveLength(1);
        }),
      { timeout: 120_000 },
    );
  },
);

/**
 * A transport whose provider configuration is broken until a test repairs it, found when the message is bound: no request is
 * possible. LABELLED double around the counting one.
 */
const brokenConfiguration = () => {
  const state = { broken: true };
  const over = (handoff: ReturnType<typeof handoffDouble>) =>
    Layer.effect(
      MessageHandoff,
      MessageHandoff.pipe(
        Effect.map((transport): MessageTransport => ({
          bind: (message) =>
            state.broken
              ? Effect.succeed({
                  kind: 'NOT_SUBMITTED',
                  result: {
                    attemptId: message.attemptId,
                    intentId: message.intentId,
                    outcome: { kind: 'UNAVAILABLE', reason: 'configuration' },
                    tenantId: message.tenantId,
                  },
                })
              : transport.bind(message),
        })),
      ),
    ).pipe(Layer.provide(handoff.layer));
  return { over, state };
};

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a broken provider configuration keeps the message redrivable (#1634)',
  (suite) => {
    suite.effect(
      'is redelivered, goes dead with nothing sent, and a redrive after the repair makes exactly one call',
      () =>
        Effect.gen(function* repaired() {
          const harness = yield* makeHarness();
          const configuration = brokenConfiguration();
          const one = yield* harness.tenant(accepted, configuration.over);
          for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
            yield* one.deliver();
          }
          expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
          // every delivery was a fresh attempt with its own release, and none of them reached the provider
          expect((yield* one.attempts).map(({ attemptNumber, state }) => [attemptNumber, state])).toEqual(
            Array.from({ length: MAX_DELIVERIES }, (_, index) => [index + 1, 'UNAVAILABLE']),
          );
          expect(new Set(one.releases.map(({ binding }) => binding.attemptId)).size).toBe(MAX_DELIVERIES);
          expect(one.handoff.calls).toEqual([]);
          expect(yield* one.history).toMatchObject([{ attention: 'IN_PROGRESS', status: 'PREPARED' }]);

          configuration.state.broken = false;
          expect(yield* one.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(one.handoff.calls).toHaveLength(1);
          expect(yield* one.delivery).toMatchObject([{ status: 'done' }]);
          expect((yield* one.attempts).at(-1)).toMatchObject({ attemptNumber: MAX_DELIVERIES + 1, state: 'ACCEPTED' });
          expect((yield* one.retryLinks).map(({ basisKind }) => basisKind)).toEqual(
            Array.from({ length: MAX_DELIVERIES }, () => 'PRIOR_NOT_ATTEMPTED'),
          );
          expect(yield* one.history).toMatchObject([{ status: 'PROVIDER_ACCEPTED' }]);
        }),
      { timeout: 120_000 },
    );

    /**
     * PINNED, AWAITING PRODUCT-OWNER CONFIRMATION (`docs/architecture/MESSAGING_ADAPTER.md`): every Core delivery after a
     * proven non-submission begins a new attempt, also for a type that approved no recovery at all (as the Auth types).
     */
    suite.effect(
      'a type without any recovery rule gets a new attempt on every delivery and redrive while nothing was submitted',
      () =>
        Effect.gen(function* ruleless() {
          const harness = yield* makeHarness();
          let broken = true;
          const type = fixtureType();
          expect(recoveryPolicyOf(type)).toEqual({ kind: 'NONE' });
          const one = yield* harness.tenant(
            () => (broken ? Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const) : accepted()),
            undefined,
            type,
          );
          for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
            yield* one.deliver();
          }
          expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
          expect((yield* one.attempts).map(({ state }) => state)).toEqual(
            Array.from({ length: MAX_DELIVERIES }, () => 'UNAVAILABLE'),
          );
          // each attempt asked its own protected release
          expect(new Set(one.releases.map(({ binding }) => binding.attemptId)).size).toBe(MAX_DELIVERIES);

          broken = false;
          yield* one.redrive;
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect((yield* one.attempts).at(-1)).toMatchObject({ attemptNumber: MAX_DELIVERIES + 1, state: 'ACCEPTED' });
          expect((yield* one.retryLinks).map(({ basisKind }) => basisKind)).toEqual(
            Array.from({ length: MAX_DELIVERIES }, () => 'PRIOR_NOT_ATTEMPTED'),
          );
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'keeps the delivery when the submission itself finds the configuration broken; no adapter at all stays final',
      () =>
        Effect.gen(function* atSubmission() {
          const harness = yield* makeHarness();
          let broken = true;
          const one = yield* harness.tenant(() =>
            broken ? Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const) : accepted(),
          );
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, retried: 1 });
          expect(yield* one.delivery).toEqual([{ attemptsCount: 1, status: 'pending' }]);
          broken = false;
          expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect((yield* one.attempts).map(({ state }) => state)).toEqual(['UNAVAILABLE', 'ACCEPTED']);

          // the control: a deployment with no adapter configured at all is not waiting for a repair
          const unconfigured = yield* harness.tenant(accepted, () => unavailableMessageHandoffLayer);
          expect(yield* unconfigured.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect(yield* unconfigured.delivery).toEqual([{ attemptsCount: 1, status: 'done' }]);
          expect((yield* unconfigured.attempts).map(({ state }) => state)).toEqual(['NOT_ATTEMPTED']);
        }),
      { timeout: 120_000 },
    );
  },
);
