import {
  defineScopedRoutine,
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
} from '@app/core-runtime';
import type { ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { readVerifiedGatewayRouteScope } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option, Schema } from 'effect';

import { CustomerExportScanRowSchema } from '../../shared/domain/customer-profile-export-candidate.ts';
import type { CustomerExportCandidate } from '../../shared/domain/customer-profile-export-candidate.ts';

export const customerExportPageUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current company customer export is unavailable',
    }),
    'cause',
    { value: cause },
  );
/** An owner refused the export for want of current authority. A repeat of the same read cannot cure it. */
export const customerExportPageDenied = (cause?: unknown) =>
  Object.defineProperty(
    new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'No current authority covers this company customer export',
    }),
    'cause',
    { value: cause },
  );
const candidatesRoutine = defineScopedRoutine({
  name: 'read_customer_profile_export_candidates',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: CustomerExportScanRowSchema,
  routineKey: 'customer-profile-export.candidates',
  schema: 'commerce_customer_context',
});
const eligibilityRoutine = defineScopedRoutine({
  name: 'read_customer_profile_export_eligibility',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({ eligible: Schema.Boolean }),
  routineKey: 'customer-profile-export.eligibility',
  schema: 'commerce_customer_context',
});

/** Shared by the canonical scan and private native callback, including converted-guest binding revocation. */
export const readCustomerExportEligibility = (
  transaction: ScopedTransactionExecutor,
  profile: CustomerExportCandidate['profileRef'],
) =>
  transaction.invoke(eligibilityRoutine, [profile.resourceId, profile.kind]).pipe(
    Effect.mapError(customerExportPageUnavailable),
    Effect.flatMap(([row]) =>
      row === undefined ? Effect.fail(customerExportPageUnavailable()) : Effect.succeed(row.eligible),
    ),
  );

export type CustomerExportCursor = Pick<CustomerExportCandidate['profileRef'], 'kind' | 'resourceId'>;
export interface CustomerExportWindow {
  readonly candidates: readonly CustomerExportCandidate[];
  readonly next: CustomerExportCursor | undefined;
}
export const customerExportBatchSize = 32;

/** A denied tail still advances the private cursor, never the public offset. */
export const readCustomerExportCandidates = (
  transaction: ScopedTransactionExecutor,
  limit: number,
  after?: CustomerExportCursor,
): Effect.Effect<CustomerExportWindow, ReadHandlerUnavailable> =>
  transaction.invoke(candidatesRoutine, [after === undefined ? { limit } : { after, limit }]).pipe(
    Effect.mapError(customerExportPageUnavailable),
    Effect.map((rows) => {
      const last = rows.at(-1);
      return {
        candidates: rows.flatMap(({ candidate }) => Option.toArray(candidate)),
        next:
          rows.length === limit && last !== undefined
            ? { kind: last.profile_kind, resourceId: last.profile_id }
            : undefined,
      };
    }),
  );

/** One post-remote CCC statement observes eligibility AND the current exact subject for each profile. */
export const readCurrentCustomerExportCandidates = (
  transaction: ScopedTransactionExecutor,
  candidates: readonly CustomerExportCandidate[],
) =>
  transaction
    .invoke(candidatesRoutine, [{ profileIds: candidates.map(({ profileRef }) => profileRef.resourceId) }])
    .pipe(
      Effect.mapError(customerExportPageUnavailable),
      Effect.map((rows) => rows.flatMap(({ candidate }) => Option.toArray(candidate))),
    );

export interface CustomerExportPageServices {
  readonly current: (
    candidates: readonly CustomerExportCandidate[],
  ) => Effect.Effect<readonly CustomerExportCandidate[], ReadHandlerUnavailable>;
  readonly firstWindow: (limit: number) => Effect.Effect<CustomerExportWindow, ReadHandlerUnavailable>;
  readonly scan: (
    after: CustomerExportCursor,
    limit: number,
  ) => Effect.Effect<CustomerExportWindow, ReadHandlerUnavailable>;
}

export const customerExportPageServices: ReadServiceFactory<CustomerExportPageServices> = (transaction, scope) => {
  const route = readVerifiedGatewayRouteScope(scope);
  const native = route?.nativeReadReceiver;
  if (
    scope.authMethod !== 'system' ||
    scope.legalEntityId === undefined ||
    route?.routeKey !== 'adminCustomerExport' ||
    route.tenantId !== scope.tenantId ||
    route.principalId !== scope.principalId ||
    route.legalEntityId !== scope.legalEntityId ||
    native?.originalWorkloadKey !== 'integration.symmy-customer-export' ||
    native.workloadKey !== 'commerce.customer-context.customer-export' ||
    native.enrollmentLegalEntityId !== scope.legalEntityId ||
    native.originalPrincipalId === scope.principalId ||
    route.operations.length !== 1 ||
    route.operations[0]?.entrypointKey !== 'commerce.customer-context.api.customer-profile-export-page' ||
    route.operations[0]?.schemaVersion !== '1'
  ) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Current company customer export receiver is unavailable',
      }),
    );
  }
  return Effect.succeed({
    current: (candidates: readonly CustomerExportCandidate[]) =>
      readCurrentCustomerExportCandidates(transaction, candidates),
    firstWindow: (limit: number) => readCustomerExportCandidates(transaction, limit),
    scan: (after: CustomerExportCursor, limit: number) => readCustomerExportCandidates(transaction, limit, after),
  });
};
