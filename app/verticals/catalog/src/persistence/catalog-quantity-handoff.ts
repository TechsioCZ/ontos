import { pricingLeaseEnd } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { DateTime, Effect, Result } from 'effect';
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

/** What a step gives when Catalog cannot hand the selection off: the answer, instead of a next step. */
interface EndedHandoff {
  readonly answer: CatalogQuantityHandoff;
}

interface AssessedHandoff {
  readonly current: CatalogSelectionCurrentFacts;
  readonly input: CatalogQuantityHandoffRequest;
  readonly validUntil: Extract<ReturnType<typeof assessCatalogSelection>, { readonly status: 'VALID' }>['validUntil'];
}

interface MeasuredHandoff extends AssessedHandoff {
  readonly basis: Extract<PackageUnitBasisResult, { readonly status: 'CURRENT' }>;
}

/** One handoff of several: under way, ended, or left without an answer because Catalog could not read its rows. */
type HandoffProgress<Step> = Result.Result<EndedHandoff | Step, CatalogPersistenceUnavailable>;

const ended = (status: 'INVALID' | 'STALE' | 'UNVERIFIABLE', reason: string): EndedHandoff => ({
  answer: { reason, status },
});

/** Takes each handoff still under way one step further. What ends one of them does not end another. */
const takeStep = <Step extends object, Next, Services>(
  handoffs: readonly HandoffProgress<Step>[],
  step: (handoff: Step) => Effect.Effect<EndedHandoff | Next, CatalogPersistenceUnavailable, Services>,
): Effect.Effect<readonly HandoffProgress<Next>[], never, Services> =>
  Effect.forEach(
    handoffs,
    (handoff) =>
      Effect.fromResult(handoff).pipe(
        Effect.flatMap((reached): ReturnType<typeof step> =>
          'answer' in reached ? Effect.succeed(reached) : step(reached),
        ),
        Effect.result,
      ),
    { concurrency: 1 },
  );

/** Several handoffs at once: one settled answer per request, in the order asked. */
type PrepareTogether = (
  inputs: readonly CatalogQuantityHandoffRequest[],
) => Effect.Effect<
  readonly Result.Result<CatalogQuantityHandoff, CatalogPersistenceUnavailable>[],
  never,
  SecureRandom.SecureRandom
>;

/** A handoff prepared on its own is a set of one. */
const prepareAlone = (prepareTogether: PrepareTogether) =>
  Effect.fn('CatalogQuantityHandoff.prepare')(function* prepare(
    input: CatalogQuantityHandoffRequest,
  ): Effect.fn.Return<CatalogQuantityHandoff, CatalogPersistenceUnavailable, SecureRandom.SecureRandom> {
    const [prepared] = yield* prepareTogether([input]);
    return prepared === undefined
      ? yield* Effect.die('A handoff prepared on its own was not answered')
      : yield* Effect.fromResult(prepared);
  });

/** Exact Catalog quantity facts for Commerce #333; customer-specific quantity rules stay outside Catalog. */
export const catalogQuantityHandoffWith = (readers: CatalogQuantityHandoffReaders) => {
  const assess = Effect.fnUntraced(function* assessSelection(input: CatalogQuantityHandoffRequest) {
    const current = yield* readers.readCurrent({ purpose: input.purpose, selection: input.selection });
    const evidence = assessCatalogSelection({
      assessedAt: current.assessedAt,
      current,
      purpose: input.purpose,
      selection: input.selection,
    });
    return evidence.status === 'VALID'
      ? { current, input, validUntil: evidence.validUntil }
      : ended(evidence.status === 'INVALID' ? 'INVALID' : 'UNVERIFIABLE', evidence.reason);
  });
  const measure = Effect.fnUntraced(function* measureSelection(handoff: AssessedHandoff) {
    const {
      current,
      input: { purpose, selection },
      validUntil,
    } = handoff;
    const at = DateTime.toDateUtc(DateTime.makeUnsafe(current.assessedAt));
    const basis = yield* readers.readPackageUnitBasis(selection, at);
    if (basis.status !== 'CURRENT') {
      return ended(basis.status === 'INVALID' ? 'INVALID' : 'UNVERIFIABLE', basis.reason);
    }
    if (purpose === 'PRICING' && isPlainPackageSelection(selection)) {
      const { pricingSchedule } = basis;
      if (
        validUntil === undefined ||
        validUntil > pricingLeaseEnd(current.assessedAt) ||
        pricingSchedule === undefined ||
        (pricingSchedule.nextBoundary !== undefined && DateTime.formatIso(pricingSchedule.nextBoundary) < validUntil)
      ) {
        return ended('UNVERIFIABLE', 'Package schedule does not prove the Current Pricing lease');
      }
    }
    return { ...handoff, basis };
  });
  const normalize = Effect.fnUntraced(function* normalizeQuantity({
    basis,
    current,
    input: { amount, selection },
  }: MeasuredHandoff) {
    const preparation = yield* readers.prepareQuantity({ amount, selection });
    return preparation.status === 'PREPARED' && !matchesPreparedSources(basis, preparation)
      ? ended('STALE', 'Prepared Quantity sources do not match the exact Current basis')
      : {
          answer: assembleCatalogQuantityHandoff({
            basis,
            current,
            quantity: normalizeForHandoff(preparation),
            selection,
          }),
        };
  });
  /** One answer per request, in the order asked. No step begins before the step before it has ended for all of them. */
  const prepareTogether = Effect.fn('CatalogQuantityHandoff.prepareTogether')(function* prepareTogether(
    inputs: readonly CatalogQuantityHandoffRequest[],
  ) {
    const assessed = yield* takeStep(inputs.map(Result.succeed), assess);
    const measured = yield* takeStep(assessed, measure);
    const normalized = yield* takeStep(measured, normalize);
    return normalized.map(Result.map(({ answer }) => answer));
  });
  return { prepare: prepareAlone(prepareTogether), prepareTogether };
};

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

/**
 * Requests prepared together share one load of selection rows and, for each of the two quantity steps, one observation
 * of their own. Every call loads and observes afresh, so a caller that needs a second look at a selection, as an
 * equivalence check does at its anchor and at each member, asks for it in another call.
 */
export const catalogQuantityHandoffForScope = (transaction: ScopedTransaction, scope: OperationalScope) => {
  const prepareTogether = Effect.fnUntraced(function* prepareForScope(
    inputs: readonly CatalogQuantityHandoffRequest[],
  ) {
    const loaded = yield* Effect.cached(
      loadCatalogSelectionRows(
        transaction,
        scope,
        inputs.filter(({ purpose }) => purpose === 'PRICING'),
        'TOGETHER',
      ),
    );
    const observe = loadVariantQuantityRows(
      transaction,
      scope.tenantId,
      inputs.flatMap(({ selection }) => (selection.packageOption === undefined ? [selection] : [])),
    );
    const basis = yield* Effect.cached(observe);
    const normalization = yield* Effect.cached(observe);
    return yield* handoffReader(
      transaction,
      scope,
      (input) =>
        input.purpose === 'PRICING'
          ? loaded.pipe(
              Effect.flatMap((rows) => catalogSelectionCurrentBasisForScope(transaction, scope, rows).read(input)),
            )
          : catalogSelectionCurrentBasisForScope(transaction, scope).read(input),
      { basis: () => basis, normalization: () => normalization },
    ).prepareTogether(inputs);
  });
  return { prepare: prepareAlone(prepareTogether), prepareTogether };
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
