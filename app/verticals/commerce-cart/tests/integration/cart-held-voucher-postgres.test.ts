import type { CartChoiceChangeSchema } from '@app/commerce-cart-contracts/domain/cart-choices';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { AdminSql, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { approvingPorts, guestSessionRef } from '../support/cart-owner-fixtures.ts';
import { scriptedPricing } from '../support/cart-pricing-terms.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1957 against a real PostgreSQL under the request role (the missing bullets of the registry): a held Voucher that
 * becomes invalid stays a visible choice and blocks until the customer removes it, a valid Voucher that is not applied
 * never blocks, and a read, a refresh or a repeated verification consumes nothing the Cart keeps. The Pricing owner is
 * scripted at the Cart's port of its published purchase-purpose answer: a refusal as Pricing's verification states it.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const voucherA = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const choice = (held: typeof CartChoiceChangeSchema.Type): CartChange => ({ choice: held, kind: 'CHOICE' });

const holdsVoucher = (request: CandidateRequest) => request.choices?.vouchers?.cartVoucherId === voucherA;

/** Pricing refuses exactly while the candidate holds the Voucher, in the way a known refusal or an unproven answer reaches the Cart. */
const refusingWhileHeld = (how: 'KNOWN_REFUSAL' | 'UNPROVEN'): PortOverrides => ({
  pricing: {
    evaluate: (request) =>
      holdsVoucher(request)
        ? Effect.succeed(
            how === 'KNOWN_REFUSAL' ? { reason: 'NOT_PURCHASABLE', status: 'REJECTED' } : { status: 'UNAVAILABLE' },
          )
        : approvingPorts().pricing.evaluate(request),
  },
});

const harnessWithVoucher = () =>
  Effect.gen(function* withVoucher() {
    const h = yield* l1bHarness(services);
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    yield* h.submit(principalA, scope, noCart, {
      additions: [h.addition(variant(1), '1'), h.addition(variant(2), '2')],
      kind: 'ADD',
    });
    const first = yield* h.read(principalA, scope);
    if (first.state !== 'OPEN_CART') {
      return yield* Effect.die('the harness Cart must be open');
    }
    const base = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision } as const;
    const set = yield* h.submit(principalA, scope, base, choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherA }));
    return { h, scope, set };
  });

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'keeps an invalid held Voucher as a visible choice that blocks Checkout, and judges the real candidate again after the customer removes it (#1957 H2)',
    () =>
      Effect.gen(function* invalidHeldVoucher() {
        const { h, scope, set } = yield* harnessWithVoucher();
        const rowsBefore = (yield* h.revisionRows(set.cartRef.resourceId)).length;
        for (const how of ['KNOWN_REFUSAL', 'UNPROVEN'] as const) {
          // Read again and again: the owner no longer accepts the Voucher, the Cart neither drops nor rewrites the choice.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const blocked = yield* h.read(principalA, scope, refusingWhileHeld(how));
            expect(blocked).toMatchObject({
              choices: { vouchers: { cartVoucherId: voucherA, product: [] } },
              readiness: { blockers: expect.arrayContaining([expect.objectContaining({ code: 'PRICING' })]) },
              revision: set.revision,
              state: 'OPEN_CART',
            });
            expect(blocked.state === 'OPEN_CART' ? blocked.readiness?.state : undefined).not.toBe('READY');
          }
        }
        expect(yield* h.revisionRows(set.cartRef.resourceId)).toHaveLength(rowsBefore);
        // The customer resolves it explicitly: the candidate without the Voucher is asked again, with no choice at all.
        const asked: (CandidateRequest['choices'] | 'none')[] = [];
        const observing: PortOverrides = {
          pricing: {
            evaluate: (request) => {
              asked.push(request.choices ?? 'none');
              return refusingWhileHeld('KNOWN_REFUSAL').pricing?.evaluate(request) ?? Effect.die('pricing is scripted');
            },
          },
        };
        const removed = yield* h.submit(
          principalA,
          scope,
          { cartRef: set.cartRef, kind: 'OPEN_CART', revision: set.revision },
          choice({ kind: 'CLEAR_CART_VOUCHER' }),
          observing,
        );
        expect(removed).toMatchObject({ outcome: 'UPDATED', revision: set.revision + 1 });
        expect(asked).toEqual(['none']);
        const resolved = yield* h.read(principalA, scope, refusingWhileHeld('KNOWN_REFUSAL'));
        expect(resolved).not.toHaveProperty('choices');
        expect(resolved).not.toHaveProperty('amounts.voucher');
        expect(resolved).toMatchObject({ readiness: { blockers: [], state: 'READY' }, state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'does not block Checkout for a valid held Voucher that is not applied, and a read, a refresh and a repeated verification consume nothing the Cart keeps (#1957 H5)',
    () =>
      Effect.gen(function* refreshConsumesNothing() {
        const { h, scope, set } = yield* harnessWithVoucher();
        const admin = yield* AdminSql;
        const tableCounts = Effect.gen(function* counts() {
          const [revisions] = yield* admin<{
            readonly n: number;
          }>`select count(*)::int as n from commerce_cart.cart_revisions where tenant_id = ${h.tenantId}`;
          const [finals] = yield* admin<{
            readonly n: number;
          }>`select count(*)::int as n from commerce_cart.final_cart_candidates where tenant_id = ${h.tenantId}`;
          return { finals: finals?.n, revisions: revisions?.n };
        });
        const before = yield* tableCounts;
        const rowsBefore = yield* h.revisionRows(set.cartRef.resourceId);
        // Pricing states the Voucher valid but not applied (it lost on priority): the owner priced the candidate, nothing blocks.
        const reads = [];
        for (let refresh = 0; refresh < 3; refresh += 1) {
          reads.push(yield* h.read(principalA, scope));
        }
        for (const view of reads) {
          expect(view).toMatchObject({
            amounts: { voucher: { kind: 'NOT_APPLIED' } },
            choices: { vouchers: { cartVoucherId: voucherA, product: [] } },
            readiness: { blockers: [], state: 'READY' },
            revision: set.revision,
          });
        }
        // A refresh writes nothing: no revision, no stored change of the held choice, no commitment-side record.
        expect(yield* tableCounts).toEqual(before);
        expect(yield* h.revisionRows(set.cartRef.resourceId)).toEqual(rowsBefore);
        // The Cart owns no usage counter or consumption: no column or table of its schema is one.
        const stored = yield* admin<{
          readonly name: string;
        }>`select table_name || '.' || column_name as name from information_schema.columns where table_schema = 'commerce_cart' and (column_name ~* '(usage|consum)' or table_name ~* '(usage|consum)')`;
        expect(stored).toEqual([]);
      }),
  );

  suite.effect('shows the Guest only the current Cart voucher and never stores or reuses its benefit', () =>
    Effect.gen(function* guestVoucherRead() {
      const h = yield* l1bHarness(services);
      yield* h.initialize;
      const scope = h.guestScope(guestSessionRef);
      const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
      const voucher = {
        discount: { amount: '12.1', amountBasis: 'GROSS', currencyCode: 'CZK' },
        kind: 'APPLIED',
      } as const;
      const discounted = scriptedPricing({ amount: '90' });
      const owner: PortOverrides = {
        pricing: {
          evaluate: (request) =>
            discounted
              .evaluate(request)
              .pipe(
                Effect.map((answer) =>
                  answer.status === 'PRICED' && holdsVoucher(request) ? { ...answer, voucher } : answer,
                ),
              ),
        },
      };
      const set = yield* h.submit(
        principalA,
        scope,
        { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
        choice({ kind: 'SET_CART_VOUCHER', voucherId: voucherA }),
        owner,
      );
      expect(set).not.toHaveProperty('amounts');
      const current = yield* h.read(principalA, scope, owner);
      expect(current).toMatchObject({
        amounts: { total: '90', voucher },
        readiness: { state: 'READY' },
        revision: set.revision,
      });
      expect(current).not.toHaveProperty('heldTerms.voucher');
      const missing = yield* h.read(principalA, scope, { pricing: discounted });
      expect(missing).not.toHaveProperty('amounts');
      expect(missing).toMatchObject({ readiness: { state: 'UNVERIFIABLE' }, revision: set.revision });
      expect(yield* h.read(principalA, scope)).toMatchObject({
        amounts: { voucher: { kind: 'NOT_APPLIED' } },
        revision: set.revision,
      });
      yield* h.submit(
        principalA,
        scope,
        { cartRef: set.cartRef, kind: 'OPEN_CART', revision: set.revision },
        choice({ kind: 'CLEAR_CART_VOUCHER' }),
      );
      const cleared = yield* h.read(principalA, scope);
      expect(cleared).toMatchObject({ amounts: { total: '100' }, revision: set.revision + 1 });
      expect(cleared).not.toHaveProperty('amounts.voucher');
      expect(cleared).not.toHaveProperty('choices');
    }),
  );
});
