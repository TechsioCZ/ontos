import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import { accessWorkloadBindings, auditEvents, principalAuthBindings, principals, tenants } from '../../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../db/types.ts';
import {
  StorefrontClientRefusalCodeSchema,
  decideStorefrontClientRegistration,
  decideStorefrontClientRevocation,
  workloadKeysWithStatus,
} from './storefront-client-enrollment.ts';
import type { StorefrontClientRefusal } from './storefront-client-enrollment.ts';

/*
 * The operator's write of one Storefront Client's workload bindings (#1417), over the administrative database
 * connection: no runtime composition reaches it. One transaction locks the Principal's row, so two runs and a
 * Principal status change never interleave, decides from what it reads and records every change as an audit event
 * with the operator, the reason and the database login. Row security does not scope this connection, so every
 * statement names the Tenant.
 */

/** A refused run names why; with no refusals the facts or the write were unavailable. Neither changed anything. */
export class StorefrontClientEnrollmentError extends Schema.TaggedError<StorefrontClientEnrollmentError>()(
  'StorefrontClientEnrollmentError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.String,
    refusals: Schema.Array(StorefrontClientRefusalCodeSchema),
  },
) {}

const unavailable = (cause: unknown) =>
  new StorefrontClientEnrollmentError({
    cause,
    reason: 'The Storefront Client enrollment could not be read or persisted; nothing was changed',
    refusals: [],
  });

const refused = (refusals: readonly StorefrontClientRefusal[]) =>
  new StorefrontClientEnrollmentError({
    reason: refusals.map(({ detail }) => detail).join('. '),
    refusals: refusals.map(({ code }) => code),
  });

export type StorefrontClientEnrollmentCommand = {
  readonly operator: string;
  readonly principalId: string;
  readonly reason: string;
  readonly tenantId: string;
} & (
  | { readonly action: 'register'; readonly identityProvider: boolean; readonly rebindRevoked: boolean }
  | { readonly action: 'revoke' }
);

export interface StorefrontClientEnrollmentReceipt {
  /** The workloads the Principal holds an active binding of after the run. */
  readonly activeWorkloads: readonly string[];
  /** The workloads this run bound or revoked; none when the Principal already was as asked. */
  readonly changedWorkloads: readonly string[];
}

