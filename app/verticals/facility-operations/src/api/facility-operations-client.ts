// Public readiness transport; business operations retain their governed generated clients.
import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { facilityOperationsFoundationApi, facilityOperationsApiContract } from '../../shared/api.ts';

const readinessClient = Effect.cached(
  makeEffectHttpApiClient(facilityOperationsFoundationApi, { baseUrl: facilityOperationsApiContract.apiPrefix }),
);
export const getFacilityOperationsReadiness = Effect.fn('FacilityOperations.readiness')(function* readiness() {
  const cached = yield* readinessClient;
  const client = yield* cached;
  return yield* client.foundation.readiness({});
});

// <generated-action-http-client-exports>
export { executeApplyCommand, executeApplyCommandWithAuthorization } from './apply-command-action-client.ts';
export type { ApplyCommandActionClientOptions } from './apply-command-action-client.ts';
export {
  executeUpdatePersonalAgenda,
  executeUpdatePersonalAgendaWithAuthorization,
} from './update-personal-agenda-action-client.ts';
export type { UpdatePersonalAgendaActionClientOptions } from './update-personal-agenda-action-client.ts';
// </generated-action-http-client-exports>

// <generated-module-api-client-exports>
export { executeAssetDetail, executeAssetDetailWithAuthorization } from './asset-detail-client.ts';
export type { AssetDetailClientOptions } from './asset-detail-client.ts';
export { executeDeviceDetail, executeDeviceDetailWithAuthorization } from './device-detail-client.ts';
export type { DeviceDetailClientOptions } from './device-detail-client.ts';
export { executeDocumentDetail, executeDocumentDetailWithAuthorization } from './document-detail-client.ts';
export type { DocumentDetailClientOptions } from './document-detail-client.ts';
export { executeMeterDetail, executeMeterDetailWithAuthorization } from './meter-detail-client.ts';
export type { MeterDetailClientOptions } from './meter-detail-client.ts';
export { executeRecords, executeRecordsWithAuthorization } from './records-client.ts';
export type { RecordsClientOptions } from './records-client.ts';
// </generated-module-api-client-exports>
