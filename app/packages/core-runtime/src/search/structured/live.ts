import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, Effect, Layer, Option, Result, Schema } from 'effect';
import { SqlClient } from 'effect/sql';

import { CoreDatabase } from '../../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../../db/database-identities.ts';
import { searchProjectionRebuilds, searchStructuredScopes } from '../../db/schema.ts';
import type { ScopedTransactionExecutor } from '../../db/scoped-transaction.ts';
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
  readCoreSearchPublicFence,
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
  unitPredicate,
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
  CoreSearchGenerationState,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnavailableError,
  CoreSearchProjectionUnit,
  CoreSearchStructuredBinding,
} from '../projection.ts';
import { coreSearchStaffEffectiveAuthorization } from '../foundation/contracts.ts';
import type { CoreSearchStaffAuthorization, CoreSearchStaffPage } from '../foundation/contracts.ts';
import type { CoreSearchStaffCorpusService } from '../foundation/staff-corpus-service.ts';
import {
  coreSearchStableJson,
  coreSearchStructuredGroupPageRequest,
  CoreSearchStructuredGroupPageRequestsSchema,
  CoreSearchStructuredPageRequestSchema,
  CoreSearchStructuredStore,
  matchesStructuredReadFence,
} from './contracts.ts';
import type {
  CoreSearchStructuredGroupPageRequestInput,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredScopeIdSchema,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfile,
  CoreSearchStructuredReadConstraint,
  CoreSearchStructuredRetireInput,
  CoreSearchStructuredRetireResult,
  CoreSearchStructuredStoreService,
} from './contracts.ts';
import {
  STRUCTURED_GROUP_ONLY_REASON,
  STRUCTURED_MAX_RETIRE_ROWS,
  STRUCTURED_WITHHELD_UNREQUIRED_REASON,
  StructuredMorphologyLexicons,
} from './model.ts';
import type { MorphologyLexicon } from './model.ts';
import {
  executeStructured,
  readStructuredScope,
  resolveStructuredLexicon,
  structuredUnavailable,
} from './persistence.ts';
import type { CoreSearchStructuredEnvironment } from './persistence.ts';
import {
  readGroupPages,
  readStructuredPage,
  readStructuredReferencePage,
  verifyStructuredPublicResources,
} from './persistence-read.ts';
import { decodeFacetRequest, snapshotStructuredReadConstraint } from './read-constraint.ts';
import { readAuthorizedFacetManifest } from './authorized-manifest.ts';
import { FacetManifestSchema, facetManifestEntries } from './facet-manifest.ts';
import type { StructuredGroupRead, StructuredHitDocumentRow, StructuredPageRead } from './persistence-read.ts';
import { retireStaffEpochs, retireStructuredGenerations, staffRetirableScopes } from './persistence-write.ts';

/*
 * The Postgres structured store: the read of the active generation and the bounded retirement of
 * superseded and abandoned ones, and the read of the staff corpus. Writes stay on
 * `CoreSearchProjectionStore` (`rebuildGeneration`, `applyChange`, `checkpoint`) with
 * `document.structured`, and on the staff writer.
 *
 * A read runs in one REPEATABLE READ, READ ONLY transaction the store owns: the read gate, the
 * typo and dictionary lookups, the page statement (hits, total and counts) and the details of the
 * page rows share one snapshot. A closed gate is `CoreSearchProjectionUnavailable`, truthful and
 * retryable. No query text reaches an error or a log: only the kind of a failure is kept.
 */

export interface CoreSearchPublicGenerationPin {
  readonly basis:
    | Pick<CoreSearchStructuredPageBasis, 'scopeId' | 'activeRevision' | 'invalidationRevision'>
    | Pick<CoreSearchGenerationState, 'activeGenerationKey' | 'activeRevision' | 'invalidationRevision'>;
  /** A complete inventory requires the sealed stage itself, not just its still-serving generation. */
  readonly sealedStage?: boolean;
  readonly unit: CoreSearchProjectionUnit;
}

/** Recheck a public page in the owner's scoped statement. Its scope id pins the generation
 * even when a successor has been staged; the page fingerprint identifies the request, not the generation. */
