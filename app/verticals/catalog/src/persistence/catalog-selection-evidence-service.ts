import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import { assessCatalogSelection } from '../../shared/domain/catalog-selection-assessment.ts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type {
  CatalogSelectionBasisRole,
  CatalogSelectionEvidence,
} from '@app/catalog-selection-contracts/catalog-selection-evidence';
import type {
  CatalogSelectionInjectedOwnerEvidence,
  CatalogSelectionOwnerAssessmentResult,
  CatalogSelectionUnverifiableOwnerEvidence,
} from '../../shared/domain/catalog-selection-owner-contract.ts';
import { catalogSelectionInjectedOwnerEvidenceResult } from '../../shared/domain/catalog-selection-owner-contract.ts';
import type { CatalogSelectionPurpose } from '../../shared/domain/catalog-selection-purpose.ts';
import { selectSmallestCompleteCatalogSelectionBasis } from '../../shared/domain/catalog-selection-purpose.ts';
import type { CatalogSelectionValidityAttestation } from '../../shared/domain/catalog-selection-validity.ts';
import {
  catalogSelectionValidityAttestationFor,
  catalogSelectionValidityCovers,
  sameCatalogSelectionValiditySourceToken,
} from '../../shared/domain/catalog-selection-validity.ts';
import type { CatalogVariantLockWait } from './catalog-rows.ts';
import { catalogSelectionCurrentBasisForScope } from './catalog-selection-current-basis.ts';
import { loadCatalogSelectionRows } from './catalog-selection-rows-load.ts';
import type { CatalogPersistenceUnavailable } from './errors.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export interface CatalogSelectionEvidenceRequest {
  /** Trusted instant the caller needs the assessment for; defaults to the owner read instant. */
  readonly at?: CatalogSelectionEvidence['assessedAt'];
  readonly purpose: CatalogSelectionPurpose;
  readonly selection: CatalogSelection;
  readonly validUntil?: CatalogSelectionEvidence['validUntil'];
}

export interface CatalogSelectionEvidenceAssemblyInput {
  readonly current: CatalogSelectionCurrentFacts;
  readonly injectedOwnerEvidence?: CatalogSelectionInjectedOwnerEvidence | undefined;
  readonly purpose: CatalogSelectionPurpose;
  readonly requestedAt?: CatalogSelectionEvidence['assessedAt'] | undefined;
  readonly selection: CatalogSelection;
  readonly validUntil?: CatalogSelectionEvidence['validUntil'];
}

/**
 * The single Catalog-owned assembly output. `evidence` is the owner decision; it never contains a
 * foreign price, approval, availability, or transport payload. `ownerEvidence` preserves injected
 * external-owner data for the exact request; it is never folded into the Catalog basis.
 */
export interface CatalogSelectionEvidenceAssembly {
  readonly evidence: CatalogSelectionEvidence;
  readonly missingRoles: readonly CatalogSelectionBasisRole[];
  readonly ownerEvidence?: CatalogSelectionInjectedOwnerEvidence | CatalogSelectionUnverifiableOwnerEvidence;
  readonly validity?: CatalogSelectionValidityAttestation;
}

export interface CatalogSelectionEvidenceServiceResult {
  readonly evidence: CatalogSelectionOwnerAssessmentResult;
  readonly missingRoles: readonly CatalogSelectionBasisRole[];
  readonly ownerEvidence?: CatalogSelectionInjectedOwnerEvidence | CatalogSelectionUnverifiableOwnerEvidence;
  /** The revalidation read disagreed with the first read, so the INDETERMINATE outcome is transient. */
  readonly sourceChanged?: true;
  readonly validity?: CatalogSelectionValidityAttestation;
}

const unavailableAssembly = (reason: string): CatalogSelectionEvidenceServiceResult => ({
  evidence: { kind: 'UNAVAILABLE', reason },
  missingRoles: [],
});

interface CatalogSelectionEvidenceAssemblyDraft {
  evidence: CatalogSelectionEvidence;
  missingRoles: readonly CatalogSelectionBasisRole[];
  ownerEvidence?: CatalogSelectionInjectedOwnerEvidence | CatalogSelectionUnverifiableOwnerEvidence;
  sourceChanged?: true;
  validity?: CatalogSelectionValidityAttestation;
}

export interface CatalogSelectionCurrentBasisReader {
  readonly read: (input: {
    readonly purpose: string;
    readonly selection: CatalogSelection;
  }) => Effect.Effect<CatalogSelectionCurrentFacts, CatalogPersistenceUnavailable, SecureRandom.SecureRandom>;
}

