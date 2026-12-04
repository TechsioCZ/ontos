import { Effect, Layer, Option, Result, Schema } from 'effect';

import { CoreDatabase } from '../../db/client.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { lockApplicationCompositionAuthority } from '../../modules/application-composition-authority.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { OutboxWorkerHandlerContext } from '../../outbox/definition.ts';
import { MorphologyDictionary, MorphologyReadinessSchema } from '../lexical/contracts.ts';
import type { MorphologyDictionaryPort } from '../lexical/contracts.ts';
import { sameMorphologyIdentity } from '../lexical/prepare.ts';
import {
  coreSearchActiveLexicalScope,
  coreSearchPrivateQueryUnavailable,
  coreSearchReadFenceOpen,
  coreSearchReadTransaction,
  coreSearchRetirementState,
  coreSearchStructuredUnitColumns,
  decodeCoreSearchPersistedDocument,
  installCoreSearchTenantScope,
  lockCoreSearchProjectionUnit,
  coreSearchTransactionRunner,
  readCoreSearchProjectionRebuild,
  recordCoreSearchRetirement,
} from '../persistence.ts';
import type { CoreSearchPersistenceDatabase } from '../persistence.ts';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  coreSearchStructuredSliceReadable,
  decodeProjectionUnit,
  findCoreSearchProjectionRegistration,
  resolveCoreSearchStructuredProfile,
  validateCoreSearchProjectionWriter,
} from '../projection.ts';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnavailableError,
  CoreSearchProjectionUnit,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import { CoreSearchStructuredPageRequestSchema, CoreSearchStructuredStore } from './contracts.ts';
import type {
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredProfile,
  CoreSearchStructuredRetireInput,
  CoreSearchStructuredRetireResult,
  CoreSearchStructuredStoreService,
} from './contracts.ts';
import { STRUCTURED_MAX_RETIRE_ROWS, StructuredMorphologyLexicons } from './model.ts';
import type { MorphologyLexicon } from './model.ts';
import {
  readStructuredPage,
  readStructuredScope,
  resolveStructuredLexicon,
  retireStructuredGenerations,
} from './persistence.ts';
import type { CoreSearchStructuredEnvironment, StructuredHitDocumentRow } from './persistence.ts';

/*
 * The Postgres structured store: the read of the active generation and the bounded retirement of
 * superseded and abandoned ones. Writes stay on `CoreSearchProjectionStore` (`rebuildGeneration`,
 * `applyChange`, `checkpoint`) with `document.structured`.
 *
 * A read runs in one REPEATABLE READ, READ ONLY transaction the store owns: the read gate, the
 * typo and dictionary lookups and the page statement (hits, total and counts) share one snapshot.
 * A closed gate is `CoreSearchProjectionUnavailable`, truthful and retryable. No query text
 * reaches an error or a log: only the kind of a failure is kept.
 */

/** A structured store reads each slice binding from the deployment registrations. */
export interface CoreSearchStructuredDeployment {
  /**
   * The dictionary port of the deployment. A read of a morphology profile is served only while
   * its readiness reports exactly the analyzer identity the profile pins; without the port such a
   * profile is unavailable.
   */
  readonly dictionary?: MorphologyDictionaryPort | undefined;
  /** The lexicon of an analyzer identity; without the lookup a morphology profile is unavailable. */
  readonly lexicon?: CoreSearchStructuredEnvironment['lexicon'];
  readonly registrations: readonly CoreSearchProjectionRegistration[];
}

const ERROR_ON_EXCESS = { onExcessProperty: 'error' } as const;
const INVALID_CODE = 'core_search_projection_invalid';

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: INVALID_CODE, reason });
const unavailable = (): CoreSearchProjectionUnavailableError =>
  new CoreSearchProjectionUnavailable({
    code: 'core_search_projection_unavailable',
    reason: 'Core Search projection is temporarily unavailable',
  });

const decodeRequest = Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema, ERROR_ON_EXCESS);

const decodeReadiness = Schema.decodeUnknownOption(MorphologyReadinessSchema);

