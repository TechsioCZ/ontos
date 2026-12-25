import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';

// <generated-governed-http-api-imports>
import { CollectionCapabilityApi } from './apis/collection-capability.ts';
import { ConfigureMethodActionApi } from './apis/configure-method-action.ts';
import { ConfigureProviderActionApi } from './apis/configure-provider-action.ts';
import { DeliveryCheckoutApi } from './apis/delivery-checkout.ts';
import { DeliveryConfigurationApi } from './apis/delivery-configuration.ts';
import { DeliveryHealthApi } from './apis/delivery-health.ts';
import { PickupDirectoryApi } from './apis/pickup-directory.ts';
// </generated-governed-http-api-imports>

export const deliveryMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type DeliveryMarker = typeof deliveryMarkerSchema.Type;

export const deliveryReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: deliveryMarkerSchema,
});
export type DeliveryReadiness = typeof deliveryReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const deliveryFoundationApi = HttpApi.make('DeliveryApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/delivery/readiness', {
      success: deliveryReadinessSchema,
    }),
  ),
);

export const deliveryApi = HttpApi.make('DeliveryApi')
  .addHttpApi(deliveryFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(CollectionCapabilityApi)
  .addHttpApi(ConfigureMethodActionApi)
  .addHttpApi(ConfigureProviderActionApi)
  .addHttpApi(DeliveryCheckoutApi)
  .addHttpApi(DeliveryConfigurationApi)
  .addHttpApi(DeliveryHealthApi)
  .addHttpApi(PickupDirectoryApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const deliveryOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'DeliveryApi:delivery:readiness',
    routePath: '/delivery/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const deliveryApiContract = {
  apiPrefix: '/delivery-api',
  basePath: '/delivery-api/delivery',
  ownerId: 'delivery',
  readinessPath: '/delivery-api/delivery/readiness',
} as const;
