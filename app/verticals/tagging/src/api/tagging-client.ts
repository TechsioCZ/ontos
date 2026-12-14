// Public readiness transport; business operations retain their governed generated clients.
import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { taggingFoundationApi, taggingApiContract } from '../../shared/api.ts';

const readinessClient = Effect.cached(
  makeEffectHttpApiClient(taggingFoundationApi, { baseUrl: taggingApiContract.apiPrefix }),
);
export const getTaggingReadiness = Effect.fn('Tagging.readiness')(function* readiness() {
  const cached = yield* readinessClient;
  const client = yield* cached;
  return yield* client.foundation.readiness({});
});

// <generated-action-http-client-exports>
export { executeApplyCommand, executeApplyCommandWithAuthorization } from './apply-command-action-client.ts';
export type { ApplyCommandActionClientOptions } from './apply-command-action-client.ts';
export { executeUpdateTag, executeUpdateTagWithAuthorization } from './update-tag-action-client.ts';
export type { UpdateTagActionClientOptions } from './update-tag-action-client.ts';
export { executeDeleteTag, executeDeleteTagWithAuthorization } from './delete-tag-action-client.ts';
export type { DeleteTagActionClientOptions } from './delete-tag-action-client.ts';
export { executeAssignTag, executeAssignTagWithAuthorization } from './assign-tag-action-client.ts';
export type { AssignTagActionClientOptions } from './assign-tag-action-client.ts';
export { executeUnassignTag, executeUnassignTagWithAuthorization } from './unassign-tag-action-client.ts';
export type { UnassignTagActionClientOptions } from './unassign-tag-action-client.ts';
// </generated-action-http-client-exports>

// <generated-module-api-client-exports>
export { executeRecords, executeRecordsWithAuthorization } from './records-client.ts';
export type { RecordsClientOptions } from './records-client.ts';
export { executeTagDetail, executeTagDetailWithAuthorization } from './tag-detail-client.ts';
export type { TagDetailClientOptions } from './tag-detail-client.ts';
// </generated-module-api-client-exports>
