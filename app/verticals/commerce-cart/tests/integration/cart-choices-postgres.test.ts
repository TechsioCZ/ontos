import { randomUUID } from 'node:crypto';

import { CartChoiceChangeSchema } from '@app/commerce-cart-contracts/domain/cart-choices';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { approvingPorts, readyAnswer } from '../support/cart-owner-fixtures.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1957, #1960, #1972 against a real PostgreSQL: the explicit Voucher and Payment Term choices are stored in the Cart
 * revision, a changed choice judges the whole candidate again, a choice an owner refuses stays visible and blocks, and a
 * new occurrence never inherits a choice.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const voucherA = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const voucherB = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const choice = (held: typeof CartChoiceChangeSchema.Type): CartChange => ({ choice: held, kind: 'CHOICE' });

const harnessWithTwoLines = () =>
  Effect.gen(function* twoLines() {
    const h = yield* l1bHarness(services);
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    yield* h.submit(principalA, scope, noCart, {
      additions: [h.addition(variant(1), '1'), h.addition(variant(2), '2')],
      kind: 'ADD',
    });
    const view = yield* h.read(principalA, scope);
    if (view.state !== 'OPEN_CART') {
      return yield* Effect.die('the harness Cart must be open');
    }
    const base = { cartRef: view.cartRef, kind: 'OPEN_CART', revision: view.revision } as const;
    return { base, h, occurrences: view.occurrences.map(({ occurrenceId }) => occurrenceId), scope };
  });

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'stores a Voucher choice in the revision, hands it to the owners and judges the whole candidate again (#1957)',
    () =>
      Effect.gen(function* storesChoice() {
        const { base, h, occurrences, scope } = yield* harnessWithTwoLines();
        const [first] = occurrences;
        const asked: (CandidateRequest['choices'] | 'none')[] = [];
        let prepared = 0;
        const ports = {
          catalog: {
            prepare: ({
              amount,
              selection,
            }: {
              readonly amount: string;
              readonly selection: Parameters<typeof readyAnswer>[0];
            }) => {
              prepared += 1;
              return Effect.succeed(readyAnswer(selection, amount));
            },
          },
          pricing: {
            evaluate: (request: CandidateRequest) => {
              asked.push(request.choices ?? 'none');
              return approvingPorts().pricing.evaluate(request);
            },
          },
        };
        const acknowledged = yield* h.submit(
          principalA,
          scope,
          base,
          choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: first ?? '', voucherId: voucherA }),
          ports,
        );
        expect(acknowledged).toMatchObject({ outcome: 'UPDATED', revision: 2 });
        // The whole candidate was asked again: both held lines are prepared, and Pricing is told the held choice.
        expect(prepared).toBe(2);
        expect(asked).toEqual([{ vouchers: { product: [{ occurrenceId: first, voucherId: voucherA }] } }]);
        const rows = yield* h.revisionRows(acknowledged.cartRef.resourceId);
        expect(rows.at(-1)?.encoded_cart).toMatchObject({
          choices: { vouchers: { product: [{ occurrenceId: first, voucherId: voucherA }] } },
        });
        // The next read shows the held choice; a customer sees what they chose.
        const view = yield* h.read(principalA, scope);
        expect(view).toMatchObject({
          choices: { vouchers: { product: [{ occurrenceId: first, voucherId: voucherA }] } },
          state: 'OPEN_CART',
        });
      }),
  );

  suite.effect(
    'refuses a choice an owner refuses, keeps what was held, and blocks a held choice that is refused later (#1957)',
    () =>
      Effect.gen(function* refusesChoice() {
        const { base, h, scope } = yield* harnessWithTwoLines();
        const refusing = {
          pricing: { evaluate: () => Effect.succeed({ reason: 'NOT_PURCHASABLE', status: 'REJECTED' } as const) },
        };
        const refused = yield* h
          .submit(principalA, scope, base, choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherA }), refusing)
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'cart_change_rejected' });
        const unchanged = yield* h.read(principalA, scope);
        expect(unchanged).not.toHaveProperty('choices');
        // Accepted once, refused later: the choice is still held and visible, and the Cart is not ready.
        yield* h.submit(principalA, scope, base, choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherB }));
        const blocked = yield* h.read(principalA, scope, refusing);
        expect(blocked).toMatchObject({
          choices: { vouchers: { cartVoucherId: voucherB, product: [] } },
          readiness: {
            blockers: expect.arrayContaining([
              expect.objectContaining({ code: 'PRICING', outcome: 'REJECTED', owner: 'PRICING' }),
            ]),
          },
          state: 'OPEN_CART',
        });
      }),
  );

  suite.effect(
    'never carries a Product Voucher choice to another occurrence, and clears a slot on request (#1957)',
    () =>
      Effect.gen(function* choiceStaysWithOccurrence() {
        const { base, h, occurrences, scope } = yield* harnessWithTwoLines();
        const [first, second] = occurrences;
        const set = yield* h.submit(
          principalA,
          scope,
          base,
          choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: first ?? '', voucherId: voucherA }),
        );
        const afterSet: typeof base = { cartRef: set.cartRef, kind: 'OPEN_CART', revision: set.revision };
        // Changing the occurrence gives it a new identity, which starts without the choice.
        const changed = yield* h.submit(principalA, scope, afterSet, {
          kind: 'CHANGE',
          occurrenceId: first ?? '',
          quantity: { amount: '3', unitRef: h.unit },
        });
        const rows = yield* h.revisionRows(changed.cartRef.resourceId);
        expect(rows.at(-1)?.encoded_cart).not.toHaveProperty('choices');
        // A choice for an occurrence the Cart does not hold is refused as invalid input.
        const unknown = yield* h
          .submit(
            principalA,
            scope,
            { cartRef: changed.cartRef, kind: 'OPEN_CART', revision: changed.revision },
            choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: first ?? '', voucherId: voucherA }),
          )
          .pipe(Effect.flip);
        expect(unknown).toMatchObject({ code: 'cart_input_invalid' });
        expect(second).toBeDefined();
        // Set and clear the Shipping slot.
        const shipping = yield* h.submit(
          principalA,
          scope,
          { cartRef: changed.cartRef, kind: 'OPEN_CART', revision: changed.revision },
          choice({ kind: 'SET_SHIPPING_VOUCHER', voucherId: voucherA }),
        );
        expect((yield* h.revisionRows(shipping.cartRef.resourceId)).at(-1)?.encoded_cart).toMatchObject({
          choices: { vouchers: { shippingVoucherId: voucherA } },
        });
        const cleared = yield* h.submit(
          principalA,
          scope,
          { cartRef: shipping.cartRef, kind: 'OPEN_CART', revision: shipping.revision },
          choice({ kind: 'CLEAR_SHIPPING_VOUCHER' }),
        );
        expect((yield* h.revisionRows(cleared.cartRef.resourceId)).at(-1)?.encoded_cart).not.toHaveProperty('choices');
      }),
  );

  suite.effect(
    'holds one Voucher per slot and per occurrence: a second choice is the customer own change of that slot, never a second Voucher, and a refused one replaces nothing (#1957)',
    () =>
      Effect.gen(function* oneVoucherPerSlot() {
        const { base, h, occurrences, scope } = yield* harnessWithTwoLines();
        const [first, second] = occurrences;
        const storedAfter = (submitted: { readonly cartRef: { readonly resourceId: string } }) =>
          h.revisionRows(submitted.cartRef.resourceId).pipe(Effect.map((rows) => rows.at(-1)?.encoded_cart));
        const openOn = (submitted: {
          readonly cartRef: typeof base.cartRef;
          readonly revision: number;
        }): typeof base => ({
          cartRef: submitted.cartRef,
          kind: 'OPEN_CART',
          revision: submitted.revision,
        });
        const cartA = yield* h.submit(
          principalA,
          scope,
          base,
          choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherA }),
        );
        const cartB = yield* h.submit(
          principalA,
          scope,
          openOn(cartA),
          choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherB }),
        );
        // the Cart slot holds B alone: A was not kept beside it and was not applied twice
        expect(yield* storedAfter(cartB)).toMatchObject({
          choices: { vouchers: { cartVoucherId: voucherB, product: [] } },
        });
        const productA = yield* h.submit(
          principalA,
          scope,
          openOn(cartB),
          choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: first ?? '', voucherId: voucherA }),
        );
        const productB = yield* h.submit(
          principalA,
          scope,
          openOn(productA),
          choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: first ?? '', voucherId: voucherB }),
        );
        const otherLine = yield* h.submit(
          principalA,
          scope,
          openOn(productB),
          choice({ kind: 'SET_PRODUCT_VOUCHER', occurrenceId: second ?? '', voucherId: voucherA }),
        );
        // one Voucher per occurrence: the first line holds B alone, the second its own, the Cart slot is untouched
        expect(yield* storedAfter(otherLine)).toMatchObject({
          choices: {
            vouchers: {
              cartVoucherId: voucherB,
              product: [
                { occurrenceId: first, voucherId: voucherB },
                { occurrenceId: second, voucherId: voucherA },
              ].toSorted((left, right) => (left.occurrenceId ?? '').localeCompare(right.occurrenceId ?? '')),
            },
          },
        });
        // a replacement an owner refuses writes nothing: no new revision, and nothing else takes the slot
        const refusing = {
          pricing: { evaluate: () => Effect.succeed({ reason: 'NOT_PURCHASABLE', status: 'REJECTED' } as const) },
        };
        const refused = yield* h
          .submit(
            principalA,
            scope,
            openOn(otherLine),
            choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherA }),
            refusing,
          )
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'cart_change_rejected' });
        expect((yield* h.revisionRows(otherLine.cartRef.resourceId)).at(-1)?.revision_number).toBe(otherLine.revision);
        expect(yield* storedAfter(otherLine)).toMatchObject({ choices: { vouchers: { cartVoucherId: voucherB } } });
      }),
  );

  suite.effect('holds an explicit Payment Term choice and clears it (#1960)', () =>
    Effect.gen(function* holdsPaymentTerm() {
      const { base, h, scope } = yield* harnessWithTwoLines();
      const paymentTermRef = {
        moduleId: 'payment.term-catalog',
        resourceId: randomUUID(),
        resourceType: 'payment.term-catalog.payment-term',
        tenantId: h.tenantId,
      };
      const setPaymentTerm = yield* Schema.decodeUnknownEffect(CartChoiceChangeSchema)({
        kind: 'SET_PAYMENT_TERM',
        paymentTermRef,
      });
      const set = yield* h.submit(principalA, scope, base, choice(setPaymentTerm));
      expect((yield* h.revisionRows(set.cartRef.resourceId)).at(-1)?.encoded_cart).toMatchObject({
        choices: { paymentTerm: { resourceId: paymentTermRef.resourceId } },
      });
      const cleared = yield* h.submit(
        principalA,
        scope,
        { cartRef: set.cartRef, kind: 'OPEN_CART', revision: set.revision },
        choice({ kind: 'CLEAR_PAYMENT_TERM' }),
      );
      expect((yield* h.revisionRows(cleared.cartRef.resourceId)).at(-1)?.encoded_cart).not.toHaveProperty('choices');
    }),
  );

  suite.effect(
    'judges a held choice against the currency owner again when its policy or support moves, and never makes another Cart (#1959)',
    () =>
      Effect.gen(function* currencyMoves() {
        const { base, h, scope } = yield* harnessWithTwoLines();
        const paymentTermRef = {
          moduleId: 'payment.term-catalog',
          resourceId: randomUUID(),
          resourceType: 'payment.term-catalog.payment-term',
          tenantId: h.tenantId,
        };
        const set = yield* h.submit(
          principalA,
          scope,
          base,
          choice(
            yield* Schema.decodeUnknownEffect(CartChoiceChangeSchema)({ kind: 'SET_PAYMENT_TERM', paymentTermRef }),
          ),
        );
        const rowsBefore = yield* h.revisionRows(set.cartRef.resourceId);
        const ready = yield* h.read(principalA, scope);
        expect(ready).toMatchObject({ cartRef: set.cartRef, revision: set.revision, state: 'OPEN_CART' });
        expect(ready).not.toMatchObject({
          readiness: { blockers: expect.arrayContaining([expect.objectContaining({ owner: 'PURCHASE_CURRENCY' })]) },
        });
        // The owner's policy, preference or Tenant support moved: its evidence of the held choice is not reused, it is asked again.
        const unsupported = {
          purchaseCurrency: {
            verify: () =>
              Effect.succeed({
                status: 'ANSWERED',
                verdict: { outcome: 'REJECTED', owner: 'PURCHASE_CURRENCY', reason: 'CURRENCY_UNSUPPORTED' },
              } as const),
          },
        };
        const another = {
          purchaseCurrency: {
            verify: () =>
              Effect.succeed({
                currencyCode: 'EUR',
                status: 'ANSWERED',
                verdict: { outcome: 'CURRENT', owner: 'PURCHASE_CURRENCY' },
              } as const),
          },
        };
        for (const moved of [unsupported, another]) {
          const blocked = yield* h.read(principalA, scope, moved);
          expect(blocked).toMatchObject({
            cartRef: set.cartRef,
            choices: { paymentTerm: { resourceId: paymentTermRef.resourceId } },
            readiness: {
              blockers: expect.arrayContaining([expect.objectContaining({ owner: 'PURCHASE_CURRENCY' })]),
            },
            revision: set.revision,
            state: 'OPEN_CART',
          });
        }
        // A currency that moved is no new Cart and no new revision, and when the owner agrees again the blocker is gone.
        expect(yield* h.revisionRows(set.cartRef.resourceId)).toHaveLength(rowsBefore.length);
        expect(yield* h.read(principalA, scope)).toMatchObject({ cartRef: set.cartRef, revision: set.revision });
      }),
  );
});
