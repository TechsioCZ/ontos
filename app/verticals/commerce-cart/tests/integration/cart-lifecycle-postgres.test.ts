import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { randomUUID } from 'node:crypto';

import type { CartRestorationAccess } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { CartChoiceChangeSchema } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { WebCrypto } from 'effect/crypto';
import { Layer, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartLifecycleService } from '../../src/services/cart-lifecycle.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartRestoreService } from '../../src/services/cart-restore.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { approvingPorts } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { unavailableCartPrivacyRetentionPorts } from '../../src/services/cart-retention-sequence.ts';
import type {
  CartPrivacyRetentionPorts,
  CartRecordMeasureExecutor,
} from '../../src/services/cart-retention-sequence.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1977, #1978 against a real PostgreSQL: the inactivity boundary of the three holder classes, the clock that only a
 * successful change of intent moves, the single closing on the evaluated revision, the CLOSED Cart that never reopens and
 * the restoration that reads only. Privacy's retention decision is unavailable, as in production.
 */

const guestAccess = (continuity: 'LOST' | 'VALID'): CartRestorationAccess => ({ continuity, kind: 'GUEST' });
const session = () => `ccc:guest-session:${randomUUID()}`;
const retentionUnavailable = unavailableCartPrivacyRetentionPorts;

const decidingPrivacy = (reported: string[]): CartPrivacyRetentionPorts => ({
  enqueueEvaluation: () => Effect.succeed({ evaluationRef: 'evaluation-1', status: 'ENQUEUED' }),
  recordDecision: () =>
    Effect.succeed({
      decisions: [{ legalHold: false, measure: 'DELETE', scope: 'SELECTION_HISTORY' }],
      status: 'DECIDED',
    }),
  recordOutcome: ({ scope }) =>
    Effect.sync(() => {
      reported.push(scope);
      return { status: 'RECORDED' } as const;
    }),
});

const recordingMeasures = (executed: string[]): CartRecordMeasureExecutor => ({
  execute: ({ scope }) =>
    Effect.sync(() => {
      executed.push(scope);
      return { status: 'EXECUTED' } as const;
    }),
});

/* E29 #1925, #1926, #1930: what separates one Cart from another, a Cart stored before the scope key, the effect constraints. */
const g1Services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};

const otherSeller = '30000000-0000-4000-8000-000000000002';

const otherMarket = '60000000-0000-4000-8000-000000000002';

/** The same scope with some dimensions replaced; the scope is re-decoded, so its own rules still apply. */
type ScopeDimensions = Partial<
  Pick<typeof CartScopeSchema.Encoded, 'channelId' | 'marketId' | 'sellingLegalEntityId' | 'tenantId'>
>;

const withDimensions = (scope: CartScope, replace: ScopeDimensions) =>
  Schema.decodeUnknownSync(CartScopeSchema)({ ...Schema.encodeSync(CartScopeSchema)(scope), ...replace });

const amountsIn = (
  read:
    | { readonly state: string }
    | { readonly occurrences: readonly { readonly requested: { readonly amount: string } }[] },
) => ('occurrences' in read ? read.occurrences.map(({ requested }) => requested.amount) : []);

const g1BaseOf = (ack: { readonly cartRef: CartRef; readonly revision: number }) =>
  ({ cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision }) as const;

