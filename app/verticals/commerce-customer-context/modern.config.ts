import { defineConfig, presetUltramodernWorkspace } from '@modern-js/ultramodern-app-tools';
import { bffPlugin } from '@modern-js/plugin-bff-build-extensions';
import { createWorkspaceModernConfig } from '../../packages/shared-contracts/tooling/modern-config.ts';

const appId = 'commerce-customer-context';

export const commerceConfig = presetUltramodernWorkspace(
  {
    ...createWorkspaceModernConfig({
      appId,
      // Portal verification, recovery and step-up mail.
      headless: true,
      moduleUrl: import.meta.url,
    }),
    bff: {
      effect: {
        entry: './api/index',
        openapi: { path: '/openapi.json' },
        strictEffectApproach: true,
      },
      prefix: '/commerce-customer-context-api',
      runtimeFramework: 'effect',
    },
    plugins: [bffPlugin()],
  },
  { appId, from: import.meta.url },
);

export default defineConfig(commerceConfig);