export const coreSearchGenerationCurrentSql = ({
  basis,
  registrations,
  sealedStage,
  tx,
  unit,
}: CoreSearchPublicGenerationPin & {
  readonly registrations: readonly CoreSearchProjectionRegistration[];
  readonly tx: Pick<ScopedTransactionExecutor, 'scope'>;
}): SQL<boolean> => {
  if (
    unit.tenantId !== tx.scope.tenantId ||
    findCoreSearchProjectionRegistration(registrations, unit.projection, unit) === undefined
  ) {
    return sql<boolean>`false`;
  }
  const rebuild = searchProjectionRebuilds;
  const scope = searchStructuredScopes;
  const generation =
    'scopeId' in basis
      ? sql`${scope.scopeId} = ${basis.scopeId}::bigint`
      : sql`${rebuild.activeGenerationKey} = ${basis.activeGenerationKey}`;
  const stage =
    sealedStage === true ? sql`and ${rebuild.stagingJson}->>'generationKey' = ${rebuild.activeGenerationKey}` : sql``;
  return sql<boolean>`exists (
    select 1 from ${rebuild}
    join ${scope} on ${scope.tenantId} = ${rebuild.tenantId}
      and ${scope.sourceModuleKey} = ${rebuild.sourceModuleKey}
      and ${scope.sourceResourceType} = ${rebuild.sourceResourceType}
      and ${scope.writerModuleKey} = ${rebuild.writerModuleKey}
      and ${scope.projectionKey} = ${rebuild.projectionKey}
      and ${scope.sliceKey} = ${rebuild.sliceKey}
      and ${scope.generationKey} = ${rebuild.activeGenerationKey}
    where ${unitPredicate(unit)}
      and ${scope.corpusKind} = 'public'
      and ${generation} ${stage}
      and ${rebuild.activeRevision} = ${basis.activeRevision}::bigint
      and ${rebuild.invalidationRevision} = ${basis.invalidationRevision}::bigint
      and ${rebuild.coverageVerified}
      and ${rebuild.invalidationRevision} <= ${rebuild.coveredInvalidationRevision}
  )`;
};

/** A structured store reads each slice binding from the deployment registrations. */
export interface CoreSearchStructuredDeployment {
  /**
   * The dictionary port of the deployment. A read of a morphology profile is served only while
   * its readiness reports exactly the analyzer identity the profile pins; without the port such a
   * profile is unavailable.
   */
  readonly dictionary?: MorphologyDictionaryPort | undefined;
  /** The database identities the composition enrolls; every read installs its scope under them. */
  readonly enrollment: DatabaseIdentityEnrollment;
  /** The lexicon of an analyzer identity; without the lookup a morphology profile is unavailable. */
  readonly lexicon?: CoreSearchStructuredEnvironment['lexicon'];
  readonly registrations: readonly CoreSearchProjectionRegistration[];
}

const ERROR_ON_EXCESS = { onExcessProperty: 'error' } as const;
const INVALID_CODE = 'core_search_projection_invalid';

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: INVALID_CODE, reason });
// Rebuild the failure at the public page boundary; never forward a driver or decoder payload.
const pageDecodeFailure = Schema.is(Schema.Struct({ cause: Schema.Struct({ kind: Schema.Literal('SchemaError') }) }));
const pageDatabaseFailure = Schema.is(
  Schema.Struct({ cause: Schema.Struct({ kind: Schema.Literals(['SqlError', 'EffectDrizzleQueryError']) }) }),
);
const privatePageFailure = (failure: CoreSearchProjectionUnavailableError) => {
  if (pageDecodeFailure(failure)) {
    return structuredUnavailable('PageDecode');
  }
  return pageDatabaseFailure(failure)
    ? structuredUnavailable('PageDatabase')
    : coreSearchPrivateQueryUnavailable(failure);
};

const unavailable = (): CoreSearchProjectionUnavailableError =>
  new CoreSearchProjectionUnavailable({
    code: 'core_search_projection_unavailable',
    reason: 'Core Search projection is temporarily unavailable',
  });

const decodeRequestSchema = Schema.decodeUnknownEffect(CoreSearchStructuredPageRequestSchema, ERROR_ON_EXCESS);

