import { commerceStorefrontApiApi } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';

export const backendFederationContract = {
  compatibility: {
    build: ultramodernApiMarker.build,
    contractVersion: 'microvertical-server-effect-v1',
    nodeAdapterVersion: 'backend-mf-effect-v2',
    packageName: '@app/commerce-storefront-api',
    sourceRevision: ultramodernApiMarker.sourceRevision,
    unitId: ultramodernApiMarker.unitId,
  },
  executionSurfaces: ['node-mf-runtime'],
  exposes: ['./effect-api'],
  name: 'verticalCommerceStorefrontApiBackend',
  openapiPath: '/commerce-storefront-api-api/openapi.json',
  readinessPath: '/commerce-storefront-api-api/commerce-storefront-api/readiness',
  role: 'microvertical-server',
  runtimeFramework: 'effect',
  strictEffectApproach: true,
} as const;

export { default, default as runtime } from './index.ts';
export {
  commerceStorefrontApiApiContract as contract,
  commerceStorefrontApiOperationContexts as operationContexts,
} from '../shared/api.ts';
export const api: unknown = commerceStorefrontApiApi;
