/// <reference types="node" />
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

import { APP_ENV_PATH } from '@app/core-runtime/workspace-environment';
import { web } from '@e2e-dev/web';
import { defineConfig } from 'e2e';
import { Result, Schema } from 'effect';

import { devServers } from './tests/e2e/dev-servers.ts';

/*
 * The browser tests of the Shell over its own development servers: the Shell, the two native owners whose pages it
 * federates, and the fixture that publishes their composition once all three answer.
 */
const nodeFileSystem = process.getBuiltinModule('node:fs');
const nodeProcess = process.getBuiltinModule('node:process');
const nodeUtilities = process.getBuiltinModule('node:util');
const fileConfig = nodeFileSystem.existsSync(APP_ENV_PATH)
  ? Result.getOrThrow(Result.try(() => nodeUtilities.parseEnv(nodeFileSystem.readFileSync(APP_ENV_PATH, 'utf-8'))))
  : {};
const PortSchema = Schema.optionalKey(
  Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ maximum: 65_535, minimum: 1 }))),
);
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({ SHELL_E2E_COMPOSITION_PORT: PortSchema, SHELL_SUPER_APP_PORT: PortSchema }),
  )({ ...fileConfig, ...nodeProcess.env }),
);
const port = settings.SHELL_SUPER_APP_PORT ?? 3020;
const origin = `http://127.0.0.1:${port}`;
const compositionPort = settings.SHELL_E2E_COMPOSITION_PORT ?? 3021;
const activeCompositionUrl = `http://127.0.0.1:${compositionPort}/active`;
const compositionEnvironment = {
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN: '',
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: activeCompositionUrl,
  SHELL_E2E_COMPOSITION_PORT: String(compositionPort),
  SHELL_SUPER_APP_PORT: String(port),
};
const directory = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const owner = (name: string, readyUrl: string) => ({
  args: ['dev'],
  cwd: directory(`../../verticals/${name}`),
  env: { ...compositionEnvironment, ULTRAMODERN_MF_DEV_ORIGIN: origin },
  executable: 'pnpm',
  readyUrl,
});

export default defineConfig({
  // The authentication fixture's teardown archives both of its tenants and reconciles their access.
  cleanupTimeout: 60_000,
  fullyParallel: true,
  output: 'test-results/shell',
  reporters: ['list'],
  retries: 0,
  services: {
    servers: devServers(
      [
        owner('inventory', 'http://127.0.0.1:4110/inventory-api/inventory/readiness'),
        owner('party-registry', 'http://127.0.0.1:4102/party-registry-api/party-registry/readiness'),
        {
          args: ['dev'],
          cwd: directory('.'),
          env: compositionEnvironment,
          executable: 'pnpm',
          readyUrl: `${origin}/en`,
        },
      ],
      { shutdownTimeout: 20_000, startupTimeout: 180_000 },
    ),
    // Stopped first: closing the published composition still reads the servers.
    composition: devServers(
      [
        {
          args: [fileURLToPath(new URL('tests/e2e/composition-fixture.mts', import.meta.url))],
          cwd: directory('.'),
          env: compositionEnvironment,
          executable: 'node',
          readyUrl: activeCompositionUrl,
        },
      ],
      { shutdownTimeout: 40_000, startupTimeout: 60_000 },
    ),
  },
  targets: [{ app: { url: origin }, engine: web(), name: 'chromium' }],
  tests: 'tests/e2e/*.spec.ts',
  timeout: 60_000,
  workers: Math.max(1, availableParallelism() - 1),
});
