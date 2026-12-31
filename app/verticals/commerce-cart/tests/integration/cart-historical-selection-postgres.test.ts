import { randomUUID } from 'node:crypto';

import type { HistoricalSelectionResponse } from '@app/catalog-selection-contracts/catalog-historical-selection';
import type {
  CartRepeatPayload,
  RepeatHistoricalLine,
  RepeatPurchaseIntent,
} from '@app/commerce-cart-contracts/domain/cart-repeat';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Layer, ConfigProvider, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { makeCartCustomerChange, liveCartOwnerPorts } from '../../src/services/cart-customer-change.service.ts';
import { historicalSelectionPortOf } from '../../src/services/cart-historical-selection-port.ts';
import type { HistoricalSelectionCall } from '../../src/services/cart-historical-selection-port.ts';
import { repeatCandidateOf } from '../../src/services/cart-repeat-resolution.ts';
import { verifyRepeatCandidate } from '../../src/services/cart-repeat-verification.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { ownerEvidenceOf, scriptedOwners } from '../support/cart-owner-wire.ts';
import type { OwnerWorld } from '../support/cart-owner-wire.ts';
import { contextRef, l1bHarness, l1bTestLive, principalA, unitId, variant } from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1976, #479, #1998: the Cart's historical Selection port is bound to Catalog's published equivalence Read as the
 * declared call of the verification, and the Cart's own Action resolves the same lines from the answers the receipt
 * sealed, with no port installed (production). Catalog is scripted only at that call's boundary.
 */

const keyBytes = new Uint8Array(32).fill(9);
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
type RepeatableLine = Extract<RepeatHistoricalLine, { status: 'REPEATABLE' }>;