/**
 * The dictionary half of the read gate: a profile with a morphology analyzer is read only while
 * the dictionary port reports itself ready under exactly the pinned analyzer identity. A missing
 * port, an unavailable or undecodable readiness and another identity all close the gate, for a
 * browse or code-only request too: the gate is about the generation, not about the request.
 */
const dictionaryReady = (
  profile: CoreSearchStructuredProfile,
  dictionary: MorphologyDictionaryPort | undefined,
): boolean => {
  if (profile.analyzer.kind === 'none') {
    return true;
  }
  const readiness = Option.getOrUndefined(decodeReadiness(dictionary?.readiness));
  return (
    readiness !== undefined &&
    readiness.kind === 'ready' &&
    sameMorphologyIdentity(readiness.identity, profile.analyzer.identity)
  );
};

/** A read admitted before any SQL: the trusted profile, the slice scope and the lexicon agree with it. */
interface AdmittedRead {
  readonly binding: CoreSearchStructuredBinding;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly request: CoreSearchStructuredPageRequest;
  readonly scope: OperationalScope;
}

const decodeHitDocument = (row: StructuredHitDocumentRow) =>
  decodeCoreSearchPersistedDocument({ ...row, legalEntityId: Option.getOrNull(row.legalEntityId) });

/**
 * The read gate and the page, inside one snapshot: the fence of the unit (verified coverage, no
 * invalidation beyond the covered one), then the lexical scope the active generation began under,
 * which must be the one the slice resolves to now (a unit rebound to another storefront serves
 * nothing of the generation built for the first), then the scope row of the active generation,
 * whose profile must be the one the unit resolves to now. Nothing of the index is read before
 * all three hold.
 */
const pageTransaction = Effect.fn('CoreSearchStructuredStore.pageTransaction')(function* pageTransaction(
  transaction: CoreTransaction,
  read: AdmittedRead,
) {
  const { binding, request, scope } = read;
  yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(coreSearchPrivateQueryUnavailable));
  yield* installOperationalScope(transaction, scope).pipe(
    Effect.catchTag('OperationContextUnavailable', (failure) =>
      Effect.fail(coreSearchPrivateQueryUnavailable(failure)),
    ),
  );
  const rebuild = yield* readCoreSearchProjectionRebuild(transaction, request.unit);
  if (Option.isNone(rebuild) || !coreSearchReadFenceOpen(rebuild.value)) {
    return yield* unavailable();
  }
  const active = rebuild.value;
  const began = yield* coreSearchActiveLexicalScope(active);
  if (Option.isNone(began) || began.value !== binding.slicePin) {
    return yield* unavailable();
  }
  const structuredScope = yield* readStructuredScope(
    transaction,
    coreSearchStructuredUnitColumns(request.unit),
    active.activeGenerationKey,
  );
  if (Option.isNone(structuredScope) || structuredScope.value.profileFingerprint !== binding.fingerprint) {
    return yield* unavailable();
  }
  return yield* readStructuredPage(transaction, {
    activeRevision: active.activeRevision.toString(),
    binding,
    decodeDocument: decodeHitDocument,
    invalidationRevision: active.invalidationRevision.toString(),
    lexicon: read.lexicon,
    request,
    scope,
    structuredScope: structuredScope.value,
  });
});

/**
 * The structured store over one database. A read takes the lexicon of a morphology profile from
 * the deployment the store was built with; a profile whose lexicon is not there is unavailable,
 * never read without morphology.
 */
