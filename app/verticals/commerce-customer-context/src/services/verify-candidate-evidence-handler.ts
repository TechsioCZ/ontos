/**
 * The one handler of the three candidate-evidence verification Reads (E29 #1950, #1959, #1960): the guard before any read,
 * then the verification from the stored binding and the owner's own facts. A kind supplies only how its decision is made
 * again.
 */
import type { CandidateEvidenceKind } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { ReadHandlerContext, ReadHandlerResult, ReadPermissionDenied } from '@app/core-runtime';
import { Effect } from 'effect';
import type { Schema } from 'effect';

import type { CandidateEvidenceStore } from '../persistence/purchase-candidate-evidence-persistence.ts';
import { requireCandidateEvidenceVerifier, verifyCandidateEvidence } from './purchase-candidate-evidence.service.ts';
import type {
  CandidateEvidenceUndecidable,
  CandidateEvidenceVerdictOf,
  RedecidedEvidence,
} from './purchase-candidate-evidence.service.ts';

/** What every verification Read states: the reference, the candidate and the context it acts for. */
export interface VerifyCandidateEvidenceInput {
  readonly candidateDigest: string;
  readonly evidenceRef: string;
  readonly purchaseContext: { readonly claim: PurchasePurposeContextRequest; readonly contextRef: string };
}

/** The services of a verification: the binding store, and how the kind's own facts are read again. */
export interface VerifyCandidateEvidenceServices<Kind extends CandidateEvidenceKind = CandidateEvidenceKind> {
  readonly redecide: (basis: Schema.Json) => Effect.Effect<RedecidedEvidence<Kind>, CandidateEvidenceUndecidable>;
  readonly store: CandidateEvidenceStore;
}

export const verifyCandidateEvidenceFor = Effect.fn('VerifyCandidateEvidence.verify')(function* verify<
  Kind extends CandidateEvidenceKind,
>(
  kind: Kind,
  input: VerifyCandidateEvidenceInput,
  context: ReadHandlerContext<VerifyCandidateEvidenceServices<Kind>>,
): Effect.fn.Return<ReadHandlerResult<CandidateEvidenceVerdictOf<Kind>>, ReadPermissionDenied> {
  yield* requireCandidateEvidenceVerifier(context.scope);
  const result = yield* verifyCandidateEvidence({
    candidateDigest: input.candidateDigest,
    claim: input.purchaseContext.claim,
    contextRef: input.purchaseContext.contextRef,
    evidenceRef: input.evidenceRef,
    kind,
    redecide: context.services.redecide,
    scope: context.scope,
    store: context.services.store,
  });
  return { evidence: { resultCount: result.status === 'CURRENT' ? 1 : 0 }, result };
});