const lineOf = (h: Harness, ref: string, variantNumber: number): RepeatableLine => ({
  historicalSelection: {
    configurationKind: 'NONE',
    productId: 'product-1',
    variantId: `v${variantNumber}`,
    variantKind: 'ATOMIC',
  },
  requestedQuantity: {
    amount: '1.5',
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

const ok = (value: HistoricalSelectionResponse) => Effect.succeed({ _tag: 'Ok', value } as const);
const outage = Effect.succeed({ _tag: 'Unavailable', reason: 'scripted outage', retryable: true } as const);

/** Catalog at the declared call: v1 current, v2 changed pin, v3 retired, v4 unverifiable, v6 foreign Tenant, else outage. */
const catalogCall =
  (h: Harness, asked: string[]): HistoricalSelectionCall =>
  (request) => {
    const id = request.reference.variantId;
    asked.push(id);
    const foreign = h.selection(variant(1));
    const answers = new Map<string, HistoricalSelectionResponse>([
      ['v1', { selection: h.selection(variant(1)), status: 'CURRENT' }],
      ['v2', { reason: 'PINNED_REVISION_CHANGED', status: 'NOT_CURRENT' }],
      ['v3', { reason: 'RETIRED', status: 'NOT_CURRENT' }],
      ['v4', { reason: 'CURRENT_NOT_PROVEN', status: 'UNVERIFIABLE' }],
      [
        'v6',
        { selection: { ...foreign, productRef: { ...foreign.productRef, tenantId: randomUUID() } }, status: 'CURRENT' },
      ],
    ]);
    const answer = answers.get(id);
    return answer === undefined ? outage : ok(answer);
  };

const intentOf = (h: Harness, lines: readonly RepeatHistoricalLine[]): RepeatPurchaseIntent => ({
  lines,
  repeatPurchaseIntentId: randomUUID(),
  sourceOrderRef: {
    moduleId: 'commerce.order',
    resourceId: 'order-1',
    resourceType: 'commerce.order.order',
    tenantId: h.tenantId,
  },
});

const worldOf = Effect.fn('historicalSelection.world')(function* worldFor(
  h: Harness,
  intent: RepeatPurchaseIntent,
  scope: CartScope,
) {
  const candidate = yield* repeatCandidateOf({ intent, scope });
  const world: OwnerWorld = {
    amount: '1.5',
    candidateDigest: candidate.digest,
    contextRef,
    ids: candidate.ids.slice(0, 1),
    marketId: scope.marketId,
    principalId: principalA,
    profileResourceId: `profile-${principalA}`,
    scope,
    selection: h.selection(variant(1)),
    tenantId: h.tenantId,
    unitRef: h.unit,
  };
  return world;
});

const verify = Effect.fn('historicalSelection.verify')(function* verifyRepeat(
  h: Harness,
  intent: RepeatPurchaseIntent,
  scope: CartScope,
  asked: string[],
) {
  const world = yield* worldOf(h, intent, scope);
  const calls = { ...scriptedOwners(world, {}), historicalSelection: catalogCall(h, asked) };
  return yield* verifyRepeatCandidate({
    calls,
    historical: historicalSelectionPortOf(calls.historicalSelection),
    key,
    request: { contextRef, intent, kind: 'REPEAT', ownerEvidence: ownerEvidenceOf(world), scope },
  });
});

/** The production Action service: no historical port installed, so only the receipt can resolve the lines. */
const repeatOnReceipt = (h: Harness, payload: CartRepeatPayload, invocation: string) =>
  h
    .inTransaction(principalA, (executor, operational) =>
      cartRepeatService({ portsFor: liveCartOwnerPorts, scope: operational, transaction: executor }).pipe(
        Effect.flatMap((service) =>
          service.createFromHistoricalIntent({ compositionRevision: 'rev-1', payload }, invocation),
        ),
      ),
    )
    .pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'resolves each line through the Catalog call, seals the answers, and the Action honours them without a port',
    () =>
      Effect.gen(function* resolvedFromCatalog() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const intent = intentOf(h, [lineOf(h, 'l1', 1), lineOf(h, 'l2', 2), lineOf(h, 'l3', 3), lineOf(h, 'l4', 4)]);
        const asked: string[] = [];
        const verified = yield* verify(h, intent, scope, asked);
        expect(verified.status).toBe('VERIFIED');
        if (verified.status !== 'VERIFIED') {
          return;
        }
        expect(asked).toEqual(['v1', 'v2', 'v3', 'v4']);
        const result = yield* repeatOnReceipt(
          h,
          { candidateReceipt: verified.candidateReceipt, contextRef, intent, scope },
          randomUUID(),
        );
        expect(result.outcome).toBe('CREATED');
        if (result.outcome !== 'CREATED') {
          return;
        }
        expect(
          result.lines.map((line) => [line.sourceLineRef, line.outcome, 'reason' in line ? line.reason : '']),
        ).toEqual([
          ['l1', 'ADDED', ''],
          ['l2', 'SKIPPED', 'SELECTION_NOT_EQUIVALENT'],
          ['l3', 'SKIPPED', 'SELECTION_NOT_EQUIVALENT'],
          ['l4', 'SKIPPED', 'CURRENT_RULE_UNAVAILABLE'],
        ]);
      }),
  );

  suite.effect(
    'fails closed when Catalog cannot answer, answers for another Tenant, or the record is not a reference',
    () =>
      Effect.gen(function* failsClosed() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const malformed: RepeatableLine = { ...lineOf(h, 'l3', 1), historicalSelection: { variant: 1 } };
        const intent = intentOf(h, [lineOf(h, 'l1', 5), lineOf(h, 'l2', 6), malformed]);
        const asked: string[] = [];
        // Nothing resolves, so there is no candidate and no receipt: the repeat is not claimed to be anything.
        expect(yield* verify(h, intent, scope, asked)).toEqual({ owner: 'CATALOG', status: 'REJECTED' });
        expect(asked).toEqual(['v5', 'v6']);
        expect(yield* h.counts).toEqual({ carts: 0 });
        // Without the receipt and without a port the Action resolves nothing either, and writes no Cart.
        const refused = yield* Effect.flip(repeatOnReceipt(h, { contextRef, intent, scope }, randomUUID()));
        expect(refused).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(yield* h.counts).toEqual({ carts: 0 });
      }),
  );
});
