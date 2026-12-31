import { readOriginalActionInvocationFacts } from '../access/workloads/original-action-invocation.ts';
import type { OriginalActionInvocationReader } from '../access/workloads/original-action-invocation.ts';
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Schema } from 'effect';
import { SqlError } from 'effect/sql/SqlError';

import { CoreDatabase } from '../db/client.ts';
import { tenants } from '../db/schema.ts';
import { scopedRoutineInvokerFromTransaction } from '../db/scoped-routine.ts';
import type { ScopedRoutineInvoker } from '../db/scoped-routine.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import { lockApplicationCompositionAuthority } from '../modules/application-composition-authority.ts';
import { withTrustedClock } from '../operations/transaction-time.ts';
import { outboxWorkerCompletionPublisherFor, persistOutboxWorkerCompletion } from './completion-publication.ts';
import type { OutboxWorkerCompletionPublisher } from './completion-publication.ts';
import type { OutboxWorkerHandlerContext } from './definition.ts';
import { isVerifiedOutboxWorkerHandlerContext } from './definition.ts';
import { OutboxWorkerTenantScopeError } from './tenant-scope-error.ts';
import { lifetimeBoundOutboxWorkerOwnerCapabilities } from './worker-owner-scope-lifetime.ts';
import { readWorkerWorkloadPrincipalEligibility } from './workload-principal-eligibility.ts';
import type { WorkerWorkloadPrincipalEligibility } from './workload-principal-eligibility.ts';

export { OutboxWorkerTenantScopeError } from './tenant-scope-error.ts';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
// Background work must not outlive the tenant lifecycle. Every interactive credential path requires
// 'active'; the tenant-only worker scope previously accepted archived and suspended tenants too, so queued
// work kept mutating owner state and the authorization graph after an administrative suspension.
const tenantStatuses = ['active'] as const;

export interface OutboxWorkerTenantScopeView {
  readonly completionPublisher: OutboxWorkerCompletionPublisher;
  readonly readOriginalActionInvocation: OriginalActionInvocationReader;
  readonly readWorkloadPrincipalEligibility: WorkerWorkloadPrincipalEligibility;
  readonly routineInvoker: ScopedRoutineInvoker;
  readonly tenantId: string;
}

export interface OutboxWorkerTenantScopeBackend {
  readonly run: <OwnerError, OwnerRequirements>(
    context: OutboxWorkerHandlerContext,
    observe: (scope: OutboxWorkerTenantScopeView) => Effect.Effect<void, OwnerError, OwnerRequirements>,
  ) => Effect.Effect<void, OwnerError | OutboxWorkerTenantScopeError, OwnerRequirements>;
}

export interface OutboxWorkerTenantScopeService {
  readonly run: <OwnerError, OwnerRequirements>(
    context: OutboxWorkerHandlerContext,
    observe: (scope: OutboxWorkerTenantScopeView) => Effect.Effect<void, OwnerError, OwnerRequirements>,
  ) => Effect.Effect<void, OwnerError | OutboxWorkerTenantScopeError, OwnerRequirements>;
}

export class OutboxWorkerTenantScope extends Context.Service<OutboxWorkerTenantScope, OutboxWorkerTenantScopeService>()(
  '@app/core-runtime/outbox/tenant-scope/OutboxWorkerTenantScope',
) {}

const invalid = () =>
  new OutboxWorkerTenantScopeError({
    code: 'outbox_worker_tenant_scope_context_invalid',
    reason: 'Tenant-only execution requires a verified forbidden-Legal-Entity Outbox Worker claim',
    retryable: false,
  });

const unavailable = (cause?: unknown) =>
  new OutboxWorkerTenantScopeError({
    cause,
    code: 'outbox_worker_tenant_scope_unavailable',
    reason: 'Tenant-only worker scope is temporarily unavailable',
    retryable: true,
  });

const hasVerifiedTenantOnlyContext = (context: OutboxWorkerHandlerContext): boolean =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  context.legalEntityScope === 'forbidden' &&
  /^[\da-f]{64}$/u.test(context.compositionRevision) &&
  uuidPattern.test(context.tenantId);

