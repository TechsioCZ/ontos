/**
 * The purchase candidate of one Cart change and the pure parts of judging it (E29 #1946, #1948, #1949).
 *
 * A change first becomes the exact candidate the owners judge: the resulting occurrences with their new identities,
 * which of them are new or changed (`material`) and which are held unchanged. Nothing is written until the owners
 * have answered for that very candidate and the Cart still stands at the revision the candidate was based on.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { applyChoiceChange, choicesAfterOccurrences } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartChoiceChange, CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartHeldSelection } from '@app/commerce-cart-contracts/domain/cart-draft';
import type { CartOwnerVerdict, CartQuantityPreparation } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartRequestedQuantityAmountSchema, matchCartAddition } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartAddition } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Schema } from 'effect';
import type { CatalogPreparationAnswer } from './cart-owner-ports.ts';

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const isPositiveAmount = Schema.is(CartRequestedQuantityAmountSchema);

/** What a customer asks of an existing Cart. A removal names an occurrence, never a quantity of zero. */
export type CartChange =
  | { readonly additions: readonly CartAddition[]; readonly kind: 'ADD' }
  | {
      readonly kind: 'CHANGE';
      readonly occurrenceId: string;
      readonly quantity?: CartHeldSelection['quantity'];
      readonly selection?: CatalogSelection;
    }
  | { readonly kind: 'REMOVE'; readonly occurrenceId: string }
  /** A held Voucher or Payment Term choice; no occurrence is added, changed or removed, and the whole candidate is judged. */
  | { readonly choice: CartChoiceChange; readonly kind: 'CHOICE' };

/** One occurrence of the resulting candidate. `RETAINED` keeps the identity and the held preparation. */
export interface ProjectedOccurrence {
  readonly material: boolean;
  readonly occurrenceId: string;
  readonly preparation?: CartQuantityPreparation;
  readonly requested: CartHeldSelection['quantity'];
  readonly selection: CatalogSelection;
}

export type CartProjection =
  | { readonly kind: 'PROJECTED'; readonly occurrences: readonly ProjectedOccurrence[] }
  | { readonly kind: 'UNKNOWN_OCCURRENCE' };

export const retainedOccurrence = (entry: CartHeldSelection): ProjectedOccurrence => {
  const base = {
    material: false,
    occurrenceId: entry.selectionId,
    requested: entry.quantity,
    selection: entry.selection,
  };
  return entry.preparation === undefined ? base : { ...base, preparation: entry.preparation };
};

const projectChange = (
  held: readonly CartHeldSelection[],
  change: Extract<CartChange, { kind: 'CHANGE' }>,
  mintId: () => string,
): CartProjection => {
  const target = held.find(({ selectionId }) => selectionId === change.occurrenceId);
  if (target === undefined) {
    return { kind: 'UNKNOWN_OCCURRENCE' };
  }
  const occurrences: ProjectedOccurrence[] = [];
  for (const entry of held) {
    occurrences.push(
      entry.selectionId === target.selectionId
        ? {
            material: true,
            occurrenceId: mintId(),
            requested: change.quantity ?? entry.quantity,
            selection: change.selection ?? entry.selection,
          }
        : retainedOccurrence(entry),
    );
  }
  return { kind: 'PROJECTED', occurrences };
};

const projectAdditions = (
  held: readonly CartHeldSelection[],
  additions: readonly CartAddition[],
  mintId: () => string,
): CartProjection => {
  const occurrences: ProjectedOccurrence[] = held.map(retainedOccurrence);
  for (const addition of additions) {
    const match = matchCartAddition(
      occurrences.map(({ occurrenceId, requested, selection }) => ({
        quantity: requested,
        selection,
        selectionId: occurrenceId,
      })),
      addition,
    );
    if (match.kind === 'NEW') {
      occurrences.push({
        material: true,
        occurrenceId: mintId(),
        requested: addition.quantity,
        selection: addition.selection,
      });
    } else {
      const index = occurrences.findIndex(({ occurrenceId }) => occurrenceId === match.selectionId);
      occurrences[index] = {
        material: true,
        occurrenceId: mintId(),
        requested: { amount: match.resultingAmount, unitRef: addition.quantity.unitRef },
        selection: addition.selection,
      };
    }
  }
  return { kind: 'PROJECTED', occurrences };
};

