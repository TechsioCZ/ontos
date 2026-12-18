import { channelPublicationApi } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';

export const backendFederationContract = {
  compatibility: {
    build: ultramodernApiMarker.build,
    contractVersion: 'microvertical-server-effect-v1',
    nodeAdapterVersion: 'backend-mf-effect-v2',
    packageName: '@app/channel-publication',
    sourceRevision: ultramodernApiMarker.sourceRevision,
    unitId: ultramodernApiMarker.unitId,
  },
  executionSurfaces: ['node-mf-runtime'],
  exposes: ['./effect-api'],
  name: 'verticalChannelPublicationBackend',
  openapiPath: '/channel-publication-api/openapi.json',
  readinessPath: '/channel-publication-api/channel-publication/readiness',
  role: 'microvertical-server',
  runtimeFramework: 'effect',
  strictEffectApproach: true,
} as const;

export { default, default as runtime } from './index.ts';
export {
  channelPublicationApiContract as contract,
  channelPublicationOperationContexts as operationContexts,
} from '../shared/api.ts';
export const api: unknown = channelPublicationApi;
