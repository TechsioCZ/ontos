import { randomUUID } from 'node:crypto';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Fiber, Layer, Option, Predicate, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { Scenario, ScenarioLive } from './support/payment-term-retirement-native-fixture.mts';

/** An entitlement window wholly after the retirement instant. */
const BEYOND_FROM = '2040-01-01T00:00:00Z';
const BEYOND_TO = '2041-01-01T00:00:00Z';

/**
 * #1807: abort, release and recovery of a Payment Term retirement through the public Action route. The owner state
 * of every Payment Term is read back from the Catalog and from the Customer Context reservation table.
 */
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeCrypto.layer),
);

const tagOf = <Value, Failure>(result: Result.Result<Value, Failure>): string => {
  if (Result.isSuccess(result)) {
    return 'SUCCESS';
  }
  return Predicate.hasProperty(result.failure, '_tag') ? String(result.failure._tag) : 'UNTAGGED';
};
/**
 * Holds the Catalog's lifecycle log against writes, so a retirement stops inside its write transaction after it has
 * locked the term: the affected-use assessment is made before that transaction opens, so the transaction is the one
 * place to observe it. `body` gets the effect that lets the retirement go on; the hold ends with `body` at the latest.
 */
const withLifecycleLogHeld = <Value, Failure, Requirements>(
  body: (letGo: Effect.Effect<void>) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.gen(function* hold() {
    const s = yield* Scenario;
    const held = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const letGo = Deferred.succeed(release, true).pipe(Effect.asVoid);
    yield* s.adminSql
      .withTransaction(
        Effect.gen(function* holder() {
          yield* s.adminSql`lock table payment_term_catalog.payment_term_lifecycle_events in share row exclusive mode`;
          yield* Deferred.succeed(held, true);
          yield* Deferred.await(release);
        }),
      )
      .pipe(Effect.forkIn(s.scope));
    yield* Deferred.await(held);
    return yield* body(letGo).pipe(Effect.ensuring(letGo));
  });
const lifecycles = (rows: readonly { readonly lifecycle: string }[]) => rows.map((row) => row.lifecycle);

it.layer(ScenarioLive.pipe(Layer.provideMerge(services)), { excludeTestServices: true, timeout: '300 seconds' })(
  (suite) => {
    const observe = Effect.fn('PaymentTermRetirement.observe')(function* observe(term: {
      readonly paymentTermRef: { readonly resourceId: string };
    }) {
      const s = yield* Scenario;
      const { resourceId } = term.paymentTermRef;
      return {
        catalog: Option.getOrUndefined(yield* s.lifecycleOf(resourceId)),
        reservation: lifecycles(yield* s.reservations(resourceId)),
      };
    });

    suite.effect('control: reserve, Catalog retire and exact settlement without duplicate effects', () =>
      Effect.gen(function* control() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['RESERVE', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('a Catalog transaction that fails after the handler never leaves a COMMITTED reservation', () =>
      Effect.gen(function* failureAfterHandler() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.fixture.faultNextTransaction('rollback');
        expect(tagOf(yield* s.retire(term, key))).toBe('ActionTransactionError');
        // The Catalog rolled back, so the term is not retired and no owner reservation may claim that it is.
        // Core knows the attempt is rolled back, so the owner is released and another identity is not blocked.
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        // The same identity then runs under a fresh reservation, not the released one it replays.
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect('after a rolled-back attempt another identity is not blocked', () =>
      Effect.gen(function* otherIdentityAfterRollback() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.fixture.faultNextTransaction('rollback');
        yield* s.retire(term, randomUUID());
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect(
      'a release that is not applied keeps the owner RESERVED: another identity is refused, the same one recovers',
      () =>
        Effect.gen(function* releaseLostAfterRollback() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          const key = randomUUID();
          s.setReleaseDown(true);
          s.fixture.faultNextTransaction('rollback');
          yield* s.retire(term, key);
          expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
          expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
          s.reset();
          expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
          // The identity clears its own earlier reservation first, then runs under a new one.
          expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
        }),
    );

    suite.effect('a lost acknowledgement of the owner COMMIT is recovered by the same identity', () =>
      Effect.gen(function* lostCommitAck() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'LOST_ACK', operation: 'COMMIT' });
        const first = yield* s.retire(term, key);
        expect(s.injected()).toBe(1);
        // The Catalog committed first; the owner applied COMMIT but its acknowledgement was lost, so settlement is
        // reported as pending. COMMITTED is never held for a term the Catalog did not retire.
        expect(tagOf(first)).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        // The same identity settles it; a further replay changes nothing.
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('an owner COMMIT request that was not applied is retried by the same identity', () =>
      Effect.gen(function* commitNotApplied() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        // The Catalog committed; the owner never received COMMIT, so it stays RESERVED: the fence is intact.
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('an abort releases the reservation and a repeated exact release is idempotent', () =>
      Effect.gen(function* abortRelease() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        expect(tagOf(yield* s.retire(term, randomUUID(), { inUse: true }))).toBe('PaymentTermInUse');
        expect(s.sent()).toEqual(['RESERVE', 'RELEASE']);
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        const [reservation] = yield* s.reservations(resourceId);
        expect(
          yield* s.direct({
            operation: 'RELEASE',
            reservationRef: reservation?.reservation,
            resourceIds: [resourceId],
          }),
        ).toBe('RELEASED');
        // A released reservation is a legitimate state: a new identity retires the term.
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect('an abort whose release is not applied keeps the owner RESERVED until the same identity retries', () =>
      Effect.gen(function* releaseNotApplied() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.setReleaseDown(true);
        // The caller's error is the Catalog's; it is not evidence that the owner released.
        expect(tagOf(yield* s.retire(term, key, { inUse: true }))).toBe('PaymentTermInUse');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, key, { inUse: true }))).toBe('PaymentTermInUse');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED', 'RELEASED'] });
      }),
    );

    suite.effect('an abort whose release acknowledgement is lost is already released and replays idempotently', () =>
      Effect.gen(function* releaseAckLost() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'LOST_ACK', operation: 'RELEASE' });
        expect(tagOf(yield* s.retire(term, key, { inUse: true }))).toBe('PaymentTermInUse');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        // The retry replays the released reference, takes a fresh fence and releases that one too.
        s.reset();
        expect(tagOf(yield* s.retire(term, key, { inUse: true }))).toBe('PaymentTermInUse');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED', 'RELEASED'] });
      }),
    );

    suite.effect('an identity released by a terminal abort is fenced again when it later passes', () =>
      Effect.gen(function* releasedThenPassed() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.setGovernance('REJECT');
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermAffectedUseAssessmentRejected');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        // The owner then accepts the same claim: the replayed reservation is the released one, so it cannot commit.
        s.setGovernance('VERIFY');
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect('a late release never cancels a committed result, another reservation or an unknown one', () =>
      Effect.gen(function* lateRelease() {
        const s = yield* Scenario;
        s.reset();
        const committed = yield* s.createTerm();
        const other = yield* s.createTerm();
        const committedId = committed.paymentTermRef.resourceId;
        expect(tagOf(yield* s.retire(committed, randomUUID()))).toBe('SUCCESS');
        const [reservation] = yield* s.reservations(committedId);
        expect(
          yield* s.direct({
            operation: 'RELEASE',
            reservationRef: reservation?.reservation,
            resourceIds: [committedId],
          }),
        ).toBe('CONFLICT');
        // Another term set and a reference that was never issued are not this reservation.
        expect(
          yield* s.direct({
            operation: 'RELEASE',
            reservationRef: reservation?.reservation,
            resourceIds: [other.paymentTermRef.resourceId],
          }),
        ).toBe('CONFLICT');
        expect(
          yield* s.direct({ operation: 'RELEASE', reservationRef: randomUUID(), resourceIds: [committedId] }),
        ).toBe('NOT_FOUND');
        expect(yield* observe(committed)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        expect(yield* observe(other)).toEqual({ catalog: 'ACTIVE', reservation: [] });
      }),
    );

    suite.effect('a stale revision and a foreign scope fail before any owner reservation exists', () =>
      Effect.gen(function* staleAndForeign() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        expect(tagOf(yield* s.retire(term, randomUUID(), { expectedMetadataRevision: 99 }))).toBe(
          'PaymentTermRevisionConflict',
        );
        const foreign = { ...term, paymentTermRef: { ...term.paymentTermRef, tenantId: randomUUID() } };
        expect(tagOf(yield* s.retire(foreign, randomUUID()))).toBe('PaymentTermNotFound');
        expect(s.sent()).toEqual([]);
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: [] });
      }),
    );

    suite.effect('concurrent retries of one identity retire the term once', () =>
      Effect.gen(function* concurrentRetry() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        const before = yield* s.retiredEvents();
        const outcomes = yield* Effect.all([s.retire(term, key), s.retire(term, key)], { concurrency: 2 });
        expect(outcomes.filter(Result.isSuccess).length).toBeGreaterThanOrEqual(1);
        expect((yield* observe(term)).reservation.filter((state) => state !== 'RELEASED')).toEqual(['COMMITTED']);
        expect(yield* s.lifecycleOf(term.paymentTermRef.resourceId)).toEqual(Option.some('RETIRED'));
        expect((yield* s.retiredEvents()) - before).toBe(1);
      }),
    );

    suite.effect(
      'new or extended references stay protected while reserved, and shortening to the instant stays legal',
      () =>
        Effect.gen(function* guardSemantics() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          const { resourceId } = term.paymentTermRef;
          const { adminSql } = s;
          const { tenantId } = s.fixture;
          const profileId = yield* s.createProfile();
          const otherProfileId = yield* s.createProfile();
          const grant = (from: string, to: string | null, profile = profileId) =>
            s.grant({ from, profileId: profile, resourceId, to });
          // An existing open-ended use from before the retirement instant (2030-01-01).
          expect(Result.isSuccess(yield* grant('2025-01-01T00:00:00Z', null))).toBe(true);
          s.setReleaseDown(true);
          yield* s.retire(term, randomUUID(), { inUse: true });
          expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
          // A new reference beyond the instant is refused while the reservation exists...
          expect(Result.isFailure(yield* grant(BEYOND_FROM, BEYOND_TO))).toBe(true);
          // ...but ending the existing use at the instant, or a new use that ends by then, is legal.
          expect(
            Result.isSuccess(
              yield* adminSql`update commerce_customer_context.customer_payment_term_entitlements
              set effective_to = '2030-01-01T00:00:00Z'::timestamptz, revision = revision + 1
              where tenant_id = ${tenantId}::uuid and customer_profile_id = ${profileId}::uuid`.pipe(Effect.result),
            ),
          ).toBe(true);
          expect(Result.isSuccess(yield* grant('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z', otherProfileId))).toBe(
            true,
          );
        }),
    );

    suite.effect('an owner that is unavailable at the assessment releases, and a fresh identity retires', () =>
      Effect.gen(function* assessmentUnavailable() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setGovernance('UNAVAILABLE');
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermAffectedUseAssessmentUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect(
      'a released identity that later passes is fenced while it works: a grant in the window is refused',
      () =>
        Effect.gen(function* fenceWhileWorking() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          const { resourceId } = term.paymentTermRef;
          const key = randomUUID();
          const profileId = yield* s.createProfile();
          s.setGovernance('REJECT');
          expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermAffectedUseAssessmentRejected');
          expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
          // The owner then accepts the claim; while the same identity assesses, a customer is granted the term beyond the instant.
          s.setGovernance('VERIFY');
          let landed = 'NOT_ATTEMPTED';
          s.duringAssessment(
            s.grant({ from: BEYOND_FROM, profileId, resourceId, to: BEYOND_TO }).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  landed = Result.isSuccess(result) ? 'GRANTED' : 'REFUSED';
                }),
              ),
            ),
          );
          expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
          expect(landed).toBe('REFUSED');
          expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
        }),
    );

    suite.effect('a replay of a committed retirement is settled from the owner reservation', () =>
      Effect.gen(function* replaySettlement() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        // A replay holds no reservation of its own, as after a restart or on another replica.
        // While the owner is unavailable nothing is claimed.
        s.reset();
        s.setDown(true);
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['LOOKUP', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        // The settlement is recorded on the term's claim, so a replay of the settled retirement asks nothing.
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual([]);
      }),
    );

    suite.effect('another identity settles the fence of an already retired term without a second effect', () =>
      Effect.gen(function* alreadyRetired() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        yield* s.retire(term, randomUUID());
        s.reset();
        const before = yield* s.retiredEvents();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        expect((yield* s.retiredEvents()) - before).toBe(0);
      }),
    );

    suite.effect('a retired term with no live reservation at the owner stays pending', () =>
      Effect.gen(function* retiredWithoutFence() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        // The owner never committed, so the Catalog has not recorded the retirement as settled.
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        // A state no governed operation produces: only the fail-closed answer is asserted here.
        yield* s.adminSql`update commerce_customer_context.payment_term_retirement_reservations
          set lifecycle = 'RELEASED' where payment_term_resource_ids @> array[${term.paymentTermRef.resourceId}]::text[]`;
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(s.sent()).toEqual(['LOOKUP']);
      }),
    );

    suite.effect('any later identity clears the RESERVED fence a failed release left behind', () =>
      Effect.gen(function* staleFence() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setReleaseDown(true);
        s.fixture.faultNextTransaction('rollback');
        yield* s.retire(term, randomUUID());
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['RESERVE', 'LOOKUP', 'RELEASE', 'RESERVE', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect('a retirement holds the term from its fence check until its transaction ends', () =>
      Effect.gen(function* holdsTermLock() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        expect(yield* s.termLockable(resourceId)).toBe(true);
        expect(yield* s.tenantLockable).toBe(true);
        let lockableWhileAssessing: boolean | undefined;
        let tenantWhileAssessing: boolean | undefined;
        s.duringAssessment(
          Effect.gen(function* probeLocks() {
            lockableWhileAssessing = yield* s.termLockable(resourceId);
            tenantWhileAssessing = yield* s.tenantLockable;
          }),
        );
        yield* withLifecycleLogHeld((letGo) =>
          Effect.gen(function* held() {
            const retirement = yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope));
            yield* Effect.sleep('2 seconds');
            // The owner calls, the assessment among them, are made with no Catalog lock held; the write transaction then
            // holds the Tenant and the term until it ends.
            expect(lockableWhileAssessing).toBe(true);
            expect(tenantWhileAssessing).toBe(true);
            expect(yield* s.termLockable(resourceId)).toBe(false);
            expect(yield* s.tenantLockable).toBe(false);
            yield* letGo;
            expect(yield* Fiber.join(retirement)).toBe('SUCCESS');
            expect(yield* s.termLockable(resourceId)).toBe(true);
            expect(yield* s.tenantLockable).toBe(true);
          }),
        );
      }),
    );

    suite.effect('the owner lookup finds a live reservation by term or by invocation, with its creation key', () =>
      Effect.gen(function* ownerLookup() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        const invocationId = randomUUID();
        const creationKey = `${invocationId}:attempt:${randomUUID()}`;
        expect(yield* s.direct({ creationKey, operation: 'RESERVE', resourceIds: [resourceId] })).toBe('RESERVED');
        const found = {
          outcome: 'RESERVED',
          payload: {
            creationKey,
            effectiveAt: '2030-01-01T00:00:00.000Z',
            lifecycle: 'RESERVED',
            paymentTermResourceIds: [resourceId],
          },
        };
        expect(yield* s.lookup({ resourceId })).toMatchObject(found);
        // An invocation selects only its own reservation, whatever term is named.
        expect(yield* s.lookup({ creationKey: invocationId, resourceId: randomUUID() })).toMatchObject(found);
        expect(yield* s.lookup({ creationKey: randomUUID(), resourceId })).toMatchObject({ outcome: 'NOT_FOUND' });
        expect(yield* s.lookup({ resourceId: randomUUID() })).toMatchObject({ outcome: 'NOT_FOUND' });
      }),
    );

    suite.effect('resending one correlation id and key across aborted attempts never runs unfenced', () =>
      Effect.gen(function* sameCorrelation() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        const key = randomUUID();
        const correlationId = randomUUID();
        const profileId = yield* s.createProfile();
        s.setGovernance('REJECT');
        for (const attempt of [1, 2]) {
          expect(tagOf(yield* s.retire(term, key, { correlationId }))).toBe('PaymentTermAffectedUseAssessmentRejected');
          expect((yield* s.reservations(resourceId)).length).toBe(attempt);
        }
        s.setGovernance('VERIFY');
        let landed = 'NOT_ATTEMPTED';
        s.duringAssessment(
          s.grant({ from: BEYOND_FROM, profileId, resourceId, to: BEYOND_TO }).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                landed = Result.isSuccess(result) ? 'GRANTED' : 'REFUSED';
              }),
            ),
          ),
        );
        expect(tagOf(yield* s.retire(term, key, { correlationId }))).toBe('SUCCESS');
        expect(landed).toBe('REFUSED');
      }),
    );

    suite.effect(
      "a reservation that is not provably this attempt's own refuses the attempt before any assessment",
      () =>
        Effect.gen(function* foreignReservation() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          const { resourceId } = term.paymentTermRef;
          const key = randomUUID();
          s.setGovernance('REJECT');
          expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermAffectedUseAssessmentRejected');
          // Another retirement of the same term now holds the live fence.
          expect(yield* s.direct({ operation: 'RESERVE', resourceIds: [resourceId] })).toBe('RESERVED');
          s.setGovernance('VERIFY');
          let assessed = false;
          s.duringAssessment(
            Effect.sync(() => {
              assessed = true;
            }),
          );
          expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
          expect(assessed).toBe(false);
          // Nothing foreign was released, nothing was committed.
          expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED', 'RESERVED'] });
        }),
    );

    suite.effect('a long caller correlation id and a lost RESERVE acknowledgement leave exactly one reservation', () =>
      Effect.gen(function* reserveRobustness() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const other = yield* s.createTerm();
        // The caller's correlation id is not part of any owner key.
        expect(tagOf(yield* s.retire(term, randomUUID(), { correlationId: 'c'.repeat(190) }))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        s.arm({ mode: 'LOST_ACK', operation: 'RESERVE' });
        expect(tagOf(yield* s.retire(other, randomUUID()))).toBe('SUCCESS');
        expect(yield* observe(other)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('a replay of a settled retirement answers its saved reply', () =>
      Effect.gen(function* settledReplay() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('a replay of a settled retirement is answered from its saved reply while the owner is down', () =>
      Effect.gen(function* settledReplayOwnerDown() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        const events = yield* s.retiredEvents();
        s.reset();
        s.setDown(true);
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual([]);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        expect(yield* s.retiredEvents()).toBe(events);
      }),
    );

    suite.effect('a replay still settles a retirement the owner has not yet committed, while it is down or later', () =>
      Effect.gen(function* unsettledReplay() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        // Nothing was recorded as settled, so an owner outage is still answered as pending work.
        s.reset();
        s.setDown(true);
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect(
      'a lost commit acknowledgement leaves the retirement settled and its replay answers the saved reply',
      () =>
        Effect.gen(function* lostCommitAcknowledgement() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          const key = randomUUID();
          s.fixture.faultNextTransaction('lost-ack');
          expect(tagOf(yield* s.retire(term, key))).toBe('ActionCommitIndeterminate');
          // The Catalog committed and the hook settled the reservation before the caller learned the outcome.
          expect(s.sent()).toEqual(['RESERVE', 'COMMIT']);
          expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
          const events = yield* s.retiredEvents();
          s.reset();
          s.setDown(true);
          expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
          expect(s.sent()).toEqual([]);
          expect(yield* s.retiredEvents()).toBe(events);
        }),
    );

    suite.effect('a RESERVE the owner never applied creates no fence when its attempt is rolled back', () =>
      Effect.gen(function* unappliedReserve() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        // The RESERVE and both of its retries never reach the owner, so its answer is unknown.
        s.setDroppedReserves(3);
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        // The cleanup asks for the reservation by its key and finds none; it never reserves the active term anew.
        expect(s.sent()).toEqual(['RESERVE', 'RESERVE', 'RESERVE', 'LOOKUP']);
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: [] });
        // A later attempt on the term is not blocked.
        s.reset();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
      }),
    );

    suite.effect('a request interrupted before its transaction releases the reservation it took', () =>
      Effect.gen(function* interruptedAttempt() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const reserved = yield* Deferred.make<boolean>();
        const replyGate = yield* Deferred.make<boolean>();
        // The owner applied the RESERVE and its reply is held back: the request is interrupted with the answer unknown.
        s.afterReserve(Deferred.succeed(reserved, true).pipe(Effect.andThen(Deferred.await(replyGate))));
        const attempt = yield* Effect.forkChild(s.retire(term, randomUUID()));
        yield* Deferred.await(reserved);
        yield* Fiber.interrupt(attempt);
        yield* Deferred.succeed(replyGate, true);
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        expect(s.sent()).toEqual(['RESERVE', 'LOOKUP', 'RELEASE']);
        // Nothing blocks the next attempt on the term.
        s.reset();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
      }),
    );

    suite.effect(
      'a release that fails after a terminal abort is retried, and any later attempt on the term clears it',
      () =>
        Effect.gen(function* abortedUnreleased() {
          const s = yield* Scenario;
          s.reset();
          const term = yield* s.createTerm();
          // One lost release request is retried inside the hook.
          s.arm({ mode: 'DROP_REQUEST', operation: 'RELEASE' });
          expect(tagOf(yield* s.retire(term, randomUUID(), { inUse: true }))).toBe('PaymentTermInUse');
          expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
          // An outage outlasts the retries: the owner stays RESERVED, the caller's answer is terminal and its key is not resent.
          const other = yield* s.createTerm();
          s.setReleaseDown(true);
          expect(tagOf(yield* s.retire(other, randomUUID(), { inUse: true }))).toBe('PaymentTermInUse');
          expect(yield* observe(other)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
          // A fresh identity first releases what the aborted attempt left, then retires.
          s.setReleaseDown(false);
          expect(tagOf(yield* s.retire(other, randomUUID()))).toBe('SUCCESS');
          expect(yield* observe(other)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
        }),
    );

    suite.effect('a RESERVE whose replies are all lost is found again and released', () =>
      Effect.gen(function* reserveReplyLost() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setLostReserveReplies(3);
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        // The owner applied it both times: the attempt's own key finds it again and the hook releases it.
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
      }),
    );

    suite.effect('a restarted runtime settles a committed retirement from the owner reservation', () =>
      Effect.gen(function* restartedRuntime() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        yield* s.restart();
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['LOOKUP', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('no Catalog lock is held while Customer Context is called, lost replies included', () =>
      Effect.gen(function* unlockedOwnerCalls() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setLostReserveReplies(2);
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        const refused = yield* s.createTerm();
        expect(tagOf(yield* s.retire(refused, randomUUID(), { inUse: true }))).toBe('PaymentTermInUse');
        expect(s.sent()).toEqual(['RESERVE', 'RESERVE', 'RESERVE', 'COMMIT', 'RESERVE', 'RELEASE']);
        expect(s.lockedCalls()).toEqual([]);
        // Replays of one key leave exactly one reservation.
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('an attempt a later one took over before its transaction retires nothing', () =>
      Effect.gen(function* superseded() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        let later = 'NOT_RUN';
        // The first attempt holds its reservation but has not begun its transaction when a later one runs.
        s.afterReserve(
          s.retire(term, randomUUID(), { inUse: true }).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                later = tagOf(result);
              }),
            ),
          ),
        );
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(later).toBe('PaymentTermInUse');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED', 'RELEASED'] });
      }),
    );

    suite.effect('an attempt that lost its claim never releases the later one in progress', () =>
      Effect.gen(function* lostClaim() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const reserved = yield* Deferred.make<boolean>();
        const firstDone = yield* Deferred.make<boolean>();
        let later = Option.none<Fiber.Fiber<string>>();
        // The first attempt has claimed; before its RESERVE lands a second one claims, reserves and pauses.
        s.beforeReserve(
          Effect.gen(function* startLaterAttempt() {
            s.afterReserve(Deferred.succeed(reserved, true).pipe(Effect.andThen(Deferred.await(firstDone))));
            later = Option.some(yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope)));
            yield* Deferred.await(reserved);
          }),
        );
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        yield* Deferred.succeed(firstDone, true);
        expect(Option.isSome(later)).toBe(true);
        if (Option.isSome(later)) {
          expect(yield* Fiber.join(later.value)).toBe('SUCCESS');
        }
        expect(s.sent()).not.toContain('RELEASE');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
      }),
    );

    suite.effect('a later attempt waits for the transaction in progress before it touches the reservation', () =>
      Effect.gen(function* waitingClaim() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const before = yield* s.retiredEvents();
        yield* withLifecycleLogHeld((letGo) =>
          Effect.gen(function* held() {
            const first = yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope));
            // The first attempt is inside its write transaction, holding the term.
            yield* Effect.sleep('2 seconds');
            const later = yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope));
            yield* Effect.sleep('2 seconds');
            const whileFirstWorks = s.sent();
            yield* letGo;
            expect(yield* Fiber.join(first)).toBe('SUCCESS');
            expect(whileFirstWorks).toEqual(['RESERVE']);
            yield* Fiber.join(later);
            expect((yield* observe(term)).reservation).toEqual(['COMMITTED']);
            expect((yield* s.retiredEvents()) - before).toBe(1);
          }),
        );
      }),
    );

    suite.effect('an attempt that waited for a retirement reads the term again and leaves its fence', () =>
      Effect.gen(function* readsAgain() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        let later = Option.none<Fiber.Fiber<string>>();
        // The first has retired the term; its COMMIT is held until the second is done with a RESERVED fence.
        s.beforeCommit(
          Effect.suspend(() => (Option.isSome(later) ? Fiber.join(later.value) : Effect.die('No later attempt'))),
        );
        yield* withLifecycleLogHeld((letGo) =>
          Effect.gen(function* held() {
            const first = yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope));
            yield* Effect.sleep('2 seconds');
            // The second attempt reads the term while the first is still working, and waits to claim it.
            later = Option.some(yield* s.retire(term, randomUUID()).pipe(Effect.map(tagOf), Effect.forkIn(s.scope)));
            yield* Effect.sleep('2 seconds');
            yield* letGo;
            expect(yield* Fiber.join(first)).toBe('SUCCESS');
            expect(s.sent()).not.toContain('RELEASE');
            expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
          }),
        );
      }),
    );

    suite.effect('an identity added after the reservation, which it does not cover, retires nothing', () =>
      Effect.gen(function* uncovered() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const reconciled = yield* s.createTerm();
        s.afterReserve(s.alias(reconciled.paymentTermRef.resourceId, term.paymentTermRef.resourceId));
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RELEASED'] });
      }),
    );

    suite.effect('a composition without the reservation step retires nothing', () =>
      Effect.gen(function* unreserved() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        yield* s.forgetReservationStep();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        yield* s.restart();
        expect(s.sent()).toEqual([]);
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: [] });
      }),
    );

    suite.effect('a request that only parks a proposal takes no reservation', () =>
      Effect.gen(function* parkedProposal() {
        const s = yield* Scenario;
        expect(yield* s.preflightOutcome(true)).toBe('not_applicable');
        expect(yield* s.preflightOutcome(false)).toBe('allowed');
      }),
    );

    suite.effect('two Legal Entities keep their own reservations through a failed release and a restart', () =>
      Effect.gen(function* twoCompanies() {
        const s = yield* Scenario;
        s.reset();
        const company = { legalEntityId: s.secondaryLegalEntityId };
        const first = yield* s.createTerm();
        const second = yield* s.createTerm(s.secondaryLegalEntityId);
        const owners = (term: typeof first) => s.reservationOwners(term.paymentTermRef.resourceId);
        // The first company's attempt is abandoned with its reservation still held.
        s.setReleaseDown(true);
        expect(tagOf(yield* s.retire(first, randomUUID(), { inUse: true }))).toBe('PaymentTermInUse');
        // The second company retires its own term and cannot reach the first one's.
        expect(tagOf(yield* s.retire(second, randomUUID(), company))).toBe('SUCCESS');
        const calls = s.sent().length;
        expect(tagOf(yield* s.retire(first, randomUUID(), company))).toBe('PaymentTermNotFound');
        expect(s.sent()).toHaveLength(calls);
        expect(yield* owners(first)).toEqual([{ legalEntityId: s.fixture.legalEntityId, lifecycle: 'RESERVED' }]);
        expect(yield* owners(second)).toEqual([{ legalEntityId: s.secondaryLegalEntityId, lifecycle: 'COMMITTED' }]);
        yield* s.restart();
        s.reset();
        expect(tagOf(yield* s.retire(first, randomUUID()))).toBe('SUCCESS');
        expect(yield* owners(first)).toEqual([
          { legalEntityId: s.fixture.legalEntityId, lifecycle: 'RELEASED' },
          { legalEntityId: s.fixture.legalEntityId, lifecycle: 'COMMITTED' },
        ]);
        expect(s.lockedCalls()).toEqual([]);
      }),
    );

    suite.effect('an unavailable Customer Context stops only the operation that requires it', () =>
      Effect.gen(function* requiredOwnerOutage() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setDown(true);
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: [] });
        // Creating a term does not require that owner: it commits during the same outage and never calls it.
        const calls = s.sent().length;
        const independent = yield* s.createTerm();
        expect(yield* observe(independent)).toEqual({ catalog: 'ACTIVE', reservation: [] });
        expect(s.sent()).toHaveLength(calls);
      }),
    );
  },
);
