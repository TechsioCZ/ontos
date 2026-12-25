import { and, eq, exists } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import { CoreDatabase } from '../../db/client.ts';
import { installOperationalScope } from '../../db/scoped-transaction.ts';
import { accessProjectionTokens, accessWorkloadBindings, legalEntities, principals } from '../../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../db/types.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import { withOptional } from '../decision/optional.ts';
import type { LegalEntityId } from '../ids.ts';
import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../ids.ts';
import { AccessPrincipalKindSource, AccessPrincipalKindSourceLive, ACCESS_PRINCIPAL_KINDS } from './actor.ts';
import type { AccessPrincipalKinds, AccessPrincipalKind } from './actor.ts';
import { AccessWorkloadBindingSource } from './workload-port.ts';
import type { AccessWorkloadBindings } from './workload-port.ts';
import { AccessWorkloadBindingSourceLive } from '../workloads/bindings.ts';

interface SelectionFacts extends AccessLegalEntityCandidateList {
  readonly bound: boolean;
  readonly kind: AccessPrincipalKind | undefined;
}

/**
 * The companies this tenant has at all. Which of them the actor may actually select is a question
 * for the engine (`access_legal_entity#select`), never for this read (O28, O64).
 */
export interface AccessLegalEntityCandidates {
  /**
   * `transaction` is a transaction the caller already owns (O75): a company list read beside an owner
   * Action's write must answer from that transaction, not from a second connection. A caller with no
   * transaction leaves it out and the read opens one of its own in the request's scope.
   */
  readonly listCandidateIds: (
    scope: OperationalScope,
    transaction?: CoreTransaction,
  ) => Effect.Effect<AccessLegalEntityCandidateList, AccessDecisionUnavailable>;
  /** Only the three readers built together can answer their questions from a single snapshot. */
  readonly selection?: {
    readonly principalKinds: AccessPrincipalKinds;
    /** `transaction` is a transaction the caller already owns, exactly as for `listCandidateIds`. */
    readonly read: (
      scope: OperationalScope,
      transaction?: CoreTransaction,
    ) => Effect.Effect<SelectionFacts, AccessDecisionUnavailable>;
    readonly workloadBindings: AccessWorkloadBindings;
  };
}

/**
 * The tenant's companies, and the engine token of its last committed projection write read in the same statement:
 * the engine decides which of them may be selected at least as fresh as that write, with no read of its own.
 */
export interface AccessLegalEntityCandidateList {
  readonly legalEntityIds: readonly LegalEntityId[];
  /**
   * Absent before the tenant's first projection write: the engine then answers fully consistent. A tenant without a
   * company names none either, because no company is left to ask the engine about.
   */
  readonly projectionToken?: string;
}

/** The runtime binds the company list through this service tag. */
export class LegalEntityCandidates extends Context.Service<LegalEntityCandidates, AccessLegalEntityCandidates>()(
  '@app/core-runtime/access/enforcement/legal-entities/LegalEntityCandidates',
) {}

export interface AccessLegalEntityCandidateDatabase {
  readonly executor: CoreDatabaseExecutor;
}

const listCandidateIdsEffect = Effect.fn('AccessLegalEntityCandidates.listCandidateIds')(function* listCandidateIds(
  database: AccessLegalEntityCandidateDatabase,
  scope: OperationalScope,
  transaction?: CoreTransaction,
) {
  const tenantId = TenantIdSchema.make(scope.tenantId);
  const read = (opened: CoreTransaction) =>
    installOperationalScope(opened, scope).pipe(
      Effect.andThen(() =>
        opened
          .select({
            legalEntityId: legalEntities.legalEntityId,
            projectionToken: accessProjectionTokens.projectionToken,
          })
          .from(legalEntities)
          .leftJoin(accessProjectionTokens, eq(accessProjectionTokens.tenantId, legalEntities.tenantId))
          .where(eq(legalEntities.tenantId, tenantId)),
      ),
    );
  const rows = yield* transaction === undefined ? database.executor.transaction(read) : read(transaction);
  const list: AccessLegalEntityCandidateList = withOptional(
    { legalEntityIds: rows.map(({ legalEntityId }) => LegalEntityIdSchema.make(legalEntityId)) },
    'projectionToken',
    rows[0]?.projectionToken ?? undefined,
  );
  return list;
});

