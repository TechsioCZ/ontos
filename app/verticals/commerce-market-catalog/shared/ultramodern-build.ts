import { resolveUltramodernBuildArtifact } from '@modern-js/backend-federation-contracts';

const buildArtifact = {
  deliveryUnit: {
    appId: 'commerce-market-catalog',
    deployProfile: 'cloudflare-ssr-mf-effect-v1',
    kind: 'microvertical-delivery-unit',
    packageName: '@app/commerce-market-catalog',
    schemaVersion: 1,
    sourceRevision: 'workspace',
    unitId: 'app/commerce-market-catalog',
    version: '0.1.0',
    buildMarker: '88750b39ddb7670e',
    build: '88750b39ddb7670e',
  },
  kind: 'ultramodern-build-artifact',
  schemaVersion: 2,
  surfaces: {
    api: {
      appId: 'commerce-market-catalog',
      deployProfile: 'cloudflare-ssr-mf-effect-v1',
      kind: 'microvertical-delivery-unit',
      packageName: '@app/commerce-market-catalog',
      schemaVersion: 1,
      sourceRevision: 'workspace',
      unitId: 'app/commerce-market-catalog',
      version: '0.1.0',
      buildMarker: '88750b39ddb7670e',
      build: '88750b39ddb7670e',
      surface: 'api',
    },
    ui: {
      appId: 'commerce-market-catalog',
      deployProfile: 'cloudflare-ssr-mf-effect-v1',
      kind: 'microvertical-delivery-unit',
      packageName: '@app/commerce-market-catalog',
      schemaVersion: 1,
      sourceRevision: 'workspace',
      unitId: 'app/commerce-market-catalog',
      version: '0.1.0',
      buildMarker: '88750b39ddb7670e',
      build: '88750b39ddb7670e',
      surface: 'ui',
      rendererIdentity: {
        renderer: 'react',
        appId: 'commerce-market-catalog',
        entryName: 'index',
        protocolVersion: 1,
        buildId: '88750b39ddb7670e',
      },
      rendererProfile: {
        renderer: 'react',
        protocolVersion: 1,
        compiler: {
          name: '@rsbuild/plugin-react',
          version: '2.1.1',
        },
        hydration: {
          name: 'react-dom',
          version: '19.3.1',
        },
        router: {
          name: 'react-router',
          version: '8.5.5',
          coreName: 'react-router',
          coreVersion: '8.5.5',
        },
      },
      routerBindings: {
        index: {
          owner: '@modern-js/plugin-tanstack',
          evidence: 'file-routes',
          defaultProvider: {
            framework: 'tanstack',
            name: '@tanstack/react-router',
            version: '1.170.46',
            coreName: '@tanstack/router-core',
            coreVersion: '1.171.39',
          },
          providers: [
            {
              framework: 'tanstack',
              name: '@tanstack/react-router',
              version: '1.170.46',
              coreName: '@tanstack/router-core',
              coreVersion: '1.171.39',
            },
          ],
        },
      },
    },
  },
} as const;

declare const ULTRAMODERN_BUILD_MARKER: string;
declare const ULTRAMODERN_SOURCE_REVISION: string;

const ultramodernBuildArtifact = resolveUltramodernBuildArtifact(buildArtifact, {
  buildMarker: () => ULTRAMODERN_BUILD_MARKER,
  sourceRevision: () => ULTRAMODERN_SOURCE_REVISION,
});

export const ultramodernDeliveryUnit = ultramodernBuildArtifact.deliveryUnit;
const ultramodernUiSurface = ultramodernBuildArtifact.surfaces.ui;
if (ultramodernUiSurface === undefined) {
  throw new Error('Application commerce-market-catalog requires a UI build identity.');
}
export const ultramodernUiMarker = ultramodernUiSurface;
export const ultramodernApiMarker = ultramodernBuildArtifact.surfaces.api;