const restoreAcrossDevicesScenario = Effect.gen(function* restoreAcrossDevices() {
  const h = yield* l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
  yield* h.initialize;
  const restoreAs = (
    actor: string,
    scope: ReturnType<typeof h.guestScope>,
    cartRef?: Parameters<typeof h.closeCart>[2],
    overrides: PortOverrides = {},
  ) =>
    h.inTransaction(actor, (executor, operational) =>
      makeCartCustomerChange({
        portsFor: () => Effect.succeed(approvingPorts(overrides)),
        scope: operational,
        transaction: executor,
      }).pipe(
        Effect.flatMap((change) =>
          cartRestoreService({ read: change.read, scope: operational, transaction: executor }),
        ),
        Effect.flatMap((service) => service.restore({ cartRef, compositionRevision: 'rev-1', contextRef, scope })),
      ),
    );
  const clockOf = (cartId: string) =>
    h.admin<{
      readonly at: string;
    }>`select last_intent_change_at::text as at from commerce_cart.carts where tenant_id = ${h.tenantId} and cart_id = ${cartId}`;
  const denied: PortOverrides = {
    purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) },
  };

  // Retail: the first device changed the Cart to revision 2; the second device, which knew revision 1, gets revision 2.
  const retail = h.principalScope(principalA);
  const first = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'));
  const second = yield* h.submit(
    principalA,
    retail,
    { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
    h.add(variant(2), '1'),
  );
  const clockBefore = yield* clockOf(first.cartRef.resourceId);
  for (const cartRef of [undefined, first.cartRef]) {
    const restored = yield* restoreAs(principalA, retail, cartRef);
    expect(restored).toMatchObject({ cart: { revision: 2, state: 'OPEN_CART' }, outcome: 'RESTORED' });
    expect(
      restored.outcome === 'RESTORED' && restored.cart.state === 'OPEN_CART' ? restored.cart.occurrences : [],
    ).toHaveLength(2);
  }
  expect(second.revision).toBe(2);
  // A read moves nothing: no revision, no inactivity clock.
  expect(yield* h.revisionRows(first.cartRef.resourceId)).toHaveLength(2);
  expect(yield* clockOf(first.cartRef.resourceId)).toEqual(clockBefore);
  // Another profile, another Storefront, a Guest asking for the Cart, and a revoked or unverifiable access get no content.
  const otherProfile = yield* restoreAs(principalB, h.principalScope(principalB), first.cartRef);
  expect(otherProfile).toEqual({ outcome: 'NOT_RESTORABLE', reason: 'NO_OPEN_CART' });
  const otherStorefront = yield* restoreAs(
    principalA,
    { ...retail, storefrontId: '70000000-0000-4000-8000-0000000000ff' },
    first.cartRef,
  );
  // the trusted Storefront of the operation is not the asker's: the access itself is refused, which discloses nothing
  expect(otherStorefront).toEqual({ outcome: 'NOT_RESTORABLE', reason: 'NOT_AVAILABLE' });
  const asGuest = yield* restoreAs(principalA, h.guestScope(session()), first.cartRef);
  expect(asGuest).toEqual({ outcome: 'NOT_RESTORABLE', reason: 'NO_OPEN_CART' });
  expect(yield* restoreAs(principalA, retail, first.cartRef, denied)).toEqual({
    outcome: 'NOT_RESTORABLE',
    reason: 'NOT_AVAILABLE',
  });
  expect(
    yield* restoreAs(principalA, retail, first.cartRef, {
      purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
    }),
  ).toMatchObject({ outcome: 'UNVERIFIABLE' });

  // Counterparty Buyer: the Buyer gets the Cart back; another Buyer of the same Counterparty does not.
  const buyer = h.principalScope(principalA, 'COUNTERPARTY');
  const buyerCart = yield* h.submit(principalA, buyer, noCart, h.add(variant(3), '2'));
  expect(yield* restoreAs(principalA, buyer, buyerCart.cartRef)).toMatchObject({
    cart: { revision: 1 },
    outcome: 'RESTORED',
  });
  const coworker =
    buyer.holder.kind === 'PRINCIPAL' ? { ...buyer, holder: { ...buyer.holder, principalId: principalB } } : buyer;
  expect(yield* restoreAs(principalB, coworker, buyerCart.cartRef)).toEqual({
    outcome: 'NOT_RESTORABLE',
    reason: 'NO_OPEN_CART',
  });

  // Guest: the same valid continuity gets the Cart back; a new visitor with the CartRef, and a lost continuity, do not.
  const guest = h.guestScope(session());
  const guestCart = yield* h.submit(principalA, guest, noCart, h.add(variant(4), '1'));
  expect(yield* restoreAs(principalA, guest, guestCart.cartRef)).toMatchObject({
    cart: { revision: 1 },
    outcome: 'RESTORED',
  });
  expect(yield* restoreAs(principalA, h.guestScope(session()), guestCart.cartRef)).toEqual({
    outcome: 'NOT_RESTORABLE',
    reason: 'NO_OPEN_CART',
  });
  expect(yield* restoreAs(principalA, guest, guestCart.cartRef, denied)).toEqual({
    outcome: 'NOT_RESTORABLE',
    reason: 'NOT_AVAILABLE',
  });
  // The lost continuity deleted nothing: the Cart is still OPEN in its one revision, until its own boundary.
  const rows = yield* h.revisionRows(guestCart.cartRef.resourceId);
  expect(rows.map(({ revision_number: n, status }) => [n, status])).toEqual([[1, 'OPEN']]);
  yield* h.ageRevision(guestCart.cartRef.resourceId, 1, 31);
  expect(yield* restoreAs(principalA, guest, guestCart.cartRef)).toEqual({
    outcome: 'NOT_RESTORABLE',
    reason: 'CART_EXPIRED',
  });
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'closes a Guest Cart exactly at 30 days and never takes it back; a Retail Cart waits for 90 (#1978)',
    () =>
      Effect.gen(function* boundary() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const guest = h.guestScope(session());
        const retail = h.principalScope(principalA);
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1.5'));
        const retailAck = yield* h.submit(principalA, retail, noCart, h.add(variant(2), '2'));
        // 30 days minus one second old: the Guest Cart is still active; the same age is nothing for a Retail Cart.
        yield* h.ageRevision(guestAck.cartRef.resourceId, 1, 30, -1);
        yield* h.ageRevision(retailAck.cartRef.resourceId, 1, 30, -1);
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(guest))).state).toBe('ACTIVE');
        // exactly 30 days (and a moment more, as the clock keeps running) closes the Guest Cart only
        yield* h.ageRevision(guestAck.cartRef.resourceId, 1, 30);
        yield* h.ageRevision(retailAck.cartRef.resourceId, 1, 30);
        const closed = yield* h.inLifecycle(
          principalA,
          (lifecycle) => lifecycle.settleExpiry(guest),
          retentionUnavailable,
        );
        expect(closed.state).toBe('CLOSED');
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(retail))).state).toBe('ACTIVE');
        // the closing is one revision, the open scope is released and a replayed settlement writes nothing more
        const rows = yield* h.revisionRows(guestAck.cartRef.resourceId);
        expect(rows.map(({ revision_number: n, status }) => [n, status])).toEqual([
          [1, 'OPEN'],
          [2, 'CLOSED'],
        ]);
        expect((yield* h.cartRow(guestAck.cartRef.resourceId))[0]?.open_scope_key).toBeNull();
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(guest))).state).toBe(
          'NO_OPEN_CART',
        );
        expect(yield* h.revisionRows(guestAck.cartRef.resourceId)).toHaveLength(2);
        // Retail reaches its boundary at 90 days
        yield* h.ageRevision(retailAck.cartRef.resourceId, 1, 90);
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(retail))).state).toBe('CLOSED');
        if (closed.state === 'CLOSED') {
          // the destructive part is blocked and nothing claims an erasure while Privacy's decision is unavailable
          expect(closed.retention.erasureClaimed).toBe(false);
          expect(closed.retention.dispositions.every(({ state }) => state === 'BLOCKED_UNRESOLVED')).toBe(true);
        }
      }),
  );

  suite.effect(
    'runs the retention sequence of a Cart closed by its inactivity, on the lazy close and on the sweep (#1978)',
    () =>
      Effect.gen(function* retentionSequenceOnClose() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const lazy = h.guestScope(session());
        const swept = h.guestScope(session());
        const lazyAck = yield* h.submit(principalA, lazy, noCart, h.add(variant(1), '1'));
        const sweptAck = yield* h.submit(principalA, swept, noCart, h.add(variant(2), '1'));
        yield* h.ageRevision(lazyAck.cartRef.resourceId, 1, 31);
        yield* h.ageRevision(sweptAck.cartRef.resourceId, 1, 31);
        // Privacy's decision unavailable (production): the sequence runs, every scope is blocked and nothing is executed.
        const untouched: string[] = [];
        const nothing = yield* h.inLifecycle(
          principalA,
          (lifecycle) => lifecycle.settleExpiry(lazy),
          unavailableCartPrivacyRetentionPorts,
          undefined,
          recordingMeasures(untouched),
        );
        expect(nothing.state).toBe('CLOSED');
        expect(untouched).toEqual([]);
        // Privacy decided a measure for one scope, but dispatched none (#1978): the sweep's close executes nothing and
        // reports nothing, because Privacy accepts an outcome only for a measure it dispatched to the Cart worker.
        const executed: string[] = [];
        const reported: string[] = [];
        const sweep = yield* h.inLifecycle(
          principalA,
          (lifecycle) => lifecycle.sweepInactive(10),
          decidingPrivacy(reported),
          undefined,
          recordingMeasures(executed),
        );
        expect(sweep).toMatchObject({ closed: 1, failed: 0 });
        expect(executed).toEqual([]);
        expect(reported).toEqual([]);
      }),
  );

  suite.effect(
    'moves the clock only on a successful change of intent, and not on a read, a refusal or a replay (#1978)',
    () =>
      Effect.gen(function* clock() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
        yield* h.ageRevision(first.cartRef.resourceId, 1, 80);
        const base = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 } as const;
        // a read, a refused change and the replay of the first addition leave the Cart at revision 1 and 80 days old
        const view = yield* h.read(principalA, scope);
        expect(view).toMatchObject({ revision: 1, state: 'OPEN_CART' });
        const refused = yield* Effect.flip(
          h.submit(principalA, scope, base, h.add(variant(3), '1'), {
            assortment: { decide: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
          }),
        );
        expect(refused).toMatchObject({ code: 'cart_change_unverifiable' });
        expect(yield* h.revisionRows(first.cartRef.resourceId)).toHaveLength(1);
        // 89 days after the first change, removing the last item restarts the period from the removal
        yield* h.ageRevision(first.cartRef.resourceId, 1, 89);
        const occurrence =
          (yield* h.revisionRows(first.cartRef.resourceId))[0]?.encoded_cart.entries[0]?.selectionId ?? '';
        const emptied = yield* h.submit(principalA, scope, base, { kind: 'REMOVE', occurrenceId: occurrence });
        expect(emptied).toMatchObject({ outcome: 'EMPTIED', revision: 2 });
        yield* h.ageRevision(first.cartRef.resourceId, 1, 91);
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope))).state).toBe('ACTIVE');
        expect(yield* h.read(principalA, scope)).toMatchObject({ occurrences: [], state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'moves the clock on a successful change of a Voucher or Payment Term choice, and not on a refused one (#1978)',
    () =>
      Effect.gen(function* choiceMovesClock() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
        const base = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 } as const;
        const voucher = yield* Schema.decodeUnknownEffect(CartChoiceChangeSchema)({
          kind: 'SET_CART_VOUCHER',
          voucherId: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
        });
        // 89 days after the last change of the lines, an owner refuses the choice: nothing is written, the clock stays
        yield* h.ageRevision(first.cartRef.resourceId, 1, 89);
        const refused = yield* Effect.flip(
          h.submit(
            principalA,
            scope,
            base,
            { choice: voucher, kind: 'CHOICE' },
            {
              pricing: { evaluate: () => Effect.succeed({ reason: 'NOT_PURCHASABLE', status: 'REJECTED' } as const) },
            },
          ),
        );
        expect(refused).toMatchObject({ code: 'cart_change_rejected' });
        // the accepted choice is a successful change of the purchase intent: the period restarts from it
        const chosen = yield* h.submit(principalA, scope, base, { choice: voucher, kind: 'CHOICE' });
        expect(chosen).toMatchObject({ outcome: 'UPDATED', revision: 2 });
        yield* h.ageRevision(first.cartRef.resourceId, 1, 91);
        expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope))).state).toBe('ACTIVE');
        expect(yield* h.read(principalA, scope)).toMatchObject({ revision: 2, state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'treats an expired Cart as not restorable on a read, and closes it on the next write instead of reviving it (#1977)',
    () =>
      Effect.gen(function* expiredRead() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.guestScope(session());
        const ack = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '3'));
        yield* h.ageRevision(ack.cartRef.resourceId, 1, 31);
        // the read neither shows the expired content nor writes anything, and says the Cart expired (a typed answer, #1977)
        expect(yield* h.read(principalA, scope)).toEqual({ state: 'CART_EXPIRED' });
        expect(yield* h.revisionRows(ack.cartRef.resourceId)).toHaveLength(1);
        // a live session does not revive it; a stale base on it conflicts, and a fresh start opens another Cart
        const stale = yield* Effect.flip(
          h.submit(principalA, scope, { cartRef: ack.cartRef, kind: 'OPEN_CART', revision: 1 }, h.add(variant(2), '1')),
        );
        expect(stale).toMatchObject({ code: 'cart_revision_conflict' });
        const fresh = yield* h.submit(principalA, scope, noCart, h.add(variant(2), '1'));
        expect(fresh.cartRef.resourceId).not.toBe(ack.cartRef.resourceId);
        expect((yield* h.revisionRows(ack.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
      }),
  );

  suite.effect(
    'answers CART_EXPIRED on a read exactly from the inactivity boundary, one second earlier the Cart (#1977, #1978)',
    () =>
      Effect.gen(function* boundaryRead() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.guestScope(session());
        const ack = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
        // 30 days minus one second old: still the open Cart, restored as it was (1,5 exactly)
        yield* h.ageRevision(ack.cartRef.resourceId, 1, 30, -1);
        const before = yield* h.read(principalA, scope);
        expect(before).toMatchObject({ revision: 1, state: 'OPEN_CART' });
        // exactly 30 days (the clock keeps running): the Cart expired, the owner row stays OPEN until a write or the sweep
        yield* h.ageRevision(ack.cartRef.resourceId, 1, 30);
        expect(yield* h.read(principalA, scope)).toEqual({ state: 'CART_EXPIRED' });
        expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        // the sweep still closes it, and what is closed is no open Cart
        expect(
          (yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope), retentionUnavailable)).state,
        ).toBe('CLOSED');
        expect(yield* h.read(principalA, scope)).toEqual({ state: 'NO_OPEN_CART' });
      }),
  );

  suite.effect(
    'closes a Cart once when two evaluations race, and an evaluation that lost never closes a changed Cart (#1978)',
    () =>
      Effect.gen(function* race() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.guestScope(session());
        const ack = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
        yield* h.ageRevision(ack.cartRef.resourceId, 1, 31);
        const results = yield* Effect.all(
          [
            h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope)),
            h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope)),
          ],
          { concurrency: 2 },
        );
        expect(results.filter(({ state }) => state === 'CLOSED')).toHaveLength(1);
        expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
      }),
  );

  suite.effect(
    'restores by authority, keeps a CLOSED Cart closed and a foreign CartRef unfound, and writes nothing (#1977)',
    () =>
      Effect.gen(function* restoration() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const scope = h.guestScope(session());
        const other = h.guestScope(session());
        const ack = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
        const restore = (
          asker: typeof scope,
          access: CartRestorationAccess,
          core: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE',
        ) =>
          h.inLifecycle(principalA, (lifecycle) =>
            lifecycle.restore({ access, cartRef: ack.cartRef, core, scope: asker }),
          );
        const restored = yield* restore(scope, guestAccess('VALID'));
        expect(restored.restoration).toEqual({ outcome: 'RESTORED' });
        expect(Option.getOrUndefined(restored.cart)?.revisionRef.revision).toBe(1);
        // lost continuity, a Core outage and a foreign CartRef each stay apart
        expect((yield* restore(scope, guestAccess('LOST'))).restoration).toEqual({
          outcome: 'NOT_RESTORABLE',
          reason: 'NOT_AVAILABLE',
        });
        expect((yield* restore(scope, guestAccess('VALID'), 'UNAVAILABLE')).restoration).toEqual({
          outcome: 'UNVERIFIABLE',
          reason: 'CORE_UNAVAILABLE',
        });
        expect((yield* restore(other, guestAccess('VALID'))).restoration).toEqual({
          outcome: 'NOT_RESTORABLE',
          reason: 'NO_OPEN_CART',
        });
        expect(yield* h.revisionRows(ack.cartRef.resourceId)).toHaveLength(1);
        // after the closing, a live Guest continuity still gets no Cart back
        yield* h.ageRevision(ack.cartRef.resourceId, 1, 31);
        expect((yield* restore(scope, guestAccess('VALID'))).restoration).toEqual({
          outcome: 'NOT_RESTORABLE',
          reason: 'CART_EXPIRED',
        });
        yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(scope));
        expect((yield* restore(scope, guestAccess('VALID'))).restoration).toEqual({
          outcome: 'NOT_RESTORABLE',
          reason: 'CART_CLOSED',
        });
      }),
  );

  suite.effect(
    'sweeps the Carts past their boundary in bounded batches, once, and leaves every Cart still inside its boundary (#1977)',
    () =>
      Effect.gen(function* sweep() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const oldGuest = yield* h.submit(principalA, h.guestScope(session()), noCart, h.add(variant(1), '1'));
        const olderGuest = yield* h.submit(principalA, h.guestScope(session()), noCart, h.add(variant(2), '1'));
        const freshGuest = yield* h.submit(principalA, h.guestScope(session()), noCart, h.add(variant(3), '1'));
        const retail = yield* h.submit(principalA, h.principalScope(principalA), noCart, h.add(variant(4), '1'));
        const oldRetail = yield* h.submit(principalB, h.principalScope(principalB), noCart, h.add(variant(5), '1'));
        yield* h.ageRevision(oldGuest.cartRef.resourceId, 1, 31);
        yield* h.ageRevision(olderGuest.cartRef.resourceId, 1, 40);
        yield* h.ageRevision(retail.cartRef.resourceId, 1, 31);
        yield* h.ageRevision(oldRetail.cartRef.resourceId, 1, 91);
        const sweepOnce = (batchSize: number) =>
          h.inLifecycle(principalA, (lifecycle) => lifecycle.sweepInactive(batchSize), retentionUnavailable);
        // the batch is bounded and oldest first: one Cart per run, the rest reported as still to do
        const first = yield* sweepOnce(1);
        expect(first).toEqual({ changedConcurrently: 0, closed: 1, examined: 1, failed: 0, more: true });
        expect((yield* h.revisionRows(oldRetail.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
        const second = yield* sweepOnce(1);
        expect(second).toEqual({ changedConcurrently: 0, closed: 1, examined: 1, failed: 0, more: true });
        expect((yield* h.revisionRows(olderGuest.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
        const third = yield* sweepOnce(10);
        expect(third).toEqual({ changedConcurrently: 0, closed: 1, examined: 1, failed: 0, more: false });
        expect((yield* h.revisionRows(oldGuest.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
        // idempotent: nothing is left to close, and a Retail Cart of 31 days and a fresh Guest Cart stay OPEN
        expect(yield* sweepOnce(10)).toEqual({
          changedConcurrently: 0,
          closed: 0,
          examined: 0,
          failed: 0,
          more: false,
        });
        expect((yield* h.revisionRows(retail.cartRef.resourceId)).at(-1)?.status).toBe('OPEN');
        expect((yield* h.revisionRows(freshGuest.cartRef.resourceId)).at(-1)?.status).toBe('OPEN');
        // each closing is one CLOSED revision on the evaluated revision, and its open scope is released
        expect((yield* h.revisionRows(oldGuest.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        expect((yield* h.cartRow(oldGuest.cartRef.resourceId))[0]?.open_scope_key).toBeNull();
      }),
  );

  suite.effect(
    'sweeps by the stored class and clock: a Counterparty Cart waits for 90 days, another company is never swept, one unreadable Cart does not stop the rest (#1978)',
    () =>
      Effect.gen(function* sweepByStoredClock() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const sweepOnce = (batchSize: number) =>
          h.inLifecycle(principalA, (lifecycle) => lifecycle.sweepInactive(batchSize), retentionUnavailable);
        const counterparty = yield* h.submit(
          principalA,
          h.principalScope(principalA, 'COUNTERPARTY'),
          noCart,
          h.add(variant(1), '1'),
        );
        const justInside = yield* h.submit(principalB, h.principalScope(principalB), noCart, h.add(variant(2), '1'));
        const broken = yield* h.submit(principalA, h.guestScope(session()), noCart, h.add(variant(3), '1'));
        const healthy = yield* h.submit(principalA, h.guestScope(session()), noCart, h.add(variant(4), '1'));
        // 89 days is inside a Counterparty boundary of 90; a Retail Cart just inside its own boundary stays too.
        yield* h.ageRevision(counterparty.cartRef.resourceId, 1, 89);
        yield* h.ageRevision(justInside.cartRef.resourceId, 1, 89, 86_000);
        yield* h.ageRevision(broken.cartRef.resourceId, 1, 31);
        yield* h.ageRevision(healthy.cartRef.resourceId, 1, 31);
        // The oldest stored Guest Cart cannot be decoded: it is that Cart's failure, counted, and the other one closes.
        yield* h.admin.withTransaction(
          Effect.gen(function* corrupt() {
            yield* h.admin`alter table commerce_cart.cart_revisions disable trigger user`;
            yield* h.admin`update commerce_cart.cart_revisions set encoded_cart = '{"unreadable":true}'::jsonb
            where tenant_id = ${h.tenantId} and cart_id = ${broken.cartRef.resourceId} and revision_number = 1`;
            yield* h.admin`alter table commerce_cart.cart_revisions enable trigger user`;
          }),
        );
        expect(yield* sweepOnce(10)).toEqual({
          changedConcurrently: 0,
          closed: 1,
          examined: 2,
          failed: 1,
          more: false,
        });
        expect((yield* h.revisionRows(healthy.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
        expect((yield* h.revisionRows(counterparty.cartRef.resourceId)).at(-1)?.status).toBe('OPEN');
        expect((yield* h.revisionRows(justInside.cartRef.resourceId)).at(-1)?.status).toBe('OPEN');
        // At 90 days a Counterparty Cart is past its boundary (the boundary is inclusive) and closes.
        yield* h.ageRevision(counterparty.cartRef.resourceId, 1, 90);
        const closes = yield* sweepOnce(10);
        expect(closes).toMatchObject({ closed: 1, failed: 1 });
        expect((yield* h.revisionRows(counterparty.cartRef.resourceId)).at(-1)?.status).toBe('CLOSED');
        // Another Legal Entity of the Tenant is not this sweep's: asked for it, the sweep sees none of these Carts.
        const otherCompany = yield* h.inTransaction(principalA, (executor, operational) =>
          cartLifecycleService({
            privacy: retentionUnavailable,
            scope: { ...operational, legalEntityId: '30000000-0000-4000-8000-0000000000ee' },
            transaction: executor,
          }).pipe(Effect.flatMap((lifecycle) => lifecycle.sweepInactive(10))),
        );
        expect(otherCompany).toEqual({ changedConcurrently: 0, closed: 0, examined: 0, failed: 0, more: false });
        expect((yield* h.revisionRows(justInside.cartRef.resourceId)).at(-1)?.status).toBe('OPEN');
      }),
  );

  suite.effect(
    'a write that commits between the sweep reading a Cart and closing it is kept: the close is refused, counted and never forced (#1978)',
    () =>
      Effect.gen(function* sweepRace() {
        const h = yield* l1bHarness({
          customerChange: makeCartCustomerChange,
          handoff: cartHandoffService,
          repeat: cartRepeatService,
          transfer: cartTransferService,
        });
        yield* h.initialize;
        const guest = h.guestScope(session());
        const stale = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1'));
        const cartId = stale.cartRef.resourceId;
        yield* h.ageRevision(cartId, 1, 31);
        const written = yield* Deferred.make<true, Effect.Error<ReturnType<typeof h.closeCart<never>>>>();
        const release = yield* Deferred.make<true>();
        // A real write of the customer's own takes the population lock, writes its revision and holds its transaction open.
        // (A change of content cannot be the race: a Cart past its boundary is closed by that change's own lazy settlement.)
        const writer = yield* h
          .closeCart(
            principalA,
            guest,
            stale.cartRef,
            1,
            Deferred.succeed(written, true).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(
            // a refused write must end the test, not leave it waiting for a signal that never comes
            Effect.tapCause((cause) => Deferred.failCause(written, cause)),
            Effect.forkChild,
          );
        yield* Deferred.await(written);
        // The sweep reads the candidate and its head as revision 1 (revision 2 is not committed), then waits for the lock.
        const sweep = yield* h
          .inLifecycle(principalA, (lifecycle) => lifecycle.sweepInactive(10), retentionUnavailable)
          .pipe(Effect.forkChild);
        const lockWaiters = Effect.gen(function* countWaiters() {
          const [row] = yield* h.admin<{
            readonly n: number;
          }>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
          return row?.n ?? 0;
        });
        let waiters = 0;
        for (let attempt = 0; attempt < 100 && waiters === 0; attempt += 1) {
          waiters = yield* lockWaiters;
          if (waiters === 0) {
            yield* Effect.sleep('50 millis');
          }
        }
        expect(waiters).toBeGreaterThan(0);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(writer);
        expect(yield* Fiber.join(sweep)).toEqual({
          changedConcurrently: 1,
          closed: 0,
          examined: 1,
          failed: 0,
          more: false,
        });
        // Exactly one closing: the customer's. The sweep forced nothing on top of it.
        const rows = yield* h.revisionRows(cartId);
        expect(rows.map(({ revision_number: n, status }) => [n, status])).toEqual([
          [1, 'OPEN'],
          [2, 'CLOSED'],
        ]);
      }),
  );

  suite.effect(
    'restores the own Cart on a second device and after a lost Guest continuity, through the restore read, and only for its holder (#1977)',
    () => restoreAcrossDevicesScenario,
  );

  suite.effect(
    'keeps a Cart of another seller, Channel or Market apart from the Cart of the same Principal (#1930, #1925)',
    () =>
      Effect.gen(function* separateScopes() {
        const h = yield* l1bHarness(g1Services);
        yield* h.initialize;
        const sibling = yield* l1bHarness(g1Services, { legalEntityId: otherSeller, tenantId: h.tenantId });
        const retail = h.principalScope(principalA);
        const own = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'));
        const otherChannel = withDimensions(retail, { channelId: 'B2B' });
        const otherMarketScope = withDimensions(retail, { marketId: otherMarket });
        const channelCart = yield* h.submit(principalA, otherChannel, noCart, h.add(variant(2), '2'));
        const marketCart = yield* h.submit(principalA, otherMarketScope, noCart, h.add(variant(3), '3'));
        const sellerScope = sibling.principalScope(principalA);
        const sellerCart = yield* sibling.submit(principalA, sellerScope, noCart, h.add(variant(4), '4'));
        const refs = [own, channelCart, marketCart, sellerCart].map(({ cartRef }) => cartRef.resourceId);
        expect(new Set(refs).size).toBe(4);
        expect((yield* h.counts).carts).toBe(4);
        // each scope reads exactly its own content, so the same Principal never sees another seller's, Channel's or Market's lines
        expect(amountsIn(yield* h.read(principalA, retail))).toEqual(['1']);
        expect(amountsIn(yield* h.read(principalA, otherChannel))).toEqual(['2']);
        expect(amountsIn(yield* h.read(principalA, otherMarketScope))).toEqual(['3']);
        expect(amountsIn(yield* sibling.read(principalA, sellerScope))).toEqual(['4']);
        // a second addition in the first scope raises that Cart only: the other three keep revision 1
        yield* h.submit(principalA, retail, g1BaseOf(own), h.add(variant(5), '1'));
        expect((yield* h.revisionRows(own.cartRef.resourceId)).length).toBe(2);
        for (const other of [channelCart, marketCart, sellerCart]) {
          expect((yield* h.revisionRows(other.cartRef.resourceId)).length).toBe(1);
        }
      }),
  );

  suite.effect(
    'does not take over a Cart stored before the scope key existed, and keeps it readable by its creator (#1925)',
    () =>
      Effect.gen(function* legacyCart() {
        const h = yield* l1bHarness(g1Services);
        yield* h.initialize;
        const legacy = yield* h.inTransaction(principalA, (executor, operational) =>
          cartPopulationService(executor, operational).pipe(
            Effect.flatMap((service) =>
              service.create(
                {
                  entries: [
                    {
                      kind: 'ADD',
                      quantity: h.addition(variant(1), '2').quantity,
                      selection: h.addition(variant(1), '2').selection,
                    },
                  ],
                },
                randomUUID(),
              ),
            ),
          ),
        );
        const [stored] = yield* h.admin<{
          readonly creator_principal_id: string | null;
          readonly open_scope_key: string | null;
          readonly scope_key: string | null;
        }>`select scope_key, open_scope_key, creator_principal_id from commerce_cart.carts where tenant_id = ${h.tenantId} and cart_id = ${legacy.cart.cartRef.resourceId}`;
        // the Cart has no provable scope: only the Principal and the seller are known of it
        expect(stored).toEqual({ creator_principal_id: principalA, open_scope_key: null, scope_key: null });
        const retail = h.principalScope(principalA);
        // the same Principal and seller, asking in a scope: no Cart is open there, and the legacy Cart is not assigned to it
        expect(yield* h.read(principalA, retail)).toEqual({ state: 'NO_OPEN_CART' });
        const scoped = yield* h.submit(principalA, retail, noCart, h.add(variant(2), '1'));
        expect(scoped.cartRef.resourceId).not.toBe(legacy.cart.cartRef.resourceId);
        expect((yield* h.counts).carts).toBe(2);
        // the legacy Cart is untouched and its creator can still work on it by its own reference and revision
        expect((yield* h.revisionRows(legacy.cart.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        const revised = yield* h.inTransaction(principalA, (executor, operational) =>
          cartPopulationService(executor, operational).pipe(
            Effect.flatMap((service) =>
              service.revise({ cartRef: legacy.cart.cartRef, entries: [], expectedRevision: 1 }, randomUUID()),
            ),
          ),
        );
        expect(revised.cart.revisionRef.revision).toBe(2);
        expect((yield* h.read(principalA, retail)).state).toBe('OPEN_CART');
      }),
  );

  suite.effect(
    'holds the Tenant and Action invocation uniqueness of revisions and Catalog history as database constraints (#1926)',
    () =>
      Effect.gen(function* effectConstraints() {
        const h = yield* l1bHarness(g1Services);
        const found = yield* h.admin<{
          readonly columns: readonly string[];
          readonly conname: string;
          readonly table_name: string;
        }>`select c.conname, t.relname as table_name, array_agg(a.attname::text order by k.ord) as columns
       from pg_constraint c
       join pg_class t on t.oid = c.conrelid
       join pg_namespace n on n.oid = t.relnamespace
       cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
       join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
       where n.nspname = 'commerce_cart' and c.contype = 'u'
         and c.conname in ('cart_revisions_invocation_uk', 'cart_population_history_invocation_uk')
       group by c.conname, t.relname order by c.conname`;
        expect(found.map(({ columns, conname, table_name }) => [conname, table_name, columns])).toEqual([
          [
            'cart_population_history_invocation_uk',
            'population_generation_history',
            ['tenant_id', 'action_invocation_id', 'cart_id'],
          ],
          ['cart_revisions_invocation_uk', 'cart_revisions', ['tenant_id', 'action_invocation_id', 'cart_id']],
        ]);
        // and the database itself refuses a second revision of one Cart under one Action invocation
        yield* h.initialize;
        const retail = h.principalScope(principalA);
        const first = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'));
        const second = yield* h.submit(principalA, retail, g1BaseOf(first), h.add(variant(2), '1'));
        const duplicate = yield* Effect.flip(
          h.admin.withTransaction(
            Effect.gen(function* collide() {
              yield* h.admin`alter table commerce_cart.cart_revisions disable trigger user`;
              yield* h.admin`update commerce_cart.cart_revisions set action_invocation_id = (select action_invocation_id from commerce_cart.cart_revisions where tenant_id = ${h.tenantId} and cart_id = ${first.cartRef.resourceId} and revision_number = 1) where tenant_id = ${h.tenantId} and cart_id = ${first.cartRef.resourceId} and revision_number = ${second.revision}`;
            }),
          ),
        );
        expect(duplicate).toMatchObject({ cause: { constraint: 'cart_revisions_invocation_uk' } });
      }),
  );

  suite.effect('updates the snapshot Catalog reads when an expiry closes a Cart, and only then (#1978)', () =>
    Effect.gen(function* expiryRefreshesCatalogSnapshot() {
      const h = yield* l1bHarness({
        customerChange: makeCartCustomerChange,
        handoff: cartHandoffService,
        repeat: cartRepeatService,
        transfer: cartTransferService,
      });
      yield* h.initialize;
      const expiring = h.guestScope(session());
      const staying = h.principalScope(principalA);
      const expiringAck = yield* h.submit(principalA, expiring, noCart, h.add(variant(1), '1'));
      const stayingAck = yield* h.submit(principalA, staying, noCart, h.add(variant(2), '2'));
      const snapshot = h.database
        .transaction((transaction) => {
          const operational = h.operationScope(principalA, false);
          return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap((executor) => cartPopulationService(executor, operational)),
            Effect.flatMap((population) =>
              population.readPopulationPage({ after: Option.none(), pageSize: Option.none(), tenantId: h.tenantId }),
            ),
          );
        })
        .pipe(Effect.provideService(WebCrypto.WebCrypto, globalThis.crypto));
      const held = (page: Effect.Success<typeof snapshot>) =>
        page.entries.map(({ cartRef }) => cartRef.resourceId).toSorted();
      const before = yield* snapshot;
      expect(held(before)).toEqual([expiringAck.cartRef.resourceId, stayingAck.cartRef.resourceId].toSorted());
      // Inside its boundary a settlement closes nothing and leaves the snapshot, and its generation, as it was.
      yield* h.ageRevision(expiringAck.cartRef.resourceId, 1, 29);
      expect((yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(expiring))).state).toBe('ACTIVE');
      const inside = yield* snapshot;
      expect(inside.generation).toBe(before.generation);
      // The expiry closes the Cart, and the snapshot Catalog reads no longer holds its selections: the generation moved.
      yield* h.ageRevision(expiringAck.cartRef.resourceId, 1, 30);
      expect(
        (yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(expiring), retentionUnavailable)).state,
      ).toBe('CLOSED');
      const after = yield* snapshot;
      expect(after.generation).not.toBe(before.generation);
      expect(held(after)).toEqual([stayingAck.cartRef.resourceId]);
    }),
  );
});
