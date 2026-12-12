import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalReadiness, MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { ApplyCommandActionApi } from './apis/apply-command-action.ts';
import { AssignTagActionApi } from './apis/assign-tag-action.ts';
import { DeleteTagActionApi } from './apis/delete-tag-action.ts';
import { RecordsApi } from './apis/records.ts';
import { TagDetailApi } from './apis/tag-detail.ts';
import { UnassignTagActionApi } from './apis/unassign-tag-action.ts';
import { UpdateTagActionApi } from './apis/update-tag-action.ts';
// </generated-governed-http-api-imports>

export type TaggingReadiness = MicroVerticalReadiness;
export const taggingMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export const taggingReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: taggingMarkerSchema,
});

export type OperationContext = MicroVerticalOperationContext;

export const taggingFoundationApi = HttpApi.make('TaggingApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/tagging/readiness', { success: taggingReadinessSchema }),
  ),
);

export const taggingApi = HttpApi.make('TaggingApi')
  .addHttpApi(taggingFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ApplyCommandActionApi)
  .addHttpApi(AssignTagActionApi)
  .addHttpApi(DeleteTagActionApi)
  .addHttpApi(RecordsApi)
  .addHttpApi(TagDetailApi)
  .addHttpApi(UnassignTagActionApi)
  .addHttpApi(UpdateTagActionApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const taggingOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'TaggingApi:foundation:readiness',
    routePath: '/tagging/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const taggingApiContract = {
  apiPrefix: '/tagging-api',
  basePath: '/tagging-api/tagging',
  ownerId: 'tagging',
  readinessPath: '/tagging-api/tagging/readiness',
} as const;
