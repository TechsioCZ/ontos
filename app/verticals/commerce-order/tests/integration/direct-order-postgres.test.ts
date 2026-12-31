import {
  PrivacyMeasureSchema,
  PrivacyOwnerCoverageResultSchema,
  PrivacyOwnerExecutionOutcomeSchema,
} from '@app/shared-contracts';
import { CommitDirectSchema, DirectBindingSchema } from '../../shared/domain/direct-order.ts';
import type { CommitDirect } from '../../shared/domain/direct-order.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { findPostgresFailure } from '@app/core-runtime';
import { Layer, DateTime, Deferred, Effect, Fiber, Option, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { blockedOrderDeletion, orderCopyInventory, orderPrivacyCoverage } from '../../src/services/order-privacy.ts';
import { orderMarketAffectedUseService } from '../../src/services/market-affected-use.service.ts';
import { orderStaffRecordsOf } from '../../src/services/order-staff-records.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { withTaxPurchaser } from '../support/accepted-commercial.ts';
import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { inScope, OrderRecordsDatabase, orderRecordsLayer } from '../support/order-records-database.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';

import { actor, freshScope, history, request, scopeOf, uuid } from '../support/direct-order-database.ts';
import type { Scope } from '../support/direct-order-database.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const staff = (scope: Scope, id: string) => inScope(scope, (tx) => orderStaffRecordsOf(tx).byId(id));

const actualCommitScenario = Effect.gen(function* actualCommit() {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const scope = yield* freshScope;
  const ready = Effect.fn('DirectOrderTest.ready')(function* ready(
    key: string,
    inventory: Partial<CommitDirect['proofs']['items'][number]['inventory']>,
  ) {
    const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', key);
    const proofs = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.proofs))({
      ...commit.proofs,
      items: commit.proofs.items.map((item) => ({ ...item, inventory: { ...item.inventory, ...inventory } })),
    });
    const submission = yield* submissionFor(prepare.bundle);
    yield* request(scope, (s) => s.receive(submission));
    yield* request(scope, (s) => s.prepare(prepare));
    return { ...commit, proofs };
  });
  // Established at :57 after its Confirmation lapsed at :56: refused before anything is retained.
  const late = yield* ready('late', {
    confirmationExpiresAt: DateTime.subtract(now, { seconds: 4 }),
    confirmationIssuedAt: DateTime.subtract(now, { seconds: 6 }),
  });
  expect(yield* request(scope, (s) => s.record(late.proofs)).pipe(Effect.flip)).toMatchObject({
    code: 'order_commitment_conflict',
  });
  const lapsing = yield* ready('lapsing', {});
  const boundary = yield* ready('boundary', { expiresAt: DateTime.add(now, { seconds: 21 }) });
  for (const input of [lapsing, boundary]) {
    yield* request(scope, (s) => s.record(input.proofs));
  }
  // At +21 s the Confirmation (+20 s) has lapsed and the shortened Protection ends exactly now.
  yield* TestClock.adjust('21 seconds');
  expect((yield* request(scope, (s) => s.commit(lapsing))).result.status).toBe('COMMITTED');
  expect(yield* request(scope, (s) => s.commit(boundary)).pipe(Effect.flip)).toMatchObject({
    code: 'order_commitment_ineligible',
  });
  expect(yield* request(scope, (s) => s.outcome(boundary.binding))).toMatchObject({ status: 'READY' });
  expect(yield* request(scope, (s) => s.outcome(late.binding))).toMatchObject({ status: 'READY' });
  expect(yield* history(scope)).toHaveLength(1);
});

