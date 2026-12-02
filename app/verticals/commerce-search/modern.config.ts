import { bffPlugin } from '@modern-js/plugin-bff-build-extensions';
import { defineConfig, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';

export default defineConfig(
  presetUltramodernWorkspace(
    {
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
      appId: 'commerce-search',
      from: import.meta.url,
    },
  ),
);