/** A schema issue retains the submitted value; keep the error identity, not customer query text. */
const decodeRequest = (input: CoreSearchStructuredPageRequestInput) =>
  decodeRequestSchema(input).pipe(
    Effect.mapError(
      (failure) =>
        new CoreSearchProjectionInvalid({
          cause: { kind: failure._tag },
          code: INVALID_CODE,
          reason: 'Core Search structured page request is invalid',
        }),
    ),
  );

const decodeGroupsSchema = Schema.decodeUnknownEffect(CoreSearchStructuredGroupPageRequestsSchema, ERROR_ON_EXCESS);

/** The group requests of a read, decoded like its page request; none when the read names none. */
const decodeGroups = (input: readonly CoreSearchStructuredGroupPageRequestInput[] | undefined) =>
  decodeGroupsSchema(input ?? []).pipe(
    Effect.mapError(
      (failure) =>
        new CoreSearchProjectionInvalid({
          cause: { kind: failure._tag },
          code: INVALID_CODE,
          reason: 'Core Search structured group page request is invalid',
        }),
    ),
  );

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
  /** The database identities the composition enrolls; the read's scope is installed under them. */
  readonly enrollment: DatabaseIdentityEnrollment;
  readonly lexicon: MorphologyLexicon | undefined;
  readonly request: CoreSearchStructuredPageRequest;
  readonly scope: OperationalScope;
}

const decodeHitDocument = (row: StructuredHitDocumentRow) =>
  decodeCoreSearchPersistedDocument({ ...row, legalEntityId: Option.getOrNull(row.legalEntityId) });

/**
 * The read gate for either public read, inside its snapshot: the fence of the unit (verified coverage, no
 * invalidation beyond the covered one), then the lexical scope the active generation began under,
 * which must be the one the slice resolves to now (a unit rebound to another storefront serves
 * nothing of the generation built for the first), then the scope row of the active generation,
 * whose profile must be the one the unit resolves to now. With owner evidence, check the fence
 * and the complete public resource index before reading even the active facet vocabulary.
 */
const openPublicScope = Effect.fnUntraced(function* openPublicScope(
  transaction: CoreTransaction,
  unit: CoreSearchProjectionUnit,
  binding: CoreSearchStructuredBinding,
  scope: OperationalScope,
  enrollment: DatabaseIdentityEnrollment,
  includeFacets: boolean,
  constraint: CoreSearchStructuredReadConstraint | undefined,
) {
  yield* transaction.setTransaction(coreSearchReadTransaction).pipe(Effect.mapError(coreSearchPrivateQueryUnavailable));
  yield* installOperationalScope(transaction, scope, enrollment).pipe(
    Effect.catchTag('OperationContextUnavailable', (failure) =>
      failure.pipe(coreSearchPrivateQueryUnavailable, Effect.fail),
    ),
  );
  const dictionarySource = constraint === undefined ? 'manifest' : 'binding';
  const active = yield* readCoreSearchPublicFence(transaction, unit, includeFacets ? dictionarySource : 'none');
  if (active === undefined || !coreSearchReadFenceOpen(active)) {
    return yield* unavailable();
  }
  const began = yield* coreSearchActiveLexicalScope(active);
  if (Option.isNone(began) || began.value !== binding.slicePin) {
    return yield* unavailable();
  }
  const structuredScope = yield* readStructuredScope(
    transaction,
    coreSearchStructuredUnitColumns(unit),
    active.activeGenerationKey,
  );
  if (Option.isNone(structuredScope) || structuredScope.value.profileFingerprint !== binding.fingerprint) {
    return yield* unavailable();
  }
  if (constraint !== undefined && !matchesStructuredReadFence(constraint, active)) {
    return yield* unavailable();
  }
  const authorized =
    constraint === undefined
      ? structuredScope.value
      : yield* verifyStructuredPublicResources(transaction, structuredScope.value, constraint);
  const manifest =
    active.layout === null
      ? active.manifest
      : yield* readAuthorizedFacetManifest(transaction, authorized, active.layout);
  return {
    basis: {
      activeRevision: active.activeRevision.toString(),
      invalidationRevision: active.invalidationRevision.toString(),
      scopeId: structuredScope.value.scopeId,
    },
    manifest,
    structuredScope: authorized,
  };
});