export const makeOutboxWorkerTenantScope = (
  backend: OutboxWorkerTenantScopeBackend,
): OutboxWorkerTenantScopeService => ({
  run: (context, observe) =>
    hasVerifiedTenantOnlyContext(context)
      ? backend.run(context, observe).pipe(Effect.withSpan('OutboxWorker.tenantScope'))
      : Effect.fail(invalid()),
});

interface ScopeSettingRow extends Record<string, unknown> {
  readonly legal_entity_id: string;
  readonly tenant_id: string;
}

const ownerScope = (
  transaction: CoreTransaction,
  context: OutboxWorkerHandlerContext,
): Readonly<{ close: () => void; scope: OutboxWorkerTenantScopeView }> => {
  const delegate = scopedRoutineInvokerFromTransaction(
    (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
    { tenantId: context.tenantId },
  );
  const capabilities = lifetimeBoundOutboxWorkerOwnerCapabilities(
    delegate,
    outboxWorkerCompletionPublisherFor({
      context,
      legalEntityId: null,
      persist: persistOutboxWorkerCompletion(transaction),
    }),
    (input) => readWorkerWorkloadPrincipalEligibility(transaction, context.tenantId, input),
    (input) =>
      readOriginalActionInvocationFacts(
        transaction,
        context.tenantId,
        input,
        `job:${context.workerKey}:run:${context.deliveryId}`,
      ),
  );
  return Object.freeze({
    close: capabilities.close,
    scope: Object.freeze({
      completionPublisher: capabilities.completionPublisher,
      readOriginalActionInvocation: capabilities.readOriginalActionInvocation,
      readWorkloadPrincipalEligibility: capabilities.readWorkloadPrincipalEligibility,
      routineInvoker: capabilities.routineInvoker,
      tenantId: context.tenantId,
    }),
  });
};

const makePostgresOutboxWorkerTenantScopeBackend = (database: {
  readonly executor: CoreDatabaseExecutor;
}): OutboxWorkerTenantScopeBackend => ({
  run: <OwnerError, OwnerRequirements>(
    context: OutboxWorkerHandlerContext,
    observe: (scope: OutboxWorkerTenantScopeView) => Effect.Effect<void, OwnerError, OwnerRequirements>,
  ): Effect.Effect<void, OwnerError | OutboxWorkerTenantScopeError, OwnerRequirements> =>
    database.executor
      .transaction(
        Effect.fn('OutboxWorkerTenantScope.transaction')(function* runTenantScopeTransaction(
          transaction: CoreTransaction,
        ) {
          yield* lockApplicationCompositionAuthority(transaction, context.compositionRevision, 'worker').pipe(
            Effect.mapError(unavailable),
          );
          const settings = yield* transaction
            .execute<ScopeSettingRow>(
              sql`
                select
                  set_config('ontos.tenant_id', ${context.tenantId}, true) as tenant_id,
                  set_config('ontos.legal_entity_id', '', true) as legal_entity_id
              `,
              'objects',
            )
            .pipe(Effect.mapError(unavailable));
          const [setting] = settings;
          const [tenant] = yield* transaction
            .select({ status: tenants.status, tenantId: tenants.tenantId })
            .from(tenants)
            .where(eq(tenants.tenantId, context.tenantId))
            .limit(1)
            .pipe(Effect.mapError(unavailable));
          if (
            setting?.tenant_id !== context.tenantId ||
            setting.legal_entity_id !== '' ||
            tenant?.tenantId !== context.tenantId ||
            !tenantStatuses.some((status) => status === tenant.status)
          ) {
            return yield* unavailable();
          }
          const owned = ownerScope(transaction, context);
          return yield* observe(owned.scope).pipe(
            withTrustedClock(transaction),
            Effect.ensuring(Effect.sync(owned.close)),
          );
        }),
      )
      .pipe(Effect.mapError((failure) => (Schema.is(SqlError)(failure) ? unavailable(failure) : failure))),
});

export const OutboxWorkerTenantScopeLive = Layer.effect(
  OutboxWorkerTenantScope,
  CoreDatabase.pipe(
    Effect.map((database) => makeOutboxWorkerTenantScope(makePostgresOutboxWorkerTenantScopeBackend(database))),
  ),
);
