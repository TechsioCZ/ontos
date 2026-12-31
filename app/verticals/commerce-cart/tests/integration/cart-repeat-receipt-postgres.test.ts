import { randomUUID } from 'node:crypto';

import type {
  RepeatHistoricalLine,
  RepeatPurchaseIntent,
  CartRepeatPayload,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Layer, ConfigProvider, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange, liveCartOwnerPorts } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import type { HistoricalSelectionPort } from '../../src/services/cart-handoff-ports.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { repeatCandidateOf } from '../../src/services/cart-repeat-resolution.ts';
import { resolveRepeatLines, verifyRepeatCandidate } from '../../src/services/cart-repeat-verification.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { ownerEvidenceOf, scriptedOwners } from '../support/cart-owner-wire.ts';
import type { OwnerModes, OwnerWorld } from '../support/cart-owner-wire.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  otherContextRef,
  principalA,
  principalB,
  unitId,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1976 (ADR-0041, the product owner's decision on H3): Repeat Order decides on a sealed receipt of the Cart's own
 * verification, through the production owner ports (every owner unavailable until a receipt answers). The Cart resolves
 * each source line and verifies the owner evidence of the lines that resolved as the storefront workload, with owners
 * scripted only at their published-client boundary; the Action opens the receipt for exactly this repeat, its intent,
 * its lines and its confirmed replacement, and writes the occurrences the owners were asked about.
 */

const keyBytes = new Uint8Array(32).fill(7);
const key = Redacted.make(keyBytes);
const withKey = ConfigProvider.fromUnknown({
  ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64'),
});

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
const intentOf = (
  h: Harness,
  lines: readonly RepeatHistoricalLine[],
  replace?: RepeatPurchaseIntent['replaceOpenCart'],
  repeatPurchaseIntentId: string = randomUUID(),
): RepeatPurchaseIntent => {
  const intent = { lines, repeatPurchaseIntentId, sourceOrderRef: orderRef(h.tenantId) };
  return replace === undefined ? intent : { ...intent, replaceOpenCart: replace };
};

/** The owners' world for a repeat: the identities the digest of this very repeat names, and the first resolved line. */
const worldOf = Effect.fn('repeatReceipt.world')(function* worldFor(
  h: Harness,
  intent: RepeatPurchaseIntent,
  scope: CartScope,
  variantNumber: number,
  amount: string,
) {
  const candidate = yield* repeatCandidateOf({ intent, scope });
  const world: OwnerWorld = {
    amount,
    candidateDigest: candidate.digest,
    contextRef,
    ids: candidate.ids.slice(0, 1),
    marketId: scope.marketId,
    principalId: principalA,
    profileResourceId: `profile-${principalA}`,
    scope,
    selection: h.selection(variant(variantNumber)),
    tenantId: h.tenantId,
    unitRef: h.unit,
  };
  return { candidate, world };
});

const verifyOnce = Effect.fn('repeatReceipt.verify')(function* verifySealed(
  h: Harness,
  run: {
    readonly amount?: string;
    readonly intent: RepeatPurchaseIntent;
    readonly modes?: OwnerModes;
    readonly scope: CartScope;
    readonly variantNumber?: number;
  },
) {
  const { world } = yield* worldOf(h, run.intent, run.scope, run.variantNumber ?? 1, run.amount ?? '1.5');
  return yield* verifyRepeatCandidate({
    calls: scriptedOwners(world, run.modes ?? {}),
    historical: catalogOf(h),
    key,
    request: {
      contextRef,
      intent: run.intent,
      kind: 'REPEAT',
      ownerEvidence: ownerEvidenceOf(world),
      scope: run.scope,
    },
  });
});

const payloadOf = (
  intent: RepeatPurchaseIntent,
  scope: CartScope,
  receipt: string | null,
  context = contextRef,
): CartRepeatPayload =>
  receipt === null
    ? { contextRef: context, intent, scope }
    : { candidateReceipt: receipt, contextRef: context, intent, scope };

/** The repeat Action's service with the production owner ports: every owner unavailable until a receipt answers. */
const repeatWithReceipt = (
  h: Harness,
  actor: string,
  payload: CartRepeatPayload,
  invocation: string,
  historical: HistoricalSelectionPort = catalogOf(h),
) =>
  h
    .inTransaction(actor, (executor, operational) =>
      cartRepeatService({
        historicalSelection: historical,
        portsFor: liveCartOwnerPorts,
        scope: operational,
        transaction: executor,
      }).pipe(
        Effect.flatMap((service) =>
          service.createFromHistoricalIntent({ compositionRevision: 'rev-1', payload }, invocation),
        ),
      ),
    )
    .pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));

