import type { OperationalScope } from '@app/core-runtime';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { guestProjectionJobKey, guestProjectionSourceWorkloads } from './guest-projection-requirements.ts';

/** The exact Customer Context read a discovery build workload was admitted for. */
export interface DiscoveryBuildRead {
  readonly declarationKey: string;
  readonly entrypointKey: string;
  readonly schemaVersion: string;
}

/** The Tenant and selling Legal Entity a verified build workload is scoped to. Never taken from a payload. */
export interface DiscoveryBuildSeller {
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

/**
 * The seller scope of a Search or Assortment discovery build worker admitted for exactly `read`, or null for any
 * other caller. Shared by every build-time discovery read of Customer Context (Guest basis, B2B basis, B2B enrolment).
 */
export const verifiedDiscoveryBuildSeller = (
  scope: OperationalScope,
  read: DiscoveryBuildRead,
): DiscoveryBuildSeller | null => {
  const workload = readVerifiedGatewayWorkload(scope);
  if (
    scope.authMethod !== 'system' ||
    workload === undefined ||
    readVerifiedGatewayCompositionRevision(scope) === undefined ||
    workload.declarationKey !== read.declarationKey ||
    workload.entrypointKey !== read.entrypointKey ||
    workload.jobKey !== guestProjectionJobKey ||
    workload.legalEntityId === undefined ||
    workload.legalEntityId !== scope.legalEntityId ||
    workload.legalEntityScope !== 'required' ||
    workload.recovery !== undefined ||
    workload.schemaVersion !== read.schemaVersion ||
    workload.sourceMode !== 'worker' ||
    workload.workerKey !== guestProjectionJobKey ||
    !Object.entries(guestProjectionSourceWorkloads).some(
      ([appId, workloadKey]) => workload.sourceAppId === appId && workload.workloadKey === workloadKey,
    )
  ) {
    return null;
  }
  return { sellingLegalEntityId: workload.legalEntityId, tenantId: scope.tenantId };
};