/**
 * Pure composition over one owner Current read: assess, then narrow to the smallest complete basis
 * for the purpose. A VALID decision whose deciding roles are incomplete is downgraded to
 * INDETERMINATE naming the missing roles; a materially proven INVALID is never masked. A validity
 * attestation is minted only from the resulting fresh VALID decision and only while it covers the
 * requested instant; a timestamp, cache, or event can never become the guarantee.
 */
export const assembleCatalogSelectionEvidence = (
  input: CatalogSelectionEvidenceAssemblyInput,
): CatalogSelectionEvidenceAssembly => {
  const { current, injectedOwnerEvidence, purpose, requestedAt, selection, validUntil } = input;
  const assessed = assessCatalogSelection({ assessedAt: current.assessedAt, current, purpose, selection });
  const minimalisation = selectSmallestCompleteCatalogSelectionBasis({ basis: assessed.basis, purpose, selection });

  let evidence: CatalogSelectionEvidence = assessed;
  if (minimalisation.status === 'COMPLETE') {
    evidence = { ...assessed, basis: minimalisation.basis };
  } else if (assessed.status === 'VALID') {
    evidence = {
      assessedAt: assessed.assessedAt,
      basis: assessed.basis,
      purpose,
      reason: `Smallest complete Catalog basis is missing deciding roles: ${minimalisation.missingRoles.join(', ')}`,
      selection,
      status: 'INDETERMINATE',
    };
  }

  const ownerEvidence =
    injectedOwnerEvidence === undefined
      ? undefined
      : catalogSelectionInjectedOwnerEvidenceResult(
          { owner: injectedOwnerEvidence.owner, purpose, selection },
          injectedOwnerEvidence,
        );

  const minted =
    evidence.status === 'VALID' ? catalogSelectionValidityAttestationFor({ evidence, purpose, validUntil }) : undefined;
  const at = requestedAt ?? current.assessedAt;
  const validity =
    minted !== undefined &&
    catalogSelectionValidityCovers(minted, { at, purpose, selection, sourceToken: evidence.basis })
      ? minted
      : undefined;

  const assembly: CatalogSelectionEvidenceAssemblyDraft = {
    evidence,
    missingRoles: minimalisation.status === 'INCOMPLETE' ? minimalisation.missingRoles : [],
  };
  if (ownerEvidence !== undefined) {
    assembly.ownerEvidence = ownerEvidence;
  }
  if (validity !== undefined) {
    assembly.validity = validity;
  }
  return assembly;
};

const samePreparedDecision = (
  first: CatalogSelectionEvidenceAssembly,
  revalidated: CatalogSelectionEvidenceAssembly,
): boolean => {
  const firstEvidence = first.evidence;
  const revalidatedEvidence = revalidated.evidence;
  if (
    firstEvidence.status !== revalidatedEvidence.status ||
    !sameCatalogSelectionValiditySourceToken(firstEvidence.basis, revalidatedEvidence.basis) ||
    firstEvidence.validUntil !== revalidatedEvidence.validUntil
  ) {
    return false;
  }
  if (firstEvidence.status === 'VALID') {
    return revalidatedEvidence.status === 'VALID';
  }
  return revalidatedEvidence.status !== 'VALID' && firstEvidence.reason === revalidatedEvidence.reason;
};

const preparationUnavailable = () => unavailableAssembly('Catalog Current basis is temporarily unavailable');

const assembleFor = (
  { at, purpose, selection, validUntil }: CatalogSelectionEvidenceRequest,
  current: CatalogSelectionCurrentFacts,
  injectedOwnerEvidence: CatalogSelectionInjectedOwnerEvidence | undefined,
): CatalogSelectionEvidenceAssembly =>
  assembleCatalogSelectionEvidence({
    current,
    injectedOwnerEvidence,
    purpose,
    requestedAt: at,
    selection,
    validUntil,
  });

/** The second assessment is released only when its decision and deciding token match the first read. */
const releasedAssembly = (
  { purpose, selection }: CatalogSelectionEvidenceRequest,
  first: CatalogSelectionEvidenceAssembly,
  revalidated: CatalogSelectionEvidenceAssembly,
): CatalogSelectionEvidenceServiceResult => {
  if (samePreparedDecision(first, revalidated)) {
    return revalidated;
  }
  const changed: CatalogSelectionEvidence = {
    assessedAt: revalidated.evidence.assessedAt,
    basis: revalidated.evidence.basis,
    purpose,
    reason: 'Catalog Current source changed during evidence preparation; re-assessment is required',
    selection,
    status: 'INDETERMINATE',
  };
  const changedAssembly: CatalogSelectionEvidenceAssemblyDraft = {
    evidence: changed,
    missingRoles: revalidated.missingRoles,
    sourceChanged: true,
  };
  if (revalidated.ownerEvidence !== undefined) {
    changedAssembly.ownerEvidence = revalidated.ownerEvidence;
  }
  return changedAssembly;
};

