import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type {
  HistoricalSelectionReference,
  HistoricalSelectionResponse,
} from '@app/catalog-selection-contracts/catalog-historical-selection';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import {
  assessCatalogSelection,
  pinnedRevisionNotCurrentReason,
} from '../../shared/domain/catalog-selection-assessment.ts';
import { catalogSelectionCurrentBasisForScope } from './catalog-selection-current-basis.ts';
import type { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

const MODULE = 'commerce.catalog';
/** The purpose whose Current facts decide whether a Selection may enter a Cart; the Cart judges the rest. */
const PURPOSE = 'CART_VALIDATION';

const decodeSelection = Schema.decodeUnknownOption(CatalogSelectionSchema);

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: MODULE,
  resourceId,
  resourceType,
  tenantId,
});

const revisionOf = (
  resourceType: string,
  resourceId: string | undefined,
  revision: string | undefined,
  tenantId: string,
) => ({ resourceRef: catalogRef(resourceType, resourceId ?? '', tenantId), revision: Number(revision) });

type CatalogRef = ReturnType<typeof catalogRef>;
type CatalogRevision = ReturnType<typeof revisionOf>;
interface SelectionCandidate {
  packageOption?: { readonly contentRevision: CatalogRevision; readonly optionRef: CatalogRef };
  readonly productRef: CatalogRef;
  setComposition?: CatalogRevision;
  readonly variantRef: CatalogRef;
}

/**
 * The Selection the reference records, in the trusted Tenant. A reference that is not one exact Selection (a configured
 * one, whose recorded value carries no choice identity or revision; a package whose option and content are different
 * resources; a Set without its composition) is not guessed at: it is not representable and Catalog cannot answer for it.
 */
export const selectionOfHistoricalReference = (
  reference: HistoricalSelectionReference,
  tenantId: string,
): Option.Option<CatalogSelection> => {
  if (reference.configurationKind === 'CONFIGURED') {
    return Option.none();
  }
  const hasPackage =
    reference.packageOptionId !== undefined &&
    reference.packageContentSourceId !== undefined &&
    reference.packageContentRevision !== undefined;
  const hasAnyPackage =
    reference.packageOptionId !== undefined ||
    reference.packageContentSourceId !== undefined ||
    reference.packageContentRevision !== undefined;
  const hasSet = reference.setCompositionSourceId !== undefined && reference.setCompositionRevision !== undefined;
  const hasAnySet = reference.setCompositionSourceId !== undefined || reference.setCompositionRevision !== undefined;
  if (
    (hasAnyPackage && !hasPackage) ||
    (hasAnySet && !hasSet) ||
    (hasPackage && reference.packageOptionId !== reference.packageContentSourceId)
  ) {
    return Option.none();
  }
  const candidate: SelectionCandidate = {
    productRef: catalogRef('commerce.catalog.product', reference.productId, tenantId),
    variantRef: catalogRef('commerce.catalog.variant', reference.variantId, tenantId),
  };
  if (hasPackage) {
    candidate.packageOption = {
      contentRevision: revisionOf(
        'commerce.catalog.package-definition',
        reference.packageContentSourceId,
        reference.packageContentRevision,
        tenantId,
      ),
      optionRef: catalogRef('commerce.catalog.package-definition', reference.packageOptionId ?? '', tenantId),
    };
  }
  if (hasSet) {
    candidate.setComposition = revisionOf(
      'commerce.catalog.set-composition',
      reference.setCompositionSourceId,
      reference.setCompositionRevision,
      tenantId,
    );
  }
  return decodeSelection(candidate);
};

/**
 * What the Current facts and their assessment say of the recorded Selection. Only a Selection that is valid exactly as
 * recorded is current; every other verdict names the one class of its reason, and a verdict Catalog cannot prove is
 * never reported as a change.
 */
export const historicalSelectionAnswerOf = (
  selection: CatalogSelection,
  current: CatalogSelectionCurrentFacts,
): HistoricalSelectionResponse => {
  const evidence = assessCatalogSelection({
    assessedAt: current.assessedAt,
    current,
    purpose: PURPOSE,
    selection,
  });
  if (evidence.status === 'VALID') {
    return { selection, status: 'CURRENT' };
  }
  if (evidence.status === 'INDETERMINATE') {
    return { reason: 'CURRENT_NOT_PROVEN', status: 'UNVERIFIABLE' };
  }
  if (current.status !== 'OBSERVED') {
    return {
      reason:
        current.reason === pinnedRevisionNotCurrentReason('PACKAGE_CONTENT')
          ? 'PINNED_REVISION_CHANGED'
          : 'SELECTION_INVALID',
      status: 'NOT_CURRENT',
    };
  }
  if (current.productLifecycle === 'RETIRED' || current.variantLifecycle === 'RETIRED') {
    return { reason: 'RETIRED', status: 'NOT_CURRENT' };
  }
  // Product and Variant are active and the identity holds: what is left is a pinned revision that is no longer current.
  return {
    reason:
      current.productLifecycle === 'ACTIVE' && current.variantLifecycle === 'ACTIVE'
        ? 'PINNED_REVISION_CHANGED'
        : 'NOT_ACTIVE',
    status: 'NOT_CURRENT',
  };
};

export interface CatalogHistoricalSelectionReaders {
  readonly readCurrent: (input: {
    readonly purpose: string;
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogSelectionCurrentFacts, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
}

export const catalogHistoricalSelectionWith = (readers: CatalogHistoricalSelectionReaders, tenantId: string) => ({
  resolve: Effect.fn('CatalogHistoricalSelection.resolve')(function* resolve(reference: HistoricalSelectionReference) {
    const selection = selectionOfHistoricalReference(reference, tenantId);
    if (Option.isNone(selection)) {
      return {
        reason: 'SELECTION_NOT_REPRESENTABLE',
        status: 'UNVERIFIABLE',
      } as const satisfies HistoricalSelectionResponse;
    }
    const current = yield* readers.readCurrent({ purpose: PURPOSE, selection: selection.value });
    return historicalSelectionAnswerOf(selection.value, current);
  }),
});

/** Core supplies one tenant-scoped transaction; the answer is the same for every buyer of the Tenant. */
export const catalogHistoricalSelectionForScope = (transaction: ScopedTransaction, scope: OperationalScope) =>
  catalogHistoricalSelectionWith(
    { readCurrent: (input) => catalogSelectionCurrentBasisForScope(transaction, scope).read(input) },
    scope.tenantId,
  );
