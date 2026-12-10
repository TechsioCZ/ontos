import { randomUUID } from 'node:crypto';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option, Predicate, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { Scenario, ScenarioLive } from '../support/payment-term-retirement-native.fixture.ts';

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
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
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
          expect(Result.isFailure(yield* grant('2040-01-01T00:00:00Z', '2041-01-01T00:00:00Z'))).toBe(true);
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
            s.grant({ from: '2040-01-01T00:00:00Z', profileId, resourceId, to: '2041-01-01T00:00:00Z' }).pipe(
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

    suite.effect('a committed retirement the process forgot is settled from the owner reservation', () =>
      Effect.gen(function* lostLedgerEntry() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const key = randomUUID();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        // A restart, a rolling deploy or a retry on another replica: this process no longer knows the reservation.
        yield* s.loseLedger();
        // While the owner is unavailable nothing is claimed.
        s.reset();
        s.setDown(true);
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RESERVED'] });
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['LOOKUP', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['COMMITTED'] });
        // A replay of the settled retirement with nothing remembered reads the committed state and changes nothing.
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['LOOKUP']);
      }),
    );

    suite.effect('another identity settles the fence of an already retired term without a second effect', () =>
      Effect.gen(function* alreadyRetired() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.arm({ mode: 'DROP_REQUEST', operation: 'COMMIT' });
        yield* s.retire(term, randomUUID());
        yield* s.loseLedger();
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
        expect(tagOf(yield* s.retire(term, key))).toBe('SUCCESS');
        // A state no governed operation produces: only the fail-closed answer is asserted here.
        yield* s.adminSql`update commerce_customer_context.payment_term_retirement_reservations
          set lifecycle = 'RELEASED' where payment_term_resource_ids @> array[${term.paymentTermRef.resourceId}]::text[]`;
        yield* s.loseLedger();
        s.reset();
        expect(tagOf(yield* s.retire(term, key))).toBe('PaymentTermRetirementReservationUnavailable');
        expect(s.sent()).toEqual(['LOOKUP']);
      }),
    );

    suite.effect('any later identity clears the RESERVED fence a failed release left, with nothing remembered', () =>
      Effect.gen(function* staleFence() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        s.setReleaseDown(true);
        s.fixture.faultNextTransaction('rollback');
        yield* s.retire(term, randomUUID());
        expect(yield* observe(term)).toEqual({ catalog: 'ACTIVE', reservation: ['RESERVED'] });
        yield* s.loseLedger();
        s.reset();
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(s.sent()).toEqual(['RESERVE', 'LOOKUP', 'RELEASE', 'RESERVE', 'COMMIT']);
        expect(yield* observe(term)).toEqual({ catalog: 'RETIRED', reservation: ['RELEASED', 'COMMITTED'] });
      }),
    );

    suite.effect('a retirement holds the term from before it reserves until its transaction ends', () =>
      Effect.gen(function* holdsTermLock() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        expect(yield* s.termLockable(resourceId)).toBe(true);
        let lockableWhileAssessing: boolean | undefined;
        s.duringAssessment(
          s.termLockable(resourceId).pipe(
            Effect.tap((lockable) =>
              Effect.sync(() => {
                lockableWhileAssessing = lockable;
              }),
            ),
          ),
        );
        expect(tagOf(yield* s.retire(term, randomUUID()))).toBe('SUCCESS');
        expect(lockableWhileAssessing).toBe(false);
        expect(yield* s.termLockable(resourceId)).toBe(true);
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
          s.grant({ from: '2040-01-01T00:00:00Z', profileId, resourceId, to: '2041-01-01T00:00:00Z' }).pipe(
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

    suite.effect("an earlier attempt's hook never releases the reservation a later attempt of the same key took", () =>
      Effect.gen(function* lateHook() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        const invocationId = randomUUID();
        const first = yield* s.freshScope();
        const second = yield* s.freshScope();
        yield* s.reserveAs(first, term, invocationId);
        // The second attempt takes the lock before the first one's hook runs: it releases the first reservation
        // and reserves its own.
        yield* s.reserveAs(second, term, invocationId);
        expect(lifecycles(yield* s.reservations(resourceId))).toEqual(['RELEASED', 'RESERVED']);
        yield* s.hookAs(first, term, invocationId, 'DefinitelyUncommitted');
        expect(lifecycles(yield* s.reservations(resourceId))).toEqual(['RELEASED', 'RESERVED']);
        yield* s.hookAs(second, term, invocationId, 'DefinitelyUncommitted');
        expect(lifecycles(yield* s.reservations(resourceId))).toEqual(['RELEASED', 'RELEASED']);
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

    suite.effect("another company's attempt releases an aborted reservation under the company that made it", () =>
      Effect.gen(function* abortedByAnotherCompany() {
        const s = yield* Scenario;
        s.reset();
        const term = yield* s.createTerm();
        const { resourceId } = term.paymentTermRef;
        const first = yield* s.freshScope();
        const second = { ...(yield* s.freshScope()), legalEntityId: s.secondaryLegalEntityId };
        const invocation = randomUUID();
        s.setReleaseDown(true);
        yield* s.reserveAs(first, term, invocation);
        yield* s.hookAs(first, term, invocation, 'DefinitelyUncommitted').pipe(Effect.ignore);
        expect(yield* s.reservationOwners(resourceId)).toEqual([
          { legalEntityId: s.fixture.legalEntityId, lifecycle: 'RESERVED' },
        ]);
        s.reset();
        // An attempt of the second company that names the same term identity, as an alias would.
        yield* s.reserveAs(second, term, randomUUID());
        expect(s.sent()).toEqual(['RELEASE', 'RESERVE']);
        expect(yield* s.reservationOwners(resourceId)).toEqual([
          { legalEntityId: s.fixture.legalEntityId, lifecycle: 'RELEASED' },
          { legalEntityId: s.secondaryLegalEntityId, lifecycle: 'RESERVED' },
        ]);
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
