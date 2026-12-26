/**
 * What the Cart concludes from each owner's verification of one evidence reference (E29 AD-1, ADR-0041, #1950, #1952,
 * #1954, #1958).
 *
 * An owner states whether a reference it issued is still current for exactly this candidate and holder; the Cart never
 * takes a decision from the edge. Every answer is reduced to the closed Cart verdicts: only a `CURRENT` answer bound to
 * this candidate digest, this operation and the holder of the claimed scope can be a positive, and everything else is a
 * typed refusal that names whether the evidence is stale, belongs to another candidate, or could not be had.
 */
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CartOwnerKey, CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { DateTime, Schema } from 'effect';
import type { CandidateOccurrence, OccurrenceVerdictsAnswer } from './cart-owner-ports.ts';

/** Whom an owner states a reference was issued to, in the one vocabulary the Cart compares with its scope's holder. */
export type EvidenceHolder =
  | { readonly guestEvidenceRef: string; readonly kind: 'GUEST' }
  | { readonly kind: 'PRINCIPAL'; readonly principalId: string }
  | { readonly counterpartyRef: string; readonly kind: 'COUNTERPARTY'; readonly principalId: string }
  | { readonly kind: 'RETAIL_PROFILE'; readonly principalId: string; readonly profileRef: string };

/**
 * Whether the evidence was issued to the holder of the Cart Scope the candidate claims, and to nobody else. A Principal
 * alone is not the holder of a signed-in Cart: the holder is the Principal in one purchasing subject, so evidence issued
 * to a bare Principal counts only when the same answer proved the purchasing subject too (`subjectProven`).
 */
export const issuedToHolder = (issuedTo: EvidenceHolder, scope: CartScope, subjectProven = false): boolean => {
  const { holder } = scope;
  if (holder.kind === 'GUEST') {
    return issuedTo.kind === 'GUEST' && issuedTo.guestEvidenceRef === holder.continuity.guestEvidenceRef;
  }
  if (issuedTo.kind === 'GUEST' || issuedTo.principalId !== holder.principalId) {
    return false;
  }
  const { purchasingSubject } = holder;
  if (issuedTo.kind === 'PRINCIPAL') {
    return subjectProven;
  }
  if (purchasingSubject.kind === 'RETAIL_PROFILE') {
    return issuedTo.kind === 'RETAIL_PROFILE' && issuedTo.profileRef === purchasingSubject.profileResourceId;
  }
  return issuedTo.kind === 'COUNTERPARTY' && issuedTo.counterpartyRef === purchasingSubject.counterpartyResourceId;
};

/** The first-hop subject an owner verified, against the holder of the Cart Scope the candidate claims. */
export const subjectIsHolder = (
  subject:
    | { readonly guestSessionRef: string; readonly kind: 'GUEST' }
    | { readonly kind: 'PROFILE'; readonly principalId: string; readonly subjectResourceId: string },
  scope: CartScope,
): boolean => {
  const { holder } = scope;
  if (subject.kind === 'GUEST') {
    return holder.kind === 'GUEST' && holder.continuity.guestSessionRef === subject.guestSessionRef;
  }
  if (holder.kind !== 'PRINCIPAL' || holder.principalId !== subject.principalId) {
    return false;
  }
  const { purchasingSubject } = holder;
  return purchasingSubject.kind === 'RETAIL_PROFILE'
    ? purchasingSubject.profileResourceId === subject.subjectResourceId
    : purchasingSubject.counterpartyResourceId === subject.subjectResourceId;
};

/** One owner's answer about one reference, reduced to what the Cart may rest on. */
export type EvidenceAnswer =
  | {
      /** Whether the reference was issued for exactly this Selection; absent when the owner states one answer for the candidate. */
      readonly about?: ((selection: CatalogSelection) => boolean) | undefined;
      /** `INDETERMINATE`: current evidence whose owner states no outcome; it is never a pass. */
      readonly decided: 'INDETERMINATE' | 'NEGATIVE' | 'POSITIVE';
      /** Whether the owner's stated demand is the demand of the candidate for that Selection. */
      readonly sameDemand?: ((occurrences: readonly CandidateOccurrence[]) => boolean) | undefined;
      readonly status: 'CURRENT';
    }
  | { readonly status: 'MISMATCH' | 'STALE' | 'UNAVAILABLE' };