export const makeDrizzleLegalEntityCandidates = (
  database: AccessLegalEntityCandidateDatabase,
): AccessLegalEntityCandidates => ({
  listCandidateIds: (scope, transaction) =>
    listCandidateIdsEffect(database, scope, transaction).pipe(
      recoverSqlTransactionError,
      Effect.mapError((cause) => accessDecisionUnavailable('The companies of this tenant could not be read', cause)),
    ),
});

export const LegalEntityCandidatesLive: Layer.Layer<LegalEntityCandidates, never, CoreDatabase> = Layer.effect(
  LegalEntityCandidates,
  Effect.gen(function* legalEntityCandidatesLive() {
    const database = yield* CoreDatabase;
    return makeDrizzleLegalEntityCandidates(database);
  }),
);

// Company selection needs only existence, not the workload keys. Keep the principal and tenant
// predicates explicit beside RLS. EXISTS avoids multiplying companies by the number of bindings.
const selectionFacts = (
  database: AccessLegalEntityCandidateDatabase,
  scope: OperationalScope,
  transaction?: CoreTransaction,
) => {
  const tenantId = TenantIdSchema.make(scope.tenantId);
  const principalId = PrincipalIdSchema.make(scope.principalId);
  const read = (opened: CoreTransaction) =>
    installOperationalScope(opened, scope).pipe(
      Effect.flatMap((scoped) =>
        scoped
          .select({
            bound: exists(
              scoped
                .select({ id: accessWorkloadBindings.bindingId })
                .from(accessWorkloadBindings)
                .where(
                  and(
                    eq(accessWorkloadBindings.tenantId, tenantId),
                    eq(accessWorkloadBindings.principalId, principalId),
                    eq(accessWorkloadBindings.status, 'active'),
                  ),
                ),
            ),
            kind: principals.kind,
            legalEntityId: legalEntities.legalEntityId,
            projectionToken: accessProjectionTokens.projectionToken,
          })
          .from(principals)
          .innerJoin(legalEntities, eq(legalEntities.tenantId, principals.tenantId))
          .leftJoin(accessProjectionTokens, eq(accessProjectionTokens.tenantId, principals.tenantId))
          .where(and(eq(principals.tenantId, tenantId), eq(principals.principalId, principalId))),
      ),
    );
  return (transaction === undefined ? database.executor.transaction(read) : read(transaction)).pipe(
    recoverSqlTransactionError,
    Effect.mapError((cause) => accessDecisionUnavailable('Company selection facts could not be read', cause)),
    Effect.map((rows): SelectionFacts => {
      const [first] = rows;
      return withOptional(
        {
          bound: first?.bound === true,
          kind: ACCESS_PRINCIPAL_KINDS.find((kind) => kind === first?.kind),
          legalEntityIds: rows.map(({ legalEntityId }) => LegalEntityIdSchema.make(legalEntityId)),
        },
        'projectionToken',
        first?.projectionToken ?? undefined,
      );
    }),
  );
};

export const CompanySelectionReadersLive = Layer.mergeAll(
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
).pipe(
  Layer.flatMap((readers) =>
    Layer.effectContext(
      CoreDatabase.pipe(
        Effect.map((database) =>
          Context.add(readers, LegalEntityCandidates, {
            ...makeDrizzleLegalEntityCandidates(database),
            selection: {
              principalKinds: Context.get(readers, AccessPrincipalKindSource),
              read: (scope, transaction) => selectionFacts(database, scope, transaction),
              workloadBindings: Context.get(readers, AccessWorkloadBindingSource),
            },
          }),
        ),
      ),
    ),
  ),
);