const decodeManifest = Schema.decodeUnknownOption(FacetManifestSchema);

/**
 * The structured store over one database. A read takes the lexicon of a morphology profile from
 * the deployment the store was built with; a profile whose lexicon is not there is unavailable,
 * never read without morphology.
 */
export const makePostgresCoreSearchStructuredStore = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchStructuredDeployment,
): CoreSearchStructuredStoreService => {
  const { enrollment, registrations } = deployment;
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);

  const admit = Effect.fnUntraced(function* admit(
    request: Pick<CoreSearchStructuredPageRequest, 'unit' | 'profileFingerprint'>,
    scope: OperationalScope,
  ) {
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
    return { binding, lexicon: Option.getOrUndefined(lexicon) };
  });

  const queryPage: CoreSearchStructuredStoreService['queryPage'] = Effect.fn(
    'CoreSearchStructuredStore.queryPagePostgres',
  )(function* queryStructuredPage(input, scope, evidence, groupInput) {
    const [constraint, request, groups] = yield* Effect.all(
      [snapshotStructuredReadConstraint(evidence), decodeRequest(input), decodeGroups(groupInput)],
      { concurrency: 1 },
    );
    const { binding, lexicon } = yield* admit(request, scope);
    if (binding.profile.requiresPageEntries === true) {
      return yield* invalid(STRUCTURED_GROUP_ONLY_REASON);
    }
    const groupReads = yield* Effect.forEach(
      groups,
      Effect.fnUntraced(function* admitGroup(group: (typeof groups)[number]) {
        const admitted = yield* admit(group, scope);
        if (group.withheld !== undefined && admitted.binding.profile.requiresPageEntries !== true) {
          return yield* invalid(STRUCTURED_WITHHELD_UNREQUIRED_REASON);
        }
        const read: StructuredGroupRead = {
          ...admitted,
          request: coreSearchStructuredGroupPageRequest(group),
          unit: coreSearchStructuredUnitColumns(group.unit),
        };
        return group.withheld === undefined ? read : { ...read, withheld: group.withheld };
      }),
      { concurrency: 1 },
    );
    return yield* runOwnedTransaction(
      Effect.fnUntraced(function* pageTransaction(transaction: CoreTransaction) {
        const { basis, structuredScope } = yield* openPublicScope(
          transaction,
          request.unit,
          binding,
          scope,
          enrollment,
          false,
          constraint,
        );
        const { page } = yield* readStructuredPage(transaction, {
          binding,
          corpus: {
            activeRevision: basis.activeRevision,
            approvedResourceIds: constraint?.resourceIds,
            decodeDocument: decodeHitDocument,
            invalidationRevision: basis.invalidationRevision,
            kind: 'public',
          },
          lexicon,
          request,
          scope,
          structuredScope,
        });
        if (groupReads.length === 0) {
          return page;
        }
        const groupPages = yield* readGroupPages((statement) => executeStructured(transaction, statement), {
          decodeDocument: decodeHitDocument,
          page: structuredScope,
          reads: groupReads,
          scope,
        });
        return { ...page, groups: groupPages };
      }),
    ).pipe(
      Effect.catchTag('CoreSearchProjectionUnavailable', (failure) => failure.pipe(privatePageFailure, Effect.fail)),
    );
  });

  const readFacetDictionary: CoreSearchStructuredStoreService['readFacetDictionary'] = Effect.fn(
    'CoreSearchStructuredStore.readFacetDictionaryPostgres',
  )(function* readFacetDictionary(input, scope, evidence) {
    const [constraint, request] = yield* Effect.all(
      [snapshotStructuredReadConstraint(evidence), decodeFacetRequest(input)],
      { concurrency: 1 },
    );
    const { binding } = yield* admit(request, scope);
    return yield* runOwnedTransaction(
      Effect.fnUntraced(function* dictionaryTransaction(transaction: CoreTransaction) {
        const { basis, manifest } = yield* openPublicScope(
          transaction,
          request.unit,
          binding,
          scope,
          enrollment,
          true,
          constraint,
        );
        const entries = facetManifestEntries(Option.getOrUndefined(decodeManifest(manifest)), request.binding);
        return { basis, entries };
      }),
    ).pipe(Effect.mapError(coreSearchPrivateQueryUnavailable));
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

  return Object.freeze({ queryPage, readFacetDictionary, retireGenerations });
};

/**
 * Core's search stores read only in a top-level transaction they own and refuse to run as a savepoint. A
 * caller reading them from inside another transaction on the Core database wraps each read with the function
 * this returns: the read leaves that transaction for the pool and reads its own snapshot.
 */
export const coreSearchReadOutsideTransaction = Effect.gen(function* coreSearchReadOutsideTransaction() {
  const { transactionService } = (yield* CoreDatabase).executor.$client;
  return <Value, Failure>(read: Effect.Effect<Value, Failure>): Effect.Effect<Value, Failure> =>
    Effect.updateContext(read, (context: Context.Context<never>) => Context.omit(transactionService)(context));
});

/**
 * Binds the deployment registrations to the Core database. `StructuredMorphologyLexicons` and
 * `MorphologyDictionary` are taken when provided (morphology profiles need both), when the layer
 * is built, never from the fiber of a request.
 */
export const makeCoreSearchStructuredStoreLive = (
  registrations: readonly CoreSearchProjectionRegistration[],
): Layer.Layer<CoreSearchStructuredStore, never, CoreDatabase | DatabaseIdentityEnrollmentContext> =>
  Layer.effect(
    CoreSearchStructuredStore,
    Effect.gen(function* makeRegisteredCoreSearchStructuredStore() {
      const database = yield* CoreDatabase;
      const enrollment = yield* DatabaseIdentityEnrollmentContext;
      const lexicons = Option.getOrUndefined(yield* Effect.serviceOption(StructuredMorphologyLexicons));
      const dictionary = Option.getOrUndefined(yield* Effect.serviceOption(MorphologyDictionary));
      return makePostgresCoreSearchStructuredStore(database, {
        dictionary,
        enrollment,
        lexicon: lexicons === undefined ? undefined : (identity) => lexicons.resolve(identity),
        registrations,
      });
    }),
  );

/* The staff corpus ------------------------------------------------------------------------------ */

/** The one staff corpus a store over one database serves. */
export interface CoreSearchStaffCorpusDeployment {
  /** The neutral OntOS Search profile of the corpus and its lexical scope (`ontos-search`, the corpus tenant). */
  readonly binding: CoreSearchStructuredBinding;
  /** Identity of the corpus scope; every page request names exactly this unit. */
  readonly corpus: CoreSearchProjectionUnit;
  /** The dictionary port of the deployment, as for a public slice. */
  readonly dictionary?: MorphologyDictionaryPort | undefined;
  /** The corpus generation the read serves: its scope row is (corpus unit, generation key). */
  readonly generationKey: string;
  /** The lexicon of an analyzer identity; without the lookup a morphology profile is unavailable. */
  readonly lexicon?: CoreSearchStructuredEnvironment['lexicon'];
}

const STAFF_CONSUMER = 'ontos-search';

/** The identity of a projection unit as one key. */
const unitIdentity = (unit: CoreSearchProjectionUnit): string =>
  coreSearchStableJson([unit.tenantId, coreSearchStructuredUnitColumns(unit)]);

/** A staff read admitted before any SQL, under the effective authorization (`coreSearchStaffEffectiveAuthorization`). */
interface AdmittedStaffRead extends AdmittedRead {
  readonly authorization: CoreSearchStaffAuthorization;
}

type StaffPageReader<Page> = (
  transaction: CoreTransaction,
  read: StructuredPageRead,
) => Effect.Effect<Page, Effect.Error<ReturnType<typeof readStructuredPage>>>;

/**
 * The staff read inside one snapshot: the scope row of the served corpus generation, whose profile
 * must be the one the corpus is bound to, then the page under the caller's authorization.
 */
const staffPageTransaction = Effect.fn('CoreSearchStaffCorpus.pageTransaction')(function* staffPageTransaction<Page>(
  transaction: CoreTransaction,
  deployment: CoreSearchStaffCorpusDeployment,
  read: AdmittedStaffRead,
  reader: StaffPageReader<Page>,
) {
  const { binding, request, scope } = read;
  yield* installOperationalScope(transaction, scope, read.enrollment).pipe(
    Effect.catchTag('OperationContextUnavailable', (failure) =>
      failure.pipe(coreSearchPrivateQueryUnavailable, Effect.fail),
    ),
  );
  const structuredScope = yield* readStructuredScope(
    transaction,
    coreSearchStructuredUnitColumns(deployment.corpus),
    deployment.generationKey,
  );
  if (Option.isNone(structuredScope) || structuredScope.value.profileFingerprint !== binding.fingerprint) {
    return yield* unavailable();
  }
  const pageRead: StructuredPageRead = {
    binding,
    corpus: { authorization: read.authorization, kind: 'staff' },
    lexicon: read.lexicon,
    request,
    scope,
    structuredScope: structuredScope.value,
  };
  return yield* reader(transaction, pageRead);
});

/**
 * The staff corpus read over one database (`CoreSearchStaffCorpusService.queryPage`). The binding
 * must be an `ontos-search` lexical scope of the corpus tenant: public and staff corpora never
 * share a scope. A request must name exactly the corpus unit. The caller's authorization is
 * intersected with the scope's legal entity once, at admission
 * (`coreSearchStaffEffectiveAuthorization`); that effective authorization alone decides the visible
 * population before matching, typo statistics, ordering, counting and limiting, and the cursor
 * binds it and the serving epoch of every effectively authorized unit.
 */
export const makePostgresCoreSearchStaffCorpus = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchStaffCorpusDeployment & {
    /** The database identities the composition enrolls; every read installs its scope under them. */
    readonly enrollment: DatabaseIdentityEnrollment;
  },
): CoreSearchStaffCorpusService => {
  const { binding, corpus, enrollment } = deployment;
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);
  const lexicalTenant: string = binding.lexicalScope.tenantId;

  const query = <Page>(reader: StaffPageReader<Page>) =>
    Effect.fn('CoreSearchStaffCorpus.queryPostgres')(function* queryStaffPage(
      input: CoreSearchStructuredPageRequestInput,
      authorization: CoreSearchStaffAuthorization,
      scope: OperationalScope,
    ) {
      if (binding.lexicalScope.consumer !== STAFF_CONSUMER || lexicalTenant !== corpus.tenantId) {
        return yield* invalid('Core Search staff corpus needs an ontos-search lexical scope of its own tenant');
      }
      const request = yield* decodeRequest(input);
      if (unitIdentity(request.unit) !== unitIdentity(corpus)) {
        return yield* invalid('Core Search staff page request names another corpus');
      }
      if (
        request.profileFingerprint !== binding.fingerprint ||
        !coreSearchStructuredSliceReadable(binding.lexicalScope, scope) ||
        !dictionaryReady(binding.profile, deployment.dictionary)
      ) {
        return yield* unavailable();
      }
      const lexicon = yield* Effect.fromResult(resolveStructuredLexicon(binding.profile, deployment.lexicon));
      const read: AdmittedStaffRead = {
        authorization: coreSearchStaffEffectiveAuthorization(authorization, scope),
        binding,
        enrollment,
        lexicon: Option.getOrUndefined(lexicon),
        request,
        scope,
      };
      // The snapshot's REPEATABLE READ, READ ONLY mode is part of its BEGIN: no SET TRANSACTION round trip.
      return yield* runOwnedTransaction((transaction) =>
        staffPageTransaction(transaction, deployment, read, reader),
      ).pipe(
        Effect.updateService(SqlClient.BeginTransaction, () => 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'),
        Effect.catchTag('CoreSearchProjectionUnavailable', (failure) =>
          failure.pipe(coreSearchPrivateQueryUnavailable, Effect.fail),
        ),
      );
    });

  const queryPage = query<CoreSearchStaffPage>((transaction, read) =>
    readStructuredPage(transaction, read).pipe(
      Effect.map(({ page, unavailableUnits }) => ({ ...page, unavailableUnits })),
    ),
  );
  const queryReferencePage = query(readStructuredReferencePage);
  return Object.freeze({ queryPage, queryReferencePage });
};

