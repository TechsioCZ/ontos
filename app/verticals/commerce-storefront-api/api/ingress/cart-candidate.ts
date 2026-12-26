import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { candidateDigestOf, newOccurrenceIdsOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { applyChoiceChange, choicesAfterOccurrences } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type { CartChangeCandidateMaterial, CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartChangeCandidateMaterialSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { matchCartAddition } from '@app/commerce-cart-contracts/domain/cart-scope';
import { Effect, Schema } from 'effect';

/*
 * The exact candidate of one Cart request, as the edge states it to the owners (ADR-0041): the occurrences the Cart would
 * hold once the change is applied, and the digest of the Cart's own canonical candidate material. The projection repeats
 * the Cart's own rule over what the Cart read states, never a rule of an owner: where the Cart projects otherwise, the
 * owners' evidence names other occurrences than the Cart judges, the Cart finds the evidence does not cover its
 * candidate, and the change is refused. Nothing is ever accepted on the strength of this projection.
 */

const CANDIDATE_VERSION = 'cart-change-candidate.v1';

export type CandidateChange = CartChangeCandidateMaterial['change'];

export type HeldOccurrence = Extract<CartCurrentRead, { readonly state: 'OPEN_CART' }>['occurrences'][number];

/** One occurrence of the resulting candidate, with the identity the Cart will give it. */
export interface CandidateOccurrence {
  readonly occurrenceId: string;
  readonly requested: HeldOccurrence['requested'];
  readonly selection: CatalogSelection;
}

export type CandidateProjection =
  | { readonly kind: 'PROJECTED'; readonly occurrences: readonly CandidateOccurrence[] }
  | { readonly kind: 'UNKNOWN_OCCURRENCE' };

const retained = ({ occurrenceId, requested, selection }: HeldOccurrence): CandidateOccurrence => ({
  occurrenceId,
  requested,
  selection,
});

/** How many identities a change mints: one for each addition, one for a changed line, none otherwise. */
const mintedCount = (change: CandidateChange): number => {
  if (change.kind === 'ADD') {
    return change.additions.length;
  }
  return change.kind === 'CHANGE' ? 1 : 0;
};

const projectAddition = (
  occurrences: CandidateOccurrence[],
  addition: Extract<CandidateChange, { kind: 'ADD' }>['additions'][number],
  mintId: () => string,
) => {
  const match = matchCartAddition(
    occurrences.map(({ occurrenceId, requested, selection }) => ({
      quantity: requested,
      selection,
      selectionId: occurrenceId,
    })),
    addition,
  );
  if (match.kind === 'NEW') {
    occurrences.push({ occurrenceId: mintId(), requested: addition.quantity, selection: addition.selection });
    return;
  }
  const index = occurrences.findIndex(({ occurrenceId }) => occurrenceId === match.selectionId);
  occurrences[index] = {
    occurrenceId: mintId(),
    requested: { amount: match.resultingAmount, unitRef: addition.quantity.unitRef },
    selection: addition.selection,
  };
};

/** The held occurrence a removal or a choice names, when it names one. */
const occurrenceNamedBy = (change: CandidateChange): string | undefined => {
  if (change.kind === 'REMOVE') {
    return change.occurrenceId;
  }
  return change.kind === 'CHOICE' && 'occurrenceId' in change.choice ? change.choice.occurrenceId : undefined;
};

/** The candidate a change produces over the held occurrences. A removal keeps the others and asks no owner. */
export const projectCandidate = (
  held: readonly HeldOccurrence[],
  change: CandidateChange,
  mintId: () => string,
): CandidateProjection => {
  const occurrences: CandidateOccurrence[] = held.map(retained);
  if (change.kind === 'ADD') {
    for (const addition of change.additions) {
      projectAddition(occurrences, addition, mintId);
    }
    return { kind: 'PROJECTED', occurrences };
  }
  if (change.kind === 'CHANGE') {
    const index = held.findIndex(({ occurrenceId }) => occurrenceId === change.occurrenceId);
    const target = held[index];
    if (target === undefined) {
      return { kind: 'UNKNOWN_OCCURRENCE' };
    }
    occurrences[index] = {
      occurrenceId: mintId(),
      requested: change.quantity ?? target.requested,
      selection: change.selection ?? target.selection,
    };
    return { kind: 'PROJECTED', occurrences };
  }
  const named = occurrenceNamedBy(change);
  if (named !== undefined && !held.some(({ occurrenceId }) => occurrenceId === named)) {
    return { kind: 'UNKNOWN_OCCURRENCE' };
  }
  return {
    kind: 'PROJECTED',
    occurrences:
      change.kind === 'REMOVE' ? occurrences.filter(({ occurrenceId }) => occurrenceId !== named) : occurrences,
  };
};

/** The choices the candidate is judged with: the held ones after the change, kept only for the occurrences it holds. */
export const candidateChoices = (
  held: CartChoices | undefined,
  change: CandidateChange,
  occurrences: readonly CandidateOccurrence[],
): CartChoices | undefined => {
  const changed = change.kind === 'CHOICE' ? applyChoiceChange(held, change.choice) : held;
  return (
    choicesAfterOccurrences(
      changed ?? undefined,
      occurrences.map(({ occurrenceId }) => occurrenceId),
    ) ?? undefined
  );
};

/**
 * The digest the owners bind their evidence to, and the occurrences with the identities derived from it. The digest is
 * the Cart's own helper over the canonical material, so the edge, the owners and the Cart name one candidate.
 */
export const describeCandidate = Effect.fn('CartCandidate.describe')(function* describe(
  material: {
    readonly base: unknown;
    readonly change: unknown;
    readonly operation: 'PREPARE' | 'READ';
    readonly scope: unknown;
  },
  held: readonly HeldOccurrence[],
) {
  const complete = yield* Schema.decodeUnknownEffect(CartChangeCandidateMaterialSchema)({
    ...material,
    version: CANDIDATE_VERSION,
  });
  const candidateDigest = yield* candidateDigestOf(complete);
  const ids = [...(yield* newOccurrenceIdsOf(candidateDigest, mintedCount(complete.change)))];
  const projection = projectCandidate(held, complete.change, () => ids.shift() ?? '');
  return { candidateDigest, complete, projection };
});