const interleavingScenario = Effect.fnUntraced(function* interleaving(first: 'close' | 'commit' | 'expire') {
  const scope = yield* freshScope;
  const { admin } = yield* OrderRecordsDatabase;
  yield* TestClock.setTime(1_800_000_000_000);
  const { commit, prepare } = yield* directOrderInput(scope);
  const submission = yield* submissionFor(prepare.bundle);
  yield* request(scope, (s) => s.receive(submission));
  yield* request(scope, (s) => s.prepare(prepare));
  yield* request(scope, (s) => s.record(commit.proofs));
  const locked = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<boolean>();
  const holding = yield* request(scope, (s) =>
    Effect.gen(function* hold() {
      if (first === 'commit') {
        yield* s.commit(commit);
      } else if (first === 'close') {
        yield* s.close(commit);
      } else {
        yield* s.prepare(prepare);
      }
      yield* Deferred.succeed(locked, true);
      yield* Deferred.await(release);
    }),
  ).pipe(Effect.forkChild);
  yield* Deferred.await(locked);
  const waiting = yield* (
    first === 'commit'
      ? request(scope, (s) => s.close(commit))
      : request(scope, (s) => s.commit(commit)).pipe(Effect.flip)
  ).pipe(Effect.forkChild);
  const blocked = yield* admin
    .unsafe<{ blocked: boolean }>(`select exists(select 1 from pg_stat_activity
          where datname=current_database() and wait_event_type='Lock' and query like '%commitment_attempts%for update%') as blocked`)
    .pipe(Effect.repeat({ times: 1000, until: (rows) => rows[0]?.blocked === true }));
  expect(blocked[0]?.blocked).toBe(true);
  if (first === 'expire') {
    yield* TestClock.adjust('65 seconds');
  }
  yield* Deferred.succeed(release, true);
  yield* Fiber.join(holding);
  const finished = yield* Fiber.join(waiting);
  if (first === 'expire') {
    expect(finished).toMatchObject({ code: 'order_commitment_ineligible' });
  }
  if (first === 'commit') {
    expect(finished).toMatchObject({ status: 'COMMITTED' });
  }
  const outcome = yield* request(scope, (s) => s.outcome(commit.binding));
  expect(outcome.status).toBe({ close: 'CLOSED', commit: 'COMMITTED', expire: 'READY' }[first]);
  expect(yield* history(scope)).toHaveLength(first === 'commit' ? 1 : 0);
});

