import { findPostgresFailure } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { deliveryAttemptBindings, deliveryAttemptCalls, deliveryAttempts } from '../../src/database/schema.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import {
  CallNotAuthorizedRetryDue,
  HandoffStoreUnavailable,
  PreparedWithoutCallPermit,
  processIntentHandoff,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { reconcileAndEvaluate, reconcileProviderEvidence } from '../../src/recovery/reconcile-provider-evidence.ts';
import { ingestProviderObservation } from '../../src/history/provider-observations.ts';
import { StoredIntentFactsSchema } from '../../src/history/stored-intent-facts.ts';
import {
  workerAuthorizeCallRoutine,
  workerBeginAttemptRoutine,
  workerBindAttemptRoutine,
  workerCloseUnansweredAttemptRoutine,
  workerFinishAttemptRoutine,
  workerReadIntentRoutine,
} from '../../src/persistence/communications-routines.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import { setLanguageMode } from '../../src/services/language-policy-domain.service.ts';
import {
  deactivateRevision,
  invalidateRevisionAsUnsafe,
  resolveTemplatePin,
} from '../../src/services/template-revision-domain.service.ts';
import { decideOne, historyOf, ingest, scopedIn, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { faithfulReleaseOf, handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld, templateBase } from '../support/intake-world.ts';
import { actorWith, makeRuntimeDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';
import {
  answers,
  attemptsOf,
  intentRowOf,
  kindOf,
  observationsOf,
  recoverableType,
  stopsOf,
} from '../support/recovery-world.ts';
import { decideSlotIntent, SECRET, slotType, slotWorld } from '../support/slot-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { fixtureTemplateTypes } from '../support/template-fixtures.ts';

/**
 * [#1656] The durable, exclusive call boundary on native PostgreSQL, through the real scoped routines and the real step, with
 * faults injected between its transactions: two workers, a stalled owner, a lost acknowledgement of the begin and of the call
 * permit, an interrupt after the call, a late acceptance, evidence racing a retry, and the pinned template changing between
 * the begin and the permit. Every case counts the calls that REACHED the Messaging Adapter. The adapter, the owners and the
 * provider evidence are LABELLED doubles; nothing here is live provider evidence.
 */

type Intent = typeof MessageIntentIdSchema.Type;
type Handoff = ReturnType<typeof handoffDouble>;
type Processing = Effect.Success<ReturnType<typeof processIntentHandoff>>;

/** A call window short enough to let pass in a test, and long enough for the transactions inside it. */
const SHORT_LEASE_MS = 2000;
const PAST_SHORT_LEASE = '2200 millis';
/** The scoped transactions of a step that calls. */
const BEGIN = 2;
const PERMIT = 3;
const ANSWER = 4;

/** A world of the recoverable fixture type. */
const setup = () =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, { types: [recoverableType()] })));

const stepOf = (
  world: World,
  handoff: Handoff,
  intentId: Intent,
  options?: { readonly callLeaseMs?: number; readonly scoped?: ScopedRunner },
) =>
  processIntentHandoff(
    { callLeaseMs: options?.callLeaseMs, intentId, tenantId: world.tenantId },
    options?.scoped ?? scopedIn(world),
  ).pipe(Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer)));

/** What Core is told after a step: the tag of the failure that keeps the delivery, or `done`. */
const deliveryAfter = (processing: Processing) =>
  requireRedeliveryWhenRetryDue(processing).pipe(
    Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'done' as const }),
  );

/** A runner that does something around its `at`-th transaction. */
const around = (
  world: World,
  at: number,
  run: <Value, Requirements>(
    transaction: Effect.Effect<Value, HandoffStoreUnavailable, Requirements>,
  ) => Effect.Effect<Value, HandoffStoreUnavailable, Requirements>,
): ScopedRunner => {
  let count = 0;
  const real = scopedIn(world);
  return (program) =>
    Effect.suspend(() => {
      count += 1;
      return count === at ? run(real(program)) : real(program);
    });
};

/** The transaction never happens: the worker died before it. */
const diesBefore = (world: World, at: number) =>
  around(world, at, () => Effect.fail(new HandoffStoreUnavailable({ reason: 'injected crash' })));

