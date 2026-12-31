import { randomUUID } from 'node:crypto';

import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Layer, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { scriptedPricing } from '../support/cart-pricing-terms.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  otherContextRef,
  principalA,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1934 against a real PostgreSQL: the Guest-to-Retail transfer as one effect over both Carts' revisions, with the
 * choice when both hold content, the price the customer must confirm again, the race with another tab, the lost response
 * and the refusals that write nothing.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;
type CartRefOf = Extract<CartTransferPayload['source']['base'], { kind: 'OPEN_CART' }>['cartRef'];
const baseOf = (ack: { readonly cartRef: CartRefOf; readonly revision: number }) =>
  ({ cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision }) as const;
const session = () => `ccc:guest-session:${randomUUID()}`;

const payloadOf = (sides: {
  readonly choice?: 'KEEP_RETAIL' | 'USE_GUEST';
  readonly guest: ReturnType<Harness['guestScope']>;
  readonly guestBase: CartTransferPayload['source']['base'];
  readonly retail: ReturnType<Harness['principalScope']>;
  readonly retailBase: CartTransferPayload['target']['base'];
}): CartTransferPayload => {
  const payload = {
    source: { base: sides.guestBase, contextRef: otherContextRef, scope: sides.guest },
    target: { base: sides.retailBase, contextRef, scope: sides.retail },
  };
  return sides.choice === undefined ? payload : { ...payload, choice: sides.choice };
};

const guestAndRetail = (h: Harness) => ({ guest: h.guestScope(session()), retail: h.principalScope(principalA) });