/**
 * The candidate a change would produce, built only from the held occurrences and the change. An addition merges into
 * the one unambiguous held occurrence of the same selection and unit (its requested quantity grows, it becomes a new
 * occurrence in place); otherwise it is a new occurrence. A change replaces exactly the named occurrence. A removal
 * leaves every other occurrence untouched and judges nothing new.
 */
export const projectCartChange = (
  held: readonly CartHeldSelection[],
  change: CartChange,
  mintId: () => string,
): CartProjection => {
  if (change.kind === 'ADD') {
    return projectAdditions(held, change.additions, mintId);
  }
  if (change.kind === 'CHANGE') {
    return projectChange(held, change, mintId);
  }
  if (change.kind === 'CHOICE') {
    const named = 'occurrenceId' in change.choice ? change.choice.occurrenceId : undefined;
    return named !== undefined && !held.some(({ selectionId }) => selectionId === named)
      ? { kind: 'UNKNOWN_OCCURRENCE' }
      : { kind: 'PROJECTED', occurrences: held.map(retainedOccurrence) };
  }
  if (!held.some(({ selectionId }) => selectionId === change.occurrenceId)) {
    return { kind: 'UNKNOWN_OCCURRENCE' };
  }
  const occurrences: ProjectedOccurrence[] = [];
  for (const entry of held) {
    if (entry.selectionId !== change.occurrenceId) {
      occurrences.push(retainedOccurrence(entry));
    }
  }
  return { kind: 'PROJECTED', occurrences };
};

/**
 * The choices the candidate is judged with: the held ones after the change, kept only for the occurrences the candidate
 * holds. A new occurrence never carries a choice of another.
 */
export const choicesOfCandidate = (
  held: CartChoices | undefined,
  change: { readonly choice?: CartChoiceChange; readonly kind: string },
  occurrences: readonly ProjectedOccurrence[],
): CartChoices | undefined => {
  const changed =
    change.kind === 'CHOICE' && change.choice !== undefined ? applyChoiceChange(held, change.choice) : held;
  const kept = choicesAfterOccurrences(
    changed ?? undefined,
    occurrences.map(({ occurrenceId }) => occurrenceId),
  );
  return kept ?? undefined;
};

const withoutTrailing = (text: string, character: string) => {
  let end = text.length;
  while (end > 0 && text[end - 1] === character) {
    end -= 1;
  }
  return text.slice(0, end);
};
const withoutLeadingZeros = (text: string) => {
  let start = 0;
  while (start < text.length - 1 && text[start] === '0') {
    start += 1;
  }
  return text.slice(start);
};
/** Exact decimal equality; `1.50` and `1.5` are the same quantity and nothing is ever parsed as a float. */
export const amountIsSame = (left: string, right: string) => {
  const [leftWhole = '0', leftFraction = ''] = left.split('.');
  const [rightWhole = '0', rightFraction = ''] = right.split('.');
  return (
    withoutLeadingZeros(leftWhole) === withoutLeadingZeros(rightWhole) &&
    withoutTrailing(leftFraction, '0') === withoutTrailing(rightFraction, '0')
  );
};

export type CatalogAssessment =
  | { readonly kind: 'PREPARED'; readonly preparation: CartQuantityPreparation }
  | { readonly kind: 'VERDICT'; readonly verdict: CartOwnerVerdict };

const catalogVerdict = (
  occurrenceId: string,
  verdict:
    | { readonly outcome: 'REJECTED'; readonly reason: 'QUANTITY_INVALID' | 'SELECTION_INVALID' }
    | {
        readonly outcome: 'UNVERIFIABLE';
        readonly reason: 'EVIDENCE_INDETERMINATE' | 'EVIDENCE_STALE' | 'OWNER_UNAVAILABLE';
      },
): CatalogAssessment => ({ kind: 'VERDICT', verdict: { occurrenceId, owner: 'CATALOG', ...verdict } });