const unverifiable = (
  owner: CartOwnerKey,
  occurrenceId: string,
  reason: Extract<CartOwnerVerdict, { outcome: 'UNVERIFIABLE' }>['reason'],
): CartOwnerVerdict => ({ occurrenceId, outcome: 'UNVERIFIABLE', owner, reason });

export interface EvidenceRules {
  /** The refusal a stated negative is: not purchasable, or not available. */
  readonly negative: Extract<CartOwnerVerdict, { outcome: 'REJECTED' }>['reason'];
  readonly owner: 'ASSORTMENT' | 'AVAILABILITY' | 'QUANTITY_RESOLUTION';
}

const decidedVerdict = (
  rules: EvidenceRules,
  occurrenceId: string,
  decided: 'INDETERMINATE' | 'NEGATIVE' | 'POSITIVE',
): CartOwnerVerdict => {
  if (decided === 'POSITIVE') {
    return { occurrenceId, outcome: 'CURRENT', owner: rules.owner };
  }
  return decided === 'NEGATIVE'
    ? { occurrenceId, outcome: 'REJECTED', owner: rules.owner, reason: rules.negative }
    : unverifiable(rules.owner, occurrenceId, 'EVIDENCE_INDETERMINATE');
};

const RefusalSchema = Schema.Literals(['MISMATCH', 'STALE', 'UNAVAILABLE']);
type Refusal = typeof RefusalSchema.Type;
const SEVERITY = { MISMATCH: 3, STALE: 2, UNAVAILABLE: 1 } as const satisfies Record<Refusal, number>;

/** The most telling refusal among the references that did not answer `CURRENT`, if there is one. */
const worstRefusal = (answers: readonly EvidenceAnswer[]): Refusal | undefined => {
  let worst: Refusal | undefined;
  for (const answer of answers) {
    if (answer.status !== 'CURRENT' && (worst === undefined || SEVERITY[answer.status] > SEVERITY[worst])) {
      worst = answer.status;
    }
  }
  return worst;
};

const refusalVerdict = (rules: EvidenceRules, occurrenceId: string, refusal: Refusal | undefined): CartOwnerVerdict => {
  if (refusal === 'MISMATCH') {
    // A reference of another candidate, context, operation or holder is a known refusal, not an outage.
    return { occurrenceId, outcome: 'REJECTED', owner: rules.owner, reason: 'CONTEXT_MISMATCH' };
  }
  if (refusal === 'STALE') {
    return unverifiable(rules.owner, occurrenceId, 'EVIDENCE_STALE');
  }
  return unverifiable(rules.owner, occurrenceId, refusal === 'UNAVAILABLE' ? 'OWNER_UNAVAILABLE' : 'EVIDENCE_MISSING');
};

/**
 * One verdict per occurrence from the answers the owner gave to every reference presented. An occurrence has a
 * positive only when exactly one current answer is about its exact Selection (and its summed demand, where the owner
 * states one); an owner that gave no answer for it is evidence missing, never a positive.
 */
export const selectionVerdicts = (
  rules: EvidenceRules,
  occurrences: readonly CandidateOccurrence[],
  answers: readonly EvidenceAnswer[],
): OccurrenceVerdictsAnswer => {
  const refusal = worstRefusal(answers);
  const verdicts = occurrences.map((occurrence): CartOwnerVerdict => {
    const { occurrenceId } = occurrence;
    const about = answers.filter(
      (answer) => answer.status === 'CURRENT' && answer.about?.(occurrence.selection) === true,
    );
    const [only] = about;
    if (only === undefined) {
      return refusalVerdict(rules, occurrenceId, refusal);
    }
    if (about.length !== 1 || only.status !== 'CURRENT') {
      return unverifiable(rules.owner, occurrenceId, 'EVIDENCE_INDETERMINATE');
    }
    if (only.sameDemand !== undefined && !only.sameDemand(occurrences)) {
      // Evidence about another quantity of this Selection is evidence about another purchase.
      return unverifiable(rules.owner, occurrenceId, 'EVIDENCE_STALE');
    }
    return decidedVerdict(rules, occurrenceId, only.decided);
  });
  return { status: 'ANSWERED', verdicts };
};

interface OwnerRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
const sameRef = (left: OwnerRef, right: OwnerRef): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