export const makePostgresCoreSearchStructuredStore = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchStructuredDeployment,
): CoreSearchStructuredStoreService => {
  const { registrations } = deployment;
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);

  const queryPage: CoreSearchStructuredStoreService['queryPage'] = Effect.fn(
    'CoreSearchStructuredStore.queryPagePostgres',
  )(function* queryStructuredPage(input, scope) {
    // A schema issue retains the submitted value; keep the error identity, not customer query text.
    const request = yield* decodeRequest(input).pipe(
      Effect.mapError(
        (failure) =>
          new CoreSearchProjectionInvalid({
            cause: { kind: failure._tag },
            code: INVALID_CODE,
            reason: 'Core Search structured page request is invalid',
          }),
      ),
    );
    const { unit } = request;
    const binding = Result.getOrUndefined(
      resolveCoreSearchStructuredProfile(
        findCoreSearchProjectionRegistration(registrations, unit.projection, unit),
        unit,
      ),
    );
    if (
      binding === undefined ||
      request.profileFingerprint !== binding.fingerprint ||
      !coreSearchStructuredSliceReadable(binding.lexicalScope, scope) ||
      !dictionaryReady(binding.profile, deployment.dictionary)
    ) {
      return yield* unavailable();
    }
    const lexicon = yield* Effect.fromResult(resolveStructuredLexicon(binding.profile, deployment.lexicon));
    const read: AdmittedRead = { binding, lexicon: Option.getOrUndefined(lexicon), request, scope };
    return yield* runOwnedTransaction((transaction) => pageTransaction(transaction, read)).pipe(
      Effect.catchTag('CoreSearchProjectionUnavailable', (failure) =>
        Effect.fail(coreSearchPrivateQueryUnavailable(failure)),
      ),
    );
  });

  const retireTransaction = Effect.fn('CoreSearchStructuredStore.retireTransaction')(function* retireTransaction(
    transaction: CoreTransaction,
    unit: CoreSearchProjectionUnit,
    maxRows: number,
  ) {
    yield* installCoreSearchTenantScope(transaction, unit.tenantId);
    yield* lockCoreSearchProjectionUnit(transaction, unit.tenantId, unit.moduleId, unit.resourceType, unit.projection);
    // Read under the unit lock: no generation can begin or activate while its rows are chosen.
    const rebuild = yield* readCoreSearchProjectionRebuild(transaction, unit);
    const retirement = yield* coreSearchRetirementState(rebuild);
    const batch = yield* retireStructuredGenerations(
      transaction,
      coreSearchStructuredUnitColumns(unit),
      retirement,
      maxRows,
    );
    // Under the same lock: a begin of a partly deleted generation key is refused until it is gone.
    yield* recordCoreSearchRetirement(transaction, unit, rebuild, batch.retiring);
    const result: CoreSearchStructuredRetireResult = { deletedRows: batch.deletedRows, done: batch.done };
    return result;
  });

  const retireGenerations: CoreSearchStructuredStoreService['retireGenerations'] = Effect.fn(
    'CoreSearchStructuredStore.retireGenerationsPostgres',
  )(function* retireStructuredStoreGenerations(
    input: CoreSearchStructuredRetireInput,
    context: OutboxWorkerHandlerContext,
  ) {
    // Read once: the bound that is validated is the bound the transaction deletes within.
    const { maxRows } = input;
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > STRUCTURED_MAX_RETIRE_ROWS) {
      return yield* invalid('Core Search generation retirement needs a row bound between 1 and 10000');
    }
    const unit = yield* decodeProjectionUnit(input.unit);
    // Same registered worker authority as every generation write.
    yield* validateCoreSearchProjectionWriter(registrations, unit.projection, unit, context);
    return yield* runOwnedTransaction(
      Effect.fn('CoreSearchStructuredStore.fencedRetirement')(function* fencedRetirement(transaction: CoreTransaction) {
        yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
          Effect.mapError(coreSearchPrivateQueryUnavailable),
        );
        return yield* retireTransaction(transaction, unit, maxRows);
      }),
    );
  });

  return Object.freeze({ queryPage, retireGenerations });
};

/**
 * Binds the deployment registrations to the Core database. `StructuredMorphologyLexicons` and
 * `MorphologyDictionary` are taken when provided (morphology profiles need both), when the layer
 * is built, never from the fiber of a request.
 */
export const makeCoreSearchStructuredStoreLive = (
  registrations: readonly CoreSearchProjectionRegistration[],
): Layer.Layer<CoreSearchStructuredStore, never, CoreDatabase> =>
  Layer.effect(
    CoreSearchStructuredStore,
    Effect.gen(function* makeRegisteredCoreSearchStructuredStore() {
      const database = yield* CoreDatabase;
      const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
      const dictionary = Option.getOrUndefined(yield* Effect.serviceOption(MorphologyDictionary));
      return makePostgresCoreSearchStructuredStore(database, {
        dictionary,
        lexicon: lexicons === undefined ? undefined : (identity) => lexicons.resolve(identity),
        registrations,
      });
    }),
  );
