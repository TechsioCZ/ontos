/**
 * Candidate-bound evidence of Customer Context's own resolutions (E29 #1950, #1959, #1960, ADR-0041): what a Quantity,
 * Purchase Currency or Payment Terms resolution answered for one exact purchase candidate, kept append-only and bound to
 * the candidate digest, the operation, the holder it was issued to and a validity. The Cart verifies it with the owner
 * at the use: only digest, operation, holder, validity and the owner's own facts count; nothing the caller states does.
 */
import type {
  CandidateEvidence,
  CandidateEvidenceIssuedTo,
  CandidateEvidenceOutcomes,
  CandidateEvidenceKind,
  CandidateEvidenceVerdict,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { CANDIDATE_EVIDENCE_REF_PREFIXES } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import type {
  PurchasePurposeContextRequest,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { ReadPermissionDenied, trustedNowAtLatest, trustedNowAtEarliest } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Duration, Effect, Option, Schema } from 'effect';

import type { CandidateEvidenceStore } from '../persistence/purchase-candidate-evidence-persistence.ts';

/** How long evidence stays usable at most; the context it was issued under ends it sooner when that ends sooner. */
export const CANDIDATE_EVIDENCE_LIFETIME_MILLIS = Duration.toMillis(Duration.minutes(5));

/** The holder of a purchase, by the kind and reference Customer Context stores and states. */
export interface CandidateEvidenceHolder {
  readonly issuedTo: CandidateEvidenceIssuedTo;
  readonly kind: 'COUNTERPARTY' | 'GUEST' | 'RETAIL_PROFILE';
  readonly ref: string;
}

export const holderOfPurchaseHolder = (holder: PurchasePurposeScope['holder']): CandidateEvidenceHolder => {
  if (holder.kind === 'GUEST') {
    const { guestEvidenceRef } = holder.continuity;
    return { issuedTo: { guestEvidenceRef, kind: 'GUEST' }, kind: 'GUEST', ref: guestEvidenceRef };
  }
  const { principalId, purchasingSubject } = holder;
  return purchasingSubject.kind === 'RETAIL_PROFILE'
    ? {
        issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: purchasingSubject.profileResourceId },
        kind: 'RETAIL_PROFILE',
        ref: `${principalId}:${purchasingSubject.profileResourceId}`,
      }
    : {
        issuedTo: { counterpartyRef: purchasingSubject.counterpartyResourceId, kind: 'COUNTERPARTY', principalId },
        kind: 'COUNTERPARTY',
        ref: `${principalId}:${purchasingSubject.counterpartyResourceId}`,
      };
};

/**
 * The digest of what an owner decided: the decision itself, never the instant it was observed at, so that the same rules
 * decide to the same digest again and a changed rule, assignment, policy or term decides to another. Each kind states its
 * decisive facts and leaves out its observation times.
 */
export const outcomeDigestOf = <Decision>(decision: Decision): string => computeCanonicalValueHash(decision);

/** What one issuance stands on: the candidate and context asked about, the holder, and the owner's decision. */
export interface CandidateEvidenceIssue {
  /** The owner facts the decision was made from, kept so that the same decision can be made again at a use. */
  readonly basis: Schema.Json;
  readonly candidateDigest: string;
  readonly contextRef: string;
  /** When the purchase-purpose context it was issued under ends, when that is known. */
  readonly contextValidTo?: string;
  readonly holder: PurchasePurposeScope['holder'];
  readonly kind: CandidateEvidenceKind;
  readonly operation: 'PREPARE' | 'READ';
  readonly outcomeDigest: string;
  readonly storefrontId: string;
}

/** Open the scoped write only once the owner has a complete, bindable answer. */
export type CandidateEvidenceIssuer<Failure> = (
  facts: CandidateEvidenceIssue,
) => Effect.Effect<Option.Option<CandidateEvidence>, Failure>;