const openCount = (h: Harness) =>
  h.admin<{
    readonly n: number;
  }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${h.tenantId} and open_scope_key is not null`;

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('creates the Cart on the receipt of the real verification, with the occurrence the owners named', () =>
    Effect.gen(function* repeatOnReceipt() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const intent = intentOf(h, [lineOf(h, 'l1', 1, '1.5'), lineOf(h, 'l2', 9, '1')]);
      const verified = yield* verifyOnce(h, { intent, scope });
      expect(verified.status).toBe('VERIFIED');
      if (verified.status !== 'VERIFIED') {
        return;
      }
      const { candidate } = yield* worldOf(h, intent, scope, 1, '1.5');
      const invocation = randomUUID();
      const result = yield* repeatWithReceipt(
        h,
        principalA,
        payloadOf(intent, scope, verified.candidateReceipt),
        invocation,
      );
      expect(result).toMatchObject({ cartRevision: 1, outcome: 'CREATED' });
      if (result.outcome !== 'CREATED') {
        return;
      }
      expect(result.lines.map((line) => [line.sourceLineRef, line.outcome])).toEqual([
        ['l1', 'ADDED'],
        ['l2', 'SKIPPED'],
      ]);
      // The Cart wrote the occurrence the owners were asked about, named by the digest of this repeat and the line's place.
      const [row] = yield* h.revisionRows(result.cartRef.resourceId);
      expect(row?.encoded_cart.entries[0]?.selectionId).toBe(candidate.ids[0]);
      // Lost reply: the same intent again, with a fresh receipt for what the owners now say, is the recorded Cart, written once.
      const retryReceipt = yield* verifyOnce(h, { intent, scope });
      expect(retryReceipt.status).toBe('VERIFIED');
      if (retryReceipt.status !== 'VERIFIED') {
        return;
      }
      const retried = yield* repeatWithReceipt(
        h,
        principalA,
        payloadOf(intent, scope, retryReceipt.candidateReceipt),
        invocation,
      );
      expect(retried).toMatchObject({ cartRef: result.cartRef, cartRevision: 1, outcome: 'ALREADY_CREATED' });
      expect(yield* h.revisionRows(result.cartRef.resourceId)).toHaveLength(1);
      expect((yield* openCount(h))[0]?.n).toBe(1);
    }),
  );

  suite.effect(
    'resolves each source line for today with the identity its place in the intent names, and asks no owner',
    () =>
      Effect.gen(function* resolved() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const intent = intentOf(h, [lineOf(h, 'l1', 1, '1.5'), lineOf(h, 'l2', 9, '1'), lineOf(h, 'l3', 8, '1')]);
        const { candidate, world } = yield* worldOf(h, intent, scope, 1, '1.5');
        const answer = yield* resolveRepeatLines({
          calls: scriptedOwners(world, {}),
          historical: catalogOf(h),
          request: { contextRef, intent, kind: 'REPEAT_LINES', scope },
        });
        expect(answer.status).toBe('RESOLVED');
        if (answer.status !== 'RESOLVED') {
          return;
        }
        expect(answer.lines).toMatchObject([
          { changed: false, occurrenceId: candidate.ids[0], sourceLineRef: 'l1', status: 'READY' },
          { reason: 'CONFIGURATION_CHANGED', sourceLineRef: 'l2', status: 'SKIPPED' },
          { reason: 'CURRENT_RULE_UNAVAILABLE', sourceLineRef: 'l3', status: 'SKIPPED' },
        ]);
        // A context another holder or another candidate holds is no authority to resolve anything.
        const mismatch = yield* resolveRepeatLines({
          calls: scriptedOwners(world, { context: 'MISMATCH' }),
          historical: catalogOf(h),
          request: { contextRef, intent, kind: 'REPEAT_LINES', scope },
        });
        expect(mismatch).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'REJECTED' });
      }),
  );

  suite.effect('writes nothing on no receipt, another repeat, other lines, another context, or another holder', () =>
    Effect.gen(function* repeatRefused() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const intent = intentOf(h, [lineOf(h, 'l1', 1, '1.5')]);
      const verified = yield* verifyOnce(h, { intent, scope });
      const receipt =
        verified.status === 'VERIFIED'
          ? verified.candidateReceipt
          : yield* Effect.die('The scripted owners must verify');
      const attempt = (payload: CartRepeatPayload, actor = principalA) =>
        Effect.flip(repeatWithReceipt(h, actor, payload, randomUUID()));
      expect(yield* attempt(payloadOf(intent, scope, null))).toMatchObject({ code: 'cart_authority_unavailable' });
      // The receipt belongs to the intent it was sealed for: another deliberate repeat opens nothing.
      const another = { ...intent, repeatPurchaseIntentId: randomUUID() };
      expect(yield* attempt(payloadOf(another, scope, receipt))).toMatchObject({ code: 'cart_authority_unavailable' });
      // Nor does it open for other lines than the ones it judged (the digest binds them).
      const otherLines = { ...intent, lines: [lineOf(h, 'l1', 1, '2')] };
      expect(yield* attempt(payloadOf(otherLines, scope, receipt))).toMatchObject({
        code: 'cart_authority_unavailable',
      });
      // Nor for another purchasing context, or a Cart the customer did not confirm replacing.
      expect(yield* attempt(payloadOf(intent, scope, receipt, otherContextRef))).toMatchObject({
        code: 'cart_authority_unavailable',
      });
      const first = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
      const confirmed = intentOf(
        h,
        intent.lines,
        { cartRef: first.cartRef, revision: first.revision },
        intent.repeatPurchaseIntentId,
      );
      expect(yield* attempt(payloadOf(confirmed, scope, receipt))).toMatchObject({
        code: 'cart_authority_unavailable',
      });
      // Another holder's Action never uses it.
      expect(yield* attempt(payloadOf(intent, scope, receipt), principalB)).toMatchObject({
        code: 'cart_authority_denied',
      });
      expect(yield* h.counts).toEqual({ carts: 1 });
    }),
  );

  suite.effect(
    'issues no receipt when an owner is not current, and resolves nothing to verify when no line resolves',
    () =>
      Effect.gen(function* noReceipt() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const intent = intentOf(h, [lineOf(h, 'l1', 1, '1.5')]);
        const cases = [
          ['assortment', 'STALE', { owner: 'ASSORTMENT', status: 'UNVERIFIABLE' }],
          ['assortment', 'REFUSED', { owner: 'ASSORTMENT', status: 'REJECTED' }],
          ['availability', 'UNAVAILABLE', { owner: 'AVAILABILITY', status: 'UNVERIFIABLE' }],
          ['pricing', 'WRONG_HOLDER', { owner: 'PRICING', status: 'REJECTED' }],
          ['context', 'UNAVAILABLE', { owner: 'PURCHASING_CONTEXT', status: 'UNVERIFIABLE' }],
        ] as const;
        for (const [owner, mode, expected] of cases) {
          const verified = yield* verifyOnce(h, { intent, modes: { [owner]: mode }, scope });
          expect({ case: `${owner}:${mode}`, verified }).toEqual({ case: `${owner}:${mode}`, verified: expected });
        }
        const unresolved = intentOf(h, [lineOf(h, 'l1', 9, '1')]);
        expect(yield* verifyOnce(h, { intent: unresolved, scope })).toEqual({ owner: 'CATALOG', status: 'REJECTED' });
        expect(yield* h.counts).toEqual({ carts: 0 });
      }),
  );

  suite.effect(
    'replaces the confirmed OPEN Cart atomically on its receipt, and leaves it when the revision moved',
    () =>
      Effect.gen(function* replaced() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '1'));
        const confirmed = { cartRef: first.cartRef, revision: first.revision };
        // A revision the customer did not see: the receipt is for that intent, the Cart is not at it, and nothing changes.
        const stale = intentOf(h, [lineOf(h, 'l1', 1, '1.5')], { ...confirmed, revision: first.revision + 1 });
        const staleReceipt = yield* verifyOnce(h, { intent: stale, scope });
        expect(staleReceipt.status).toBe('VERIFIED');
        if (staleReceipt.status !== 'VERIFIED') {
          return;
        }
        const conflict = yield* Effect.flip(
          repeatWithReceipt(h, principalA, payloadOf(stale, scope, staleReceipt.candidateReceipt), randomUUID()),
        );
        expect(conflict).toMatchObject({ code: 'cart_revision_conflict' });
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        // The exact Cart and revision the customer confirmed: the new OPEN Cart and the closed original are one effect.
        const intent = intentOf(h, [lineOf(h, 'l1', 1, '1.5')], confirmed);
        const receipt = yield* verifyOnce(h, { intent, scope });
        expect(receipt.status).toBe('VERIFIED');
        if (receipt.status !== 'VERIFIED') {
          return;
        }
        const result = yield* repeatWithReceipt(
          h,
          principalA,
          payloadOf(intent, scope, receipt.candidateReceipt),
          randomUUID(),
        );
        expect(result).toMatchObject({ closedCart: { revision: first.revision }, outcome: 'CREATED' });
        if (result.outcome !== 'CREATED') {
          return;
        }
        expect('closedCart' in result ? result.closedCart?.cartRef.resourceId : undefined).toBe(
          first.cartRef.resourceId,
        );
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'CLOSED',
        ]);
        expect((yield* openCount(h))[0]?.n).toBe(1);
      }),
  );
});
