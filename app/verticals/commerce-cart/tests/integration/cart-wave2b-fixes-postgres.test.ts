import { randomUUID } from 'node:crypto';

import type { CartDiagnosticRecord } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { RepeatHistoricalLine, RepeatPurchaseIntent } from '@app/commerce-cart-contracts/domain/cart-repeat';
import type { CartPreWriteBase } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import type { CartDiagnosticSink } from '../../src/services/cart-diagnostic-log.ts';
import type { HistoricalSelectionPort } from '../../src/services/cart-handoff-ports.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { answered, unavailableAnswer, verdict } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { scriptedPricing, termsRefOf } from '../support/cart-pricing-terms.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  otherContextRef,
  principalA,
  unitId,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 L1 wave 2b fix round against a real PostgreSQL: a Guest Quotation is no Retail authority, an expired Cart never
 * blocks a transfer or a repeat, a repeat result answers only its own repeat, one disclosure rule holds on every path,
 * every operation leaves a diagnostic, and a handoff hands over only the revision its decision was made on.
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
const EXPIRED_DAYS = 100;

const transferPayload = (sides: {
  readonly guest: ReturnType<Harness['guestScope']>;
  readonly guestBase: CartTransferPayload['source']['base'];
  readonly retail: ReturnType<Harness['principalScope']>;
  readonly retailBase: CartTransferPayload['target']['base'];
}): CartTransferPayload => ({
  source: { base: sides.guestBase, contextRef: otherContextRef, scope: sides.guest },
  target: { base: sides.retailBase, contextRef, scope: sides.retail },
});

