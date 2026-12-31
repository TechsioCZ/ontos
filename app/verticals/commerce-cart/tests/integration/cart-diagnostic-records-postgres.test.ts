import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { randomUUID } from 'node:crypto';

import {
  CART_DIAGNOSTIC_PAGE_MAX,
  CartCorrelationIdSchema,
  countDistinctEffects,
  diagnosticOfFailure,
} from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartDiagnosticRecord } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Layer, DateTime, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { CartDiagnosticsRequest } from '../../shared/apis/cart-diagnostics.ts';
import { cartDiagnosticRecords } from '../../src/database/schema.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartDiagnosticStore, persistCartDiagnostics } from '../../src/services/cart-diagnostic-store.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { answered, approvingPorts, unavailableAnswer, verdict } from '../support/cart-owner-fixtures.ts';
import { contextRef, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1980 against a real PostgreSQL under the request role: the redacted diagnostics of Cart operations are stored in
 * the operation's own transaction, once per effect, readable only inside their Tenant, bounded per page, and unable to hold
 * anything the redacted record does not define.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const inRequest = <Value, Failure, Requirements>(
  h: Harness,
  correlationId: string,
  run: (
    executor: ScopedTransactionExecutor,
    operational: OperationalScope,
  ) => Effect.Effect<Value, Failure, Requirements>,
  legalEntity = true,
) => {
  const operational = { ...h.operationScope(principalA, legalEntity), correlationId };
  return h.database.transaction((transaction) =>
    installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => run(executor, operational)),
    ),
  );
};

/** One request of the Cart's customer under its own correlation id, in its own transaction. */
const addAs = (
  h: Harness,
  correlationId: string,
  scope: CartScope,
  invocation: string,
  change: ReturnType<Harness['add']>,
  base: Parameters<Harness['submit']>[2] = noCart,
) =>
  inRequest(h, correlationId, (executor, operational) =>
    makeCartCustomerChange({
      portsFor: () => Effect.succeed(approvingPorts()),
      scope: operational,
      transaction: executor,
    }).pipe(Effect.flatMap((service) => service.submit({ base, contextRef, scope }, change, invocation, 'rev-1'))),
  );

/** What a technical worker's Read of the Tenant sees: the Tenant alone is installed, no Legal Entity. */
const listAs = (h: Harness, request: CartDiagnosticsRequest = {}) =>
  inRequest(
    h,
    'operator-read',
    (executor, operational) =>
      cartDiagnosticStore(executor, operational).pipe(Effect.flatMap((store) => store.list(request))),
    false,
  );