/** The transaction commits and its acknowledgement is lost. */
const ackLost = (world: World, at: number) =>
  around(world, at, (transaction) =>
    transaction.pipe(Effect.andThen(Effect.fail(new HandoffStoreUnavailable({ reason: 'injected lost ack' })))),
  );

/** A gate a test opens: the stalled program says it arrived and waits to be released. */
const makeStall = Effect.fnUntraced(function* stall() {
  const arrived = yield* Deferred.make<null>();
  const released = yield* Deferred.make<null>();
  const here = Deferred.succeed(arrived, null).pipe(Effect.andThen(Deferred.await(released)));
  return { arrived: Deferred.await(arrived), here, release: Deferred.succeed(released, null) };
});

const permitsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptCalls).where(eq(deliveryAttemptCalls.intentId, intentId)));
const bindingsOf = (world: World, intentId: string) =>
  world.read((tx) => tx.select().from(deliveryAttemptBindings).where(eq(deliveryAttemptBindings.intentId, intentId)));
const statesOf = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(Effect.map((attempts) => attempts.map(({ state }) => state)));

const refusedEvidence = { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' };

describe('two workers deliver the same intent (#1656 AC2)', () => {
  it.live('exactly one attempt, one permit and one call, whichever worker wins', () =>
    Effect.gen(function* twoWorkers() {
      const world = yield* setup();
      const handoff = handoffDouble();
      for (let occurrence = 1; occurrence <= 8; occurrence += 1) {
        const { intentId } = yield* decideOne(world, 'customer-1', `occurrence-${String(occurrence)}`);
        const outcomes = yield* Effect.all(
          [stepOf(world, handoff, intentId), stepOf(world, handoff, intentId), stepOf(world, handoff, intentId)].map(
            Effect.exit,
          ),
          { concurrency: 'unbounded' },
        );
        expect(handoff.calls.filter((call) => call.intentId === intentId)).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['ACCEPTED']);
        expect(yield* permitsOf(world, intentId)).toHaveLength(1);
        expect(yield* bindingsOf(world, intentId)).toHaveLength(1);
        // no loser ever reads the attempt of the winner as its own work
        const handedOff = outcomes.filter((exit) => Exit.isSuccess(exit) && exit.value.kind === 'HANDED_OFF');
        expect(handedOff).toHaveLength(1);
      }
      expect(handoff.calls).toHaveLength(8);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a worker that learns of the attempt only from the begin answer does not read it as handled', () =>
    Effect.gen(function* lostTheBegin() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      const second = yield* makeStall();
      const first = yield* makeStall();
      // the second worker reads the history before the first began, then meets the first's attempt at its own begin
      const behind = yield* Effect.forkChild(
        stepOf(world, handoff, intentId, {
          scoped: around(world, BEGIN, (transaction) => second.here.pipe(Effect.andThen(transaction))),
        }),
      );
      yield* second.arrived;
      const ahead = yield* Effect.forkChild(
        stepOf(world, handoff, intentId, {
          scoped: around(world, PERMIT, (transaction) => first.here.pipe(Effect.andThen(transaction))),
        }),
      );
      const outcome = yield* first.arrived.pipe(
        Effect.andThen(second.release),
        Effect.andThen(Fiber.join(behind)),
        Effect.ensuring(Effect.all([first.release, second.release])),
      );
      expect(outcome.kind).toBe('PREPARED_WITHOUT_PERMIT');
      expect(yield* deliveryAfter(outcome)).toBe('OutboxWorkerDeferred');
      expect(kindOf(yield* Fiber.join(ahead))).toBe('HANDED_OFF');
      expect(handoff.calls).toHaveLength(1);
      expect(yield* statesOf(world, intentId)).toEqual(['ACCEPTED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('the provider binding is committed before the call is asked, and the permit before the provider', () =>
    Effect.gen(function* committedFirst() {
      const world = yield* setup();
      const seenAtCall: number[] = [];
      const handoff = handoffDouble((message) =>
        Effect.gen(function* atTheProvider() {
          // read through another connection: only committed rows are there
          seenAtCall.push(
            (yield* bindingsOf(world, message.intentId)).length,
            (yield* permitsOf(world, message.intentId)).length,
          );
          return { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-1' } as const;
        }).pipe(Effect.orDie),
      );
      const { intentId } = yield* decideOne(world);
      yield* stepOf(world, handoff, intentId);
      expect(seenAtCall).toEqual([1, 1]);
      const [binding] = yield* bindingsOf(world, intentId);
      expect(binding).toMatchObject({
        accountRef: 'fixture-account',
        idempotencyKey: `ontos-attempt-${handoff.calls[0]?.attemptId ?? ''}`,
        providerKey: 'fixture-provider',
      });
      const [stored] = yield* world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerReadIntentRoutine, [intentId]),
      );
      const facts = yield* Schema.decodeUnknownEffect(StoredIntentFactsSchema)(stored?.result);
      expect(facts.attempts[0]?.binding?.providerKey).toBe('fixture-provider');
      expect(facts.attempts[0]?.authorizedAt).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('a stalled owner (#1656 AC3: a stale worker never starts a call)', () => {
  it.live(
    'before its permit: the delivery waits inside the window, fails after it, and the late owner is refused with zero calls',
    () =>
      Effect.gen(function* stalledBeforePermit() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const { intentId, requestId } = yield* decideOne(world);
        const stall = yield* makeStall();
        const stalled = yield* Effect.forkChild(
          stepOf(world, handoff, intentId, {
            callLeaseMs: SHORT_LEASE_MS,
            scoped: around(world, PERMIT, (transaction) => stall.here.pipe(Effect.andThen(transaction))),
          }),
        );
        yield* stall.arrived;
        // another delivery while the window is open: nothing is called and the delivery is not done
        const early = yield* stepOf(world, handoff, intentId, { callLeaseMs: SHORT_LEASE_MS });
        const [attempt] = yield* attemptsOf(world, intentId);
        expect(early).toEqual({
          intentId,
          kind: 'PREPARED_WITHOUT_PERMIT',
          windowEndsAtMs: (attempt?.preparedAt.getTime() ?? 0) + SHORT_LEASE_MS,
        });
        expect(yield* deliveryAfter(early)).toBe('OutboxWorkerDeferred');
        yield* Effect.sleep(PAST_SHORT_LEASE);
        const late = yield* stepOf(world, handoff, intentId, { callLeaseMs: SHORT_LEASE_MS });
        expect(late.kind).toBe('PREPARED_WITHOUT_PERMIT');
        expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(late))).toEqual(
          new PreparedWithoutCallPermit({ intentId }),
        );
        // the owner wakes with the whole message in hand: the window is closed on the database clock
        yield* stall.release;
        const woke = yield* Fiber.join(stalled);
        expect(woke).toMatchObject({ evidence: { outcome: refusedEvidence }, followUp: 'CALL_DUE' });
        expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(woke))).toEqual(
          new CallNotAuthorizedRetryDue({ intentId }),
        );
        expect(handoff.calls).toEqual([]);
        expect(yield* permitsOf(world, intentId)).toEqual([]);
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
        // the history reads it as prepared and not attempted, never as sent or failed
        expect((yield* historyOf(world, requestId)).feed.messages).toMatchObject([{ status: 'PREPARED' }]);
        // everything is evaluated afresh: one new attempt with its own permit and one call
        expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(handoff.calls).toHaveLength(1);
        expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED', 'ACCEPTED']);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('after its permit: no time is left, so nothing is called, and the other delivery had skipped it', () =>
    Effect.gen(function* stalledAfterPermit() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      const stall = yield* makeStall();
      const stalled = yield* Effect.forkChild(
        stepOf(world, handoff, intentId, {
          callLeaseMs: SHORT_LEASE_MS,
          scoped: around(world, PERMIT, (transaction) => transaction.pipe(Effect.tap(() => stall.here))),
        }),
      );
      yield* stall.arrived;
      const other = yield* stepOf(world, handoff, intentId, { callLeaseMs: SHORT_LEASE_MS });
      expect(kindOf(other)).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      yield* Effect.sleep(PAST_SHORT_LEASE);
      yield* stall.release;
      expect(yield* Fiber.join(stalled)).toMatchObject({
        evidence: { outcome: refusedEvidence },
        followUp: 'CALL_DUE',
      });
      expect(handoff.calls).toEqual([]);
      expect(yield* statesOf(world, intentId)).toEqual(['NOT_ATTEMPTED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an owner that meets a permit it does not know of touches nothing and calls nothing', () =>
    Effect.gen(function* alreadyAuthorized() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      const attemptId = yield* attemptIdOf(intentId, 1).pipe(Effect.provide(NodeCrypto.layer));
      const permitted = world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerAuthorizeCallRoutine, [intentId, attemptId, 30_000]),
      );
      const processing = yield* stepOf(world, handoff, intentId, {
        scoped: around(world, PERMIT, (transaction) => permitted.pipe(Effect.orDie, Effect.andThen(transaction))),
      });
      expect(kindOf(processing)).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      expect(yield* deliveryAfter(processing)).toBe('done');
      expect(handoff.calls).toEqual([]);
      expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('a lost acknowledgement, a crash and an interrupt (#1656 AC2 AC3)', () => {
  it.live.each([
    ['a lost acknowledgement of the begin', ackLost, BEGIN],
    ['a crash before the call permit', diesBefore, PERMIT],
  ] as const)('%s leaves an unpermitted attempt: no call, no no-request claim, never done', ([, fault, at]) =>
    Effect.gen(function* unpermitted() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      expect(Exit.isFailure(yield* Effect.exit(stepOf(world, handoff, intentId, { scoped: fault(world, at) })))).toBe(
        true,
      );
      expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      expect(yield* bindingsOf(world, intentId)).toHaveLength(1);
      expect(yield* permitsOf(world, intentId)).toEqual([]);
      const redelivered = yield* stepOf(world, handoff, intentId);
      expect(yield* deliveryAfter(redelivered)).toBe('OutboxWorkerDeferred');
      // the reconciliation worker runs the same step, so it applies the same rule
      const reconciled = yield* reconcileAndEvaluate(
        { evidence: [], intentId, tenantId: world.tenantId },
        scopedIn(world),
      ).pipe(Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer)));
      expect(yield* deliveryAfter(reconciled.processing)).toBe('OutboxWorkerDeferred');
      expect(handoff.calls).toEqual([]);
      expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      expect(yield* stopsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a lost acknowledgement of the call permit calls nothing and stays an unknown effect', () =>
    Effect.gen(function* lostPermitAck() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      const lost = stepOf(world, handoff, intentId, { scoped: ackLost(world, PERMIT) });
      expect(Exit.isFailure(yield* Effect.exit(lost))).toBe(true);
      expect(yield* permitsOf(world, intentId)).toHaveLength(1);
      for (let delivery = 0; delivery < 2; delivery += 1) {
        expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      }
      expect(handoff.calls).toEqual([]);
      expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an interrupt after the provider call keeps the attempt unresolved: never a second call', () =>
    Effect.gen(function* interrupted() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const { intentId } = yield* decideOne(world);
      const stall = yield* makeStall();
      const fiber = yield* Effect.forkChild(
        stepOf(world, handoff, intentId, {
          scoped: around(world, ANSWER, (transaction) => stall.here.pipe(Effect.andThen(transaction))),
        }),
      );
      yield* stall.arrived;
      yield* Fiber.interrupt(fiber);
      expect(handoff.calls).toHaveLength(1);
      expect(kindOf(yield* stepOf(world, handoff, intentId))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      expect(handoff.calls).toHaveLength(1);
      expect(yield* statesOf(world, intentId)).toEqual(['PREPARED']);
      expect(yield* permitsOf(world, intentId)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** The claimed time of an observation of the labelled double: informational only, never an order. */
const OBSERVED_AT = DateTime.makeUnsafe(Date.UTC(2026, 10, 30, 12, 0));

/** A first attempt the provider refused for now, so the approved rule of the type allows a second. */
const refusedOnce = Effect.fnUntraced(function* refused() {
  const world = yield* setup();
  let answered = 0;
  const handoff = handoffDouble(() => {
    answered += 1;
    return answered === 1 ? answers.rateLimited() : answers.accepted();
  });
  const { intentId } = yield* decideOne(world);
  yield* stepOf(world, handoff, intentId);
  const [first] = yield* attemptsOf(world, intentId);
  const acceptance = step22Double.acceptanceProven(targetOf(world, intentId, first?.attemptId ?? ''), {
    key: 'late-acceptance',
    observedAt: OBSERVED_AT,
  });
  return { acceptance, handoff, intentId, world };
});

describe('evidence arrives while a retry is being considered (#1656 AC4, GOLD I)', () => {
  it.live('between the begin and the permit: the permit is refused and nothing more is ever sent', () =>
    Effect.gen(function* beforePermit() {
      const { acceptance, handoff, intentId, world } = yield* refusedOnce();
      const processing = yield* stepOf(world, handoff, intentId, {
        scoped: around(world, PERMIT, (transaction) =>
          ingest(world, acceptance).pipe(Effect.orDie, Effect.andThen(transaction)),
        ),
      });
      expect(processing).toMatchObject({ evidence: { outcome: refusedEvidence }, followUp: 'CALL_DUE' });
      yield* stepOf(world, handoff, intentId);
      expect(handoff.calls).toHaveLength(1);
      expect(yield* statesOf(world, intentId)).toEqual(['REJECTED', 'NOT_ATTEMPTED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an uncommitted ingest holds the retry back: the begin waits for it and then sees the acceptance', () =>
    Effect.gen(function* racingIngest() {
      const { acceptance, handoff, intentId, world } = yield* refusedOnce();
      const stall = yield* makeStall();
      const ingesting = yield* Effect.forkChild(
        world.database
          .inTenant(world.tenantId, (invoker) =>
            ingestProviderObservation(invoker, acceptance).pipe(Effect.tap(() => stall.here)),
          )
          .pipe(Effect.provide(NodeCrypto.layer)),
      );
      yield* stall.arrived;
      const retrying = yield* Effect.forkChild(stepOf(world, handoff, intentId));
      // the evidence is committed whatever the wait shows, so a failing case never leaves a transaction open
      const waited = yield* Effect.sleep('1500 millis').pipe(
        Effect.andThen(Effect.sync(() => retrying.pollUnsafe() === undefined)),
        Effect.ensuring(stall.release),
      );
      // the step read the history without the uncommitted evidence and then waited at the intent lock
      expect(waited).toBe(true);
      expect(yield* Fiber.join(ingesting)).toBe('RECORDED');
      expect(kindOf(yield* Fiber.join(retrying))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      expect(handoff.calls).toHaveLength(1);
      expect(yield* statesOf(world, intentId)).toEqual(['REJECTED']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a late acceptance of an attempt closed as unanswered stays on that attempt and nothing is resent', () =>
    Effect.gen(function* lateAcceptance() {
      const world = yield* setup();
      const { intentId } = yield* decideOne(world);
      const closed = handoffDouble((message) =>
        reconcileProviderEvidence(
          {
            callLeaseMs: 0,
            evidence: [
              step22Double.nonAcceptanceProven(targetOf(world, message.intentId, message.attemptId), {
                key: 'reconciled-mid-call',
                observedAt: DateTime.makeUnsafe(0),
              }),
            ],
            intentId,
          },
          scopedIn(world),
        ).pipe(Effect.orDie, Effect.andThen(answers.accepted()), Effect.provide(NodeCrypto.layer)),
      );
      expect(kindOf(yield* stepOf(world, closed, intentId))).toBe('LATE_ANSWER:ACCEPTANCE_OBSERVED');
      yield* stepOf(world, closed, intentId);
      expect(closed.calls).toHaveLength(1);
      expect(yield* statesOf(world, intentId)).toEqual(['INDETERMINATE']);
      expect((yield* observationsOf(world, intentId)).map(({ attemptId }) => attemptId)).toEqual([
        closed.calls[0]?.attemptId,
        closed.calls[0]?.attemptId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

const pinnedRevisionIdOf = (world: World, intentId: string) =>
  intentRowOf(world, intentId).pipe(Effect.map(([stored]) => stored?.templateRevisionId ?? ''));

/** English alone is what the pinned message was decided under; mode B then requires the Czech text it no longer has. */
const tightenToModeB = (world: World) =>
  world.database
    .withPorts(world.tenantId, (templates, policies) =>
      Effect.gen(function* tighten() {
        const czech = yield* resolveTemplatePin(templates, { ...templateBase, language: 'cs' });
        yield* deactivateRevision(
          templates,
          { reason: 'Fictional retirement', revisionId: czech.revisionId },
          actorWith('00000000-0000-4000-8000-0000000000a6'),
          fixtureTemplateTypes,
        );
        yield* setLanguageMode(policies, 'B', actorWith('00000000-0000-4000-8000-0000000000a7'));
      }),
    )
    .pipe(Effect.provide(NodeCrypto.layer));

const decidedSlot = Effect.fnUntraced(function* decidedSlotIntent(language: 'cs' | 'en') {
  const world = yield* slotWorld(yield* makeRuntimeDatabase(), [slotType()]);
  if (language === 'en') {
    yield* world.database.withPorts(world.tenantId, (_templates, policies) =>
      setLanguageMode(policies, 'A', actorWith('00000000-0000-4000-8000-0000000000a4')),
    );
    yield* Ref.set(world.language.ref, { kind: 'trusted', language: 'en' });
  }
  world.release.state.answer = (request) =>
    Effect.succeed(
      ProtectedReleaseAnswer.Released({
        ...faithfulReleaseOf(request),
        ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(SECRET)] as const)),
      }),
    );
  const decidedIntent = yield* decideSlotIntent(world);
  return { intentId: decidedIntent.intentId, world };
});

describe('the pinned template and the language mode are checked again at the permit (#1631 M1, design 2.3)', () => {
  it.live.each([
    ['the pinned revision is invalidated as unsafe', 'cs', 'TEMPLATE_PIN'],
    ['the Tenant language mode is tightened', 'en', 'LANGUAGE_GATE'],
  ] as const)('%s between the begin and the permit: zero calls, then the real stop', ([, language, category]) =>
    Effect.gen(function* changedAfterBegin() {
      const { intentId, world } = yield* decidedSlot(language);
      const change =
        category === 'LANGUAGE_GATE'
          ? tightenToModeB(world)
          : pinnedRevisionIdOf(world, intentId).pipe(
              Effect.flatMap((revisionId) =>
                world.database.withPorts(world.tenantId, (templates) =>
                  invalidateRevisionAsUnsafe(
                    templates,
                    { reason: 'Fictional unsafe wording', revisionId },
                    actorWith('00000000-0000-4000-8000-0000000000a5'),
                    fixtureTemplateTypes,
                  ),
                ),
              ),
              Effect.provide(NodeCrypto.layer),
            );
      const handoff = handoffDouble();
      const processing = yield* stepOf(world, handoff, intentId, {
        scoped: around(world, PERMIT, (transaction) => change.pipe(Effect.orDie, Effect.andThen(transaction))),
      });
      expect(processing).toMatchObject({ evidence: { outcome: refusedEvidence }, followUp: 'CALL_DUE' });
      expect(handoff.calls).toEqual([]);
      expect(yield* permitsOf(world, intentId)).toEqual([]);
      const redelivered = yield* stepOf(world, handoff, intentId);
      expect(redelivered).toMatchObject({ kind: 'STOPPED', reasons: [{ category, proven: true }] });
      expect((yield* stopsOf(world, intentId)).map(({ proven }) => proven)).toEqual([true]);
      expect(handoff.calls).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** An attempt begun through the routines alone, with no binding yet. */
const begunAttempt = Effect.fnUntraced(function* begun(world: World, occurrence = 'fixture-occurrence-1') {
  const { intentId } = yield* decideOne(world, 'customer-1', occurrence);
  const attemptId = yield* attemptIdOf(intentId, 1).pipe(Effect.provide(NodeCrypto.layer));
  yield* world.database.inTenant(world.tenantId, (invoker) =>
    invoker.invoke(workerBeginAttemptRoutine, [intentId, attemptId, 1]),
  );
  return { attemptId, intentId };
});

const binding = {
  accountRef: 'fixture-account',
  configurationRef: 'fixture-configuration',
  contentDigest: 'fixture-content-digest',
  digestKeyRef: 'fixture-digest-key',
  environment: 'fixture',
  idempotencyKey: 'fixture-idempotency-key',
  providerKey: 'fixture-provider',
};

const AnswerSchema = Schema.Struct({ outcome: Schema.String, remainingMs: Schema.optionalKey(Schema.Number) });

const answered = <Failure>(rows: Effect.Effect<readonly { readonly result: unknown }[], Failure>) =>
  rows.pipe(Effect.flatMap(([row]) => Schema.decodeUnknownEffect(AnswerSchema)(row?.result)));

const routinesOf = (world: World, { attemptId, intentId }: { attemptId: string; intentId: string }) => ({
  authorize: (leaseMs: number) =>
    answered(
      world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerAuthorizeCallRoutine, [intentId, attemptId, leaseMs]),
      ),
    ),
  bind: (value: Record<string, string>) =>
    answered(
      world.database.inTenant(world.tenantId, (invoker) =>
        invoker.invoke(workerBindAttemptRoutine, [intentId, attemptId, value]),
      ),
    ),
  close: answered(
    world.database.inTenant(world.tenantId, (invoker) =>
      invoker.invoke(workerCloseUnansweredAttemptRoutine, [attemptId, 0]),
    ),
  ),
  finish: answered(
    world.database.inTenant(world.tenantId, (invoker) =>
      invoker.invoke(workerFinishAttemptRoutine, [
        attemptId,
        'INDETERMINATE',
        { kind: 'INDETERMINATE', reason: 'timeout' },
      ]),
    ),
  ),
});

/** The PostgreSQL state under whatever wraps it. */
const sqlStateOf = (failure: Parameters<typeof findPostgresFailure>[0]) =>
  Option.match(
    findPostgresFailure(failure, ({ code }) => code.length === 5),
    { onNone: () => 'none', onSome: ({ code }) => code },
  );

describe('the routines of the call boundary (#1656 AC1)', () => {
  it.live('bind and permit answer closed outcomes, never overwrite, and give one permit only', () =>
    Effect.gen(function* routineAnswers() {
      const world = yield* setup();
      const attempt = yield* begunAttempt(world);
      const routines = routinesOf(world, attempt);
      const unknown = routinesOf(world, { attemptId: yield* nextId, intentId: attempt.intentId });
      expect((yield* unknown.authorize(30_000)).outcome).toBe('MISSING');
      expect((yield* unknown.bind(binding)).outcome).toBe('MISSING');
      expect((yield* routines.authorize(30_000)).outcome).toBe('UNBOUND');
      expect((yield* routines.bind(binding)).outcome).toBe('BOUND');
      expect((yield* routines.bind(binding)).outcome).toBe('BOUND');
      for (const changed of [{ contentDigest: 'other-digest' }, { providerKey: 'other-provider' }]) {
        expect((yield* routines.bind({ ...binding, ...changed })).outcome).toBe('BINDING_CONFLICT');
      }
      // a field the binding does not have is refused by the routine
      expect(Exit.isFailure(yield* Effect.exit(routines.bind({ ...binding, apiKey: 'never-stored' })))).toBe(true);
      expect((yield* bindingsOf(world, attempt.intentId)).map(({ contentDigest }) => contentDigest)).toEqual([
        'fixture-content-digest',
      ]);
      expect((yield* routines.authorize(0)).outcome).toBe('WINDOW_CLOSED');
      const permitted = yield* routines.authorize(30_000);
      expect(permitted.outcome).toBe('AUTHORIZED');
      expect(permitted.remainingMs).toBeGreaterThan(0);
      expect(permitted.remainingMs).toBeLessThanOrEqual(30_000);
      expect((yield* routines.authorize(30_000)).outcome).toBe('ALREADY_AUTHORIZED');
      yield* routines.finish;
      expect((yield* routines.bind(binding)).outcome).toBe('NOT_PREPARED');
      const finished = routinesOf(world, yield* begunAttempt(world, 'another-occurrence'));
      yield* finished.finish;
      expect((yield* finished.authorize(30_000)).outcome).toBe('NOT_PREPARED');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('only the routines write the two tables, and another provider cannot speak of a bound attempt', () =>
    Effect.gen(function* guarded() {
      const world = yield* setup();
      const attempt = yield* begunAttempt(world);
      const routines = routinesOf(world, attempt);
      yield* routines.bind(binding);
      yield* routines.authorize(30_000);
      const where = and(eq(deliveryAttemptCalls.tenantId, world.tenantId));
      const writes = yield* Effect.all(
        [
          world.database.inTenant(world.tenantId, (tx) =>
            tx.insert(deliveryAttemptCalls).values({
              attemptId: attempt.attemptId,
              authorizedAt: new Date(0),
              intentId: attempt.intentId,
              tenantId: world.tenantId,
            }),
          ),
          world.database.inTenant(world.tenantId, (tx) =>
            tx
              .update(deliveryAttemptCalls)
              .set({ authorizedAt: new Date(0) })
              .where(where),
          ),
          world.database.inTenant(world.tenantId, (tx) => tx.delete(deliveryAttemptBindings)),
        ].map(Effect.flip),
        { concurrency: 1 },
      );
      expect(writes.map(sqlStateOf)).toEqual(['42501', '42501', '42501']);
      const target = targetOf(world, attempt.intentId, attempt.attemptId);
      const observedAt = yield* DateTime.now;
      expect(
        yield* ingest(world, step22Double.acceptanceProven(target, { key: 'o-1', observedAt, providerKey: 'other' })),
      ).toBe('PROVIDER_MISMATCH');
      expect(yield* ingest(world, step22Double.acceptanceProven(target, { key: 'o-2', observedAt }))).toBe('RECORDED');
      // an observation of a presence blocks every later permit of the intent
      expect((yield* routines.authorize(30_000)).outcome).toBe('ALREADY_AUTHORIZED');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** The failure as text, or nothing: only whether it failed matters. */
const failureOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.exit,
    Effect.map((exit) => (Exit.isFailure(exit) ? [Cause.pretty(exit.cause)] : [])),
  );

describe('one lock order under concurrency (#1656, design 2.3)', () => {
  it.live(
    'evidence, answers, closes, bindings and permits of the same attempts run together without a deadlock',
    () =>
      Effect.gen(function* noDeadlock() {
        const world = yield* setup();
        const observedAt = yield* DateTime.now;
        const attempts = yield* Effect.forEach(
          Array.from({ length: 6 }, (_, index) => `deadlock-${String(index)}`),
          (occurrence) => begunAttempt(world, occurrence),
          { concurrency: 1 },
        );
        const work = attempts.flatMap((attempt) => {
          const routines = routinesOf(world, attempt);
          const target = targetOf(world, attempt.intentId, attempt.attemptId);
          const evidence = (key: string) => ingest(world, step22Double.acceptanceProven(target, { key, observedAt }));
          // the multi-step transactions: reconcile (ingest, then close) and a late answer (finish, then ingest)
          const reconciling = reconcileProviderEvidence(
            {
              callLeaseMs: 0,
              evidence: [step22Double.nonAcceptanceProven(target, { key: 'absent', observedAt })],
              intentId: attempt.intentId,
            },
            scopedIn(world),
          ).pipe(Effect.provide(NodeCrypto.layer));
          const lateAnswer = world.database
            .inTenant(world.tenantId, (invoker) =>
              invoker
                .invoke(workerFinishAttemptRoutine, [attempt.attemptId, 'ACCEPTED', { kind: 'ACCEPTED' }])
                .pipe(
                  Effect.andThen(
                    ingestProviderObservation(
                      invoker,
                      step22Double.acceptanceProven(target, { key: 'late', observedAt }),
                    ),
                  ),
                ),
            )
            .pipe(Effect.provide(NodeCrypto.layer));
          return [
            failureOf(routines.bind(binding)),
            failureOf(routines.authorize(30_000)),
            failureOf(routines.finish),
            failureOf(routines.close),
            failureOf(evidence('first')),
            failureOf(evidence('second')),
            failureOf(reconciling),
            failureOf(lateAnswer),
          ];
        });
        const failures = yield* Effect.all(work, { concurrency: 'unbounded' });
        expect(failures.flat()).toEqual([]);
        for (const { intentId } of attempts) {
          expect((yield* statesOf(world, intentId)).every((state) => state !== 'PREPARED')).toBe(true);
        }
        expect(
          yield* world.read((tx) => tx.select().from(deliveryAttempts).where(eq(deliveryAttempts.state, 'PREPARED'))),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    { timeout: 60_000 },
  );
});