it.layer(Layer.merge(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), standInDatabaseClock), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect(
    'reports blocked deletion for the immutable Bundle, commit and proof copies without claiming complete coverage',
    () =>
      Effect.gen(function* immutableCopies() {
        const { admin } = yield* OrderRecordsDatabase;
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        const { binding, proofs } = commit;
        const { legalEntityId, tenantId } = binding;
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(proofs));
        const { result } = yield* request(scope, (s) => s.commit(commit));
        const orderId = result.orderRef.resourceId;
        const copies = [
          [
            'bundle',
            binding.bundleId,
            'delete from commerce_order.acceptance_bundles where tenant_id=$1 and bundle_id=$2',
          ],
          ['commit', orderId, 'delete from commerce_order.committed_orders where tenant_id=$1 and order_id=$2'],
          [
            'submission',
            binding.submissionId,
            'delete from commerce_order.order_submissions where tenant_id=$1 and submission_id=$2',
          ],
          [
            'proofs',
            proofs.requestId,
            'delete from commerce_order.finalization_intents where tenant_id=$1 and intent_id=$2',
          ],
        ] as const;
        for (const [, ref, statement] of copies) {
          const denied = yield* admin.unsafe(statement, [tenantId, ref]).pipe(Effect.flip);
          expect(Option.map(findPostgresFailure(denied), ({ constraint }) => constraint)).toEqual(
            Option.some('order_immutable_commitment_ck'),
          );
        }
        expect(yield* request(scope, (s) => s.commit(commit))).toEqual({ first: false, result });
        expect(yield* history(scope)).toMatchObject([{ bundle: prepare.bundle }]);
        const stored = yield* admin`select data, result from commerce_order.finalization_intents
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and attempt_id=${binding.attemptId}`;
        expect(stored).toEqual([
          {
            data: { binding, expectedRevision: proofs.expectedRevision, version: proofs.version },
            result: yield* Schema.encodeEffect(CommitDirectSchema.fields.proofs)(proofs),
          },
        ]);
        const confirmedAt = DateTime.formatIso(yield* DateTime.now);
        const measure = yield* Schema.decodeUnknownEffect(PrivacyMeasureSchema)({
          expectedEvidenceRefs: [],
          idempotencyKey: 'delete-1',
          intendedOutcome: 'DELETE',
          measureRef: 'measure-1',
          preconditionRefs: [],
          requestedAt: confirmedAt,
          scope: {
            controllerRef: legalEntityId,
            ownerCapability: 'commerce.order',
            requestedScopePartRefs: Object.keys(orderCopyInventory),
            requestedScopeRef: orderId,
            subject: { _tag: 'ANONYMOUS_PRIVACY_CONTEXT', contextRef: 'context-1' },
            tenantId,
            trustedLookupRefs: [orderId],
          },
          sourceDecisionRef: 'decision-1',
          sourceDecisionRevision: '1',
          targetContentRefs: [binding.bundleId, orderId, `data:${proofs.requestId}`, `result:${proofs.requestId}`],
        });
        const assess = (owner: Scope, requestedScopePartRefs = measure.scope.requestedScopePartRefs) =>
          inScope(owner, (tx) => orderPrivacyCoverage(tx, { ...measure.scope, requestedScopePartRefs }));
        const coverage = yield* assess(scope);
        expect(Schema.is(PrivacyOwnerCoverageResultSchema)(coverage)).toBe(true);
        expect(coverage).toMatchObject({ contentStatus: 'FOUND', coverageStatus: 'PARTIAL' });
        expect(coverage.coverageParts.map((part) => part.scopeRef)).toEqual(Object.keys(orderCopyInventory));
        expect(
          Object.fromEntries(coverage.coverageParts.map((part) => [part.scopeRef, part.foundContentRefs])),
        ).toEqual({
          attempt: [binding.attemptId],
          bundle: [binding.bundleId],
          commit: [orderId],
          events: [],
          history: [`history:${binding.attemptId}:1`, `history:${binding.attemptId}:2`],
          index: [],
          proofs: [`result:${proofs.requestId}`],
          requests: [`data:${proofs.requestId}`],
          responses: [],
          retained: [],
          sources: [],
          submission: [`submission:${submission.submission.reviewId}`, `submission:${binding.submissionId}`],
        });
        expect(yield* assess(scope, ['bundle', 'commit', 'requests', 'proofs'])).toMatchObject({
          contentStatus: 'FOUND',
          coverageStatus: 'COMPLETE',
        });
        const retained = yield* assess(scope, ['retained']);
        expect(retained).toMatchObject({ contentStatus: 'NO_DATA', coverageStatus: 'COMPLETE' });
        expect(Schema.is(PrivacyOwnerCoverageResultSchema)(retained)).toBe(true);
        yield* admin`insert into commerce_order.order_cancellations
          (tenant_id, legal_entity_id, order_id, invocation_id, dispatch_revision, line_id, previously_cancelled, principal_id, quantity, reason, shipped, unit)
          values (${tenantId}, ${legalEntityId}, ${orderId}, 'cancel-1', '1', 'line-1', 0, ${actor.principalId}, 1, 'private reason', 0, 'pcs')`;
        expect(yield* assess(scope, ['retained'])).toMatchObject({
          contentStatus: 'FOUND',
          coverageParts: [{ foundContentRefs: ['cancellations:cancel-1'] }],
          coverageStatus: 'COMPLETE',
        });
        for (const unresolved of [
          yield* assess(scope, ['responses', 'index', 'unknown']),
          yield* assess(scopeOf(tenantId, yield* uuid)),
          yield* assess(scopeOf(yield* uuid, legalEntityId)),
        ]) {
          expect(unresolved).toMatchObject({
            contentStatus: 'UNKNOWN',
            coverageStatus: 'INDETERMINATE',
            evidenceRefs: [],
          });
          expect(Schema.is(PrivacyOwnerCoverageResultSchema)({ ...unresolved, contentStatus: 'NO_DATA' })).toBe(false);
        }
        const outcome = blockedOrderDeletion(measure, yield* DateTime.now, 'outcome-1');
        expect(Schema.is(PrivacyOwnerExecutionOutcomeSchema)(outcome)).toBe(true);
        expect(
          blockedOrderDeletion({ ...measure, intendedOutcome: 'RECTIFY' }, yield* DateTime.now, 'other'),
        ).toBeUndefined();
        expect(measure.intendedOutcome).toBe('DELETE');
        expect(outcome).toMatchObject({
          affectedContentRefs: [],
          remainingContentRefs: measure.targetContentRefs,
          sourceDecisionRef: measure.sourceDecisionRef,
          sourceDecisionRevision: measure.sourceDecisionRevision,
          status: 'BLOCKED',
        });
      }),
  );

  suite.effect('counts a direct purchase as a live Market use until commitment and as history thereafter', () =>
    Effect.gen(function* marketUse() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      const evaluatedAt = yield* DateTime.now;
      const { market, tenantId } = prepare.bundle.purchase;
      const assess = () =>
        inScope(scope, (tx) =>
          orderMarketAffectedUseService(tx, scope).read({
            evaluatedAt,
            marketRef: {
              moduleId: market.owner,
              resourceId: market.id,
              resourceType: 'commerce.market-catalog.market',
              tenantId,
            },
            tenantId,
          }),
        );
      yield* request(scope, (s) => s.prepare(prepare));
      expect(yield* assess()).toMatchObject({ liveUses: { count: 1 }, retainedHistory: { count: 0 } });
      yield* request(scope, (s) => s.record(commit.proofs));
      yield* request(scope, (s) => s.commit(commit));
      expect(yield* assess()).toMatchObject({ liveUses: { count: 0 }, retainedHistory: { count: 1 } });
    }),
  );

  for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
    suite.effect(`retains the accepted ${kind} purchase across concurrent retries and subsequent reads`, () =>
      Effect.gen(function* retry() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, kind);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        const { binding } = prepare;
        const ready = yield* Effect.all(
          [request(scope, (s) => s.prepare(prepare)), request(scope, (s) => s.prepare(prepare))],
          { concurrency: 2 },
        );
        for (const result of ready) {
          expect(result).toMatchObject({ revision: commit.expectedRevision, status: 'READY' });
        }
        yield* request(scope, (s) => s.record(commit.proofs));
        const [left, right] = yield* Effect.all(
          [request(scope, (s) => s.commit(commit)), request(scope, (s) => s.commit(commit))],
          { concurrency: 2 },
        );
        expect(left.first).not.toBe(right.first);
        const changed = { ...commit, authority: { ...commit.authority, decision: 'REVOKED' as const } };
        expect(yield* request(scope, (s) => s.commit(changed)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        expect(left.result).toEqual(right.result);
        const { result } = left;
        expect(result.orderNumber).toBe('0000000001');
        expect(yield* request(scope, (s) => s.outcome(binding))).toMatchObject(result);
        yield* request(scope, (s) => s.record(commit.proofs));
        expect(yield* request(scope, (s) => s.close(commit))).toMatchObject(result);
        expect(yield* history(scope)).toMatchObject([
          { bundle: prepare.bundle, orderNumber: result.orderNumber, orderRef: result.orderRef },
        ]);
        const rows = yield* staff(scope, result.orderRef.resourceId);
        expect(rows[0]?.record.lines[0]).not.toHaveProperty('membership');
        expect(rows).toMatchObject([
          {
            legalEntityId: scope.legalEntityId,
            record: {
              invoiceAddress: prepare.bundle.purchase.invoiceRecipient.address,
              lines: [
                {
                  lineId: 'line-1',
                  name: 'Stůl',
                  occurrenceId: 'occurrence-1',
                  publishedLineValue: { amount: '1000', currency: 'CZK' },
                  quantity: '1',
                  unit: 'pcs',
                },
              ],
              number: result.orderNumber,
              orderRef: result.orderRef,
              payable: { amount: '1309', currency: 'CZK' },
              paymentMethod: 'ONLINE_GATEWAY',
              purchaseValue: prepare.bundle.commercial.purchaseValue.monetaryAmount,
              storefrontId: prepare.bundle.purchase.storefrontId,
            },
          },
        ]);
        const { admin } = yield* OrderRecordsDatabase;
        const failure = yield* admin
          .unsafe("update commerce_order.acceptance_bundles set snapshot='{}' where bundle_id=$1", [binding.bundleId])
          .pipe(Effect.flip);
        expect(Option.map(findPostgresFailure(failure), ({ constraint }) => constraint)).toEqual(
          Option.some('order_immutable_commitment_ck'),
        );
        expect(yield* staff(scope, result.orderRef.resourceId)).toEqual(rows);
        expect(yield* history(scope)).toMatchObject([{ bundle: prepare.bundle }]);
      }),
    );
  }

  for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
    suite.effect(`refuses a second attempt even after closing the original ${kind} attempt`, () =>
      Effect.gen(function* closure() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, kind);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        yield* request(scope, (s) => s.prepare(prepare));
        const conflict = {
          ...prepare,
          binding: { ...prepare.binding, attemptId: DirectBindingSchema.fields.attemptId.make(yield* uuid) },
        };
        yield* request(scope, (s) => s.prepare(conflict)).pipe(Effect.flip);
        const other = yield* directOrderInput(scope, 'GUEST', 'two');
        yield* request(scope, (s) => s.prepare({ ...prepare, bundle: other.prepare.bundle })).pipe(Effect.flip);
        yield* request(scope, (s) => s.record(commit.proofs));
        expect(yield* request(scope, (s) => s.close(commit))).toMatchObject({ status: 'CLOSED' });
        yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip);
        expect(yield* request(scope, (s) => s.outcome(prepare.binding))).toMatchObject({ status: 'CLOSED' });
        expect(yield* history(scope)).toEqual([]);
        expect(yield* request(scope, (s) => s.prepare(conflict)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip);
      }),
    );
  }

  suite.effect('refuses missing, substituted and cross-purchase guarantees or an understated value', () =>
    Effect.gen(function* proofIdentity() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      const other = yield* directOrderInput(scope, 'GUEST', 'two');
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip);
      yield* request(scope, (s) => s.record(commit.proofs));
      const replaced = { ...commit.proofs, payment: { ...commit.proofs.payment, amountMinor: 19_900 } };
      const lower = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.purchaseValue))({
        ...commit.purchaseValue,
        monetaryAmount: { ...commit.purchaseValue.monetaryAmount, amount: '199' },
      });
      for (const changed of [
        { ...commit, authority: { ...commit.authority, decision: 'REVOKED' as const } },
        { ...commit, authority: { ...commit.authority, expectedRevision: 2 } },
        { ...commit, authority: { ...commit.authority, protectedThroughCommit: false } },
        { ...commit, proofs: replaced },
        { ...commit, proofs: other.commit.proofs },
        { ...commit, purchaseValue: lower },
      ]) {
        yield* request(scope, (s) => s.commit(changed)).pipe(Effect.flip);
      }
      yield* request(scope, (s) =>
        s.record({
          ...commit.proofs,
          proofSetId: other.commit.proofs.proofSetId,
          requestId: other.commit.proofs.requestId,
        }),
      ).pipe(Effect.flip);
      expect(yield* request(scope, (s) => s.outcome(commit.binding))).toMatchObject({ status: 'READY' });
      expect(yield* history(scope)).toEqual([]);
    }),
  );

  // #2157/#2160, ADR-0026: one Reservation, Confirmation and Protection cover every line, and the Set and each
  // required component carry their own Assortment proof. A split or incomplete set is never retained.
  suite.effect('commits several lines and a Set from one Reservation and retains each constituent proof', () =>
    Effect.gen(function* oneReservation() {
      const { admin } = yield* OrderRecordsDatabase;
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope, 'RETAIL', 'mixed', 'GROSS');
      const { binding, proofs } = commit;
      const [fabric] = proofs.items;
      const set = yield* Effect.orDie(Effect.fromNullishOr(proofs.items[1]));
      const [component] = yield* Effect.orDie(Effect.fromNullishOr(set.components));
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      yield* request(scope, (s) => s.prepare(prepare));
      for (const line of [
        { ...set, inventory: { ...set.inventory, proofId: 'protection-2', reservationId: 'reservation-2' } },
        { ...set, inventory: { ...set.inventory, confirmationId: 'confirmation-2' } },
        Struct.omit(set, ['components']),
        { ...set, components: [{ ...component, proofId: fabric.assortment.proofId }] },
      ]) {
        const refused = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.proofs))({
          ...proofs,
          items: [fabric, line],
        });
        expect(yield* request(scope, (s) => s.record(refused)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
      }
      expect(yield* request(scope, (s) => s.outcome(binding))).toMatchObject({ status: 'READY' });
      yield* request(scope, (s) => s.record(proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      expect(result.status).toBe('COMMITTED');
      const stored = yield* admin`select result from commerce_order.finalization_intents
        where tenant_id=${binding.tenantId} and attempt_id=${binding.attemptId} and stage='PROOF'`;
      expect(stored).toEqual([{ result: yield* Schema.encodeEffect(CommitDirectSchema.fields.proofs)(proofs) }]);
      expect(new Set(proofs.items.map(({ inventory }) => inventory.reservationId)).size).toBe(1);
      expect(yield* history(scope)).toMatchObject([{ bundle: prepare.bundle, orderRef: result.orderRef }]);
    }),
  );

  // #2158/#2163/#2167: each guarantee is judged at the actual write after the clock moved, never at T or at record
  // time. Protection established inside its Confirmation outlives that Confirmation; its own end is exclusive.
  suite.effect('judges Inventory Protection at the actual commit and keeps one established in time', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) => actualCommitScenario.pipe(Effect.provideContext(clock))),
  );

  for (const first of ['commit', 'close', 'expire'] as const) {
    suite.effect(`serializes a waiting request when ${first} wins the Attempt lock`, () =>
      Effect.flatMap(Layer.build(TestClock.layer()), (clock) =>
        interleavingScenario(first).pipe(Effect.provideContext(clock)),
      ),
    );
  }

  suite.effect('admits only one of two concurrent attempt identities for the same guest submission', () =>
    Effect.gen(function* competingAttempts() {
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      const competing = {
        ...prepare.binding,
        attemptId: DirectBindingSchema.fields.attemptId.make(yield* uuid),
        bundleId: DirectBindingSchema.fields.bundleId.make(yield* uuid),
      };
      const { admin } = yield* OrderRecordsDatabase;
      const inserted = yield* Deferred.make<boolean>();
      const contender = yield* Deferred.await(inserted).pipe(
        Effect.andThen(request(scope, (s) => s.prepare({ ...prepare, binding: competing }))),
        Effect.flip,
        Effect.forkChild,
      );
      const waitForInsert = admin<{ blocked: boolean }>`select exists(select 1 from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock'
              and query ilike '%order_submissions%for update%') as blocked`.pipe(
        Effect.repeat({ times: 1000, until: (rows) => rows[0]?.blocked === true }),
      );
      // Hold the winner uncommitted. Separate Bundle keys force contention on the submission itself.
      const winner = yield* request(scope, (s) =>
        Effect.gen(function* holdSubmission() {
          const result = yield* s.prepare(prepare);
          yield* Deferred.succeed(inserted, true);
          const waiting = yield* waitForInsert;
          expect(waiting[0]?.blocked).toBe(true);
          return result;
        }),
      );
      expect(winner).toEqual({ revision: 1, status: 'READY' });
      expect(yield* Fiber.join(contender)).toMatchObject({ code: 'order_commitment_conflict' });
      expect(yield* request(scope, (s) => s.outcome(prepare.binding))).toEqual(winner);
      expect(yield* request(scope, (s) => s.outcome(competing))).toEqual({ status: 'UNKNOWN' });
    }),
  );

  suite.effect('retries a failed attempt with a new proof revision and keeps the accepted result after expiry', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) =>
      Effect.gen(function* retryable() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        const { binding, proofs } = commit;
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(proofs));
        const failed = yield* request(scope, (s) => s.fail(commit));
        expect(failed).toEqual({ revision: 2, status: 'RETRYABLE' });
        expect(yield* request(scope, (s) => s.outcome(binding))).toEqual(failed);
        expect(yield* request(scope, (s) => s.commit(commit)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        const revised = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema))({
          ...commit,
          authority: { ...commit.authority, expectedRevision: 2 },
          expectedRevision: 2,
          proofs: {
            ...proofs,
            expectedRevision: 2,
            proofSetId: 'replacement-proofs',
            requestId: 'replacement-request',
          },
        });
        for (const reused of [{ proofSetId: proofs.proofSetId }, { requestId: proofs.requestId }]) {
          expect(
            yield* request(scope, (s) => s.record({ ...revised.proofs, ...reused })).pipe(Effect.flip),
          ).toMatchObject({
            code: 'order_commitment_conflict',
          });
        }
        for (const change of [
          { reservationId: 'other' },
          { confirmationId: 'other' },
          { proofId: 'other' },
          { confirmationExpiresAt: DateTime.add(yield* DateTime.now, { seconds: 21 }) },
        ]) {
          const replacement = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.proofs))({
            ...revised.proofs,
            items: revised.proofs.items.map((item) => ({ ...item, inventory: { ...item.inventory, ...change } })),
          });
          expect(yield* request(scope, (s) => s.record(replacement)).pipe(Effect.flip)).toMatchObject({
            code: 'order_commitment_conflict',
          });
        }
        yield* request(scope, (s) => s.record(revised.proofs));
        const { result } = yield* request(scope, (s) => s.commit(revised));
        yield* TestClock.adjust('3 minutes');
        expect(yield* request(scope, (s) => s.fail(revised))).toEqual(result);
        expect(yield* request(scope, (s) => s.outcome(binding))).toEqual(result);
        expect(yield* request(scope, (s) => s.commit(revised))).toEqual({ first: false, result });
        expect(yield* history(scope)).toMatchObject([{ bundle: prepare.bundle, orderRef: result.orderRef }]);
      }).pipe(Effect.provideContext(clock)),
    ),
  );

  suite.effect('continues the same seller sequence across a new year and a different channel', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) =>
      Effect.gen(function* sellerSequence() {
        const scope = yield* freshScope;
        yield* TestClock.setTime(Date.parse('2026-12-31T12:00:00Z'));
        for (const [channel, number] of [
          ['web', '0000000001'],
          ['mobile', '0000000002'],
        ] as const) {
          const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', channel, 'card', channel);
          const submission = yield* submissionFor(prepare.bundle);
          yield* request(scope, (s) => s.receive(submission));
          yield* request(scope, (s) => s.prepare(prepare));
          yield* request(scope, (s) => s.record(commit.proofs));
          expect((yield* request(scope, (s) => s.commit(commit))).result.orderNumber).toBe(number);
          yield* TestClock.adjust('1 day');
        }
      }).pipe(Effect.provideContext(clock)),
    ),
  );

  suite.effect('rolls back the order and its number before racing two independent purchases', () =>
    Effect.gen(function* rollback() {
      const scope = yield* freshScope;
      const one = yield* directOrderInput(scope);
      const two = yield* directOrderInput(scope, 'GUEST', 'two');
      for (const input of [one, two]) {
        const submission = yield* submissionFor(input.prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        yield* request(scope, (s) => s.prepare(input.prepare));
        yield* request(scope, (s) => s.record(input.commit.proofs));
      }
      const failure = yield* request(scope, (s) =>
        s.commit(one.commit).pipe(Effect.andThen(Effect.fail('rollback'))),
      ).pipe(Effect.flip);
      expect(failure).toBe('rollback');
      expect(yield* history(scope)).toEqual([]);
      expect(yield* request(scope, (s) => s.outcome(one.prepare.binding))).toMatchObject({ status: 'READY' });
      const orders = yield* Effect.forEach([one, two], (input) => request(scope, (s) => s.commit(input.commit)), {
        concurrency: 2,
      });
      expect(orders.map((o) => o.result.orderNumber).toSorted((a, b) => a.localeCompare(b))).toEqual([
        '0000000001',
        '0000000002',
      ]);
      expect(new Set(orders.map((o) => o.result.orderRef.resourceId)).size).toBe(2);
      expect(yield* history(scope)).toHaveLength(2);
    }),
  );

  suite.effect('isolates retries and reads by tenant, seller and guest continuity', () =>
    Effect.gen(function* isolation() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      // Neither a copied service identity nor the identity of a different verified application is the Gate.
      const fields = {
        legalEntityId: prepare.binding.legalEntityId,
        principalId: actor.principalId,
        tenantId: scope.tenantId,
      };
      for (const impostor of [
        verifiedScope(fields, { verified: false }),
        verifiedScope(fields, { actor }),
        verifiedScope(fields, { actor: moduleActor('pricing') }),
      ]) {
        yield* request(impostor, (s) => s.outcome(commit.binding)).pipe(Effect.flip);
        yield* request(impostor, (s) => s.commit(commit)).pipe(Effect.flip);
      }
      const foreign = { ...prepare.binding, continuityId: DirectBindingSchema.fields.continuityId.make(yield* uuid) };
      const visible = (caller: Scope, binding: typeof foreign) =>
        request(caller, (s) => s.outcome(binding)).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: (outcome) => outcome.status === 'COMMITTED' || 'orderRef' in outcome || 'orderNumber' in outcome,
          }),
        );
      expect(yield* request(scope, (s) => s.outcome(foreign))).toEqual({ status: 'UNKNOWN' });
      expect(
        yield* request(scope, (s) =>
          s.outcome({ ...foreign, attemptId: DirectBindingSchema.fields.attemptId.make('unknown') }),
        ),
      ).toEqual({ status: 'UNKNOWN' });
      yield* request(scope, (s) => s.commit({ ...commit, binding: foreign })).pipe(Effect.flip);
      for (const other of [
        scopeOf(yield* uuid, prepare.binding.legalEntityId),
        scopeOf(prepare.binding.tenantId, yield* uuid),
      ]) {
        expect(yield* visible(other, prepare.binding)).toBe(false);
        yield* request(other, (s) => s.commit(commit)).pipe(Effect.flip);
        expect(yield* staff(other, result.orderRef.resourceId)).toEqual([]);
        expect(yield* history(other)).toEqual([]);
      }
    }),
  );
  // #2394: a new Guest admission needs the final TAX of that Guest's own purchase, not the attributed Party
  // (#2044) and not another Guest with the same e-mail and price; nothing is written for either.
  suite.effect('refuses a Guest whose final TAX names another purchaser before any Attempt exists', () =>
    Effect.gen(function* foreignGuestTax() {
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope);
      const { bundle } = prepare;
      const submission = yield* submissionFor(bundle);
      yield* request(scope, (s) => s.receive(submission));
      // Another Guest session of the same seller: same lines, e-mail and price, another purchase.
      const otherGuest = {
        _tag: 'GUEST',
        guestPurchaseRef: yield* guestPurchaseRefOf({
          guestSessionRef: 'guest-2',
          sellingLegalEntityRef: bundle.purchase.legalEntityId,
          tenantId: bundle.purchase.tenantId,
        }),
      } as const;
      for (const purchasingSubject of [
        { _tag: 'RETAIL_CUSTOMER', purchasingSubjectRef: bundle.purchase.buyer.partyId } as const,
        otherGuest,
      ]) {
        const changed = { ...bundle, commercial: withTaxPurchaser(bundle.commercial, purchasingSubject) };
        const binding = { ...prepare.binding, bundleHash: yield* directBundleHash(changed) };
        expect(yield* request(scope, (s) => s.prepare({ binding, bundle: changed })).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        expect(yield* request(scope, (s) => s.outcome(binding))).toEqual({ status: 'UNKNOWN' });
      }
      expect(yield* request(scope, (s) => s.prepare(prepare))).toMatchObject({ status: 'READY' });
    }),
  );
});