const readFacts = Effect.fn('StorefrontClientEnrollment.readFacts')(function* readFacts(
  transaction: CoreTransaction,
  { principalId, tenantId }: { readonly principalId: string; readonly tenantId: string },
) {
  const [principal] = yield* transaction
    .select({ kind: principals.kind, sessionUser: sql<string>`session_user`, status: principals.status })
    .from(principals)
    .where(and(eq(principals.tenantId, tenantId), eq(principals.principalId, principalId)))
    .for('no key update')
    .pipe(Effect.mapError(unavailable));
  // One connection and one transaction, so these run one after another, after the Principal row lock.
  const [[tenant], bindings, apiKeys] = yield* Effect.all(
    [
      transaction.select({ status: tenants.status }).from(tenants).where(eq(tenants.tenantId, tenantId)),
      transaction
        .select({
          bindingId: accessWorkloadBindings.bindingId,
          status: accessWorkloadBindings.status,
          workloadKey: accessWorkloadBindings.workloadKey,
        })
        .from(accessWorkloadBindings)
        .where(and(eq(accessWorkloadBindings.tenantId, tenantId), eq(accessWorkloadBindings.principalId, principalId)))
        .orderBy(asc(accessWorkloadBindings.workloadKey)),
      transaction
        .select({ bindingId: principalAuthBindings.principalAuthBindingId })
        .from(principalAuthBindings)
        .where(
          and(
            eq(principalAuthBindings.tenantId, tenantId),
            eq(principalAuthBindings.principalId, principalId),
            eq(principalAuthBindings.subjectType, 'api_key'),
            ne(principalAuthBindings.status, 'revoked'),
          ),
        )
        .limit(1),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  return {
    bindings,
    hasApiKey: apiKeys.length > 0,
    principal: principal ?? null,
    sessionUser: principal?.sessionUser,
    tenantStatus: tenant?.status ?? null,
  };
});

const bindWorkloads = Effect.fn('StorefrontClientEnrollment.bind')(function* bind(
  transaction: CoreTransaction,
  { principalId, tenantId }: StorefrontClientEnrollmentCommand,
  workloadKeys: readonly string[],
) {
  if (workloadKeys.length === 0) {
    return [];
  }
  const random = yield* SecureRandom.SecureRandom;
  const createdAt = DateTime.toDateUtc(yield* DateTime.now);
  const values = yield* Effect.forEach(
    workloadKeys,
    (workloadKey) =>
      Effect.all({ bindingId: random.uuidV4(), incarnation: random.uuidV4() }, { concurrency: 1 }).pipe(
        Effect.mapError(unavailable),
        Effect.map((identity) => ({
          ...identity,
          createdAt,
          principalId,
          revokedAt: null,
          status: 'active' as const,
          tenantId,
          workloadKey,
        })),
      ),
    { concurrency: 1 },
  );
  yield* transaction.insert(accessWorkloadBindings).values(values).pipe(Effect.mapError(unavailable));
  return values.map(({ bindingId, workloadKey }) => ({ bindingId, workloadKey }));
});

const revokeWorkloads = Effect.fn('StorefrontClientEnrollment.revoke')(function* revoke(
  transaction: CoreTransaction,
  { tenantId }: StorefrontClientEnrollmentCommand,
  bindings: readonly { readonly bindingId: string; readonly workloadKey: string }[],
) {
  if (bindings.length === 0) {
    return bindings;
  }
  yield* transaction
    .update(accessWorkloadBindings)
    .set({ revokedAt: DateTime.toDateUtc(yield* DateTime.now), status: 'revoked' })
    .where(
      and(
        eq(accessWorkloadBindings.tenantId, tenantId),
        inArray(
          accessWorkloadBindings.bindingId,
          bindings.map(({ bindingId }) => bindingId),
        ),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  return bindings;
});

/** What a registration would bind now, decided from the Current facts and writing nothing; a refusal is the run's. */
export const previewStorefrontClientRegistration = Effect.fn('StorefrontClientEnrollment.preview')(function* preview(
  executor: CoreDatabaseExecutor,
  request: { readonly identityProvider: boolean; readonly principalId: string; readonly tenantId: string },
) {
  return yield* executor
    .transaction(
      Effect.fn('StorefrontClientEnrollment.previewInTransaction')(function* previewInTransaction(transaction) {
        const facts = yield* readFacts(transaction, request);
        return yield* Effect.fromResult(
          decideStorefrontClientRegistration({ ...request, rebindRevoked: false }, facts),
        ).pipe(Effect.mapError(refused));
      }),
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTag('SqlError', (cause) => Effect.fail(unavailable(cause))),
    );
});

/**
 * Registers or revokes the Storefront Client's workload bindings. A run that finds the Principal as asked writes
 * nothing, and a refused run writes nothing.
 */
export const changeStorefrontClientEnrollment = Effect.fn('StorefrontClientEnrollment.change')(function* change(
  executor: CoreDatabaseExecutor,
  command: StorefrontClientEnrollmentCommand,
) {
  return yield* executor
    .transaction(
      Effect.fn('StorefrontClientEnrollment.changeInTransaction')(function* changeInTransaction(transaction) {
        const facts = yield* readFacts(transaction, command);
        const written = yield* command.action === 'register'
          ? Effect.fromResult(decideStorefrontClientRegistration(command, facts)).pipe(
              Effect.mapError(refused),
              Effect.flatMap((missing) => bindWorkloads(transaction, command, missing)),
            )
          : Effect.fromResult(decideStorefrontClientRevocation(facts)).pipe(
              Effect.mapError(refused),
              Effect.flatMap((bindings) => revokeWorkloads(transaction, command, bindings)),
            );
        const changedWorkloads = written.map(({ workloadKey }) => workloadKey);
        if (written.length > 0) {
          const verb = command.action === 'register' ? 'registered' : 'revoked';
          yield* transaction
            .insert(auditEvents)
            .values({
              auditProfile: 'standard',
              authMethod: 'system',
              eventType: `core.identity.storefront-client-workloads.${verb}`,
              evidenceJson: {
                bindings: written.map(({ bindingId, workloadKey }) => ({ bindingId, workloadKey })),
                databaseSessionUser: facts.sessionUser,
                operator: command.operator,
                reason: command.reason,
              },
              outcome: 'succeeded',
              outcomeCode: `storefront_client_workloads_${verb}`,
              outcomeStage: 'system',
              targetModuleKey: 'core.identity',
              targetResourceId: command.principalId,
              targetResourceType: 'core.identity.principal',
              tenantId: command.tenantId,
            })
            .pipe(Effect.mapError(unavailable));
        }
        const held = workloadKeysWithStatus(facts, 'active');
        const changed = new Set<string>(changedWorkloads);
        const active = command.action === 'register' ? held.union(changed) : held.difference(changed);
        return {
          activeWorkloads: [...active].toSorted((left, right) => left.localeCompare(right)),
          changedWorkloads,
        } satisfies StorefrontClientEnrollmentReceipt;
      }),
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTag('SqlError', (cause) => Effect.fail(unavailable(cause))),
    );
});
