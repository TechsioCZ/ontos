/**
 * Resolving and verifying one repeat of a historical Order for the Cart (E29 #1976, ADR-0041).
 *
 * The same shape as the verification of a change or a transfer: as the storefront workload of the request, the Cart
 * verifies the purchasing context of the customer for exactly this repeat (its intent, its source Order and the digest of
 * its source lines), resolves each line for today with Catalog, asks the owners to verify the evidence the edge presented
 * for the lines that resolved, judges them with the very rules the write uses and seals the answers. A line that did
 * not resolve is a reported skip; an owner that refuses or cannot answer for a line that resolved stops the whole repeat.
 */
import type {
  ResolveRepeatLinesRequest,
  VerifyPurchaseCandidateResponse,
  VerifyRepeatCandidateRequest,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { DateTime, Effect } from 'effect';
import type { ProjectedOccurrence } from './cart-candidate.ts';
import { sealCartCandidateReceipt } from './cart-candidate-receipt.ts';
import type { CartCandidateReceiptKey, CartReceiptBinding } from './cart-candidate-receipt.ts';
import { decisionRefusal, verifyContextFor, verifyingOwnerPorts } from './cart-candidate-verification.service.ts';
import type { CandidateOwnerCalls } from './cart-candidate-verification.service.ts';
import { decideAdmission, evaluateCandidate } from './cart-evaluation.ts';
import type { HistoricalSelectionPort } from './cart-handoff-ports.ts';
import { recordingHistoricalPort } from './cart-historical-selection-port.ts';
import { repeatCandidateOf, resolveRepeatLine, resolvedLineOf } from './cart-repeat-resolution.ts';

const contextRefusal = (status: 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE' | 'VERIFIED') =>
  ({
    owner: 'PURCHASING_CONTEXT',
    status: status === 'UNAVAILABLE' ? 'UNVERIFIABLE' : 'REJECTED',
  }) as const satisfies VerifyPurchaseCandidateResponse;

type RepeatRequest = ResolveRepeatLinesRequest | VerifyRepeatCandidateRequest;

/** The context verified, every source line resolved and the owner ports the answers are recorded through. */
const judgementOf = Effect.fn('cartRepeatVerification.judge')(function* judgeRepeat(input: {
  readonly calls: CandidateOwnerCalls;
  readonly historical: HistoricalSelectionPort;
  readonly request: RepeatRequest;
}) {
  const { calls, historical, request } = input;
  const { intent, scope } = request;
  const candidate = yield* repeatCandidateOf({ intent, scope }).pipe(Effect.orDie);
  const verified = yield* verifyContextFor(calls, {
    candidateDigest: candidate.digest,
    contextRef: request.contextRef,
    operation: 'PREPARE',
    scope,
  });
  if (verified.answer.status !== 'VERIFIED') {
    return { kind: 'REFUSED', refusal: contextRefusal(verified.answer.status) } as const;
  }
  const { ports, recorder } = verifyingOwnerPorts(calls, {
    candidateDigest: candidate.digest,
    context: verified.answer,
    contextRef: request.contextRef,
    evidence: request.kind === 'REPEAT' ? request.ownerEvidence : {},
    operation: 'PREPARE',
    scope,
    validTo: verified.validTo,
  });
  const recording = recordingHistoricalPort(historical);
  const resolutions = yield* Effect.forEach(
    intent.lines,
    (line, index) =>
      resolveRepeatLine({
        historical: recording.port,
        line,
        occurrenceId: candidate.ids[index] ?? '',
        owners: ports,
        sourceOrderRef: intent.sourceOrderRef,
        tenantId: scope.tenantId,
      }),
    { concurrency: 1 },
  );
  return {
    candidate,
    disclosure: verified.answer.disclosure,
    historical: recording.answers(),
    kind: 'JUDGED',
    ports,
    recorder,
    resolutions,
  } as const;
});

/** Resolves every source line for today; it asks no owner but Catalog and reveals nothing but the lines' own results. */
export const resolveRepeatLines = Effect.fn('cartRepeatVerification.resolve')(function* resolveLines(input: {
  readonly calls: CandidateOwnerCalls;
  readonly historical: HistoricalSelectionPort;
  readonly request: ResolveRepeatLinesRequest;
}) {
  const judged = yield* judgementOf(input);
  if (judged.kind === 'REFUSED') {
    return judged.refusal satisfies VerifyPurchaseCandidateResponse;
  }
  return {
    lines: judged.resolutions.map(resolvedLineOf),
    status: 'RESOLVED',
  } as const satisfies VerifyPurchaseCandidateResponse;
});

/** Verifies one repeat and answers with the sealed receipt, or with the one owner that stopped it. */
export const verifyRepeatCandidate = Effect.fn('cartRepeatVerification.verify')(function* verifyRepeat(input: {
  readonly calls: CandidateOwnerCalls;
  readonly historical: HistoricalSelectionPort;
  readonly key: CartCandidateReceiptKey;
  readonly request: VerifyRepeatCandidateRequest;
}) {
  const { key, request } = input;
  const judged = yield* judgementOf(input);
  if (judged.kind === 'REFUSED') {
    return judged.refusal satisfies VerifyPurchaseCandidateResponse;
  }
  const occurrences = judged.resolutions.flatMap((resolution): readonly ProjectedOccurrence[] =>
    resolution.kind === 'OCCURRENCE' ? [resolution.occurrence] : [],
  );
  if (occurrences.length === 0) {
    // Nothing resolved: there is no candidate to verify, and no owner can be said to have refused it.
    return { owner: 'CATALOG', status: 'REJECTED' } as const satisfies VerifyPurchaseCandidateResponse;
  }
  const evaluation = yield* evaluateCandidate(judged.ports, {
    candidateMaterial: judged.candidate.candidateMaterial,
    contextRef: request.contextRef,
    occurrences,
    prepare: 'MATERIAL',
    scope: request.scope,
  });
  const refusal = decisionRefusal(decideAdmission(evaluation, occurrences));
  if (refusal !== undefined) {
    return refusal satisfies VerifyPurchaseCandidateResponse;
  }
  const binding: CartReceiptBinding = {
    sellingLegalEntityId: request.scope.sellingLegalEntityId,
    storefrontId: request.scope.storefrontId,
    tenantId: request.scope.tenantId,
  };
  const { candidateReceipt, expiresAt } = yield* sealCartCandidateReceipt(key, binding, {
    answers: { ...judged.recorder.answers(), disclosure: judged.disclosure, historical: judged.historical },
    contextRef: request.contextRef,
    digest: judged.candidate.digest,
    notAfter: judged.recorder.notAfter(),
    operation: 'PREPARE',
  });
  return {
    candidateReceipt,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
    status: 'VERIFIED',
  } as const satisfies VerifyPurchaseCandidateResponse;
});
