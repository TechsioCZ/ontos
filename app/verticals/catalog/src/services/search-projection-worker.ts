import type { OperationalScope } from '@app/core-runtime';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';

const searchApp = 'commerce-search';
export const searchProjectionWorkload = 'commerce.search.discovery-projection';
const searchProjectionJob = 'commerce.search.run-search-projection-work';
/** Only the Search projection worker of its own job, seller-scoped; no actor or Guest subject is admitted. */
export const admitsSearchProjectionWorker = (
  scope: OperationalScope,
  declarationKey: string,
  { entrypointKey, schemaVersion }: { readonly entrypointKey: string; readonly schemaVersion: string },
): boolean => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    scope.authMethod === 'system' &&
    scope.trustedStorefrontId === undefined &&
    readVerifiedGatewayCompositionRevision(scope) !== undefined &&
    workload !== undefined &&
    workload.workloadKey === searchProjectionWorkload &&
    workload.sourceAppId === searchApp &&
    workload.workerKey === searchProjectionJob &&
    workload.jobKey === searchProjectionJob &&
    workload.sourceMode === 'worker' &&
    workload.recovery === undefined &&
    workload.legalEntityScope === 'required' &&
    workload.legalEntityId !== undefined &&
    workload.legalEntityId === scope.legalEntityId &&
    workload.declarationKey === declarationKey &&
    workload.entrypointKey === entrypointKey &&
    workload.schemaVersion === schemaVersion
  );
};
