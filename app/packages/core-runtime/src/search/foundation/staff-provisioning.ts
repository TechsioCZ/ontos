import { and, eq } from 'drizzle-orm';
import { Effect } from 'effect';

import { searchStructuredScopes, searchStructuredUnits, STRUCTURED_CORPUS_KINDS } from '../../db/schema.ts';
import type { CoreTransaction } from '../../db/types.ts';
import type { CoreSearchProjectionUnavailableError } from '../projection.ts';
import { structuredPrivateUnavailable, structuredUnavailable } from '../structured/persistence.ts';
import { admitCoreSearchStaffUnit } from './contracts.ts';
import type { CoreSearchStaffUnitRegistration } from './contracts.ts';
import { ontosSearchCorpusDeployment } from './staff-corpus.ts';

/*
 * Provisioning of the OntOS Search staff corpus (F-8). Core creates the tenant's corpus scope
 * (`ontosSearchCorpusDeployment`: one scope per tenant, consumer and corpus generation) and the unit
 * row of every admitted unit a contributing module registers, when that module is activated for the
 * tenant. Nothing provisions lazily on a business write: an owner write before provisioning is the
 * typed refusal `CoreSearchStaffNotProvisioned`.
 *
 * Provisioning is idempotent. An existing scope and an existing unit of the same company scope are
 * kept with their epochs and entries. A unit whose declared company scope changed is re-registered:
 * its row (and with it every epoch, ledger row and entry, by cascade) is replaced by a new unit with
 * no epoch, because the company scope of a unit is fixed for its whole life; it serves nothing until
 * its owner rebuilds it. A unit that is no longer registered is not removed here.
 */

const [, STAFF_CORPUS] = STRUCTURED_CORPUS_KINDS;

/** What one provisioning names: the tenant and the staff registrations of the activated module(s). */
export interface OntosSearchStaffProvisioning {
  readonly registrations: readonly CoreSearchStaffUnitRegistration[];
  readonly tenantId: string;
}

/** The transaction provisioning runs in: the activation's own, as the shared runtime of the tenant. */
export type OntosSearchStaffProvisioningTransaction = Pick<CoreTransaction, 'delete' | 'insert' | 'select'>;

/**
 * Provisions the tenant's staff corpus scope and the unit row of every admitted unit
 * (`admitCoreSearchStaffUnit` is `indexed`) of `registrations`, in the caller's transaction. A
 * registration set without an admitted unit provisions nothing, not even the scope. A scope row of
 * another corpus kind or profile under the corpus identity is an unavailable store, never reused.
 */
export const provisionOntosSearchStaffCorpus = Effect.fn('OntosSearch.provisionStaffCorpus')(
  function* provisionOntosSearchStaffCorpus(
    transaction: OntosSearchStaffProvisioningTransaction,
    input: OntosSearchStaffProvisioning,
  ): Effect.fn.Return<void, CoreSearchProjectionUnavailableError> {
    const admitted = input.registrations.filter(
      ({ declaration }) => admitCoreSearchStaffUnit(declaration).kind === 'indexed',
    );
    if (admitted.length === 0) {
      return yield* Effect.void;
    }
    const { binding, corpus, generationKey } = yield* ontosSearchCorpusDeployment(input.tenantId).pipe(
      Effect.mapError(structuredPrivateUnavailable),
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
    const scopes = yield* transaction
      .select({
        corpusKind: searchStructuredScopes.corpusKind,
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
          eq(searchStructuredScopes.generationKey, identity.generationKey),
        ),
      )
      .pipe(Effect.mapError(structuredPrivateUnavailable));
    const [scope] = scopes;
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
        legalEntityScope: searchStructuredUnits.legalEntityScope,
        sourceModuleKey: searchStructuredUnits.sourceModuleKey,
        sourceResourceType: searchStructuredUnits.sourceResourceType,
        unitId: searchStructuredUnits.unitId,
        writerModuleKey: searchStructuredUnits.writerModuleKey,
      })
      .from(searchStructuredUnits)
      .where(and(eq(searchStructuredUnits.tenantId, identity.tenantId), eq(searchStructuredUnits.scopeId, scopeId)))
      .pipe(Effect.mapError(structuredPrivateUnavailable));
    return yield* Effect.forEach(
      admitted,
      Effect.fnUntraced(function* provisionUnit({ declaration, unit }) {
        const current = existing.find(
          (row) =>
            row.sourceModuleKey === unit.moduleId &&
            row.sourceResourceType === unit.resourceType &&
            row.writerModuleKey === unit.writerModuleKey,
        );
        if (current?.legalEntityScope === declaration.legalEntityScope) {
          return;
        }
        if (current !== undefined) {
          yield* transaction
            .delete(searchStructuredUnits)
            .where(
              and(
                eq(searchStructuredUnits.tenantId, identity.tenantId),
                eq(searchStructuredUnits.scopeId, scopeId),
                eq(searchStructuredUnits.unitId, current.unitId),
              ),
            )
            .pipe(Effect.mapError(structuredPrivateUnavailable));
        }
        yield* transaction
          .insert(searchStructuredUnits)
          .values({
            legalEntityScope: declaration.legalEntityScope,
            profileFingerprint: binding.fingerprint,
            scopeId,
            sourceModuleKey: unit.moduleId,
            sourceResourceType: unit.resourceType,
            tenantId: identity.tenantId,
            writerModuleKey: unit.writerModuleKey,
          })
          .pipe(Effect.mapError(structuredPrivateUnavailable));
      }),
      { concurrency: 1, discard: true },
    );
  },
);