/* Staff epoch retirement ----------------------------------------------------------------------- */

/** One bounded staff epoch retirement batch of one staff corpus scope of one tenant. */
export interface CoreSearchStaffEpochRetireInput {
  /** Ledger records the batch may delete, each with the entry and child rows of its epoch. */
  readonly maxRows: number;
  readonly scopeId: typeof CoreSearchStructuredScopeIdSchema.Type;
  readonly tenantId: string;
}

/** What one batch did: the ledger records deleted, and whether the scope has no dead epoch left. */
export interface CoreSearchStaffEpochRetireResult {
  readonly deletedLedgerRows: number;
  readonly done: boolean;
}

/**
 * Core maintenance of staff corpus epochs under the tenant's shared-runtime authority. `retire`
 * deletes, in its own bounded transaction, the ledger records (with their entries and child rows)
 * of epochs that are neither serving nor building; serving and building epochs are never touched,
 * so repeated batches until `done` drain a scope however a batch was interrupted. `pendingScopes`
 * rediscovers, from the ledger itself, every staff scope of the tenant that still holds a dead
 * epoch. The trigger (a durable wake after a flip or an abandoned begin) belongs to the shared
 * maintenance owner; neither call ever runs inside an owner's business transaction.
 */
export interface CoreSearchStaffEpochRetirementService {
  readonly pendingScopes: (
    tenantId: string,
  ) => Effect.Effect<readonly (typeof CoreSearchStructuredScopeIdSchema.Type)[], CoreSearchProjectionUnavailableError>;
  readonly retire: (
    input: CoreSearchStaffEpochRetireInput,
  ) => Effect.Effect<
    CoreSearchStaffEpochRetireResult,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError
  >;
}

