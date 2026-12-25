import {
  CatalogQuantityBasisSchema,
  CatalogQuantityHandoffReadySchema,
} from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type {
  CatalogQuantityBasis,
  CatalogQuantityHandoffReady,
} from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { sameCatalogSelectionBasis } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import type { CatalogSelectionBasis } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { CatalogQuantityAmountSchema } from '@app/catalog-selection-contracts/quantity-basis-compatibility';
import { BigDecimal, DateTime, Effect, Predicate, Schema } from 'effect';

import { prepareCatalogQuantityHandoff } from '../../shared/domain/catalog-quantity-handoff.ts';
import { selectSmallestCompleteCatalogSelectionBasis } from '../../shared/domain/catalog-selection-purpose.ts';
import type { loadSearchPricingHandoffs } from './catalog-quantity-handoff.ts';

type LoadedHandoffs = ReturnType<typeof loadSearchPricingHandoffs>;

export interface SearchPricingInput {
  readonly amount: string;
  /** One load for the roster; each of its Selections is then prepared on its own. */
  readonly load: (
    selections: readonly CatalogSelection[],
  ) => Effect.Effect<Pick<Effect.Success<LoadedHandoffs>, 'prepare'>, Effect.Error<LoadedHandoffs>>;
}

const validAmount = Schema.is(CatalogQuantityAmountSchema);
const ready = Schema.is(CatalogQuantityHandoffReadySchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);

interface Choice {
  readonly packageRoleRevision?: number;
  readonly quantityBasis: CatalogQuantityBasis;
  readonly selection: CatalogSelection;
}

const matchesRole = ({ evidence }: CatalogQuantityHandoffReady, choice: Choice) => {
  const roles = evidence.basis.filter(({ role }) => role === 'PACKAGE_OPTION_ROLE');
  const option = choice.selection.packageOption;
  const role = roles[0]?.source;
  return option === undefined
    ? roles.length === 0
    : roles.length === 1 &&
        role !== undefined &&
        role.revision === choice.packageRoleRevision &&
        catalogSearchRefKey(role.resourceRef) === catalogSearchRefKey(option.optionRef);
};

const matchesPurchase = (
  { evidence, selection }: CatalogQuantityHandoffReady,
  purchase: readonly CatalogSelectionBasis[],
) => {
  const projected = selectSmallestCompleteCatalogSelectionBasis({
    basis: evidence.basis,
    purpose: 'PURCHASE_ACCEPTANCE',
    selection,
  });
  return (
    projected.status === 'COMPLETE' &&
    projected.basis.length === purchase.length &&
    purchase.every((fact) => projected.basis.some((other) => sameCatalogSelectionBasis(fact, other)))
  );
};

const matches = (
  handoff: CatalogQuantityHandoffReady,
  choice: Choice,
  purchase: readonly CatalogSelectionBasis[],
  amount: string,
) => {
  const { evidence, quantity, quantityBasis } = handoff;
  return (
    sameSelection(handoff.selection, choice.selection) &&
    evidence.purpose === 'PRICING' &&
    handoff.completeness.observedAt === evidence.assessedAt &&
    handoff.completeness.nextApplicabilityBoundary === evidence.validUntil &&
    handoff.completeness.ownerRevision === handoff.ownerRevision &&
    evidence.basis.some(({ role }) => role === 'CATEGORY') &&
    matchesPurchase(handoff, purchase) &&
    matchesRole(handoff, choice) &&
    !quantity.changed &&
    quantity.notice === null &&
    quantity.requested === amount &&
    quantity.resulting === amount &&
    sameBasis(quantityBasis, choice.quantityBasis) &&
    quantity.unitRuleRevision === quantityBasis.unitRuleRevision &&
    catalogSearchRefKey(handoff.unitRef) === catalogSearchRefKey(quantityBasis.unitRef) &&
    prepareCatalogQuantityHandoff({
      ...handoff,
      divisibilityRevision: quantityBasis.targetDivisibilityRevision,
      selection: choice.selection,
    }).status === 'READY'
  );
};

type Preparation =
  | Prepared
  | 'handoff-invalid'
  | 'handoff-stale'
  | 'handoff-unverifiable'
  | 'amount'
  | 'handoff-shape'
  | 'handoff-expiry'
  | 'handoff-mismatch'
  | 'handoff-window';

interface Prepared {
  readonly handoffs: readonly CatalogQuantityHandoffReady[];
  readonly window: { readonly earliestExpiry: string | null; readonly latestObservation: string };
}

export const prepareSearchPricing = Effect.fn('Catalog.prepareSearchPricing')(function* prepareSearchPricing(
  { amount, load }: SearchPricingInput,
  choices: readonly Choice[],
  purchaseBasis: readonly (readonly CatalogSelectionBasis[])[],
  window: { readonly earliestExpiry: string | null; readonly latestObservation: string },
) {
  if (!validAmount(amount)) {
    return 'amount' as const;
  }
  const requested = BigDecimal.fromStringUnsafe(amount);
  const owner = yield* load(choices.map(({ selection }) => selection));
  return yield* Effect.reduce(
    choices,
    (): Preparation => ({ handoffs: [], window }),
    Effect.fn('Catalog.prepareSearchTarget')(function* prepareOne(state: Preparation, choice: Choice, index: number) {
      if (Predicate.isString(state)) {
        return state;
      }
      const purchase = purchaseBasis[index];
      const canonical = state.handoffs[0]?.quantity.requested;
      const handoff = yield* owner.prepare({
        amount: canonical ?? amount,
        purpose: 'PRICING',
        selection: choice.selection,
      });
      if (handoff.status === 'INVALID') {
        return 'handoff-invalid' as const;
      }
      if (handoff.status === 'STALE') {
        return 'handoff-stale' as const;
      }
      if (handoff.status === 'UNVERIFIABLE') {
        return 'handoff-unverifiable' as const;
      }
      if (!ready(handoff) || purchase === undefined) {
        return 'handoff-shape' as const;
      }
      if (handoff.evidence.validUntil === undefined) {
        return 'handoff-expiry' as const;
      }
      if (
        (canonical === undefined &&
          (!validAmount(handoff.quantity.requested) ||
            !BigDecimal.equals(requested, BigDecimal.fromStringUnsafe(handoff.quantity.requested)))) ||
        !matches(handoff, choice, purchase, canonical ?? handoff.quantity.requested)
      ) {
        return 'handoff-mismatch' as const;
      }
      const observed = DateTime.makeUnsafe(handoff.evidence.assessedAt);
      const expiry = DateTime.makeUnsafe(handoff.evidence.validUntil);
      const previous = state.window.earliestExpiry;
      const earliest = previous === null ? expiry : DateTime.min(DateTime.makeUnsafe(previous), expiry);
      if (
        DateTime.isLessThan(observed, DateTime.makeUnsafe(state.window.latestObservation)) ||
        !DateTime.isLessThan(observed, earliest)
      ) {
        return 'handoff-window' as const;
      }
      return {
        handoffs: [...state.handoffs, handoff],
        window: { earliestExpiry: DateTime.formatIso(earliest), latestObservation: DateTime.formatIso(observed) },
      };
    }),
  );
});