interface RevisionReference {
  readonly resourceRef: { readonly resourceId: string };
  readonly revision: number;
  readonly revisionId?: string | undefined;
}
const sameRevision = (left: RevisionReference, right: RevisionReference) =>
  left.resourceRef.resourceId === right.resourceRef.resourceId &&
  left.revision === right.revision &&
  left.revisionId === right.revisionId;

const packageMismatch = (
  selection: CatalogSelection,
  packageRevision: Extract<CatalogPreparationAnswer, { status: 'READY' }>['packageRevision'],
) => {
  const { packageOption, setComposition } = selection;
  if (packageOption === undefined) {
    return false;
  }
  if (packageRevision === undefined || !sameRevision(packageRevision.reference, packageOption.contentRevision)) {
    return true;
  }
  // A packaged Set keeps the Set composition the package content was issued for, not the latest one.
  return (
    setComposition !== undefined &&
    (packageRevision.setComposition === undefined || !sameRevision(packageRevision.setComposition, setComposition))
  );
};

const failureVerdicts = {
  INVALID: { outcome: 'REJECTED', reason: 'SELECTION_INVALID' },
  STALE: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_STALE' },
  UNAVAILABLE: { outcome: 'UNVERIFIABLE', reason: 'OWNER_UNAVAILABLE' },
  UNVERIFIABLE: { outcome: 'UNVERIFIABLE', reason: 'EVIDENCE_INDETERMINATE' },
} as const;

/**
 * Reads one Catalog Quantity Preparation for the occurrence. The Cart keeps the Catalog answer only when it is
 * `READY` for exactly the selection, unit and requested amount asked about, in the Cart's Tenant, with a positive
 * resulting amount and the pinned package and Set revisions. A known invalid preparation is a rejection; a stale,
 * foreign or missing answer proves nothing and is unverifiable, never a rounded or defaulted quantity.
 */
export const assessCatalogPreparation = (
  occurrence: ProjectedOccurrence,
  answer: CatalogPreparationAnswer,
  tenantId: string,
): CatalogAssessment => {
  const { occurrenceId, requested, selection } = occurrence;
  if (answer.status !== 'READY') {
    return catalogVerdict(occurrenceId, failureVerdicts[answer.status]);
  }
  const { quantity } = answer;
  const unitMatches =
    answer.unitRef.resourceId === requested.unitRef.resourceId &&
    answer.unitRef.resourceType === requested.unitRef.resourceType &&
    answer.unitRef.moduleId === requested.unitRef.moduleId &&
    answer.unitRef.tenantId === requested.unitRef.tenantId;
  if (
    !sameSelection(answer.selection, selection) ||
    !unitMatches ||
    requested.unitRef.tenantId !== tenantId ||
    quantity.tenantId !== tenantId ||
    !amountIsSame(quantity.requested, requested.amount) ||
    packageMismatch(selection, answer.packageRevision)
  ) {
    return catalogVerdict(occurrenceId, failureVerdicts.STALE);
  }
  if (!isPositiveAmount(quantity.resulting)) {
    return catalogVerdict(occurrenceId, { outcome: 'REJECTED', reason: 'QUANTITY_INVALID' });
  }
  return {
    kind: 'PREPARED',
    preparation: {
      changed: quantity.changed,
      equivalentSelectionKey: answer.equivalentSelectionKey,
      notice: quantity.notice,
      ownerRevision: answer.ownerRevision,
      purpose: 'CART_VALIDATION',
      requestedAmount: requested.amount,
      resultingAmount: quantity.resulting,
      rounding: quantity.rounding,
      step: quantity.step,
      unitRef: requested.unitRef,
      unitRuleRevision: quantity.unitRuleRevision,
    },
  };
};

export { sameSelection };