/**
 * Binds one known answer to the candidate it was asked for. A binding that cannot be stored is no evidence: the answer
 * stays, unbound, and nothing is stated as verifiable.
 */
export const issueCandidateEvidence = Effect.fn('PurchaseCandidateEvidence.issue')(function* issue(
  store: CandidateEvidenceStore,
  facts: CandidateEvidenceIssue,
): Effect.fn.Return<Option.Option<CandidateEvidence>> {
  const clock = yield* trustedNowAtEarliest.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return Option.none();
  }
  const issuedAt = clock.value;
  const endOfLife = DateTime.toEpochMillis(issuedAt) + CANDIDATE_EVIDENCE_LIFETIME_MILLIS;
  const contextEnd =
    facts.contextValidTo === undefined ? endOfLife : DateTime.toEpochMillis(DateTime.makeUnsafe(facts.contextValidTo));
  const validUntil = DateTime.makeUnsafe(Math.min(endOfLife, contextEnd));
  if (DateTime.isLessThanOrEqualTo(validUntil, issuedAt)) {
    return Option.none();
  }
  const holder = holderOfPurchaseHolder(facts.holder);
  const evidenceId = yield* store
    .record(facts.kind, {
      basis: facts.basis,
      candidateDigest: facts.candidateDigest,
      contextDigest: computeCanonicalValueHash(facts.contextRef),
      holderKind: holder.kind,
      holderRef: holder.ref,
      issuedAt,
      operation: facts.operation,
      outcomeDigest: facts.outcomeDigest,
      storefrontId: facts.storefrontId,
      validUntil,
    })
    .pipe(Effect.option);
  return evidenceId.pipe(
    Option.map((id) => ({
      candidateDigest: facts.candidateDigest,
      evidenceRef: `${CANDIDATE_EVIDENCE_REF_PREFIXES[facts.kind]}${id}`,
      operation: facts.operation,
      validUntil: DateTime.formatIso(validUntil),
    })),
  );
});

export const CART_VERIFIER_APP = 'commerce-cart' as const;

/** Only the Cart, acting for the managed storefront client (an API-key subject), verifies candidate evidence. */
export const isCandidateEvidenceVerifier = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === CART_VERIFIER_APP && scope.authMethod === 'api_key';

/** Refuses before any read when the acting module is not the Cart or the subject is not the storefront client. */
export const requireCandidateEvidenceVerifier = (scope: OperationalScope): Effect.Effect<void, ReadPermissionDenied> =>
  isCandidateEvidenceVerifier(scope)
    ? Effect.void
    : Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Only the Cart, acting for the storefront client, verifies purchase candidate evidence',
        }),
      );

/** The Tenant, company and Storefront a purchase-purpose claim names, against the ones the operation itself carries. */
const claimMatchesOperation = (claimScope: PurchasePurposeScope, scope: OperationalScope): boolean =>
  claimScope.tenantId === scope.tenantId &&
  claimScope.sellingLegalEntityId === scope.legalEntityId &&
  claimScope.storefrontId === scope.trustedStorefrontId;

/** The owner could not make its decision again now: an outage, never a changed decision. */
export class CandidateEvidenceUndecidable extends Schema.TaggedError<CandidateEvidenceUndecidable>()(
  'CandidateEvidenceUndecidable',
  {},
) {}

/** What a failed re-decision is carried as: the outage stays attached as its cause. */
export const undecidable = (cause: unknown): CandidateEvidenceUndecidable =>
  Object.defineProperty(new CandidateEvidenceUndecidable({}), 'cause', { configurable: true, value: cause });

const UNAVAILABLE = { status: 'UNAVAILABLE' } as const;

/** The verdict of a verification of one kind: a CURRENT answer names exactly that kind. */
export type CandidateEvidenceVerdictOf<Kind extends CandidateEvidenceKind> =
  | Exclude<CandidateEvidenceVerdict, { readonly status: 'CURRENT' }>
  | (Omit<Extract<CandidateEvidenceVerdict, { readonly status: 'CURRENT' }>, 'kind' | 'outcome'> & {
      readonly kind: Kind;
      readonly outcome: CandidateEvidenceOutcomes[Kind];
    });

