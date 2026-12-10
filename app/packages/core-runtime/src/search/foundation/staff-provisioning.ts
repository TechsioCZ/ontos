import { and, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';

import { searchStructuredScopes, searchStructuredUnits, STRUCTURED_CORPUS_KINDS } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { CoreSearchProjectionInvalid } from '../projection.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import { compareCoreSearchText } from '../structured/contracts.ts';
import { structuredPrivateUnavailable, structuredUnavailable } from '../structured/persistence.ts';
import {
  admitCoreSearchStaffRegistration,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
} from './contracts.ts';
import type {
  CoreSearchStaffLegalEntityScope,
  CoreSearchStaffRebuildTarget,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
} from './contracts.ts';
import { ontosSearchCorpusDeployment } from './staff-corpus.ts';

/*
 * Provisioning of the OntOS Search staff corpus (F-8, one module at a time). Core reconciles the
 * unit rows of one contributing module of a tenant with the module's COMPLETE current registration
 * set, in the caller's transaction: the module's activation, a fresh or repeated install, and the
 * reconciliation of already-active modules after a migration, before their writers take traffic.
 * Nothing provisions lazily on a business write: an owner write before provisioning is the typed
 * refusal `CoreSearchStaffNotProvisioned`.
 *
 * Under the tenant's serialization the module's units become exactly its admitted registrations
 * (`admitCoreSearchStaffRegistration` is `indexed`) in the served corpus generation:
 * - a unit registered under the identical registration fingerprint
 *   (`coreSearchStaffRegistrationFingerprint`) is kept with its epochs and entries;
 * - a unit whose registration changed (mapping, company scope or LIST authority) is replaced: its
 *   row goes, and with it every epoch, ledger row and entry, by cascade, and a new incarnation
 *   without an epoch takes its place, serving nothing until its owner rebuilds it;
 * - a unit the module no longer admits (blocked, exact-lookup only, nothing to search or absent)
 *   is withdrawn the same way, so it is neither written nor served from this commit on.
 * Units of other modules are untouched, and an empty set withdraws every unit of the module. The
 * module's units in any other (obsolete) generation of the corpus are withdrawn as well, whatever
 * the set: a deployment that still resolves an old generation writes and serves nothing of them.
 *
 * The result names every admitted unit of the module without a serving epoch, new, replaced or
 * left unserved earlier, with its registration fingerprint and incarnation (the unit row id): the
 * rebuild work the caller records durably in the same transaction, idempotent on (tenant,
 * generation, unit, fingerprint, incarnation). A repeated reconciliation names the same work; a
 * withdrawn and readmitted unit is a new row, so its work is new even under the identical
 * registration, and work naming the old row does nothing.
 */

const [, STAFF_CORPUS] = STRUCTURED_CORPUS_KINDS;
const NO_EPOCH = 0n;

/** One provisioning: the tenant, the module, and the module's complete current staff registrations. */
export interface OntosSearchStaffProvisioning {
  readonly moduleKey: string;
  readonly registrations: readonly CoreSearchStaffUnitRegistration[];
  readonly tenantId: string;
}

/** What a provisioning leaves to rebuild: the module's admitted units without a serving epoch. */
export interface OntosSearchStaffProvisioned {
  /** The corpus generation the units are provisioned in. */
  readonly generationKey: string;
  /** In `coreSearchStaffUnitKey` order. */
  readonly rebuild: readonly CoreSearchStaffRebuildTarget[];
  readonly tenantId: string;
}

/** The transaction provisioning runs in: the activation's own, as the shared runtime of the tenant. */
export type OntosSearchStaffProvisioningTransaction = Pick<CoreTransaction, 'delete' | 'insert' | 'select'>;

interface AdmittedUnit {
  readonly fingerprint: string;
  readonly legalEntityScope: CoreSearchStaffLegalEntityScope;
  readonly unit: CoreSearchStaffUnitInput;
}

const otherModule = (): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({
    code: 'core_search_projection_invalid',
    reason: 'Core Search staff registration belongs to another module than the one provisioned',
  });

/**
 * Reconciles the tenant's staff units of `moduleKey` with `registrations`, in the caller's
 * transaction, creating the tenant's corpus scope when the module admits a unit. A registration of
 * another module is `CoreSearchProjectionInvalid` before anything changes. A scope row of another
 * corpus kind or profile under the corpus identity is an unavailable store, never reused.
 */
export const provisionOntosSearchStaffCorpus = Effect.fn('OntosSearch.provisionStaffCorpus')(
  function* provisionOntosSearchStaffCorpus(
    transaction: OntosSearchStaffProvisioningTransaction,
    input: OntosSearchStaffProvisioning,
  ): Effect.fn.Return<OntosSearchStaffProvisioned, CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError> {
    const { moduleKey, tenantId } = input;
    if (input.registrations.some(({ unit }) => unit.moduleId !== moduleKey)) {
      return yield* otherModule();
    }
    const { binding, corpus, generationKey } = yield* ontosSearchCorpusDeployment(tenantId).pipe(
      Effect.mapError(structuredPrivateUnavailable),
    );
    const admitted = input.registrations.flatMap((registration): AdmittedUnit[] =>
      admitCoreSearchStaffRegistration(registration).kind === 'indexed'
        ? [
            {
              fingerprint: coreSearchStaffRegistrationFingerprint(registration, binding.fingerprint),
              legalEntityScope: registration.declaration.legalEntityScope,
              unit: registration.unit,
            },
          ]
        : [],
    );
    const identity = {
      generationKey,
      projectionKey: corpus.projection.projectionKey,
      sliceKey: corpus.projection.sliceKey,
      sourceModuleKey: corpus.moduleId,
      sourceResourceType: corpus.resourceType,
      tenantId: corpus.tenantId,
      writerModuleKey: corpus.projection.writerModuleKey,
    } as const;
    const unprovisioned: OntosSearchStaffProvisioned = { generationKey, rebuild: [], tenantId };
    // Every generation of the corpus identity: the served one, and obsolete ones an old deployment may still resolve.
    const readScopes = transaction
      .select({
        corpusKind: searchStructuredScopes.corpusKind,
        generationKey: searchStructuredScopes.generationKey,
        profileFingerprint: searchStructuredScopes.profileFingerprint,
        scopeId: searchStructuredScopes.scopeId,
      })
      .from(searchStructuredScopes)
      .where(
        and(
          eq(searchStructuredScopes.tenantId, identity.tenantId),
          eq(searchStructuredScopes.sourceModuleKey, identity.sourceModuleKey),
          eq(searchStructuredScopes.sourceResourceType, identity.sourceResourceType),
          eq(searchStructuredScopes.writerModuleKey, identity.writerModuleKey),
          eq(searchStructuredScopes.projectionKey, identity.projectionKey),
          eq(searchStructuredScopes.sliceKey, identity.sliceKey),
        ),
      )
      .pipe(Effect.mapError(structuredPrivateUnavailable));
    if (admitted.length > 0) {
      yield* transaction
        .insert(searchStructuredScopes)
        .values({
          ...identity,
          corpusKind: STAFF_CORPUS,
          profileFingerprint: binding.fingerprint,
          profileJson: binding.profile,
        })
        .onConflictDoNothing({
          target: [
            searchStructuredScopes.tenantId,
            searchStructuredScopes.sourceModuleKey,
            searchStructuredScopes.sourceResourceType,
            searchStructuredScopes.writerModuleKey,
            searchStructuredScopes.projectionKey,
            searchStructuredScopes.sliceKey,
            searchStructuredScopes.generationKey,
          ],
        })
        .pipe(Effect.mapError(structuredPrivateUnavailable));
    }
    const allScopes = yield* readScopes;
    const obsolete = allScopes.flatMap((row) => (row.generationKey === generationKey ? [] : [row.scopeId]));
    // The module's units of obsolete generations are retired: no old deployment writes or serves them.
    if (obsolete.length > 0) {
      yield* transaction
        .delete(searchStructuredUnits)
        .where(
          and(
            eq(searchStructuredUnits.tenantId, identity.tenantId),
            eq(searchStructuredUnits.sourceModuleKey, moduleKey),
            inArray(searchStructuredUnits.scopeId, obsolete),
          ),
        )
        .pipe(Effect.mapError(structuredPrivateUnavailable));
    }
    const scopes = allScopes.filter((row) => row.generationKey === generationKey);
    const [scope] = scopes;
    if (scope === undefined && admitted.length === 0) {
      // No corpus scope in the served generation, so the module has no unit there to withdraw.
      return unprovisioned;
    }
    if (
      scopes.length !== 1 ||
      scope === undefined ||
      scope.corpusKind !== STAFF_CORPUS ||
      scope.profileFingerprint !== binding.fingerprint
    ) {
      return yield* structuredUnavailable();
    }
    const { scopeId } = scope;
    const existing = yield* transaction
      .select({
        registrationFingerprint: searchStructuredUnits.registrationFingerprint,
        servingEpoch: searchStructuredUnits.servingEpoch,
        sourceResourceType: searchStructuredUnits.sourceResourceType,
        unitId: searchStructuredUnits.unitId,
        writerModuleKey: searchStructuredUnits.writerModuleKey,
      })
      .from(searchStructuredUnits)
      .where(
        and(
          eq(searchStructuredUnits.tenantId, identity.tenantId),
          eq(searchStructuredUnits.scopeId, scopeId),
          eq(searchStructuredUnits.sourceModuleKey, moduleKey),
        ),
      )
      .pipe(Effect.mapError(structuredPrivateUnavailable));
    const desired = new Map(admitted.map((unit) => [coreSearchStaffUnitKey(unit.unit), unit]));
    const keyOf = (row: (typeof existing)[number]): string =>
      coreSearchStaffUnitKey({
        moduleId: moduleKey,
        resourceType: row.sourceResourceType,
        writerModuleKey: row.writerModuleKey,
      });
    const kept = new Map(
      existing.flatMap((row) =>
        desired.get(keyOf(row))?.fingerprint === row.registrationFingerprint ? [[keyOf(row), row] as const] : [],
      ),
    );
    // Withdrawn and replaced incarnations go first: nothing of them is written or served after this commit.
    yield* Effect.forEach(
      existing.filter((row) => !kept.has(keyOf(row))),
      (row) =>
        transaction
          .delete(searchStructuredUnits)
          .where(
            and(
              eq(searchStructuredUnits.tenantId, identity.tenantId),
              eq(searchStructuredUnits.scopeId, scopeId),
              eq(searchStructuredUnits.unitId, row.unitId),
            ),
          )
          .pipe(Effect.mapError(structuredPrivateUnavailable)),
      { concurrency: 1, discard: true },
    );
    // A new incarnation is a new unit row: its row id is the incarnation, never one of an earlier row.
    const inserted = yield* Effect.forEach(
      admitted.filter(({ unit }) => !kept.has(coreSearchStaffUnitKey(unit))),
      ({ fingerprint, legalEntityScope, unit }) =>
        transaction
          .insert(searchStructuredUnits)
          .values({
            generationKey,
            legalEntityScope,
            profileFingerprint: binding.fingerprint,
            registrationFingerprint: fingerprint,
            scopeId,
            sourceModuleKey: unit.moduleId,
            sourceResourceType: unit.resourceType,
            tenantId: identity.tenantId,
            writerModuleKey: unit.writerModuleKey,
          })
          .returning({ unitId: searchStructuredUnits.unitId })
          .pipe(
            Effect.mapError(structuredPrivateUnavailable),
            Effect.map((rows): CoreSearchStaffRebuildTarget[] =>
              rows.map(({ unitId }) => ({ incarnation: String(unitId), registrationFingerprint: fingerprint, unit })),
            ),
          ),
      { concurrency: 1 },
    );
    const unserved = admitted.flatMap(({ fingerprint, unit }): CoreSearchStaffRebuildTarget[] => {
      const row = kept.get(coreSearchStaffUnitKey(unit));
      return row === undefined || row.servingEpoch !== NO_EPOCH
        ? []
        : [{ incarnation: String(row.unitId), registrationFingerprint: fingerprint, unit }];
    });
    const rebuild = [...unserved, ...inserted.flat()].toSorted((left, right) =>
      compareCoreSearchText(coreSearchStaffUnitKey(left.unit), coreSearchStaffUnitKey(right.unit)),
    );
    return { generationKey, rebuild, tenantId };
  },
);
