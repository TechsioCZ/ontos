import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option } from 'effect';

import type { PortalAuthTrustedScopeService } from './trusted-scope.ts';

/**
 * WHO may read Auth's owner answers about an issuance (#1632, #1633). Core's gate admits the declared workload key, but a
 * principal that merely HOLDS that key (the person or integration that started the delivery, or anyone granted the Read) passes
 * the gate as itself too, so the handler is the barrier: only the Communications module calling as the exact registered
 * workload of the Read, in the Tenant of this realm. Auth's issuances name no Tenant, so the realm's trusted Tenant is theirs.
 */
export interface CommunicationsReaderRule {
  /** The exact delivery the call must come from; absent when any admitted Communications operation may ask. */
  readonly worker?: { readonly moduleKey: string; readonly workerKey: string };
  readonly workloadKey: string;
}

const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'Only the registered Communications workload of this realm may read this Portal Auth answer',
  });

const realmUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The Tenant of this Portal Auth realm cannot be established',
    }),
    'cause',
    { configurable: true, value: cause },
  );

export const isReaderOf = (scope: OperationalScope, rule: CommunicationsReaderRule) => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    workload !== undefined &&
    workload.sourceAppId === 'communications' &&
    workload.workloadKey === rule.workloadKey &&
    workload.recovery === undefined &&
    (rule.worker === undefined ||
      (workload.sourceMode === 'worker' &&
        workload.workerModuleKey === rule.worker.moduleKey &&
        workload.workerKey === rule.worker.workerKey))
  );
};

export const admitCommunicationsReader = Effect.fn('PortalAuthCommunicationsReader.admit')(function* admit(
  scope: OperationalScope,
  rule: CommunicationsReaderRule,
  trustedScope: Option.Option<PortalAuthTrustedScopeService>,
): Effect.fn.Return<void, ReadHandlerUnavailable | ReadPermissionDenied> {
  if (!isReaderOf(scope, rule)) {
    return yield* denied();
  }
  if (Option.isNone(trustedScope)) {
    return yield* realmUnavailable('the realm names no trusted Tenant');
  }
  const realm = yield* trustedScope.value.current.pipe(Effect.mapError(realmUnavailable));
  return realm.tenantId === scope.tenantId ? yield* Effect.void : yield* denied();
});