/** Assortment's own wire shape of the exact Selection a PURCHASE decision was made for (references only). */
export interface AssortmentSelectionView {
  readonly configuration: {
    readonly definitionRevision?: { readonly sourceRef: OwnerRef } | undefined;
    readonly kind: string;
  };
  readonly packageOption?:
    | {
        readonly contentRevision: { readonly revision: string; readonly sourceRef: OwnerRef };
        readonly packageOptionRef: OwnerRef;
      }
    | undefined;
  readonly productRef: OwnerRef;
  readonly setCompositionRevision?: { readonly revision: string; readonly sourceRef: OwnerRef } | undefined;
  readonly variantKind: 'ATOMIC' | 'SET';
  readonly variantRef: OwnerRef;
}

/**
 * Whether an Assortment decision is about exactly the Selection of an occurrence. Assortment states the Selection in its
 * own wire shape, so every identity is compared by reference and revision, and anything the two shapes do not state the
 * same way is no match: a decision is never taken to be about a Selection it cannot be shown to be about.
 */
export const assortmentSelectionIs = (stated: AssortmentSelectionView, selection: CatalogSelection): boolean => {
  const { configuration, packageOption, setComposition } = selection;
  const configured = stated.configuration.kind === 'CONFIGURED';
  const packageMatches =
    packageOption === undefined
      ? stated.packageOption === undefined
      : stated.packageOption !== undefined &&
        sameRef(stated.packageOption.packageOptionRef, packageOption.optionRef) &&
        sameRef(stated.packageOption.contentRevision.sourceRef, packageOption.contentRevision.resourceRef) &&
        stated.packageOption.contentRevision.revision === String(packageOption.contentRevision.revision);
  const setMatches =
    setComposition === undefined
      ? stated.variantKind === 'ATOMIC' && stated.setCompositionRevision === undefined
      : stated.variantKind === 'SET' &&
        stated.setCompositionRevision !== undefined &&
        sameRef(stated.setCompositionRevision.sourceRef, setComposition.resourceRef) &&
        stated.setCompositionRevision.revision === String(setComposition.revision);
  const configurationMatches =
    configuration === undefined
      ? !configured
      : configured &&
        stated.configuration.definitionRevision !== undefined &&
        sameRef(stated.configuration.definitionRevision.sourceRef, configuration.definition.resourceRef);
  return (
    sameRef(stated.productRef, selection.productRef) &&
    sameRef(stated.variantRef, selection.variantRef) &&
    configurationMatches &&
    packageMatches &&
    setMatches
  );
};

/** Whether the subject an Assortment reference states is the purchasing subject of the holder of the scope. */
export const subjectIsPurchasingSubject = (
  subject:
    | { readonly counterpartyRef: string; readonly kind: 'COUNTERPARTY' }
    | { readonly guestEvidenceRef: string; readonly kind: 'GUEST' }
    | { readonly kind: 'RETAIL_PROFILE'; readonly profileRef: string },
  scope: CartScope,
): boolean => {
  const { holder } = scope;
  if (holder.kind === 'GUEST') {
    return subject.kind === 'GUEST' && subject.guestEvidenceRef === holder.continuity.guestEvidenceRef;
  }
  const { purchasingSubject } = holder;
  return purchasingSubject.kind === 'RETAIL_PROFILE'
    ? subject.kind === 'RETAIL_PROFILE' && subject.profileRef === purchasingSubject.profileResourceId
    : subject.kind === 'COUNTERPARTY' && subject.counterpartyRef === purchasingSubject.counterpartyResourceId;
};

/** Whether an instant stated by an owner is still in the future. */
export const isStillValid = (instant: DateTime.DateTime | string, now: DateTime.DateTime): boolean =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(instant)) > DateTime.toEpochMillis(now);

const splitAmount = (amount: string) => {
  const [whole = '0', fraction = ''] = amount.split('.');
  return { fraction, whole };
};

/** The exact decimal sum of non-negative amounts, as a canonical text; nothing is ever parsed as a float. */
export const sumAmounts = (amounts: readonly string[]): string => {
  const scale = Math.max(0, ...amounts.map((amount) => splitAmount(amount).fraction.length));
  let total = 0n;
  for (const amount of amounts) {
    const { fraction, whole } = splitAmount(amount);
    total += BigInt(`${whole}${fraction.padEnd(scale, '0')}`);
  }
  const digits = total.toString().padStart(scale + 1, '0');
  return scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};