const openCartCount = (h: Harness) =>
  h.admin<{
    readonly n: number;
  }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${h.tenantId} and open_scope_key is not null`;

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('moves a Guest Cart into a missing Retail Cart as one effect and closes the source (#1934)', () =>
    Effect.gen(function* noRetailCart() {
      const h = yield* harness();
      yield* h.initialize;
      const { guest, retail } = guestAndRetail(h);
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1.5'));
      const invocation = randomUUID();
      const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart });
      const result = yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, invocation, 'rev-1'));
      expect(result).toMatchObject({ closedSource: { revision: 2 }, outcome: 'TRANSFERRED', target: { revision: 1 } });
      if (result.outcome !== 'TRANSFERRED') {
        return;
      }
      // exact decimal intent in the target with its own identity; the Guest revisions are untouched history
      const targetRows = yield* h.revisionRows(result.target.cartRef.resourceId);
      expect(targetRows.map(({ status }) => status)).toEqual(['OPEN']);
      expect(targetRows[0]?.encoded_cart.entries).toHaveLength(1);
      const guestRows = yield* h.revisionRows(guestAck.cartRef.resourceId);
      expect(guestRows.map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
      expect(targetRows[0]?.encoded_cart.entries[0]?.selectionId).not.toBe(
        guestRows[0]?.encoded_cart.entries[0]?.selectionId,
      );
      expect(yield* h.read(principalA, retail)).toMatchObject({
        occurrences: [{ requested: { amount: '1.5' } }],
        state: 'OPEN_CART',
      });
      // the Guest Cart never comes back, even with its continuity still valid
      expect(yield* h.read(principalA, guest)).toEqual({ state: 'NO_OPEN_CART' });
      // a retry of the same invocation answers with the same effect, writes nothing and survives a lost Guest session
      const lostGuest: PortOverrides = {
        purchasingContext: {
          verify: ({ scope }) =>
            Effect.succeed(
              scope.holder.kind === 'GUEST'
                ? { status: 'NOT_AUTHORIZED' }
                : { disclosure: 'CONTENT', status: 'VERIFIED' },
            ),
        },
      };
      const replay = yield* h.inTransfer(principalA, lostGuest, (service) =>
        service.transfer(payload, invocation, 'rev-1'),
      );
      expect(replay).toEqual(result);
      expect(yield* h.revisionRows(result.target.cartRef.resourceId)).toHaveLength(1);
      expect(yield* h.revisionRows(guestAck.cartRef.resourceId)).toHaveLength(2);
      // a revoked Retail authority stops even the replay
      const revoked = yield* Effect.flip(
        h.inTransfer(
          principalA,
          { purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) } },
          (service) => service.transfer(payload, invocation, 'rev-1'),
        ),
      );
      expect(revoked).toMatchObject({ code: 'cart_authority_denied' });
    }),
  );

  suite.effect('uses an empty Retail Cart and never opens a second one (#1934)', () =>
    Effect.gen(function* emptyRetailCart() {
      const h = yield* harness();
      yield* h.initialize;
      const { guest, retail } = guestAndRetail(h);
      const retailAck = yield* h.submit(principalA, retail, noCart, h.add(variant(2), '1'));
      const [row] = yield* h.revisionRows(retailAck.cartRef.resourceId);
      const emptied = yield* h.submit(principalA, retail, baseOf(retailAck), {
        kind: 'REMOVE',
        occurrenceId: row?.encoded_cart.entries[0]?.selectionId ?? '',
      });
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '4'));
      const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: baseOf(emptied) });
      const result = yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1'));
      expect(result).toMatchObject({
        outcome: 'TRANSFERRED',
        target: { cartRef: { resourceId: retailAck.cartRef.resourceId }, revision: 3 },
      });
      expect((yield* openCartCount(h))[0]?.n).toBe(1);
    }),
  );

  suite.effect(
    'asks for a choice when both Carts hold content, merges nothing and keeps the source on KEEP_RETAIL (#1934)',
    () =>
      Effect.gen(function* choice() {
        const h = yield* harness();
        yield* h.initialize;
        const { guest, retail } = guestAndRetail(h);
        const retailAck = yield* h.submit(principalA, retail, noCart, h.add(variant(2), '1'));
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '4'));
        const sides = { guest, guestBase: baseOf(guestAck), retail, retailBase: baseOf(retailAck) };
        const asked = yield* h.inTransfer(principalA, {}, (service) =>
          service.transfer(payloadOf(sides), randomUUID(), 'rev-1'),
        );
        expect(asked).toMatchObject({ outcome: 'CHOICE_REQUIRED', source: { revision: 1 }, target: { revision: 1 } });
        const kept = yield* h.inTransfer(principalA, {}, (service) =>
          service.transfer(payloadOf({ ...sides, choice: 'KEEP_RETAIL' }), randomUUID(), 'rev-1'),
        );
        expect(kept).toMatchObject({ outcome: 'KEPT_TARGET', target: { revision: 1 } });
        expect(yield* h.revisionRows(guestAck.cartRef.resourceId)).toHaveLength(1);
        expect(yield* h.revisionRows(retailAck.cartRef.resourceId)).toHaveLength(1);
        // choosing the Guest content replaces the Retail content (no merge) and closes the Guest Cart
        const replaced = yield* h.inTransfer(principalA, {}, (service) =>
          service.transfer(payloadOf({ ...sides, choice: 'USE_GUEST' }), randomUUID(), 'rev-1'),
        );
        expect(replaced).toMatchObject({
          outcome: 'TRANSFERRED',
          target: { cartRef: { resourceId: retailAck.cartRef.resourceId }, revision: 2 },
        });
        const view = yield* h.read(principalA, retail);
        expect(view).toMatchObject({ occurrences: [{ requested: { amount: '4' } }], state: 'OPEN_CART' });
        expect(view.state === 'OPEN_CART' ? view.occurrences : []).toHaveLength(1);
        expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
      }),
  );

  suite.effect('transfers nothing for an empty Guest Cart and never replaces a populated Retail Cart (#1934)', () =>
    Effect.gen(function* emptyGuest() {
      const h = yield* harness();
      yield* h.initialize;
      const { guest, retail } = guestAndRetail(h);
      const retailAck = yield* h.submit(principalA, retail, noCart, h.add(variant(2), '1'));
      const payload = payloadOf({
        choice: 'USE_GUEST',
        guest,
        guestBase: noCart,
        retail,
        retailBase: baseOf(retailAck),
      });
      const result = yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1'));
      expect(result).toEqual({ outcome: 'NOTHING_TO_TRANSFER' });
      expect(yield* h.revisionRows(retailAck.cartRef.resourceId)).toHaveLength(1);
    }),
  );

  suite.effect(
    'writes nothing when an owner refuses or cannot verify the content, or a revision is stale (#1934)',
    () =>
      Effect.gen(function* refusals() {
        const h = yield* harness();
        yield* h.initialize;
        const { guest, retail } = guestAndRetail(h);
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '2'));
        const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart });
        const run = (overrides: PortOverrides, body: CartTransferPayload = payload) =>
          Effect.flip(h.inTransfer(principalA, overrides, (service) => service.transfer(body, randomUUID(), 'rev-1')));
        const refused = yield* run({
          assortment: {
            decide: (request) =>
              Effect.succeed({
                status: 'ANSWERED',
                verdicts: request.occurrences.map(({ occurrenceId }) => ({
                  occurrenceId,
                  outcome: 'REJECTED',
                  owner: 'ASSORTMENT',
                  reason: 'NOT_PURCHASABLE',
                })),
              }),
          },
        });
        expect(refused).toMatchObject({ code: 'cart_change_rejected' });
        expect(yield* run({ pricing: { evaluate: () => Effect.succeed({ status: 'UNAVAILABLE' }) } })).toMatchObject({
          code: 'cart_change_unverifiable',
        });
        expect(
          yield* run({ purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) } }),
        ).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // another Guest change after the base was read: the stale base conflicts and closes nothing
        yield* h.submit(principalA, guest, baseOf(guestAck), h.add(variant(3), '1'));
        expect(yield* run({})).toMatchObject({ code: 'cart_revision_conflict' });
        // another Storefront is another Cart Scope, never a transfer target
        const elsewhere = yield* Schema.decodeUnknownEffect(CartScopeSchema)({
          ...(yield* Schema.encodeEffect(CartScopeSchema)(retail)),
          storefrontId: '70000000-0000-4000-8000-000000000002',
        });
        const crossed = { ...payload, target: { ...payload.target, scope: elsewhere } };
        expect(yield* run({}, crossed)).toMatchObject({ code: 'cart_authority_denied' });
        expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'OPEN',
        ]);
        expect((yield* h.counts).carts).toBe(1);
      }),
  );

  suite.effect('lets exactly one of two racing transfers win and keeps one OPEN Retail Cart (#1934)', () =>
    Effect.gen(function* racing() {
      const h = yield* harness();
      yield* h.initialize;
      const { guest, retail } = guestAndRetail(h);
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '2'));
      const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart });
      const results = yield* Effect.all(
        [
          h
            .inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1'))
            .pipe(Effect.result),
          h
            .inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1'))
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      expect(results.filter((result) => Result.isSuccess(result))).toHaveLength(1);
      expect(results.filter((result) => Result.isFailure(result))).toHaveLength(1);
      expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual([
        'OPEN',
        'CLOSED',
      ]);
      expect((yield* h.counts).carts).toBe(2);
    }),
  );

  suite.effect(
    'keeps the price the Guest accepted as the baseline so a changed Retail price needs confirmation (#1934)',
    () =>
      Effect.gen(function* changedPrice() {
        const h = yield* harness();
        yield* h.initialize;
        const { guest, retail } = guestAndRetail(h);
        const guestPrice = { amount: '100' };
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '2'), {
          pricing: scriptedPricing(guestPrice),
        });
        const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart });
        const retailPrice = { amount: '90' };
        const result = yield* h.inTransfer(principalA, { pricing: scriptedPricing(retailPrice) }, (service) =>
          service.transfer(payload, randomUUID(), 'rev-1'),
        );
        expect(result.outcome).toBe('TRANSFERRED');
        // the transfer is not the confirmation: the first read in the Retail scope is blocked on the changed price
        const view = yield* h.read(principalA, retail, { pricing: scriptedPricing(retailPrice) });
        expect(view.state === 'OPEN_CART' && view.readiness.blockers.map(({ code }) => code)).toContain(
          'PRICE_RECONFIRMATION',
        );
        // an unchanged price blocks nothing
        const same = yield* h.read(principalA, retail, { pricing: scriptedPricing(guestPrice) });
        expect(same.state === 'OPEN_CART' && same.readiness.blockers.map(({ code }) => code)).not.toContain(
          'PRICE_RECONFIRMATION',
        );
      }),
  );

  suite.effect('refuses a transfer into another Tenant, seller, Channel or Market and writes nothing (#1934)', () =>
    Effect.gen(function* crossScopeTransfer() {
      const h = yield* harness();
      yield* h.initialize;
      const { guest, retail } = guestAndRetail(h);
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '2'));
      const withDimensions = (
        replace: Partial<
          Pick<typeof CartScopeSchema.Encoded, 'channelId' | 'marketId' | 'sellingLegalEntityId' | 'tenantId'>
        >,
      ) => Schema.decodeUnknownSync(CartScopeSchema)({ ...Schema.encodeSync(CartScopeSchema)(retail), ...replace });
      const targets = {
        channel: withDimensions({ channelId: 'B2B' }),
        market: withDimensions({ marketId: '60000000-0000-4000-8000-000000000002' }),
        seller: withDimensions({ sellingLegalEntityId: '30000000-0000-4000-8000-000000000002' }),
        tenant: withDimensions({ tenantId: randomUUID() }),
      };
      const payloadTo = (target: typeof retail) =>
        payloadOf({ guest, guestBase: baseOf(guestAck), retail: target, retailBase: noCart });
      for (const [dimension, target] of Object.entries(targets)) {
        const refused = yield* Effect.flip(
          h.inTransfer(principalA, {}, (service) => service.transfer(payloadTo(target), randomUUID(), 'rev-1')),
        );
        expect(refused, dimension).toMatchObject({ code: 'cart_authority_denied' });
      }
      // nothing was written: the Guest Cart is still its one OPEN revision and no Retail Cart exists
      expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
      expect((yield* h.counts).carts).toBe(1);
      // the same Cart into the real Retail scope is what succeeds, so the refusals were about the scope
      const done = yield* h.inTransfer(principalA, {}, (service) =>
        service.transfer(payloadTo(retail), randomUUID(), 'rev-1'),
      );
      expect(done.outcome).toBe('TRANSFERRED');
    }),
  );

  suite.effect(
    'publishes no half of a transfer when the write fails midway and completes it as one effect on the retry (#1934)',
    () =>
      Effect.gen(function* failedWrite() {
        const h = yield* harness();
        yield* h.initialize;
        const { guest, retail } = guestAndRetail(h);
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1.5'));
        const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart });
        const invocation = randomUUID();
        // A real failure inside the one transaction: the database refuses every closing revision of this Tenant (the tenant id is a UUID).
        const guard = `g1_refuse_close_${h.tenantId.replaceAll('-', '')}`;
        yield* h.admin.unsafe(
          `create function commerce_cart.${guard}() returns trigger language plpgsql as $$ begin raise exception 'injected failure before the close is written'; end $$`,
        );
        yield* h.admin.unsafe(
          `create trigger ${guard} before insert on commerce_cart.cart_revisions for each row when (new.status = 'CLOSED' and new.tenant_id = '${h.tenantId}'::uuid) execute function commerce_cart.${guard}()`,
        );
        const dropGuard = h.admin
          .unsafe(`drop trigger if exists ${guard} on commerce_cart.cart_revisions`)
          .pipe(Effect.andThen(h.admin.unsafe(`drop function if exists commerce_cart.${guard}()`)), Effect.orDie);
        const failed = yield* Effect.flip(
          h.inTransfer(principalA, {}, (service) => service.transfer(payload, invocation, 'rev-1')),
        ).pipe(Effect.ensuring(dropGuard));
        expect(failed).toBeDefined();
        // nothing of the effect is visible: no Retail Cart, the Guest Cart still its one OPEN revision and still readable
        expect((yield* h.counts).carts).toBe(1);
        expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        expect(yield* h.read(principalA, retail)).toEqual({ state: 'NO_OPEN_CART' });
        expect(yield* h.read(principalA, guest)).toMatchObject({ state: 'OPEN_CART' });
        // the retry of the same invocation, now without the failure, is the whole effect once
        const done = yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, invocation, 'rev-1'));
        expect(done).toMatchObject({ closedSource: { revision: 2 }, outcome: 'TRANSFERRED', target: { revision: 1 } });
        expect((yield* h.counts).carts).toBe(2);
        expect((yield* h.revisionRows(guestAck.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        const again = yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, invocation, 'rev-1'));
        expect(again).toEqual(done);
        expect((yield* h.counts).carts).toBe(2);
      }),
  );
});
