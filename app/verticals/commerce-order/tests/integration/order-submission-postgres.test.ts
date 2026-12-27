import { TestClock } from 'effect/testing';
import {
  ConfirmedOrderIntentSchema,
  FrozenOrderSubmissionSchema,
} from '../../shared/actions/receive-order-submission.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { findPostgresFailure } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { freshScope, request, scopeOf, uuid } from '../support/direct-order-database.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';
import type { RecoveryEvidence } from '../../src/services/direct-order-persistence.ts';
import { orderCommitmentReadServices } from '../../src/api/order-commitment-read-support.ts';
import { OrderTerminalNonCommitQuerySchema } from '../../shared/apis/order-commitment-state.ts';
import { inScope, OrderRecordsDatabase, orderRecordsLayer } from '../support/order-records-database.ts';

const recover = (caller: OperationalScope, evidence: RecoveryEvidence) =>
  inScope(caller, (tx) =>
    orderCommitmentReadServices(tx, caller, 'a'.repeat(64)).pipe(Effect.flatMap((s) => s.recover(evidence))),
  );

const paymentOutcome = (payment: OperationalScope, attemptId: string, purchaseCorrelationId: string) =>
  inScope(payment, (tx) =>
    Effect.gen(function* state() {
      const service = yield* orderCommitmentReadServices(tx, payment, 'a'.repeat(64));
      const terminalNonCommit = yield* Schema.decodeUnknownEffect(OrderTerminalNonCommitQuerySchema)({
        attemptId,
        purchaseCorrelationId,
      });
      return yield* service.loadState({ terminalNonCommit });
    }),
  );

