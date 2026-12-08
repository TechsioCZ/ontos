import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';

export const backendFederationContract = {
  compatibility: {
    build: ultramodernApiMarker.build,
    contractVersion: 'microvertical-server-effect-v1',
    nodeAdapterVersion: 'backend-mf-effect-v2',
    packageName: ultramodernApiMarker.packageName,
    sourceRevision: ultramodernApiMarker.sourceRevision,
    unitId: ultramodernApiMarker.unitId,
  },
  contractVersion: 'microvertical-server-effect-v1',
  executionSurfaces: ['node-mf-runtime'],
  exposes: ['./effect-api'],
  name: 'verticalCommerceStorefrontApiBackend',
  nodeAdapterVersion: 'backend-mf-effect-v2',
  openapiPath: '/commerce-storefront-api-api/openapi.json',
  readinessPath: '/commerce-storefront-api-api/commerce-storefront-api/readiness',
  role: 'microvertical-server',
  runtimeFramework: 'effect',
  strictEffectApproach: true,
} as const;

export { default, default as runtime } from './index.ts';
export {
  commerceStorefrontApiApi as api,
  commerceStorefrontApiApiContract as contract,
  commerceStorefrontApiOperationContexts as operationContexts,
} from '../shared/api.ts';
