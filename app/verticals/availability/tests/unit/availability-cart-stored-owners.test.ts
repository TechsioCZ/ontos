import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { CartEvidenceBinding } from '../../shared/domain/availability-cart-evidence-binding.ts';
import { storedCartAssortmentRead } from '../../src/services/availability-cart-assortment-owner.service.ts';
import { storedCartContextOwner } from '../../src/services/availability-cart-context-owner.ts';
import { assortmentSubjectOfScope } from '../../src/services/availability-purchase-context.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import {
  cartInputOf,
  cartMarketId,
  evidenceRef,
  purchaseContext,
  scope as cartScope,
  seller,
} from '../support/availability-cart-preparation.ts';

/*
 * What a verification of issued Cart evidence stands on besides stock: only what Availability itself kept (E29 #1954).
 * Customer Context and Assortment are not asked again; the stored facts answer for the holder the claim names.
 */
const input = cartInputOf(makeCurrentnessInput(['5'], '5'));
const claimScope = Schema.decodeUnknownSync(PurchasePurposeScopeSchema)({
  ...purchaseContext.claim.scope,
  channelId: 'B2C',
  marketId: cartMarketId,
  sellingLegalEntityId: seller,
  tenantId: input.subject.selection.productRef.tenantId,
});
const issuedAt = DateTime.makeUnsafe('2026-12-22T10:00:00.000Z');
const binding: CartEvidenceBinding = {
  candidateDigest: 'a'.repeat(64),
  contextDigest: 'b'.repeat(64),
  issuedAt,
  operation: 'PREPARE',
  outcome: 'AVAILABLE',
  request: {},
  subjectKind: 'GUEST',
  subjectRef: 'guest',
  validUntil: DateTime.makeUnsafe('2026-12-22T10:05:00.000Z'),
};
const preparation = {
  assortmentEvidenceRef: evidenceRef,
  demand: [],
  quantity: input.subject.quantity,
  representedInBundle: false,
  selection: input.subject.selection,
};
const facts = {
  contextRef: purchaseContext.contextRef,
  contextRevision: `availability:cart-binding:${binding.contextDigest}`,
  currentness: {
    evaluatedAt: DateTime.formatIso(issuedAt),
    validFrom: DateTime.formatIso(issuedAt),
    validTo: DateTime.formatIso(binding.validUntil),
  },
  scope: claimScope,
};
const useBoundary = { kind: 'CART_PREPARATION' as const, requiredAt: '2026-12-22T10:01:00.000Z' };

it.effect('answers the Assortment decision from the binding for the holder the claim names, and nothing else', () =>
  Effect.gen(function* assortment() {
    const purchaser = assortmentSubjectOfScope(claimScope);
    const read = storedCartAssortmentRead(preparation, binding, purchaser);
    const answer = yield* read(evidenceRef);
    expect(answer).toMatchObject({
      currentness: 'CURRENT',
      evidenceRef,
      outcome: 'ELIGIBLE',
      purpose: 'PURCHASE',
      subject: purchaser,
    });
    expect(answer.selection).toEqual(input.subject.selection);
    expect(answer.sourceRevisionRefs).toEqual([`availability:cart-binding:${binding.contextDigest}`]);
  }),
);

it.effect('attests the purchasing context from the kept snapshot only for the Commerce scope of the claim', () =>
  Effect.gen(function* context() {
    const snapshot = input.subject.purchasingContext;
    const attested = yield* storedCartContextOwner(snapshot, facts).attest({
      scope: cartScope,
      subject: input.subject,
      useBoundary,
    });
    const evidence = Match.value(attested).pipe(
      Match.tag('CURRENT', ({ materialEvidence }) => materialEvidence),
      Match.orElse(() => {}),
    );
    expect(evidence).toMatchObject({
      evidenceRef: purchaseContext.contextRef,
      owner: 'COMMERCE_PURCHASING_CONTEXT',
      validUntil: facts.currentness.validTo,
    });
    // a claim of another Market than the one the snapshot was decided in is not that context
    const moved = { ...facts, scope: { ...claimScope, marketId: '99999999-9999-4999-8999-999999999999' } };
    const changed = yield* storedCartContextOwner(snapshot, moved).attest({
      scope: cartScope,
      subject: input.subject,
      useBoundary,
    });
    expect(
      Match.value(changed).pipe(
        Match.tag('NOT_CURRENT', ({ reason }) => reason),
        Match.orElse(() => {}),
      ),
    ).toBe('PURCHASING_CONTEXT_CHANGED');
  }),
);
