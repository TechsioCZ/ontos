import { randomUUID } from 'node:crypto';

import {
  cartTransferCandidateDigestOf,
  newOccurrenceIdsOf,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { VerifyTransferCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { cartTransferSideMaterialOf } from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { Layer, ConfigProvider, Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange, liveCartOwnerPorts } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { verifyTransferCandidate } from '../../src/services/cart-transfer-verification.service.ts';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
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
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1934 (AD-1, ADR-0041): the transfer decides on a sealed receipt of the Cart's own verification, through the
 * production owner ports (every owner unavailable). The Cart verified both contexts and the owner evidence of the
 * content as the storefront workload, with owners scripted only at their published-client boundary; the receipt opens
 * for exactly this transfer, and the occurrences written are the ones the owners named from the digest.
 */

const keyBytes = new Uint8Array(32).fill(11);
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
type CartRefOf = Extract<CartTransferPayload['source']['base'], { kind: 'OPEN_CART' }>['cartRef'];
const baseOf = (ack: { readonly cartRef: CartRefOf; readonly revision: number }) =>
  ({ cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision }) as const;
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
/** A Guest scope whose session and evidence references are the ones Customer Context issues. */
const guestScopeOf = (h: Harness): CartScope => {
  const id = randomUUID();
  return decodeScope({
    ...Schema.encodeSync(CartScopeSchema)(h.guestScope('x')),
    holder: {
      continuity: { guestEvidenceRef: `ccc:guest-evidence:${id}`, guestSessionRef: `ccc:guest-session:${id}` },
      kind: 'GUEST',
    },
  });
};
const NOW = '2026-12-22T10:00:00.000Z';
const FAR = '2999-12-31T00:00:00.000Z';

const decodeContextAnswer = Schema.decodeUnknownSync(VerifyPurchasePurposeContextResponseSchema);

/** Customer Context's answer for a Guest side: the session itself is the verified subject. */
const guestContextOf: CandidateOwnerCalls['context'] = (verifyRequest) => {
  const { holder } = verifyRequest.request.scope;
  return Effect.succeed({
    _tag: 'Ok',
    value: decodeContextAnswer({
      _tag: 'PURCHASE_CONTEXT_VERIFIED',
      evidence: {
        candidateDigest: verifyRequest.request.candidateDigest,
        contextRef: verifyRequest.contextRef,
        contextRevision: 'purchase-purpose.v1',
        currentness: { evaluatedAt: NOW, validFrom: NOW, validTo: FAR },
        operation: verifyRequest.request.operation,
        purpose: 'PURCHASE',
        scope: verifyRequest.request.scope,
        subjectAuthority: {
          guestSessionRef: holder.kind === 'GUEST' ? holder.continuity.guestSessionRef : '',
          kind: 'GUEST',
          revision: 1,
        },
      },
    }),
  });
};

/** Customer Context's answer for each side: a Guest by its session, a Retail profile by its Principal. */
const contextOf =
  (world: OwnerWorld, modes: OwnerModes): CandidateOwnerCalls['context'] =>
  (verifyRequest) =>
    verifyRequest.request.scope.holder.kind === 'GUEST' && modes.context !== 'UNAVAILABLE'
      ? guestContextOf(verifyRequest)
      : scriptedOwners(world, modes).context(verifyRequest);

/** A Guest Cart with one line, the Retail scope that has none, and the world the owners answer about. */
const setUp = Effect.fn('transferReceipt.setUp')(function* prepare(h: Harness) {
  yield* h.initialize;
  const guest = guestScopeOf(h);
  const retail = h.principalScope(principalA);
  const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1.5'));
  const guestCart = Option.getOrThrow(yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.readUnexpired(guest)));
  return { guest, guestAck, guestCart, retail };
});

const sidesOf = (
  guest: CartScope,
  guestBase: CartTransferPayload['source']['base'],
  retail: CartScope,
  retailBase: CartTransferPayload['target']['base'],
  choice?: 'KEEP_RETAIL' | 'USE_GUEST',
) => ({ choice, source: { base: guestBase, scope: guest }, target: { base: retailBase, scope: retail } });

const verifyOnce = Effect.fn('transferReceipt.verify')(function* verifySealed(
  h: Harness,
  run: {
    readonly guest: CartScope;
    readonly guestBase: CartTransferPayload['source']['base'];
    readonly guestCart?: Parameters<typeof verifyTransferCandidate>[0]['state']['source']['held'];
    readonly modes?: OwnerModes;
    readonly retail: CartScope;
    readonly retailBase?: CartTransferPayload['target']['base'];
    readonly retailCart?: Parameters<typeof verifyTransferCandidate>[0]['state']['target']['held'];
    readonly sourceContextRef?: string;
  },
) {
  const retailBase = run.retailBase ?? noCart;
  const sides = sidesOf(run.guest, run.guestBase, run.retail, retailBase);
  const targetDigest = yield* cartTransferCandidateDigestOf(cartTransferSideMaterialOf(sides, 'TARGET'));
  const ids = yield* newOccurrenceIdsOf(targetDigest, 1);
  const world: OwnerWorld = {
    amount: '1.5',
    candidateDigest: targetDigest,
    contextRef,
    ids,
    marketId: run.retail.marketId,
    principalId: principalA,
    profileResourceId: `profile-${principalA}`,
    scope: run.retail,
    selection: h.selection(variant(1)),
    tenantId: h.tenantId,
    unitRef: h.unit,
  };
  const request: VerifyTransferCandidateRequest = {
    kind: 'TRANSFER',
    ownerEvidence: ownerEvidenceOf(world),
    source: { base: run.guestBase, contextRef: run.sourceContextRef ?? otherContextRef, scope: run.guest },
    target: { base: retailBase, contextRef, scope: run.retail },
  };
  const verified = yield* verifyTransferCandidate({
    calls: {
      ...scriptedOwners(world, run.modes ?? {}),
      context: contextOf(world, run.modes ?? {}),
    },
    key,
    request,
    state: { source: { held: run.guestCart }, target: { held: run.retailCart } },
  });
  return { ids, verified };
});

const payloadOf = (
  sides: ReturnType<typeof sidesOf>,
  receipt: string | null,
  sourceContextRef = otherContextRef,
): CartTransferPayload => {
  const target = { base: sides.target.base, contextRef, scope: sides.target.scope };
  return {
    source: { base: sides.source.base, contextRef: sourceContextRef, scope: sides.source.scope },
    target: receipt === null ? target : { ...target, candidateReceipt: receipt },
  };
};

/** The transfer Action's service with the production owner ports: every owner unavailable until a receipt answers. */
const transferWithReceipt = (h: Harness, actor: string, payload: CartTransferPayload, invocation: string) =>
  h
    .inTransaction(actor, (executor, operational) =>
      cartTransferService({ portsFor: liveCartOwnerPorts, scope: operational, transaction: executor }).pipe(
        Effect.flatMap((service) => service.transfer(payload, invocation, 'rev-1')),
      ),
    )
    .pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'moves the Guest Cart on the receipt of the real verification, with the occurrence the owners named',
    () =>
      Effect.gen(function* transferOnReceipt() {
        const h = yield* harness();
        const { guest, guestAck, guestCart, retail } = yield* setUp(h);
        const guestBase = baseOf(guestAck);
        const { ids, verified } = yield* verifyOnce(h, { guest, guestBase, guestCart, retail });
        expect(verified.status).toBe('VERIFIED');
        if (verified.status !== 'VERIFIED') {
          return;
        }
        const sides = sidesOf(guest, guestBase, retail, noCart);
        const invocation = randomUUID();
        const payload = payloadOf(sides, verified.candidateReceipt);
        const result = yield* transferWithReceipt(h, principalA, payload, invocation);
        expect(result).toMatchObject({
          closedSource: { revision: 2 },
          outcome: 'TRANSFERRED',
          target: { revision: 1 },
        });
        if (result.outcome !== 'TRANSFERRED') {
          return;
        }
        // The Cart wrote the occurrence the owners were asked about, not a random one.
        const targetRows = yield* h.revisionRows(result.target.cartRef.resourceId);
        expect(targetRows[0]?.encoded_cart.entries[0]?.selectionId).toBe(ids[0]);
        // A retry with the same key and a fresh receipt for what it now reads is the same effect, nothing written again.
        const afterBase = baseOf(result.target);
        const retailCart = Option.getOrThrow(
          yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.readUnexpired(retail)),
        );
        const retryVerified = yield* verifyOnce(h, {
          guest,
          guestBase: noCart,
          retail,
          retailBase: afterBase,
          retailCart,
        });
        expect(retryVerified.verified.status).toBe('VERIFIED');
        if (retryVerified.verified.status !== 'VERIFIED') {
          return;
        }
        const retried = yield* transferWithReceipt(
          h,
          principalA,
          payloadOf(sidesOf(guest, noCart, retail, afterBase), retryVerified.verified.candidateReceipt),
          invocation,
        );
        expect(retried).toEqual(result);
        expect(yield* h.revisionRows(result.target.cartRef.resourceId)).toHaveLength(1);
      }),
  );

  suite.effect(
    'writes and closes nothing on no receipt, another transfer, another source context or another holder',
    () =>
      Effect.gen(function* transferRefused() {
        const h = yield* harness();
        const { guest, guestAck, guestCart, retail } = yield* setUp(h);
        const guestBase = baseOf(guestAck);
        const { verified } = yield* verifyOnce(h, { guest, guestBase, guestCart, retail });
        const receipt =
          verified.status === 'VERIFIED'
            ? verified.candidateReceipt
            : yield* Effect.die('The scripted owners must verify the transfer');
        const sides = sidesOf(guest, guestBase, retail, noCart);
        const attempt = (payload: CartTransferPayload, actor = principalA) =>
          Effect.flip(transferWithReceipt(h, actor, payload, randomUUID()));
        expect(yield* attempt(payloadOf(sides, null))).toMatchObject({ code: 'cart_authority_unavailable' });
        // The receipt belongs to the source context it was sealed with: another one opens nothing.
        expect(yield* attempt(payloadOf(sides, receipt, 'ccc:purchase:0123456789abcdefghijklmnop'))).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // A receipt of another transfer (the customer chose to keep the Retail Cart) is not this transfer's.
        const otherChoice = payloadOf(sides, receipt);
        expect(yield* attempt({ ...otherChoice, choice: 'USE_GUEST' })).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // Another holder's Action never uses it.
        expect(yield* attempt(payloadOf(sides, receipt), principalB)).toMatchObject({
          code: 'cart_authority_denied',
        });
        expect(yield* h.counts).toEqual({ carts: 1 });
        const guestRows = yield* h.revisionRows(guestAck.cartRef.resourceId);
        expect(guestRows.map(({ status }) => status)).toEqual(['OPEN']);
      }),
  );

  suite.effect('issues no receipt when an owner is not current or either context is not verified', () =>
    Effect.gen(function* noReceipt() {
      const h = yield* harness();
      const { guest, guestAck, guestCart, retail } = yield* setUp(h);
      const guestBase = baseOf(guestAck);
      const cases = [
        ['assortment', 'STALE', { owner: 'ASSORTMENT', status: 'UNVERIFIABLE' }],
        ['assortment', 'REFUSED', { owner: 'ASSORTMENT', status: 'REJECTED' }],
        ['availability', 'UNAVAILABLE', { owner: 'AVAILABILITY', status: 'UNVERIFIABLE' }],
        // Terms Pricing issued to another holder are a known refusal, as every other owner's wrong holder is.
        ['pricing', 'WRONG_HOLDER', { owner: 'PRICING', status: 'REJECTED' }],
        ['context', 'UNAVAILABLE', { owner: 'PURCHASING_CONTEXT', status: 'UNVERIFIABLE' }],
      ] as const;
      for (const [owner, mode, expected] of cases) {
        const { verified } = yield* verifyOnce(h, { guest, guestBase, guestCart, modes: { [owner]: mode }, retail });
        expect({ case: `${owner}:${mode}`, verified }).toEqual({ case: `${owner}:${mode}`, verified: expected });
      }
      // A Cart that moved since the customer saw it is a conflict, not a receipt.
      const moved = { ...guestBase, revision: guestAck.revision + 1 };
      expect((yield* verifyOnce(h, { guest, guestBase: moved, guestCart, retail })).verified).toEqual({
        status: 'CONFLICT',
      });
      expect(yield* h.counts).toEqual({ carts: 1 });
    }),
  );
});
