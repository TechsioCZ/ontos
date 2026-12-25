import { pricingLeaseEnd } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type { CatalogQuantityHandoff } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogQuantityHandoffBasisFacts } from '../../shared/domain/catalog-quantity-handoff.ts';
import {
  assembleCatalogQuantityHandoff,
  isPlainPackageSelection,
} from '../../shared/domain/catalog-quantity-handoff.ts';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import { assessCatalogSelection } from '../../shared/domain/catalog-selection-assessment.ts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { QuantityNormalization } from '../../shared/domain/purchase-quantity.ts';
import type { CatalogQuantityPreparation } from './catalog-quantity-preparation.ts';
import { catalogQuantityPreparationForScope } from './catalog-quantity-preparation.ts';
import { catalogSelectionCurrentBasisForScope } from './catalog-selection-current-basis.ts';
import { queriedCatalogRows } from './catalog-rows.ts';
import { loadCatalogSelectionRows, loadVariantQuantityRows } from './catalog-selection-rows-load.ts';
import type { PackagePricingSchedule } from './catalog-selection-package-unit-basis.ts';
import { catalogSelectionPackageUnitBasisForScope } from './catalog-selection-package-unit-basis.ts';
import type { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export interface CatalogQuantityHandoffRequest {
  readonly amount: string;
  /** Commerce purpose the Current facts are assessed for; it is not a commercial decision. */
  readonly purpose: string;
  readonly selection: CatalogSelection;
}

interface PackageUnitBasisFailure {
  readonly reason: string;
  readonly status: 'INVALID' | 'INDETERMINATE';
}

type PackageUnitBasisResult =
  | (CatalogQuantityHandoffBasisFacts & {
      readonly pricingSchedule?: PackagePricingSchedule;
      readonly status: 'CURRENT';
    })
  | PackageUnitBasisFailure;

/**
 * Owner-local reads are injected so the seam can be exercised without a database. A real caller
 * supplies the same scoped readers that other Catalog governed reads use.
 */
export interface CatalogQuantityHandoffReaders {
  readonly prepareQuantity: (input: {
    readonly amount: string;
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogQuantityPreparation, CatalogPersistenceUnavailable>;
  readonly readCurrent: (input: {
    readonly purpose: string;
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogSelectionCurrentFacts, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
  readonly readPackageUnitBasis: (
    selection: CatalogSelection,
    at: Date,
  ) => Effect.Effect<PackageUnitBasisResult, CatalogPersistenceUnavailable>;
}

/** A prepared candidate may only combine with the exact Current basis it was normalized against. */
const matchesPreparedSources = (
  basis: CatalogQuantityHandoffBasisFacts & { readonly status: 'CURRENT' },
  preparation: Extract<CatalogQuantityPreparation, { status: 'PREPARED' }>,
): boolean => {
  const { sources } = preparation;
  const selectedPackage = sources.packageDefinition;
  return (
    basis.productRevision === sources.product.revision &&
    basis.variantRevision === sources.variant.revision &&
    basis.unit.ruleRevision === sources.unitRuleRevision &&
    basis.unit.targetDivisibilityRevision === sources.targetDivisibilityRevision &&
    (selectedPackage === undefined
      ? basis.contentPath.length === 0
      : basis.contentPath[0]?.revision === selectedPackage.revision)
  );
};

const normalizeForHandoff = (preparation: CatalogQuantityPreparation): QuantityNormalization => {
  if (preparation.status === 'PREPARED') {
    return preparation.quantity;
  }
  if (preparation.status === 'INVALID') {
    return { reason: preparation.reason, status: 'INVALID' };
  }
  if (preparation.status === 'STALE') {
    return { reason: preparation.reason, status: 'REPREPARE_REQUIRED' };
  }
  return { reason: preparation.reason, status: 'UNVERIFIABLE' };
};

/** Exact Catalog quantity facts for Commerce #333; customer-specific quantity rules stay outside Catalog. */
export const catalogQuantityHandoffWith = (readers: CatalogQuantityHandoffReaders) => ({
  prepare: Effect.fn('CatalogQuantityHandoff.prepare')(function* prepare(
    input: CatalogQuantityHandoffRequest,
  ): Effect.fn.Return<CatalogQuantityHandoff, CatalogPersistenceUnavailable, SecureRandom.SecureRandom> {
    const current = yield* readers.readCurrent({ purpose: input.purpose, selection: input.selection });
    const evidence = assessCatalogSelection({
      assessedAt: current.assessedAt,
      current,
      purpose: input.purpose,
      selection: input.selection,
    });
    if (evidence.status !== 'VALID') {
      return evidence.status === 'INVALID'
        ? { reason: evidence.reason, status: 'INVALID' }
        : { reason: evidence.reason, status: 'UNVERIFIABLE' };
    }
    const at = DateTime.toDateUtc(DateTime.makeUnsafe(current.assessedAt));
    const basis = yield* readers.readPackageUnitBasis(input.selection, at);
    if (basis.status !== 'CURRENT') {
      return basis.status === 'INVALID'
        ? { reason: basis.reason, status: 'INVALID' }
        : { reason: basis.reason, status: 'UNVERIFIABLE' };
    }
    const { selection } = input;
    if (input.purpose === 'PRICING' && isPlainPackageSelection(selection)) {
      const { validUntil } = evidence;
      const { pricingSchedule } = basis;
      if (
        validUntil === undefined ||
        validUntil > pricingLeaseEnd(current.assessedAt) ||
        pricingSchedule === undefined ||
        (pricingSchedule.nextBoundary !== undefined && DateTime.formatIso(pricingSchedule.nextBoundary) < validUntil)
      ) {
        return { reason: 'Package schedule does not prove the Current Pricing lease', status: 'UNVERIFIABLE' };
      }
    }
    const preparation = yield* readers.prepareQuantity({ amount: input.amount, selection: input.selection });
    if (preparation.status === 'PREPARED' && !matchesPreparedSources(basis, preparation)) {
      return { reason: 'Prepared Quantity sources do not match the exact Current basis', status: 'STALE' };
    }
    return assembleCatalogQuantityHandoff({
      basis,
      current,
      quantity: normalizeForHandoff(preparation),
      selection: input.selection,
    });
  }),
});

/** The quantity rows one handoff step reads for a plain Variant selection. */
type ObserveQuantity = (selection: CatalogSelection) => ReturnType<typeof loadVariantQuantityRows>;

// A plain Variant has one target and one current Unit rule. Both steps observe them independently,
// so a revision change between the package check and normalization still makes the handoff stale.
const handoffReader = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  readCurrent: CatalogQuantityHandoffReaders['readCurrent'],
  steps: { readonly basis: ObserveQuantity; readonly normalization: ObserveQuantity },
) => {
  const rowsFor = (observe: ObserveQuantity, selection: CatalogSelection) =>
    selection.packageOption === undefined ? observe(selection) : Effect.succeed(queriedCatalogRows);
  return catalogQuantityHandoffWith({
    prepareQuantity: (input) =>
      rowsFor(steps.normalization, input.selection).pipe(
        Effect.flatMap((rows) =>
          catalogQuantityPreparationForScope(transaction, scope, rows).prepare({ ...input, phase: 'PREPARE' }),
        ),
      ),
    readCurrent,
    readPackageUnitBasis: (selection, at) =>
      rowsFor(steps.basis, selection).pipe(
        Effect.flatMap((rows) =>
          catalogSelectionPackageUnitBasisForScope(transaction, scope, rows).read(selection, at),
        ),
      ),
  });
};

/** Each replay, including the anchor and member of an equivalence check, gets a fresh load. */
export const catalogQuantityHandoffForScope = (transaction: ScopedTransaction, scope: OperationalScope) => {
  const observe: ObserveQuantity = (selection) => loadVariantQuantityRows(transaction, scope.tenantId, [selection]);
  return handoffReader(
    transaction,
    scope,
    (input) =>
      input.purpose === 'PRICING'
        ? loadCatalogSelectionRows(transaction, scope, [input]).pipe(
            Effect.flatMap((rows) => catalogSelectionCurrentBasisForScope(transaction, scope, rows).read(input)),
          )
        : catalogSelectionCurrentBasisForScope(transaction, scope).read(input),
    { basis: observe, normalization: observe },
  );
};

/**
 * One Pricing pass over a verified search roster, independent of both purchase assessments. Each step of the handoffs
 * observes the quantities of the whole roster in one statement of its own, at the first selection that reaches it.
 */
export const loadSearchPricingHandoffs = Effect.fn('CatalogQuantityHandoff.loadSearchPricing')(
  function* loadSearchPricing(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    selections: readonly CatalogSelection[],
  ) {
    const rows = yield* loadCatalogSelectionRows(
      transaction,
      scope,
      selections.map((selection) => ({ purpose: 'PRICING', selection })),
    );
    const observeRoster = loadVariantQuantityRows(
      transaction,
      scope.tenantId,
      selections.filter(({ packageOption }) => packageOption === undefined),
    );
    const basis = yield* Effect.cached(observeRoster);
    const normalization = yield* Effect.cached(observeRoster);
    return handoffReader(transaction, scope, catalogSelectionCurrentBasisForScope(transaction, scope, rows).read, {
      basis: () => basis,
      normalization: () => normalization,
    });
  },
);