/** One read of the Current source behind the given requests, from which each of them is then assessed. */
type CatalogSelectionCurrentBasisSource = (
  requests: readonly CatalogSelectionEvidenceRequest[],
) => Effect.Effect<CatalogSelectionCurrentBasisReader, CatalogPersistenceUnavailable>;

/**
 * Prepare evidence from an owner source and then re-read the exact source before release: every request is assessed
 * from one read of the source, and then again from a second one.
 */
const catalogSelectionEvidenceFromSource = (
  source: CatalogSelectionCurrentBasisSource,
  injectedOwnerEvidence?: CatalogSelectionInjectedOwnerEvidence,
) => {
  const assessMany = Effect.fn('CatalogSelectionEvidence.assessMany')(function* assessMany(
    requests: readonly CatalogSelectionEvidenceRequest[],
  ): Effect.fn.Return<readonly CatalogSelectionEvidenceServiceResult[], never, SecureRandom.SecureRandom> {
    /** `none` stands for an unavailable read. */
    const assessFrom = (
      reader: Option.Option<CatalogSelectionCurrentBasisReader>,
      request: CatalogSelectionEvidenceRequest,
    ) =>
      Option.isNone(reader)
        ? Effect.succeedNone
        : reader.value.read({ purpose: request.purpose, selection: request.selection }).pipe(
            Effect.map((current) => Option.some(assembleFor(request, current, injectedOwnerEvidence))),
            Effect.catchTag('CatalogPersistenceUnavailable', () => Effect.succeedNone),
          );
    const sourceFor = (wanted: readonly CatalogSelectionEvidenceRequest[]) =>
      wanted.length === 0
        ? Effect.succeedNone
        : source(wanted).pipe(
            Effect.map(Option.some),
            Effect.catchTag('CatalogPersistenceUnavailable', () => Effect.succeedNone),
          );
    const firstSource = yield* sourceFor(requests);
    const firsts = yield* Effect.forEach(
      requests,
      (request) => assessFrom(firstSource, request).pipe(Effect.map((first) => ({ first, request }))),
      { concurrency: 1 },
    );
    const secondSource = yield* sourceFor(
      firsts.flatMap(({ first, request }) => (Option.isSome(first) ? [request] : [])),
    );
    return yield* Effect.forEach(
      firsts,
      ({ first, request }) =>
        Option.isNone(first)
          ? Effect.succeed(preparationUnavailable())
          : assessFrom(secondSource, request).pipe(
              Effect.map((revalidated) =>
                Option.isNone(revalidated)
                  ? preparationUnavailable()
                  : releasedAssembly(request, first.value, revalidated.value),
              ),
            ),
      { concurrency: 1 },
    );
  });
  return {
    assess: Effect.fn('CatalogSelectionEvidence.assess')(function* assess(
      input: CatalogSelectionEvidenceRequest,
    ): Effect.fn.Return<CatalogSelectionEvidenceServiceResult, never, SecureRandom.SecureRandom> {
      const [result] = yield* assessMany([input]);
      return result ?? preparationUnavailable();
    }),
    assessMany,
  };
};

/** The same preparation over a reader that reads its source again at every `read`. */
export const catalogSelectionEvidenceFromCurrentReader = (
  currentBasis: CatalogSelectionCurrentBasisReader,
  injectedOwnerEvidence?: CatalogSelectionInjectedOwnerEvidence,
) => catalogSelectionEvidenceFromSource(() => Effect.succeed(currentBasis), injectedOwnerEvidence);

/**
 * The one Catalog entry point for issuing selection evidence. It composes the owner Current read,
 * the pure assessment, and the purpose minimalisation; it reads no foreign owner and treats no
 * cache, event, or timestamp as validity. An unavailable owner read is a typed operational
 * outcome, never a reused earlier VALID. The rows behind all requested selections are loaded together, once for the
 * assessment and once more for its revalidation. `TOGETHER` also locks the Variants of all their Products in one
 * statement of each load, instead of one Product at a time as the rules reach them.
 */
export const catalogSelectionEvidenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  injectedOwnerEvidence?: CatalogSelectionInjectedOwnerEvidence,
  variantLocks?: CatalogVariantLockWait | 'TOGETHER',
) =>
  catalogSelectionEvidenceFromSource(
    (requests) =>
      loadCatalogSelectionRows(transaction, scope, requests, variantLocks).pipe(
        Effect.map((rows) => catalogSelectionCurrentBasisForScope(transaction, scope, rows)),
      ),
    injectedOwnerEvidence,
  );
