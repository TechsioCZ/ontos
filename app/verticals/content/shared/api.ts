import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
// </generated-governed-http-api-imports>

export type OperationContext = MicroVerticalOperationContext;

export const contentMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type ContentMarker = typeof contentMarkerSchema.Type;

export const contentReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: contentMarkerSchema,
});
export type ContentReadiness = typeof contentReadinessSchema.Type;

export const contentFoundationApi = HttpApi.make('ContentApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/content/readiness', { success: contentReadinessSchema }),
  ),
);
export const contentApi = HttpApi.make('ContentApi')
  .addHttpApi(contentFoundationApi)
  // <generated-governed-http-api-additions>
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const contentOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'ContentApi:content:readiness',
    routePath: '/content/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const contentApiContract = {
  apiPrefix: '/content-api',
  basePath: '/content-api/content',
  ownerId: 'content',
  readinessPath: '/content-api/content/readiness',
} as const;