it.layer(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
    suite.effect(`resumes one ${kind} purchase through both names before Tax and after acceptance`, () =>
      Effect.gen(function* recoverSubmission() {
        const { admin } = yield* OrderRecordsDatabase;
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, kind);
        const input = yield* submissionFor(prepare.bundle);
        const { submission } = input;
        const alias = { reference: submission.reviewId, submission };
        const { orderCommitmentTime, submissionId } = submission.intent;
        const receipt = { orderCommitmentTime, status: 'RECEIVED', submissionId };
        yield* request(scope, (s) => s.prepare(prepare)).pipe(Effect.flip);
        yield* request(scope, (s) => s.stopSubmission(input)).pipe(Effect.flip);
        const responses = yield* Effect.all(
          [request(scope, (s) => s.receive(input)), request(scope, (s) => s.receive(alias))],
          { concurrency: 2 },
        );
        expect(responses).toEqual([receipt, receipt]);
        expect(
          yield* admin`select reference, submission_id from commerce_order.order_submissions where tenant_id=${scope.tenantId} and intent is not null`,
        ).toEqual([{ reference: submissionId, submission_id: submissionId }]);
        expect(
          yield* admin`select * from commerce_order.commitment_attempts where tenant_id=${scope.tenantId}`,
        ).toEqual([]);
        expect(yield* admin`select * from commerce_order.acceptance_bundles where tenant_id=${scope.tenantId}`).toEqual(
          [],
        );
        const [record] = yield* admin<{ safe: boolean }>`select not (intent->'intent'->'confirmation' ? 'email')
          and not (intent->'intent'->'invoice' ? 'address') and not (intent->'intent'->'destination' ? 'destination')
          and not (intent->'intent'->'lines'->0 ? 'name') as safe
          from commerce_order.order_submissions where tenant_id=${scope.tenantId} and intent is not null`;
        expect(record?.safe).toBe(true);
        const { buyer, cartId, cartRevision, continuityId, legalEntityId, storefrontId, tenantId } = submission.intent;
        const lookup = {
          buyer,
          cartId,
          cartRevision,
          continuityId,
          legalEntityId,
          reference: alias.reference,
          storefrontId,
          tenantId,
        };
        expect(yield* request(scope, (s) => s.submissionOutcome(lookup))).toEqual({ status: 'SUBMITTED' });
        yield* request(scope, (s) => s.prepare(prepare));
        expect(yield* request(scope, (s) => s.submissionOutcome(lookup))).toEqual({ status: 'PROCESSING' });
        yield* request(scope, (s) => s.record(commit.proofs));
        const { result } = yield* request(scope, (s) => s.commit(commit));
        expect(yield* request(scope, (s) => s.submissionOutcome(lookup))).toEqual({
          orderNumber: result.orderNumber,
          status: 'ACCEPTED',
        });
        const other = yield* directOrderInput(scope, kind === 'GUEST' ? 'RETAIL' : 'GUEST', 'other');
        const otherBuyer = (yield* submissionFor(other.prepare.bundle)).submission.intent.buyer;
        for (const change of [{ buyer: otherBuyer }, { cartRevision: cartRevision + 1 }]) {
          expect(yield* request(scope, (s) => s.submissionOutcome({ ...lookup, ...change }))).toEqual({
            status: 'UNKNOWN',
          });
        }
        const resumed = yield* request(scope, (s) => s.receive(alias));
        expect(resumed).toEqual({ ...receipt, binding: prepare.binding, status: 'ATTEMPT_EXISTS' });
        if (resumed.status === 'ATTEMPT_EXISTS') {
          expect(yield* request(scope, (s) => s.outcome(resumed.binding))).toEqual(result);
        }
        expect(yield* request(scope, (s) => s.stopSubmission(input))).toEqual(resumed);
      }),
    );
  }
  suite.effect('recovers the original Order through either alias only with exact frozen Cart evidence', () =>
    Effect.gen(function* recoverAcceptedOrder() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', 'one', 'card', 'B2C');
      const input = yield* submissionFor(prepare.bundle);
      const { closingRevisionId, intent, reviewId, sourceRevisionId } = input.submission;
      const { buyer, cartId, legalEntityId, orderCommitmentTime, storefrontId, submissionId, tenantId } = intent;
      if (buyer.kind !== 'GUEST') {
        expect.fail('Expected a guest submission');
      }
      const continuity = { guestEvidenceRef: buyer.guestEvidenceRef.id, guestSessionRef: buyer.guestId };
      const cart = {
        channelId: 'B2C',
        holder: { continuity, kind: 'GUEST' },
        marketId: intent.market.id,
        sellingLegalEntityId: legalEntityId,
        storefrontId,
        tenantId,
      } as const;
      const frozen = {
        closingRevision: { revision: intent.closedCartRevision, revisionId: closingRevisionId },
        orderCommitmentTime,
        reviewId,
        sourceRevision: { revision: intent.cartRevision, revisionId: sourceRevisionId },
        submissionId,
      };
      const caller = verifiedScope(
        { legalEntityId, tenantId, trustedStorefrontId: storefrontId },
        { actor: moduleActor('commerce-storefront-api') },
      );
      yield* request(scope, (s) => s.receive(input));
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      const accepted = { orderNumber: result.orderNumber, status: 'ACCEPTED' };
      for (const reference of [submissionId, reviewId]) {
        const evidence = { cartId, frozen, legalEntityId, reference, scope: cart, tenantId };
        expect(yield* recover(caller, evidence)).toEqual(accepted);
        for (const change of [
          { closingRevision: { ...frozen.closingRevision, revisionId: yield* uuid } },
          { sourceRevision: { ...frozen.sourceRevision, revisionId: yield* uuid } },
          { orderCommitmentTime: new Date(Date.parse(orderCommitmentTime) + 1).toISOString() },
        ]) {
          expect(yield* recover(caller, { ...evidence, frozen: { ...frozen, ...change } })).toEqual({
            status: 'UNKNOWN',
          });
        }
        const holder = { ...cart.holder, continuity: { ...continuity, guestSessionRef: 'other-guest' } };
        expect(yield* recover(caller, { ...evidence, scope: { ...cart, holder } })).toEqual({ status: 'UNKNOWN' });
        expect(yield* request(scope, (s) => s.receive({ ...input, reference }))).toMatchObject({
          binding: prepare.binding,
          status: 'ATTEMPT_EXISTS',
        });
        expect(yield* recover(caller, evidence)).toEqual(accepted);
      }
    }),
  );
  suite.effect('rejects both names of a new receipt when either would claim a pre-migration Attempt', () =>
    Effect.gen(function* historicalAttempt() {
      const { admin } = yield* OrderRecordsDatabase;
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope);
      const original = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(original));
      const prepared = yield* request(scope, (s) => s.prepare(prepare));
      // Recreate the pre-migration state under an exclusive table lock. Both DDL
      // changes roll back with the deletion on failure and no other session sees the gap.
      yield* Effect.gen(function* removeFixtureReceipt() {
        yield* admin`alter table commerce_order.order_submissions disable trigger order_submission_no_delete`;
        yield* admin`delete from commerce_order.order_submissions where tenant_id=${scope.tenantId}
          and submission_id=${original.reference}`;
        yield* admin`alter table commerce_order.order_submissions enable trigger order_submission_no_delete`;
      }).pipe(admin.withTransaction);
      const other = yield* submissionFor((yield* directOrderInput(scope, 'RETAIL', 'other')).prepare.bundle);
      const collision = {
        ...other.submission,
        reviewId: FrozenOrderSubmissionSchema.fields.reviewId.make(original.reference),
      };
      for (const input of [
        original,
        { reference: other.reference, submission: collision },
        { reference: collision.reviewId, submission: collision },
      ]) {
        expect(yield* request(scope, (s) => s.receive(input)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
      }
      expect(
        yield* admin`select reference from commerce_order.order_submissions where tenant_id=${scope.tenantId}`,
      ).toEqual([]);
      expect(yield* request(scope, (s) => s.prepare(prepare))).toEqual(prepared);
      expect(yield* request(scope, (s) => s.receive(other))).toMatchObject({ status: 'RECEIVED' });
    }),
  );
  suite.effect('refuses another scope, alias collisions, changed revisions or terms even at the same payable', () =>
    Effect.gen(function* substitutions() {
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope);
      const input = yield* submissionFor(prepare.bundle);
      const { submission } = input;
      const { intent } = submission;
      const seller = scopeOf(scope.tenantId, yield* uuid);
      expect(yield* request(seller, (s) => s.receive(input)).pipe(Effect.flip)).toMatchObject({
        code: 'order_commitment_permission_denied',
      });
      yield* request(scope, (s) => s.receive(input));
      const other = yield* submissionFor((yield* directOrderInput(scope, 'RETAIL', 'other')).prepare.bundle);
      const [line] = intent.lines;
      for (const changed of [
        { ...input, reference: 'unrelated' },
        {
          ...other,
          submission: {
            ...other.submission,
            reviewId: FrozenOrderSubmissionSchema.fields.reviewId.make(input.reference),
          },
        },
        { ...other, submission: { ...other.submission, reviewId: submission.reviewId } },
        { ...input, submission: { ...submission, sourceRevisionId: submission.closingRevisionId } },
        {
          ...input,
          submission: {
            ...submission,
            closingRevisionId: FrozenOrderSubmissionSchema.fields.closingRevisionId.make('substituted'),
          },
        },
        { ...input, submission: { ...submission, intent: { ...intent, lines: [line, line] as const } } },
        {
          ...input,
          submission: { ...submission, intent: { ...intent, orderCommitmentTime: '2025-01-01T00:00:00.000Z' } },
        },
        {
          ...input,
          submission: {
            ...submission,
            intent: { ...intent, paymentMethodId: ConfirmedOrderIntentSchema.fields.paymentMethodId.make('other') },
          },
        },
      ]) {
        expect(yield* request(scope, (s) => s.receive(changed)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
      }
      expect(yield* request(scope, (s) => s.receive(other))).toMatchObject({ status: 'RECEIVED' });
      const delivery = yield* Effect.fromNullishOr(intent.delivery);
      const changed = {
        ...intent,
        delivery: { ...delivery, amount: { ...delivery.amount, amount: '149' } },
        lines: [{ ...line, publishedLineValue: { ...line.publishedLineValue, amount: '950' } }] as const,
      };
      expect(
        yield* request(scope, (s) => s.receive({ ...input, submission: { ...submission, intent: changed } })).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ code: 'order_commitment_conflict' });
      const otherScope = yield* freshScope;
      const next = yield* directOrderInput(otherScope);
      const original = yield* submissionFor(next.prepare.bundle);
      yield* request(otherScope, (s) =>
        s.receive({
          ...original,
          submission: {
            ...original.submission,
            intent: {
              ...original.submission.intent,
              paymentMethodId: ConfirmedOrderIntentSchema.fields.paymentMethodId.make('different'),
            },
          },
        }),
      );
      expect(yield* request(otherScope, (s) => s.prepare(next.prepare)).pipe(Effect.flip)).toMatchObject({
        code: 'order_commitment_conflict',
      });
    }),
  );

  suite.effect('blocks a different buyer, product revision, market or invoice even when the amount matches', () =>
    Effect.gen(function* substitutionsBeforeTax() {
      for (const change of ['buyer', 'product', 'market', 'invoice', 'method', 'term', 'price'] as const) {
        const scope = yield* freshScope;
        const { prepare } = yield* directOrderInput(scope);
        const { reference, submission } = yield* submissionFor(prepare.bundle);
        const { intent } = submission;
        const [line] = intent.lines;
        const { buyer, invoice, market } = intent;
        if (buyer.kind !== 'GUEST') {
          yield* Effect.fail('Expected a Guest purchase');
          return;
        }
        const changes = {
          buyer: {
            buyer: {
              ...buyer,
              guestEvidenceRef: { ...buyer.guestEvidenceRef, revision: buyer.guestEvidenceRef.revision + 1 },
            },
          },
          invoice: { invoice: { ...invoice, revision: invoice.revision + 1 } },
          market: { market: { ...market, revision: market.revision + 1 } },
          method: { paymentMethodRevision: intent.paymentMethodRevision + 1 },
          price: { pricingResultRevision: intent.pricingResultRevision + 1 },
          product: { lines: [{ ...line, product: { ...line.product, revision: line.product.revision + 1 } }] as const },
          term: { paymentTermSemantics: 'd'.repeat(64) },
        };
        yield* request(scope, (s) =>
          s.receive({ reference, submission: { ...submission, intent: { ...intent, ...changes[change] } } }),
        );
        expect(yield* request(scope, (s) => s.prepare(prepare)).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
      }
    }),
  );

  suite.effect('gives Payment only the durable closure of the exact purchase, never a retryable failure', () =>
    Effect.gen(function* paymentClosure() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const input = yield* submissionFor(prepare.bundle);
      const { attemptId, legalEntityId, submissionId, tenantId } = prepare.binding;
      const actor = moduleActor('payment');
      const payment = verifiedScope({ legalEntityId, tenantId }, { actor });
      const read = (purchaseCorrelationId: string) => paymentOutcome(payment, attemptId, purchaseCorrelationId);
      yield* request(scope, (s) => s.receive(input));
      yield* request(scope, (s) => s.prepare(prepare));
      expect(yield* read(submissionId)).toMatchObject({ reason: 'ATTEMPT_OPEN' });
      const invalid = verifiedScope({ legalEntityId, principalId: actor.principalId, tenantId }, { actor });
      expect(yield* paymentOutcome(invalid, attemptId, submissionId).pipe(Effect.flip)).toMatchObject({
        code: 'read_handler_not_found',
      });
      yield* request(scope, (s) => s.fail(commit));
      expect(yield* read(submissionId)).toMatchObject({ reason: 'NOT_CLOSED_AGAINST_LATE_COMMIT' });
      yield* request(scope, (s) => s.close({ binding: prepare.binding, expectedRevision: 2 }));
      const closure = yield* read(submissionId);
      const lookup = { ...input.submission.intent, reference: input.submission.reviewId };
      expect(yield* request(scope, (s) => s.submissionOutcome(lookup))).toEqual({ status: 'PROCESSING' });
      expect(closure).toMatchObject({
        attemptId,
        closedRevision: 3,
        terminalNonCommitEvidenceRef: expect.stringMatching(/^order-closure:[a-f0-9]{64}$/u),
      });
      expect(yield* read(submissionId)).toEqual(closure);
      expect(yield* read('other')).toMatchObject({ reason: 'ATTEMPT_NOT_FOUND' });
      expect(
        yield* inScope(payment, (tx) =>
          orderCommitmentReadServices(tx, payment, 'a'.repeat(64)).pipe(
            Effect.flatMap((service) => service.loadState({ direct: prepare.binding })),
          ),
        ).pipe(Effect.flip),
      ).toMatchObject({ code: 'read_handler_not_found' });
      expect(yield* request(scope, (s) => s.prepare(prepare))).toEqual({ revision: 3, status: 'CLOSED' });
    }),
  );

  suite.effect('rolls back a late transaction even after the Order write and reuses the number', () =>
    Effect.gen(function* expiresDuringCommit() {
      const { admin } = yield* OrderRecordsDatabase;
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const authority = { ...commit.authority, expiresAt: DateTime.add(yield* DateTime.now, { milliseconds: 120 }) };
      const outcome = yield* request(scope, (s) =>
        Effect.gen(function* delayAfterInsert() {
          const accepted = yield* s.commit({ ...commit, authority });
          expect(accepted.result.orderNumber).toBe('0000000001');
          // Wait on the database clock, after the application has made its last eligibility check.
          yield* admin`select pg_sleep(0.2)`;
        }),
      ).pipe(Effect.exit);
      if (Exit.isSuccess(outcome)) {
        throw new Error('An expired proof survived the deferred commit check');
      }
      expect(Option.map(findPostgresFailure(Cause.squash(outcome.cause)), ({ constraint }) => constraint)).toEqual(
        Option.some('order_commit_deadline_ck'),
      );
      expect(yield* request(scope, (s) => s.outcome(prepare.binding))).toEqual({ revision: 1, status: 'READY' });
      expect((yield* request(scope, (s) => s.commit(commit))).result.orderNumber).toBe('0000000001');
    }).pipe(Effect.provide(TestClock.layer())),
  );

  for (const first of ['stop', 'prepare'] as const) {
    suite.effect(`serializes definitive closure and first preparation when ${first} wins`, () =>
      Effect.gen(function* closureRace() {
        const scope = yield* freshScope;
        const { admin } = yield* OrderRecordsDatabase;
        yield* TestClock.setTime(Date.parse('2026-12-27T00:00:00Z'));
        const { prepare } = yield* directOrderInput(scope);
        const input = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(input));
        yield* TestClock.adjust('3 minutes');
        const locked = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const holding = yield* request(scope, (s) =>
          Effect.gen(function* hold() {
            const operation = first === 'stop' ? s.stopSubmission(input) : s.prepare(prepare);
            yield* operation;
            yield* Deferred.succeed(locked, true);
            yield* Deferred.await(release);
          }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(locked);
        const waiting = yield* (
          first === 'stop'
            ? request(scope, (s) => s.prepare(prepare)).pipe(Effect.flip)
            : request(scope, (s) => s.stopSubmission(input))
        ).pipe(Effect.forkChild);
        const blocked = yield* admin<{ blocked: boolean }>`select exists(select 1 from pg_stat_activity
          where datname=current_database() and wait_event_type='Lock' and query ilike '%order_submissions%for update%') as blocked`.pipe(
          Effect.repeat({ times: 1000, until: (rows) => rows[0]?.blocked === true }),
        );
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(holding);
        const loser = yield* Fiber.join(waiting);
        expect(blocked[0]?.blocked).toBe(true);
        const recovered = yield* request(scope, (s) => s.receive({ ...input, reference: input.submission.reviewId }));
        if (first === 'stop') {
          expect(loser).toMatchObject({ code: 'order_commitment_conflict' });
          expect(recovered).toMatchObject({ status: 'STOPPED' });
          const lookup = { ...input.submission.intent, reference: input.reference };
          expect(yield* request(scope, (s) => s.submissionOutcome(lookup))).toEqual({ status: 'PROCESSING' });
          expect(yield* request(scope, (s) => s.stopSubmission(input))).toEqual(recovered);
          yield* request(scope, (s) => s.prepare(prepare)).pipe(Effect.flip);
          expect(
            yield* admin`select * from commerce_order.commitment_attempts where tenant_id=${scope.tenantId}`,
          ).toEqual([]);
        } else {
          expect(loser).toEqual(recovered);
          expect(recovered).toMatchObject({ binding: prepare.binding, status: 'ATTEMPT_EXISTS' });
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }
});
