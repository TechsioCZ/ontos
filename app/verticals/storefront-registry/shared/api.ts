import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { identity } from 'effect';
// <generated-governed-http-api-imports>
import { ChangeStorefrontAddressActionApi } from './apis/change-storefront-address-action.ts';
import { ChangeStorefrontLanguageActionApi } from './apis/change-storefront-language-action.ts';
import { ClaimStorefrontHostActionApi } from './apis/claim-storefront-host-action.ts';
import { CurrentStorefrontApplicationApi } from '@app/storefront-registry-contracts/current-storefront-application';
import { ListStorefrontApplicationsApi } from './apis/list-storefront-applications.ts';
import { ManageStorefrontReaderActionApi } from './apis/manage-storefront-reader-action.ts';
import { RegisterStorefrontApplicationActionApi } from './apis/register-storefront-application-action.ts';
import { RegisterStorefrontClientBindingActionApi } from './apis/register-storefront-client-binding-action.ts';
import { ReleaseStorefrontHostActionApi } from './apis/release-storefront-host-action.ts';
import { ResolveStorefrontClientBindingApi } from '@app/storefront-registry-contracts/resolve-storefront-client-binding';
import { ReviseStorefrontApplicationActionApi } from './apis/revise-storefront-application-action.ts';
import { RevokeStorefrontClientBindingActionApi } from './apis/revoke-storefront-client-binding-action.ts';
import { StorefrontAddressesApi } from '@app/storefront-url-contracts/storefront-addresses';
import { StorefrontApplicationHostsApi } from '@app/storefront-registry-contracts/storefront-application-hosts';
import { StorefrontApplicationsApi } from './apis/storefront-applications.ts';
import { TransferStorefrontHostActionApi } from './apis/transfer-storefront-host-action.ts';
import { SetStorefrontDispatchTimeActionApi } from './apis/set-storefront-dispatch-time-action.ts';
import { StorefrontDispatchTimeApi } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { VerifyCurrentStorefrontApplicationV1Api } from '@app/storefront-registry-contracts/verify-current-storefront-application-v1';
// </generated-governed-http-api-imports>

export const storefrontRegistryMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type StorefrontRegistryMarker = typeof storefrontRegistryMarkerSchema.Type;

export const storefrontRegistryReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: storefrontRegistryMarkerSchema,
});
export type StorefrontRegistryReadiness = typeof storefrontRegistryReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const storefrontRegistryFoundationApi = HttpApi.make('StorefrontRegistryApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/storefront-registry/readiness', {
      success: storefrontRegistryReadinessSchema,
    }),
  ),
);

export const storefrontRegistryApi = HttpApi.make('StorefrontRegistryApi')
  .addHttpApi(storefrontRegistryFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ChangeStorefrontAddressActionApi)
  .addHttpApi(ChangeStorefrontLanguageActionApi)
  .addHttpApi(ClaimStorefrontHostActionApi)
  .addHttpApi(CurrentStorefrontApplicationApi)
  .addHttpApi(ListStorefrontApplicationsApi)
  .addHttpApi(ManageStorefrontReaderActionApi)
  .addHttpApi(RegisterStorefrontApplicationActionApi)
  .addHttpApi(RegisterStorefrontClientBindingActionApi)
  .addHttpApi(ReleaseStorefrontHostActionApi)
  .addHttpApi(ResolveStorefrontClientBindingApi)
  .addHttpApi(ReviseStorefrontApplicationActionApi)
  .addHttpApi(RevokeStorefrontClientBindingActionApi)
  .addHttpApi(StorefrontAddressesApi)
  .addHttpApi(StorefrontApplicationHostsApi)
  .addHttpApi(StorefrontApplicationsApi)
  .addHttpApi(TransferStorefrontHostActionApi)
  .addHttpApi(SetStorefrontDispatchTimeActionApi)
  .addHttpApi(StorefrontDispatchTimeApi)
  .addHttpApi(VerifyCurrentStorefrontApplicationV1Api)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const storefrontRegistryOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'StorefrontRegistryApi:storefrontRegistry:readiness',
    routePath: '/storefront-registry/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const storefrontRegistryApiContract = {
  apiPrefix: '/storefront-registry-api',
  basePath: '/storefront-registry-api/storefront-registry',
  ownerId: 'storefront-registry',
  readinessPath: '/storefront-registry-api/storefront-registry/readiness',
} as const;