export class CoreSearchStaffEpochRetirement extends Context.Service<
  CoreSearchStaffEpochRetirement,
  CoreSearchStaffEpochRetirementService
>()('@app/core-runtime/search/structured/live/CoreSearchStaffEpochRetirement') {}

/** The staff epoch retirement over one database (`CoreSearchStaffEpochRetirementService`). */
export const makePostgresCoreSearchStaffEpochRetirement = (
  database: CoreSearchPersistenceDatabase,
): CoreSearchStaffEpochRetirementService => {
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);
  const retire: CoreSearchStaffEpochRetirementService['retire'] = Effect.fn('CoreSearchStaffEpochRetirement.retire')(
    function* retireStaffEpochBatch(input) {
      const { maxRows, scopeId, tenantId } = input;
      if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > STRUCTURED_MAX_RETIRE_ROWS) {
        return yield* invalid('Core Search staff epoch retirement needs a row bound between 1 and 10000');
      }
      const deletedLedgerRows = yield* runOwnedTransaction((transaction) =>
        installCoreSearchTenantScope(transaction, tenantId).pipe(
          Effect.andThen(retireStaffEpochs(transaction, { scopeId, tenantId }, maxRows)),
        ),
      );
      const result: CoreSearchStaffEpochRetireResult = { deletedLedgerRows, done: deletedLedgerRows < maxRows };
      return result;
    },
  );
  const pendingScopes: CoreSearchStaffEpochRetirementService['pendingScopes'] = (tenantId) =>
    runOwnedTransaction((transaction) =>
      installCoreSearchTenantScope(transaction, tenantId).pipe(
        Effect.andThen(staffRetirableScopes(transaction, tenantId)),
      ),
    );
  return Object.freeze({ pendingScopes, retire });
};

/** Binds the staff epoch retirement to the Core database. */
export const CoreSearchStaffEpochRetirementLive: Layer.Layer<CoreSearchStaffEpochRetirement, never, CoreDatabase> =
  Layer.effect(
    CoreSearchStaffEpochRetirement,
    Effect.gen(function* makeCoreSearchStaffEpochRetirement() {
      return makePostgresCoreSearchStaffEpochRetirement(yield* CoreDatabase);
    }),
  );
