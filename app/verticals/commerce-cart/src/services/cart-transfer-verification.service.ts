/**
 * Verifying a Guest-to-Retail transfer and sealing its receipt (E29 AD-1, ADR-0041, #1934).
 *
 * The same shape as the verification of one change: the Cart, as the storefront workload of the request, verifies the
 * purchasing context of each side with Customer Context and the owner evidence of the content the Retail Cart would
 * hold, and seals the answers for exactly this transfer. The receipt opens only for the target side's context together
 * with the source side's, so neither side's authority stands in for the other's. The content is the Guest Cart's own,
 * which the Cart reads; its new occurrences take their identities from the digest of the target side, so the owners and
 * the Action name the same occurrences before anything is written.
 */
import {
  cartTransferCandidateDigestOf,
  newOccurrenceIdsOf,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type {
  VerifyPurchaseCandidateResponse,
  VerifyTransferCandidateRequest,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartDraft } from '@app/commerce-cart-contracts/domain/cart-draft';
import {
  cartTransferScopeRefusal,
  cartTransferSideMaterialOf,
  decideCartTransfer,
  encodeCartTransferCandidateMaterial,
} from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartTransferSide } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { DateTime, Effect } from 'effect';
import type { ProjectedOccurrence } from './cart-candidate.ts';
import { sealCartCandidateReceipt } from './cart-candidate-receipt.ts';
import type { CartCandidateReceiptKey, CartReceiptBinding } from './cart-candidate-receipt.ts';
import { decisionRefusal, verifyContextFor, verifyingOwnerPorts } from './cart-candidate-verification.service.ts';
import type { CandidateOwnerCalls, CandidateState } from './cart-candidate-verification.service.ts';
import { decideAdmission, evaluateCandidate } from './cart-evaluation.ts';

const sideOf = (held: CartDraft | undefined): CartTransferSide =>
  held === undefined
    ? { state: 'ABSENT' }
    : {
        occurrenceCount: held.entries.length,
        state: 'OPEN',
        version: { cartRef: held.cartRef, revision: held.revisionRef.revision },
      };

const baseHolds = (base: VerifyTransferCandidateRequest['source']['base'], held: CartDraft | undefined): boolean =>
  base.kind === 'NO_OPEN_CART'
    ? held === undefined
    : held?.cartRef.resourceId === base.cartRef.resourceId && held.revisionRef.revision === base.revision;

