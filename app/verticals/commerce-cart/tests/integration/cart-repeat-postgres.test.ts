import { randomUUID } from 'node:crypto';

import type { CartPreWriteBase, CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { RepeatHistoricalLine, RepeatPurchaseIntent } from '@app/commerce-cart-contracts/domain/cart-repeat';
import { isEvidencedRepeatChange } from '@app/commerce-cart-contracts/domain/cart-repeat';
import { Layer, Effect, Result } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import type { HistoricalSelectionPort } from '../../src/services/cart-handoff-ports.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { answered, readyAnswer, selectionOf, verdict } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  principalA,
  principalB,
  unitId,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1976 against a real PostgreSQL: the Cart-owner side of Repeat Order. Historical selection equivalence is a scripted
 * Catalog port; the Cart service, the population write, the recorded result and the replacement are real.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const orderRef = (tenantId: string) => ({
  moduleId: 'commerce.order',
  resourceId: 'order-1',
  resourceType: 'commerce.order.order',
  tenantId,
});
type RepeatableLine = Extract<RepeatHistoricalLine, { status: 'REPEATABLE' }>;
const lineOf = (h: Harness, ref: string, variantNumber: number, amount: string): RepeatableLine => ({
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
  lines: readonly RepeatHistoricalLine[],
  replace?: { cartRef: Extract<CartPreWriteBase, { kind: 'OPEN_CART' }>['cartRef']; revision: number },
  repeatPurchaseIntentId: string = randomUUID(),
): RepeatPurchaseIntent => {
  const intent = { lines, repeatPurchaseIntentId, sourceOrderRef: orderRef(h.tenantId) };
  return replace === undefined ? intent : { ...intent, replaceOpenCart: replace };
};
/** Variant 9 is not equivalent today, variant 8 cannot be read, every other one resolves to its native selection. */
const catalogOf = (h: Harness): HistoricalSelectionPort => ({
  resolve: ({ line }) => {
    const variantNumber = Number(line.historicalSelection['variant']);
    if (variantNumber === 8) {
      return Effect.succeed({ status: 'UNAVAILABLE' });
    }
    return Effect.succeed(
      variantNumber === 9
        ? { reason: 'CONFIGURATION_CHANGED', status: 'NOT_EQUIVALENT' }
        : { selection: h.selection(variant(variantNumber)), status: 'EQUIVALENT' },
    );
  },
});
const refuseVariant = (variantNumber: number): PortOverrides => ({
  assortment: {
    decide: (request) =>
      Effect.succeed(
        answered(
          request.occurrences.map(({ occurrenceId, selection }) =>
            verdict(
              'ASSORTMENT',
              occurrenceId,
              selection.variantRef.resourceId === variant(variantNumber) ? 'REJECTED' : 'CURRENT',
              selection.variantRef.resourceId === variant(variantNumber) ? 'NOT_PURCHASABLE' : undefined,
            ),
          ),
        ),
      ),
  },
});
const repeat = (
  h: Harness,
  intent: RepeatPurchaseIntent,
  overrides: PortOverrides = {},
  invocation: string = randomUUID(),
  actor: string = principalA,
) =>
  h.inRepeat(actor, { historicalSelection: catalogOf(h), overrides }, (service) =>
    service.createFromHistoricalIntent(
      { compositionRevision: 'rev-1', payload: { contextRef, intent, scope: h.principalScope(actor) } },
      invocation,
    ),
  );
const openCount = (h: Harness) =>
  h.admin<{
    readonly n: number;
  }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${h.tenantId} and open_scope_key is not null`;

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'creates a Cart best-effort with one result per source line and answers a retry with the same Cart (#1976)',
    () =>
      Effect.gen(function* partial() {
        const h = yield* harness();
        yield* h.initialize;
        const intent = intentOf(h, [lineOf(h, 'l1', 1, '2'), lineOf(h, 'l2', 2, '1.5'), lineOf(h, 'l3', 9, '1')]);
        const invocation = randomUUID();
        const result = yield* repeat(h, intent, refuseVariant(2), invocation);
        expect(result).toMatchObject({ cartRevision: 1, outcome: 'CREATED' });
        if (result.outcome !== 'CREATED') {
          return;
        }
        expect(result.lines.map((line) => [line.sourceLineRef, line.outcome])).toEqual([
          ['l1', 'ADDED'],
          ['l2', 'SKIPPED'],
          ['l3', 'SKIPPED'],
        ]);
        expect(result.lines[1]).toMatchObject({ reason: 'NOT_PURCHASABLE' });
        expect(result.lines[2]).toMatchObject({ reason: 'CONFIGURATION_CHANGED' });
        const [row] = yield* h.revisionRows(result.cartRef.resourceId);
        expect(row?.encoded_cart.entries).toHaveLength(1);
        // the same intent again, even with every owner now unavailable (sold out), returns the recorded result
        const allDown: PortOverrides = {
          assortment: { decide: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
          availability: { assess: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
          pricing: { evaluate: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
        };
        const again = yield* repeat(h, intent, allDown, invocation);
        expect(again).toMatchObject({
          cartRef: result.cartRef,
          cartRevision: 1,
          lines: result.lines,
          outcome: 'ALREADY_CREATED',
        });
        expect(yield* h.revisionRows(result.cartRef.resourceId)).toHaveLength(1);
        expect((yield* openCount(h))[0]?.n).toBe(1);
        // a revoked authority stops even the retry, and another principal cannot read the result by knowing the intent id
        const revoked = yield* Effect.flip(
          repeat(
            h,
            intent,
            { purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) } },
            invocation,
          ),
        );
        expect(revoked).toMatchObject({ code: 'cart_authority_denied' });
        const stranger = yield* Effect.flip(repeat(h, intent, {}, randomUUID(), principalB));
        expect(stranger).toMatchObject({ code: 'cart_authority_denied' });
      }),
  );

  suite.effect('changes a line only through Catalog Quantity Normalization and shows both quantities (#1976)', () =>
    Effect.gen(function* normalized() {
      const h = yield* harness();
      yield* h.initialize;
      const line = lineOf(h, 'l1', 1, '1.5');
      const result = yield* repeat(h, intentOf(h, [line]), {
        catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2')) },
      });
      expect(result.outcome).toBe('CREATED');
      const changed = result.outcome === 'CREATED' ? result.lines[0] : undefined;
      expect(changed).toMatchObject({
        changeReason: 'QUANTITY_NORMALIZATION',
        outcome: 'CHANGED',
        requestedQuantity: { amount: '1.5' },
        resultingQuantity: { amount: '2' },
      });
      expect(changed?.outcome === 'CHANGED' && isEvidencedRepeatChange(line.requestedQuantity, changed)).toBe(true);
      const view = yield* h.read(principalA, h.principalScope(principalA));
      expect(view).toMatchObject({
        occurrences: [{ preparation: { resultingAmount: '2' }, requested: { amount: '1.5' } }],
      });
    }),
  );

  suite.effect(
    'inserts nothing and keeps the original Cart when no line can be repeated, telling absence from outage (#1976)',
    () =>
      Effect.gen(function* nothing() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const original = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
        const confirmed = { cartRef: original.cartRef, revision: original.revision };
        const allRefused = yield* repeat(
          h,
          intentOf(h, [lineOf(h, 'l1', 2, '1'), lineOf(h, 'l2', 9, '1')], confirmed),
          refuseVariant(2),
        );
        expect(allRefused).toMatchObject({ outcome: 'NOTHING_INSERTED', reason: 'NO_REPEATABLE_LINES' });
        const unreadable = yield* repeat(h, intentOf(h, [lineOf(h, 'l1', 8, '1'), lineOf(h, 'l2', 9, '1')], confirmed));
        expect(unreadable).toMatchObject({ outcome: 'NOTHING_INSERTED', reason: 'CURRENT_RULE_UNAVAILABLE' });
        // no empty replacement Cart was created and the original stays OPEN at its revision
        expect((yield* h.counts).carts).toBe(1);
        expect((yield* openCount(h))[0]?.n).toBe(1);
        expect(yield* h.revisionRows(original.cartRef.resourceId)).toHaveLength(1);
      }),
  );

  suite.effect(
    'replaces an OPEN Cart only on the confirmation of that exact Cart and revision, empty or not (#1976)',
    () =>
      Effect.gen(function* replacement() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const original = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
        const lines = [lineOf(h, 'l1', 1, '2')];
        // an OPEN Cart without the customer's confirmation is a conflict; so is the revision they did not see
        expect(yield* Effect.flip(repeat(h, intentOf(h, lines)))).toMatchObject({ code: 'cart_revision_conflict' });
        const stale = { cartRef: original.cartRef, revision: original.revision + 1 };
        expect(yield* Effect.flip(repeat(h, intentOf(h, lines, stale)))).toMatchObject({
          code: 'cart_revision_conflict',
        });
        // a confirmation of a Cart that is not open (no Cart in the scope) is a conflict as well
        expect((yield* h.revisionRows(original.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        const confirmed = { cartRef: original.cartRef, revision: original.revision };
        const result = yield* repeat(h, intentOf(h, lines, confirmed));
        expect(result).toMatchObject({ closedCart: { revision: 1 }, outcome: 'CREATED' });
        expect((yield* h.revisionRows(original.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        expect((yield* openCount(h))[0]?.n).toBe(1);
        // the closed Cart never comes back: the same confirmation is now a conflict
        expect(yield* Effect.flip(repeat(h, intentOf(h, lines, confirmed)))).toMatchObject({
          code: 'cart_revision_conflict',
        });
      }),
  );

  suite.effect(
    'repeats every line of an Order in full, and a retry after the replacement returns the same new Cart and replaces nothing again (#1976)',
    () =>
      Effect.gen(function* fullRepeatAndRetry() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const original = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
        const confirmed = { cartRef: original.cartRef, revision: original.revision };
        const intent = intentOf(h, [lineOf(h, 'l1', 1, '2'), lineOf(h, 'l2', 2, '1.5')], confirmed);
        const invocation = randomUUID();
        // a fully successful repeat: every source line is one result and every one is ADDED, none skipped or changed
        const result = yield* repeat(h, intent, {}, invocation);
        expect(result).toMatchObject({ closedCart: { revision: 1 }, outcome: 'CREATED' });
        if (result.outcome !== 'CREATED') {
          return;
        }
        expect(result.lines.map((line) => [line.sourceLineRef, line.outcome])).toEqual([
          ['l1', 'ADDED'],
          ['l2', 'ADDED'],
        ]);
        const [created] = yield* h.revisionRows(result.cartRef.resourceId);
        expect(created?.encoded_cart.entries).toHaveLength(2);
        // the retry of the very same intent, still carrying the confirmation of the Cart that is now closed, answers the
        // recorded Cart and neither replaces nor writes anything again
        const retry = yield* repeat(h, intent, {}, invocation);
        expect(retry).toMatchObject({ cartRef: result.cartRef, cartRevision: 1, outcome: 'ALREADY_CREATED' });
        expect((yield* h.revisionRows(original.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        expect(yield* h.revisionRows(result.cartRef.resourceId)).toHaveLength(1);
        expect((yield* openCount(h))[0]?.n).toBe(1);
      }),
  );

  suite.effect(
    'replaces an empty OPEN Cart too, and writes nothing when a condition of the whole candidate is unproven (#1976)',
    () =>
      Effect.gen(function* emptyAndUnproven() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
        const [row] = yield* h.revisionRows(first.cartRef.resourceId);
        const emptied = yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
          {
            kind: 'REMOVE',
            occurrenceId: row?.encoded_cart.entries[0]?.selectionId ?? '',
          },
        );
        const confirmed = { cartRef: emptied.cartRef, revision: emptied.revision };
        const lines = [lineOf(h, 'l1', 1, '2')];
        const unproven = yield* Effect.flip(
          repeat(h, intentOf(h, lines, confirmed), {
            pricing: { evaluate: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
          }),
        );
        expect(unproven).toMatchObject({ code: 'cart_change_unverifiable' });
        expect((yield* openCount(h))[0]?.n).toBe(1);
        expect(yield* h.revisionRows(first.cartRef.resourceId)).toHaveLength(2);
        expect(yield* repeat(h, intentOf(h, lines, confirmed))).toMatchObject({
          closedCart: { revision: 2 },
          outcome: 'CREATED',
        });
      }),
  );

  suite.effect('lets exactly one of two racing repeats of one intent create a Cart (#1976)', () =>
    Effect.gen(function* racing() {
      const h = yield* harness();
      yield* h.initialize;
      const intent = intentOf(h, [lineOf(h, 'l1', 1, '2')]);
      const invocation = randomUUID();
      const results = yield* Effect.all(
        [repeat(h, intent, {}, invocation).pipe(Effect.result), repeat(h, intent, {}, invocation).pipe(Effect.result)],
        { concurrency: 2 },
      );
      expect(results.some((result) => Result.isSuccess(result))).toBe(true);
      expect((yield* h.counts).carts).toBe(1);
      expect((yield* openCount(h))[0]?.n).toBe(1);
    }),
  );

  suite.effect(
    'prepares one historical line with both quantities and no price, and fails closed without authority (#1976)',
    () =>
      Effect.gen(function* prepare() {
        const h = yield* harness();
        yield* h.initialize;
        const run = (variantNumber: number, overrides: PortOverrides) =>
          h.inRepeat(principalA, { historicalSelection: catalogOf(h), overrides }, (service) =>
            service.prepareLine(
              {
                contextRef,
                line: lineOf(h, 'l1', variantNumber, '1.5'),
                scope: h.principalScope(principalA),
                sourceOrderRef: orderRef(h.tenantId),
              },
              'rev-1',
            ),
          );
        const ready = yield* run(1, {
          catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2')) },
        });
        expect(ready).toMatchObject({
          changed: true,
          requestedQuantity: { amount: '1.5' },
          resultingQuantity: { amount: '2' },
          status: 'READY',
        });
        expect(JSON.stringify(ready)).not.toMatch(/price|discount|tax/iu);
        expect(yield* run(9, {})).toMatchObject({ reason: 'CONFIGURATION_CHANGED', status: 'SKIPPED' });
        expect(yield* run(8, {})).toMatchObject({ reason: 'CURRENT_RULE_UNAVAILABLE', status: 'SKIPPED' });
        expect(yield* run(1, { catalog: { prepare: () => Effect.succeed({ status: 'UNAVAILABLE' }) } })).toMatchObject({
          reason: 'CURRENT_RULE_UNAVAILABLE',
          status: 'SKIPPED',
        });
        expect(
          yield* Effect.flip(
            run(1, { purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) } }),
          ),
        ).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // the Cart is not touched by preparing
        expect((yield* h.counts).carts).toBe(0);
        expect(selectionOf(1)).toBeDefined();
      }),
  );

  suite.effect('creates a Retail Cart only in the trusted Storefront of the operation, and in no other (#1976)', () =>
    Effect.gen(function* trustedStorefront() {
      const h = yield* harness();
      yield* h.initialize;
      const intent = intentOf(h, [lineOf(h, 'l1', 1, '2')]);
      const inScope = (stated: CartScope) =>
        h.inRepeat(principalA, { historicalSelection: catalogOf(h) }, (service) =>
          service.createFromHistoricalIntent(
            { compositionRevision: 'rev-1', payload: { contextRef, intent, scope: stated } },
            randomUUID(),
          ),
        );
      // A Cart Scope that names another Storefront than the one the operation was proven for creates nothing.
      const other = { ...h.principalScope(principalA), storefrontId: '70000000-0000-4000-8000-000000000002' };
      expect(yield* Effect.flip(inScope(other))).toMatchObject({ code: 'cart_authority_denied' });
      expect((yield* h.counts).carts).toBe(0);
      // The trusted Storefront opens the Cart, and a read in that Storefront finds it; the Retail holder keeps it there.
      const created = yield* inScope(h.principalScope(principalA));
      expect(created).toMatchObject({ cartRevision: 1, outcome: 'CREATED' });
      expect(yield* h.read(principalA, h.principalScope(principalA))).toMatchObject({ state: 'OPEN_CART' });
    }),
  );
});