const openCount = (h: Harness) =>
  h.admin<{
    readonly n: number;
  }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${h.tenantId} and open_scope_key is not null`;

const orderRef = (tenantId: string, id = 'order-1') => ({
  moduleId: 'commerce.order',
  resourceId: id,
  resourceType: 'commerce.order.order',
  tenantId,
});
const lineOf = (h: Harness, ref: string, variantNumber: number, amount: string): RepeatHistoricalLine => ({
  historicalSelection: { variant: variantNumber },
  requestedQuantity: {
    amount,
    unitRef: {
      moduleId: 'commerce.catalog',
      resourceId: unitId,
      resourceType: 'commerce.catalog.product-unit',
      tenantId: h.tenantId,
    },
  },
  sourceLineRef: ref,
  status: 'REPEATABLE',
});
const intentOf = (
  h: Harness,
  replace?: { cartRef: Extract<CartPreWriteBase, { kind: 'OPEN_CART' }>['cartRef']; revision: number },
  repeatPurchaseIntentId: string = randomUUID(),
  order = 'order-1',
): RepeatPurchaseIntent => {
  const intent = {
    lines: [lineOf(h, 'l1', 1, '2')],
    repeatPurchaseIntentId,
    sourceOrderRef: orderRef(h.tenantId, order),
  };
  return replace === undefined ? intent : { ...intent, replaceOpenCart: replace };
};
const catalogOf = (h: Harness): HistoricalSelectionPort => ({
  resolve: ({ line }) =>
    Effect.succeed({
      selection: h.selection(variant(Number(line.historicalSelection['variant']))),
      status: 'EQUIVALENT',
    }),
});
const repeatAs = (
  h: Harness,
  scope: ReturnType<Harness['principalScope']>,
  intent: RepeatPurchaseIntent,
  setup: {
    readonly diagnostics?: CartDiagnosticSink | undefined;
    readonly invocation?: string;
    readonly overrides?: PortOverrides;
  } = {},
) =>
  h.inRepeat(
    principalA,
    { diagnostics: setup.diagnostics, historicalSelection: catalogOf(h), overrides: setup.overrides ?? {} },
    (service) =>
      service.createFromHistoricalIntent(
        { compositionRevision: 'rev-1', payload: { contextRef, intent, scope } },
        setup.invocation ?? randomUUID(),
      ),
  );

const refusing: PortOverrides = {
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
};
const withRight = (disclosure: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT'): PortOverrides => ({
  ...refusing,
  purchasingContext: { verify: () => Effect.succeed({ disclosure, status: 'VERIFIED' }) },
});
const unpriced = (disclosure: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT'): PortOverrides => ({
  pricing: { evaluate: unavailableAnswer },
  purchasingContext: { verify: () => Effect.succeed({ disclosure, status: 'VERIFIED' }) },
});
const verdictsOf = (failure: { readonly _tag: string }) =>
  Schema.is(CartChangeRejected)(failure) ? failure.verdicts : [];

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('does not carry a Guest Quotation into the Retail Cart as the price baseline (#1934)', () =>
    Effect.gen(function* quotationBaseline() {
      const h = yield* harness();
      yield* h.initialize;
      const guest = h.guestScope(session());
      const retail = h.principalScope(principalA);
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '2'), {
        pricing: scriptedPricing({ amount: '80', quotation: true }),
      });
      const result = yield* h.inTransfer(principalA, { pricing: scriptedPricing({ amount: '100' }) }, (service) =>
        service.transfer(
          transferPayload({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart }),
          randomUUID(),
          'rev-1',
        ),
      );
      expect(result.outcome).toBe('TRANSFERRED');
      // the Retail price differs from what the Guest accepted under a Quotation: it needs the customer's confirmation
      const view = yield* h.read(principalA, retail, { pricing: scriptedPricing({ amount: '100' }) });
      expect(view.state === 'OPEN_CART' && view.readiness.state).not.toBe('READY');
      expect(view.state === 'OPEN_CART' && view.readiness.blockers.map(({ code }) => code)).toContain(
        'PRICE_RECONFIRMATION',
      );
    }),
  );

  suite.effect('settles an expired Cart before the transfer instead of failing on it for ever (#1934, #1977)', () =>
    Effect.gen(function* expiredTransferTargets() {
      const h = yield* harness();
      yield* h.initialize;
      const guest = h.guestScope(session());
      const retail = h.principalScope(principalA);
      const old = yield* h.submit(principalA, retail, noCart, h.add(variant(3), '1'));
      yield* h.ageRevision(old.cartRef.resourceId, 1, EXPIRED_DAYS);
      // the customer's view shows no Retail Cart content: it expired, and the read says so (CART_EXPIRED, #1977)
      expect(yield* h.read(principalA, retail)).toEqual({ state: 'CART_EXPIRED' });
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1'));
      const result = yield* h.inTransfer(principalA, {}, (service) =>
        service.transfer(
          transferPayload({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart }),
          randomUUID(),
          'rev-1',
        ),
      );
      expect(result.outcome).toBe('TRANSFERRED');
      expect((yield* h.revisionRows(old.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
      expect((yield* openCount(h))[0]?.n).toBe(1);
    }),
  );

  suite.effect('settles an expired Cart before a repeat, also when the repeat names that Cart (#1976)', () =>
    Effect.gen(function* expiredRepeatTargets() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const first = yield* h.submit(principalA, retail, noCart, h.add(variant(3), '1'));
      yield* h.ageRevision(first.cartRef.resourceId, 1, EXPIRED_DAYS);
      const created = yield* repeatAs(h, retail, intentOf(h));
      expect(created.outcome).toBe('CREATED');
      expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
      expect((yield* openCount(h))[0]?.n).toBe(1);
      // the customer confirmed replacing a Cart that then expired: the replacement still happens, once
      const second = yield* h
        .submit(principalA, retail, { kind: 'NO_OPEN_CART' }, h.add(variant(4), '1'))
        .pipe(Effect.flip);
      expect(second).toMatchObject({ code: 'cart_revision_conflict' });
      const open = created.outcome === 'CREATED' ? created.cartRef : undefined;
      if (open === undefined) {
        return;
      }
      yield* h.ageRevision(open.resourceId, 1, EXPIRED_DAYS);
      const replaced = yield* repeatAs(h, retail, intentOf(h, { cartRef: open, revision: 1 }));
      expect(replaced).toMatchObject({ closedCart: { revision: 1 }, outcome: 'CREATED' });
      expect((yield* h.revisionRows(open.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
      expect((yield* openCount(h))[0]?.n).toBe(1);
    }),
  );

  suite.effect('answers a repeat intent only in its own scope and for its own source Order (#1976)', () =>
    Effect.gen(function* boundReplay() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const buyer = h.principalScope(principalA, 'COUNTERPARTY');
      const intent = intentOf(h);
      const created = yield* repeatAs(h, retail, intent);
      expect(created.outcome).toBe('CREATED');
      // the same retry of the same repeat answers with its record
      expect((yield* repeatAs(h, retail, intent)).outcome).toBe('ALREADY_CREATED');
      // the same Principal as Buyer of a Counterparty gets a conflict, never the Retail Cart and its quantities
      expect(yield* Effect.flip(repeatAs(h, buyer, intent))).toMatchObject({ code: 'cart_revision_conflict' });
      // another source Order with the same intent id is not the old result either
      expect(
        yield* Effect.flip(repeatAs(h, retail, { ...intent, sourceOrderRef: orderRef(h.tenantId, 'order-2') })),
      ).toMatchObject({ code: 'cart_revision_conflict' });
      expect((yield* h.counts).carts).toBe(1);
    }),
  );

  suite.effect('applies one disclosure rule on the read and on every error path (#1979)', () =>
    Effect.gen(function* disclosureOnEveryPath() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const guest = h.guestScope(session());
      const ack = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'), {
        pricing: scriptedPricing({ amount: '10' }),
      });
      // a caller who may only prepare gets no Cart content from the read, not even its existence
      const writerOnly: PortOverrides = {
        purchasingContext: { verify: () => Effect.succeed({ disclosure: 'ACKNOWLEDGEMENT_ONLY', status: 'VERIFIED' }) },
      };
      expect(yield* Effect.flip(h.read(principalA, retail, writerOnly))).toMatchObject({
        code: 'cart_authority_denied',
      });
      // confirming a price: the verdicts of the refusal name no occurrence for a caller without the read right
      const confirm = (overrides: PortOverrides) =>
        Effect.flip(
          h.inChange(principalA, overrides, (service) =>
            service.confirmPrice(
              { base: baseOf(ack), contextRef, scope: retail },
              { termsRef: 'terms:unknown' },
              randomUUID(),
              'rev-1',
            ),
          ),
        );
      expect(
        verdictsOf(yield* confirm(unpriced('ACKNOWLEDGEMENT_ONLY'))).every((entry) => entry.occurrenceId === undefined),
      ).toBe(true);
      // a refused transfer and a refused repeat follow the same rule
      const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1'));
      const transferFailure = (disclosure: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT') =>
        Effect.flip(
          h.inTransfer(principalA, withRight(disclosure), (service) =>
            service.transfer(
              {
                ...transferPayload({ guest, guestBase: baseOf(guestAck), retail, retailBase: baseOf(ack) }),
                choice: 'USE_GUEST',
              },
              randomUUID(),
              'rev-1',
            ),
          ),
        );
      const reader = yield* transferFailure('CONTENT');
      const redacted = yield* transferFailure('ACKNOWLEDGEMENT_ONLY');
      expect(verdictsOf(reader).some((entry) => entry.occurrenceId !== undefined)).toBe(true);
      expect(verdictsOf(redacted).every((entry) => entry.occurrenceId === undefined)).toBe(true);
      const repeated = yield* Effect.flip(
        repeatAs(h, h.principalScope(principalA, 'COUNTERPARTY'), intentOf(h), {
          overrides: {
            pricing: { evaluate: unavailableAnswer },
            purchasingContext: {
              verify: () => Effect.succeed({ disclosure: 'ACKNOWLEDGEMENT_ONLY', status: 'VERIFIED' }),
            },
          },
        }),
      );
      expect(repeated).toMatchObject({ code: 'cart_change_unverifiable' });
      expect(verdictsOf(repeated).every((entry) => entry.occurrenceId === undefined)).toBe(true);
    }),
  );

  suite.effect(
    'records a diagnostic for transfer, repeat, price confirmation, read and inactivity closure (#1980)',
    () =>
      Effect.gen(function* diagnostics() {
        const h = yield* harness();
        yield* h.initialize;
        const records: CartDiagnosticRecord[] = [];
        const sink = (record: CartDiagnosticRecord) =>
          Effect.sync(() => {
            records.push(record);
          });
        const retail = h.principalScope(principalA);
        const guest = h.guestScope(session());
        const price = { amount: '10' };
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1'), {
          pricing: scriptedPricing(price),
        });
        const invocation = randomUUID();
        const transferred = yield* h.inTransfer(
          principalA,
          { pricing: scriptedPricing({ amount: '12' }) },
          (service) =>
            service.transfer(
              transferPayload({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart }),
              invocation,
              'rev-1',
            ),
          sink,
        );
        expect(records.at(-1)).toMatchObject({
          actorKind: 'RETAIL',
          classification: 'ACCEPTED',
          effectIdentity: invocation,
          operation: 'TRANSFER',
          resultingRevision: 1,
        });
        // a stale transfer is a conflict
        yield* Effect.flip(
          h.inTransfer(
            principalA,
            {},
            (service) =>
              service.transfer(
                transferPayload({ guest, guestBase: baseOf(guestAck), retail, retailBase: noCart }),
                randomUUID(),
                'rev-1',
              ),
            sink,
          ),
        );
        expect(records.at(-1)).toMatchObject({ classification: 'CONFLICT', operation: 'TRANSFER' });
        if (transferred.outcome !== 'TRANSFERRED') {
          return;
        }
        // reading and confirming the changed price
        yield* h.inChange(
          principalA,
          { pricing: scriptedPricing({ amount: '12' }) },
          (service) => service.read({ contextRef, scope: retail }, 'rev-1'),
          { diagnostics: sink },
        );
        expect(records.at(-1)).toMatchObject({ operation: 'READ' });
        const confirmation = randomUUID();
        yield* h.inChange(
          principalA,
          { pricing: scriptedPricing({ amount: '12' }) },
          (service) =>
            service.confirmPrice(
              { base: baseOf(transferred.target), contextRef, scope: retail },
              { termsRef: termsRefOf('12', 1) },
              confirmation,
              'rev-1',
            ),
          { diagnostics: sink },
        );
        expect(records.at(-1)).toMatchObject({
          classification: 'ACCEPTED',
          effectIdentity: confirmation,
          operation: 'CONFIRM_PRICE',
        });
        // a repeat that replaces the Cart
        const repeatInvocation = randomUUID();
        const created = yield* repeatAs(h, retail, intentOf(h, { cartRef: transferred.target.cartRef, revision: 1 }), {
          diagnostics: sink,
          invocation: repeatInvocation,
        });
        expect(records.at(-1)).toMatchObject({
          classification: 'ACCEPTED',
          effectIdentity: repeatInvocation,
          operation: 'REPEAT_ORDER',
        });
        // the closure by inactivity states its system origin and the identity of its own effect
        const lifecycleScope = h.principalScope(principalA);
        const open = created.outcome === 'CREATED' ? created.cartRef : undefined;
        if (open === undefined) {
          return;
        }
        yield* h.ageRevision(open.resourceId, 1, EXPIRED_DAYS);
        yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.settleExpiry(lifecycleScope), undefined, sink);
        expect(records.at(-1)).toMatchObject({
          actorKind: 'SYSTEM',
          cartRef: { resourceId: open.resourceId },
          classification: 'ACCEPTED',
          operation: 'CLOSE_INACTIVE',
        });
        expect(records.at(-1)?.effectIdentity).toBeDefined();
      }),
  );

  suite.effect('keeps a Cart created by a repeat unready until the customer confirms the price shown (#1976)', () =>
    Effect.gen(function* noBaseline() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const pricing = { pricing: scriptedPricing({ amount: '10' }) };
      const created = yield* repeatAs(h, retail, intentOf(h), { overrides: pricing });
      if (created.outcome !== 'CREATED') {
        return;
      }
      const before = yield* h.read(principalA, retail, pricing);
      expect(before.state === 'OPEN_CART' && before.readiness.state).toBe('UNVERIFIABLE');
      yield* h.inChange(principalA, pricing, (service) =>
        service.confirmPrice(
          { base: baseOf({ cartRef: created.cartRef, revision: created.cartRevision }), contextRef, scope: retail },
          { termsRef: termsRefOf('10', 1) },
          randomUUID(),
          'rev-1',
        ),
      );
      const after = yield* h.read(principalA, retail, pricing);
      expect(after.state === 'OPEN_CART' && after.readiness.state).toBe('READY');
    }),
  );

  suite.effect('does not confirm a price on an expired Cart (#1955)', () =>
    Effect.gen(function* expiredConfirm() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const pricing = { pricing: scriptedPricing({ amount: '10' }) };
      const ack = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'), pricing);
      yield* h.ageRevision(ack.cartRef.resourceId, 1, EXPIRED_DAYS);
      const refused = yield* Effect.flip(
        h.inChange(principalA, pricing, (service) =>
          service.confirmPrice(
            { base: baseOf(ack), contextRef, scope: retail },
            { termsRef: termsRefOf('10', 1) },
            randomUUID(),
            'rev-1',
          ),
        ),
      );
      expect(refused).toMatchObject({ code: 'cart_closed' });
    }),
  );

  suite.effect('hands over only the revision its Checkout decision was made on (#1995)', () =>
    Effect.gen(function* movedBetweenReads() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      const price = { amount: '10' };
      const first = yield* h.submit(principalA, retail, noCart, h.add(variant(1), '1'), {
        pricing: scriptedPricing(price),
      });
      const services = yield* Effect.context<Effect.Services<ReturnType<Harness['submit']>>>();
      let evaluations = 0;
      const racing: PortOverrides = {
        pricing: {
          evaluate: (request) => {
            evaluations += 1;
            const inner = scriptedPricing(price).evaluate(request);
            // another tab adds a line right after this read of the Cart
            return evaluations === 1
              ? inner.pipe(
                  Effect.tap(() =>
                    h
                      .submit(principalA, retail, baseOf(first), h.add(variant(2), '1'), {
                        pricing: scriptedPricing(price),
                      })
                      .pipe(Effect.provide(services), Effect.orDie),
                  ),
                )
              : inner;
          },
        },
      };
      const entered = yield* h.inHandoff(
        principalA,
        {
          overrides: racing,
          ports: { ...unavailableHandoffPorts, recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) } },
        },
        (service) => service.checkoutEntry({ compositionRevision: 'rev-1', contextRef, scope: retail }, 1),
      );
      expect(entered.source).toBeUndefined();
      expect(entered.decision.kind).toBe('REVISION_CHANGED');
    }),
  );
});