const correlation = Schema.decodeSync(CartCorrelationIdSchema);
const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 22, 10, 0, second));
/** A stored outcome: only an outcome whose transaction commits is stored, so the seeds are partial reads. */
const partialRecord = (h: Harness, index: number): CartDiagnosticRecord => ({
  actorKind: 'RETAIL',
  classification: 'PARTIAL_READ',
  observedAt: at(index),
  operation: 'READ',
  owner: 'PRICING',
  reason: 'OWNER_UNAVAILABLE',
  requestRef: `bulk-${index}`,
  tenantId: h.tenantId,
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('stores one acceptance for one effect behind two correlation ids and a replay per request (#1980)', () =>
    Effect.gen(function* oneEffectTwoRequests() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const invocation = randomUUID();
      const first = yield* addAs(h, 'req-first', scope, invocation, h.add(variant(1), '1'));
      // The reply was lost: the customer retries the same effect with a new correlation id, twice with the second one.
      const retried = yield* addAs(h, 'req-retry', scope, invocation, h.add(variant(1), '1'));
      yield* addAs(h, 'req-retry', scope, invocation, h.add(variant(1), '1'));
      expect(retried.revision).toBe(first.revision);

      const stored = yield* listAs(h);
      expect(
        stored.records.map(({ classification, requestRef }) => `${classification}:${requestRef}`).toSorted(),
      ).toEqual(['ACCEPTED:req-first', 'REPLAY:req-retry']);
      for (const record of stored.records) {
        expect(record).toMatchObject({
          effectIdentity: invocation,
          operation: 'ADD',
          resultingRevision: first.revision,
        });
        expect(record.cartRef?.resourceId).toBe(first.cartRef.resourceId);
      }
      expect(countDistinctEffects(stored.records)).toBe(1);

      // A second deliberate addition is another effect, and the same Cart answers to both.
      const second = yield* addAs(h, 'req-second', scope, randomUUID(), h.add(variant(2), '1'), {
        cartRef: first.cartRef,
        kind: 'OPEN_CART',
        revision: first.revision,
      });
      expect(second.revision).toBe(first.revision + 1);
      const byCart = yield* listAs(h, { cartId: first.cartRef.resourceId });
      expect(countDistinctEffects(byCart.records)).toBe(2);
      expect((yield* listAs(h, { correlationId: correlation('req-retry') })).records).toHaveLength(1);
      expect((yield* listAs(h, { correlationId: correlation('unknown-request') })).records).toEqual([]);
    }),
  );

  suite.effect('stores a partial read with the owner that could not answer, and no accepted read (#1980)', () =>
    Effect.gen(function* partialRead() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      yield* addAs(h, 'req-add', scope, randomUUID(), h.add(variant(1), '1'));
      yield* h.read(principalA, scope, {});
      yield* h.read(principalA, scope, { pricing: { evaluate: unavailableAnswer } });
      const reads = (yield* listAs(h)).records.filter(({ operation }) => operation === 'READ');
      expect(reads.map(({ classification, owner, reason }) => ({ classification, owner, reason }))).toEqual([
        { classification: 'PARTIAL_READ', owner: 'PRICING', reason: 'OWNER_UNAVAILABLE' },
      ]);
    }),
  );

  suite.effect(
    'leaves a refusal in the log only: its transaction rolls back and the typed failure is unchanged (#1980)',
    () =>
      Effect.gen(function* refusal() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const refused = yield* Effect.flip(
          h.submit(principalA, scope, noCart, h.add(variant(1), '1'), {
            assortment: {
              decide: (request) =>
                Effect.succeed(
                  answered(
                    request.occurrences.map(({ occurrenceId }) =>
                      verdict('ASSORTMENT', occurrenceId, 'REJECTED', 'NOT_PURCHASABLE'),
                    ),
                  ),
                ),
            },
          }),
        );
        expect(refused).toMatchObject({ code: 'cart_change_rejected' });
        expect((yield* listAs(h)).records).toEqual([]);
      }),
  );

  suite.effect('shows nothing of one Tenant to another and refuses a record written for a foreign Tenant (#1980)', () =>
    Effect.gen(function* tenantIsolation() {
      const mine = yield* harness();
      const foreign = yield* harness();
      yield* mine.initialize;
      const scope = mine.principalScope(principalA);
      const added = yield* addAs(mine, 'req-mine', scope, randomUUID(), mine.add(variant(1), '1'));
      expect((yield* listAs(mine)).records).toHaveLength(1);

      // Knowing a correlation id, a Cart id or a time window of another Tenant reveals no more than an empty page.
      expect((yield* listAs(foreign)).records).toEqual([]);
      expect((yield* listAs(foreign, { correlationId: correlation('req-mine') })).records).toEqual([]);
      expect((yield* listAs(foreign, { cartId: added.cartRef.resourceId })).records).toEqual([]);
      expect((yield* listAs(foreign, { from: at(0), to: DateTime.makeUnsafe(Date.UTC(2100, 0, 1)) })).records).toEqual(
        [],
      );

      const written = yield* Effect.exit(
        inRequest(foreign, 'req-foreign', (executor) =>
          persistCartDiagnostics(executor)({ ...partialRecord(mine, 1), tenantId: mine.tenantId }),
        ),
      );
      expect(Exit.isFailure(written)).toBe(true);
      expect((yield* listAs(mine)).records).toHaveLength(1);
    }),
  );

  suite.effect('is append-only for the request role and refuses anything outside the closed vocabularies (#1980)', () =>
    Effect.gen(function* appendOnly() {
      const h = yield* harness();
      yield* inRequest(h, 'seed', (executor) => persistCartDiagnostics(executor)(partialRecord(h, 1)));
      const changed = yield* Effect.exit(
        inRequest(h, 'tamper', (executor) => executor.update(cartDiagnosticRecords).set({ reason: 'NONE' })),
      );
      const removed = yield* Effect.exit(inRequest(h, 'tamper', (executor) => executor.delete(cartDiagnosticRecords)));
      expect([Exit.isFailure(changed), Exit.isFailure(removed)]).toEqual([true, true]);
      expect((yield* listAs(h)).records).toHaveLength(1);

      const insertRaw = (column: string, value: string) =>
        Effect.exit(
          h.admin.unsafe(
            `insert into commerce_cart.cart_diagnostic_records
             (tenant_id, record_key, observed_at, actor_kind, classification, operation, reason, request_ref, ${column})
           values ($1, $2, now(), 'RETAIL', 'REJECTED', 'ADD', 'OWNER_REJECTED', 'raw-1', $3)`,
            [h.tenantId, `raw-${column}`, value],
          ),
        );
      // Free text, a token-shaped reference and an unknown owner have no place to be stored.
      const free = yield* Effect.exit(
        h.admin.unsafe(
          `insert into commerce_cart.cart_diagnostic_records
           (tenant_id, record_key, observed_at, actor_kind, classification, operation, reason, request_ref)
         values ($1, 'raw-reason', now(), 'RETAIL', 'REJECTED', 'ADD', 'the customer typed this', 'raw-1')`,
          [h.tenantId],
        ),
      );
      const spaced = yield* insertRaw('owner', 'Bearer abc');
      const reference = yield* Effect.exit(
        h.admin.unsafe(
          `insert into commerce_cart.cart_diagnostic_records
           (tenant_id, record_key, observed_at, actor_kind, classification, operation, reason, request_ref)
         values ($1, 'raw-ref', now(), 'RETAIL', 'REJECTED', 'ADD', 'OWNER_REJECTED', 'has a space')`,
          [h.tenantId],
        ),
      );
      expect([Exit.isFailure(free), Exit.isFailure(spaced), Exit.isFailure(reference)]).toEqual([true, true, true]);
    }),
  );

  suite.effect('returns bounded pages that continue without overlap and honour a time window (#1980)', () =>
    Effect.gen(function* pages() {
      const h = yield* harness();
      const total = CART_DIAGNOSTIC_PAGE_MAX + 5;
      yield* inRequest(h, 'seed', (executor) =>
        Effect.forEach(
          Array.from({ length: total }, (_, index) => index),
          (index) => persistCartDiagnostics(executor)(partialRecord(h, index)),
          { discard: true },
        ),
      );
      const first = yield* listAs(h);
      expect(first.records).toHaveLength(CART_DIAGNOSTIC_PAGE_MAX);
      expect(first.nextCursor).toBeDefined();
      const second = yield* listAs(h, { cursor: first.nextCursor ?? '' });
      expect(second.records).toHaveLength(5);
      expect(second.nextCursor).toBeUndefined();
      const refs = [...first.records, ...second.records].map(({ requestRef }) => requestRef);
      expect(new Set(refs).size).toBe(total);
      expect(first.records[0]?.requestRef).toBe(`bulk-${total - 1}`);

      const small = yield* listAs(h, { limit: 7 });
      expect(small.records).toHaveLength(7);
      const windowed = yield* listAs(h, { from: at(10), to: at(14) });
      expect(windowed.records.map(({ requestRef }) => requestRef)).toEqual([
        'bulk-14',
        'bulk-13',
        'bulk-12',
        'bulk-11',
        'bulk-10',
      ]);
      // An unreadable cursor opens no other page.
      expect((yield* listAs(h, { cursor: 'not-a-time|x' })).records).toEqual([]);
    }),
  );
});

it.effect('classifies a refusal without carrying any of the request (#1980)', () =>
  Effect.sync(() => {
    const record = diagnosticOfFailure(
      {
        actorKind: 'RETAIL',
        observedAt: at(0),
        operation: 'ADD',
        requestRef: 'req-1',
        tenantId: randomUUID(),
      },
      { code: 'cart_revision_conflict', verdicts: [] },
    );
    expect(record).toMatchObject({ classification: 'CONFLICT', reason: 'REVISION_CONFLICT' });
    expect(record.resultingRevision).toBeUndefined();
  }),
);