const contextRefusal = (status: 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE') =>
  ({
    owner: 'PURCHASING_CONTEXT',
    status: status === 'UNAVAILABLE' ? 'UNVERIFIABLE' : 'REJECTED',
  }) as const satisfies VerifyPurchaseCandidateResponse;

/** The Cart state each side of a transfer is judged against, read before any owner is asked. */
export interface TransferState {
  readonly source: CandidateState;
  readonly target: CandidateState;
}

/**
 * Verifies one transfer and answers with the sealed receipt, or with the owner that stopped it. A transfer that moves
 * nothing, waits for the customer's choice or keeps the Retail Cart asks no owner: it needs the two authorities alone.
 */
export const verifyTransferCandidate = Effect.fn('cartTransferVerification.verify')(function* verifyTransfer(input: {
  readonly calls: CandidateOwnerCalls;
  readonly key: CartCandidateReceiptKey;
  readonly request: VerifyTransferCandidateRequest;
  readonly state: TransferState;
}) {
  const { calls, key, request, state } = input;
  const sides = {
    choice: request.choice,
    source: { base: request.source.base, scope: request.source.scope },
    target: { base: request.target.base, scope: request.target.scope },
  };
  if (cartTransferScopeRefusal(request.source.scope, request.target.scope) !== undefined) {
    return { owner: 'PURCHASING_CONTEXT', status: 'REJECTED' } as const satisfies VerifyPurchaseCandidateResponse;
  }
  const sourceMaterial = cartTransferSideMaterialOf(sides, 'SOURCE');
  const targetMaterial = cartTransferSideMaterialOf(sides, 'TARGET');
  const { sourceDigest, targetDigest, targetText } = yield* Effect.all(
    {
      sourceDigest: cartTransferCandidateDigestOf(sourceMaterial),
      targetDigest: cartTransferCandidateDigestOf(targetMaterial),
      targetText: encodeCartTransferCandidateMaterial(targetMaterial),
    },
    { concurrency: 3 },
  ).pipe(Effect.orDie);
  const [source, target] = yield* Effect.all(
    [
      verifyContextFor(calls, {
        candidateDigest: sourceDigest,
        contextRef: request.source.contextRef,
        operation: 'PREPARE',
        scope: request.source.scope,
      }),
      verifyContextFor(calls, {
        candidateDigest: targetDigest,
        contextRef: request.target.contextRef,
        operation: 'PREPARE',
        scope: request.target.scope,
      }),
    ],
    { concurrency: 2 },
  );
  if (source.answer.status !== 'VERIFIED') {
    return contextRefusal(source.answer.status);
  }
  if (target.answer.status !== 'VERIFIED') {
    return contextRefusal(target.answer.status);
  }
  const verifiedTarget = target.answer;
  if (!baseHolds(request.source.base, state.source.held) || !baseHolds(request.target.base, state.target.held)) {
    return { status: 'CONFLICT' } as const satisfies VerifyPurchaseCandidateResponse;
  }
  const binding: CartReceiptBinding = {
    sellingLegalEntityId: request.target.scope.sellingLegalEntityId,
    storefrontId: request.target.scope.storefrontId,
    tenantId: request.target.scope.tenantId,
  };
  const moments = [source.validTo, target.validTo].filter((moment) => moment !== undefined);
  const notAfter = moments.length === 0 ? undefined : Math.min(...moments);
  const seal = Effect.fn('cartTransferVerification.seal')(function* sealAnswers(
    answers: Parameters<typeof sealCartCandidateReceipt>[2]['answers'],
    until: number | undefined,
  ) {
    const { candidateReceipt, expiresAt } = yield* sealCartCandidateReceipt(key, binding, {
      answers,
      companionContextRef: request.source.contextRef,
      contextRef: request.target.contextRef,
      digest: targetDigest,
      notAfter: until,
      operation: 'PREPARE',
    });
    return {
      candidateReceipt,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      status: 'VERIFIED',
    } as const satisfies VerifyPurchaseCandidateResponse;
  });
  const decision = decideCartTransfer({
    choice: request.choice,
    source: sideOf(state.source.held),
    target: sideOf(state.target.held),
  });
  const sourceCart = state.source.held;
  if (decision.kind !== 'TRANSFER' || sourceCart === undefined) {
    // Nothing is moved: the Action answers from the two authorities alone, and no owner has a say in a choice.
    return yield* seal({ catalog: [], disclosure: verifiedTarget.disclosure }, notAfter);
  }
  const ids = yield* newOccurrenceIdsOf(targetDigest, sourceCart.entries.length).pipe(Effect.orDie);
  const occurrences = sourceCart.entries.map((entry, index): ProjectedOccurrence => ({
    material: true,
    occurrenceId: ids[index] ?? '',
    requested: entry.quantity,
    selection: entry.selection,
  }));
  const { ports, recorder } = verifyingOwnerPorts(calls, {
    candidateDigest: targetDigest,
    context: verifiedTarget,
    contextRef: request.target.contextRef,
    evidence: request.ownerEvidence,
    operation: 'PREPARE',
    scope: request.target.scope,
    validTo: notAfter,
  });
  const evaluation = yield* evaluateCandidate(ports, {
    candidateMaterial: targetText,
    contextRef: request.target.contextRef,
    occurrences,
    prepare: 'MATERIAL',
    scope: request.target.scope,
  });
  const refusal = decisionRefusal(decideAdmission(evaluation, occurrences));
  if (refusal !== undefined) {
    return refusal satisfies VerifyPurchaseCandidateResponse;
  }
  return yield* seal({ ...recorder.answers(), disclosure: verifiedTarget.disclosure }, recorder.notAfter());
});
