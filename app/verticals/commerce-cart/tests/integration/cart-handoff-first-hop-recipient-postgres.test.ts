import { randomUUID } from 'node:crypto';

import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import type { CartOwnerPortSet } from '../../src/services/cart-owner-ports.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { scriptedPricing } from '../support/cart-pricing-terms.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 K3 (#1992, #1993, #1995) against a real PostgreSQL: the production Cart gives its handoff service no `ports`, so
 * the recipient authority is the one published authority there is for the customer's own first hop, Customer Context's
 * verification of the presented purchase context for the exact revision. Only that owner is scripted, at the boundary
 * of its published client; a Checkout entry answers ENTER only when it answers and the Cart is READY at the revision.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });

type Harness = Effect.Success<ReturnType<typeof harness>>;
type Verification = Effect.Success<ReturnType<CartOwnerPortSet['purchasingContext']['verify']>>;
const verified: Verification = { disclosure: 'CONTENT', status: 'VERIFIED' };
const notAuthorized: Verification = { status: 'NOT_AUTHORIZED' };
const unavailable: Verification = { status: 'UNAVAILABLE' };

/** The owner answers each verification in turn: the Cart read first, the recipient authority after it. */
const answering = (answers: readonly Verification[]): CartOwnerPortSet['purchasingContext'] => {
  let asked = 0;
  return {
    verify: () =>
      Effect.sync(() => {
        const answer = answers[Math.min(asked, answers.length - 1)] ?? unavailable;
        asked += 1;
        return answer;
      }),
  };
};

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'enters Checkout on the production default only when the recipient authority answers and the Cart is READY at the revision (#1995)',
    () =>
      Effect.gen(function* checkout() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const price = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'), {
          pricing: scriptedPricing(price),
        });
        const enter = (answers: readonly Verification[], revision = 1) =>
          h.inHandoff(
            principalA,
            // no `ports`: the production wiring
            { overrides: { pricing: scriptedPricing(price), purchasingContext: answering(answers) } },
            (service) => service.checkoutEntry({ compositionRevision: 'rev-1', contextRef, scope }, revision),
          );
        const entered = yield* enter([verified]);
        expect(entered.decision).toEqual({ kind: 'ENTER', stays: 'OPEN' });
        expect(entered.source).toMatchObject({ purpose: 'CHECKOUT_ENTRY', revision: 1 });
        // the customer's own proof held for the read, but the recipient authority answers denied or not at all
        expect((yield* enter([verified, notAuthorized])).decision).toEqual({
          kind: 'REFUSED',
          reason: 'AUTHORITY_DENIED',
        });
        expect((yield* enter([verified, unavailable])).decision).toEqual({
          kind: 'REFUSED',
          reason: 'AUTHORITY_UNAVAILABLE',
        });
        // a recipient that answers does not make a stale revision enterable
        expect((yield* enter([verified], 2)).decision).toMatchObject({ kind: 'REVISION_CHANGED' });
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
      }),
  );

  suite.effect(
    'releases the Delivery source on the production default only when the recipient authority answers (#1992)',
    () =>
      Effect.gen(function* delivery() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'), {
          pricing: scriptedPricing({ amount: '100' }),
        });
        const asked = (answers: readonly Verification[]) =>
          h.inHandoff(
            principalA,
            { overrides: { pricing: scriptedPricing({ amount: '100' }), purchasingContext: answering(answers) } },
            (service) => service.deliveryOfferInput({ compositionRevision: 'rev-1', contextRef, scope }),
          );
        expect((yield* asked([verified])).kind).toBe('SOURCE');
        expect(yield* Effect.flip(asked([verified, notAuthorized]))).toMatchObject({
          code: 'cart_authority_denied',
        });
        expect(yield* Effect.flip(asked([verified, unavailable]))).toMatchObject({
          code: 'cart_authority_unavailable',
        });
      }),
  );

  suite.effect(
    'gives the direct-path output on the production default only when the recipient authority answers, for a READY Cart (#1993)',
    () =>
      Effect.gen(function* directPath() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const pricing = scriptedPricing({ amount: '100' });
        const first = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'), { pricing });
        // The revision that is handed over is READY, as the Cart itself reads it.
        const held = yield* h.read(principalA, scope, { pricing });
        expect(held).toMatchObject({ readiness: { state: 'READY' }, revision: 1, state: 'OPEN_CART' });
        yield* h.closeCart(principalA, scope, first.cartRef, first.revision);
        yield* h.recordFinalSubmission({
          buyer: principalA,
          cartId: first.cartRef.resourceId,
          closingRevision: 2,
          sourceRevision: 1,
          time: '2026-12-21T10:00:00.000Z',
        });
        const target = { cartRef: first.cartRef, closingRevision: 2, sourceRevision: 1 };
        const output = (answers: readonly Verification[]) =>
          h.inHandoff(
            principalA,
            // no `ports`: the production wiring, whose recipient authority is Customer Context's verification
            { overrides: { pricing, purchasingContext: answering(answers) } },
            (service) => service.directPathOutput({ compositionRevision: 'rev-1', contextRef, scope }, target),
          );
        const given = yield* output([verified]);
        expect(given.kind).toBe('OUTPUT');
        if (given.kind === 'OUTPUT') {
          expect(given.output.sourceRevision.revision).toBe(1);
          expect(given.output.closingRevision.revision).toBe(2);
          // The exact decimal quantity, with no approval or Principal stand-in.
          expect(given.output.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5']);
        }
        // the customer's proof held for the read, but the recipient authority answers denied or not at all
        expect(yield* Effect.flip(output([verified, notAuthorized]))).toMatchObject({ code: 'cart_authority_denied' });
        expect(yield* Effect.flip(output([verified, unavailable]))).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // a recipient that answers gives nothing for a revision that is no recorded submission
        expect(
          (yield* h.inHandoff(
            principalA,
            { overrides: { pricing, purchasingContext: answering([verified]) } },
            (service) =>
              service.directPathOutput(
                { compositionRevision: 'rev-1', contextRef, scope },
                { ...target, sourceRevision: 2 },
              ),
          )).kind,
        ).toBe('NOT_FOUND');
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
      }),
  );

  const holders = [
    { name: 'a Guest', scopeOf: (h: Harness) => h.guestScope(`ccc:guest-session:${randomUUID()}`) },
    { name: 'a Counterparty holder', scopeOf: (h: Harness) => h.principalScope(principalA, 'COUNTERPARTY') },
  ] as const;

  for (const holder of holders) {
    suite.effect(
      `enters Checkout for ${holder.name} on the production default only when the recipient authority answers and the Cart is READY (#1995)`,
      () =>
        Effect.gen(function* holderEntry() {
          const h = yield* harness();
          yield* h.initialize;
          const scope = holder.scopeOf(h);
          const price = { amount: '100' };
          const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'), {
            pricing: scriptedPricing(price),
          });
          const enter = (answers: readonly Verification[], revision = first.revision, as = scope) =>
            h.inHandoff(
              principalA,
              // no `ports`: the production wiring
              { overrides: { pricing: scriptedPricing(price), purchasingContext: answering(answers) } },
              (service) => service.checkoutEntry({ compositionRevision: 'rev-1', contextRef, scope: as }, revision),
            );
          const entered = yield* enter([verified]);
          expect(entered.decision).toEqual({ kind: 'ENTER', stays: 'OPEN' });
          expect(entered.source).toMatchObject({ purpose: 'CHECKOUT_ENTRY', revision: first.revision });
          expect((yield* enter([verified, notAuthorized])).decision).toEqual({
            kind: 'REFUSED',
            reason: 'AUTHORITY_DENIED',
          });
          expect((yield* enter([verified, unavailable])).decision).toEqual({
            kind: 'REFUSED',
            reason: 'AUTHORITY_UNAVAILABLE',
          });
          // a recipient that answers does not make a stale revision enterable
          expect((yield* enter([verified], first.revision + 1)).decision).toMatchObject({ kind: 'REVISION_CHANGED' });
          // another holder of the same kind has no Cart to enter with, whatever the revision it names
          const stranger =
            holder.name === 'a Guest'
              ? h.guestScope(`ccc:guest-session:${randomUUID()}`)
              : h.principalScope(principalB, 'COUNTERPARTY');
          const refused = yield* enter([verified], first.revision, stranger);
          expect(refused.decision.kind).not.toBe('ENTER');
          expect(refused).not.toHaveProperty('source');
          // entering writes nothing: the Cart stays OPEN at the same revision
          expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        }),
    );
  }
});
