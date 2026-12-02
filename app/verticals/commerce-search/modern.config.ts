import { bffPlugin } from '@modern-js/plugin-bff-build-extensions';
import { defineConfig, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';

import { createWorkspaceModernConfig } from '../../packages/shared-contracts/tooling/modern-config.ts';

const appId = 'commerce-search';

export default defineConfig(
  presetUltramodernWorkspace(
    {
      ...createWorkspaceModernConfig({
        appId,
        cloudflareHyperdrives: [],
        headless: true,
        moduleUrl: import.meta.url,
      }),
      bff: {
        effect: {
          entry: './api/index',
          openapi: {
            path: '/openapi.json',
          },

          strictEffectApproach: true,
        },
        prefix: '/commerce-search-api',
        runtimeFramework: 'effect',
      },
      plugins: [bffPlugin()],
    },
    {
      appId,
      from: import.meta.url,
    },
  ),
);