/** The decision made again now: the digest of what it decides, and what it decides, as the wire states it. */
export interface RedecidedEvidence<Kind extends CandidateEvidenceKind> {
  readonly digest: string;
  /** None when the owner decides nothing it can state now: such a decision is not the one a reference was bound to. */
  readonly outcome: Option.Option<CandidateEvidenceOutcomes[Kind]>;
}

export interface CandidateEvidenceVerification<Kind extends CandidateEvidenceKind> {
  readonly candidateDigest: string;
  readonly claim: PurchasePurposeContextRequest;
  readonly contextRef: string;
  readonly evidenceRef: string;
  readonly kind: Kind;
  /**
   * The decision made again now from the owner's own facts (rules, currency policy, payment terms), as the digest of what
   * it decides. It fails when the owner cannot decide: that is an outage, never a changed decision.
   */
  readonly redecide: (basis: Schema.Json) => Effect.Effect<RedecidedEvidence<Kind>, CandidateEvidenceUndecidable>;
  readonly scope: OperationalScope;
  readonly store: CandidateEvidenceStore;
}

/**
 * Verifies an issued reference: it must be this Tenant's, company's and Storefront's, bound to exactly this candidate,
 * context, operation and holder, within its validity, and the owner's own facts must decide the same again. What cannot
 * be asked is UNAVAILABLE; it is never stated CURRENT.
 */
export const verifyCandidateEvidence = Effect.fn('PurchaseCandidateEvidence.verify')(function* verify<
  Kind extends CandidateEvidenceKind,
>(input: CandidateEvidenceVerification<Kind>): Effect.fn.Return<CandidateEvidenceVerdictOf<Kind>> {
  const { claim, scope } = input;
  if (!claimMatchesOperation(claim.scope, scope)) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (claim.candidateDigest !== input.candidateDigest) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const prefix = CANDIDATE_EVIDENCE_REF_PREFIXES[input.kind];
  const loaded = yield* input.store.read(input.kind, input.evidenceRef.slice(prefix.length)).pipe(Effect.option);
  if (Option.isNone(loaded)) {
    return UNAVAILABLE;
  }
  if (Option.isNone(loaded.value)) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const row = loaded.value.value;
  if (row.candidateDigest !== input.candidateDigest || row.storefrontId !== claim.scope.storefrontId) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  if (row.contextDigest !== computeCanonicalValueHash(input.contextRef)) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (row.operation !== claim.operation) {
    return { reason: 'OPERATION', status: 'MISMATCH' };
  }
  const holder = holderOfPurchaseHolder(claim.scope.holder);
  if (row.holderKind !== holder.kind || row.holderRef !== holder.ref) {
    return { reason: 'SUBJECT', status: 'MISMATCH' };
  }
  const now = yield* trustedNowAtLatest.pipe(Effect.option);
  if (Option.isNone(now)) {
    return UNAVAILABLE;
  }
  if (DateTime.isGreaterThanOrEqualTo(now.value, row.validUntil)) {
    return { status: 'STALE' };
  }
  const current = yield* input.redecide(row.basis).pipe(Effect.option);
  if (Option.isNone(current)) {
    return UNAVAILABLE;
  }
  // The decision stated is the one made again now, and only when it is the one the reference was bound to.
  const { outcome } = current.value;
  return current.value.digest === row.outcomeDigest && Option.isSome(outcome)
    ? {
        candidateDigest: row.candidateDigest,
        evidenceRef: input.evidenceRef,
        issuedTo: holder.issuedTo,
        kind: input.kind,
        operation: row.operation,
        outcome: outcome.value,
        status: 'CURRENT',
        validUntil: DateTime.formatIso(row.validUntil),
      }
    : { status: 'STALE' };
});
