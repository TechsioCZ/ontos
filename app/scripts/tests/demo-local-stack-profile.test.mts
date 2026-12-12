import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Exit, FileSystem, Path } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { n1StorefrontCommand } from '../demo/n1-storefront.mts';
import {
  readN1LocalEnvironment,
  readN1SourceRevision,
  readN1StorefrontEnvironment,
  StackOptions,
} from '../demo/local-stack-config.mts';

const optionsFrom = (settings: Readonly<Record<string, string>>) =>
  StackOptions.parse(ConfigProvider.fromUnknown(settings));

it.effect('retains the Sales startup defaults', () =>
  Effect.gen(function* salesDefaults() {
    expect(yield* optionsFrom({})).toMatchObject({ profile: 'sales', reset: true });
    expect((yield* optionsFrom({})).verticals).toBeUndefined();
  }),
);

it.effect('starts the existing N1 fixture without resetting or omitting its backend owners', () =>
  Effect.gen(function* n1Defaults() {
    const options = yield* optionsFrom({ DEMO_PROFILE: 'n1' });
    expect(options).toMatchObject({ profile: 'n1', reset: false });
    expect(options.verticals).toEqual(
      expect.arrayContaining([
        'party-registry',
        'merchandise',
        'commerce-customer-context',
        'commerce-market-catalog',
        'commerce-storefront-api',
        'storefront-registry',
        'tax',
      ]),
    );
  }),
);

for (const reset of ['1', 'true']) {
  it.effect(`refuses a reset of existing N1 data: ${JSON.stringify(reset)}`, () =>
    Effect.gen(function* n1ResetRefused() {
      const exit = yield* optionsFrom({ DEMO_PROFILE: 'n1', DEMO_RESET: reset }).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
}

it.effect('keeps N1 data when the reset setting is empty', () =>
  Effect.gen(function* emptyReset() {
    expect((yield* optionsFrom({ DEMO_PROFILE: 'n1', DEMO_RESET: '' })).reset).toBe(false);
  }),
);

it.effect('keeps N1 dependencies when an operator adds another owner', () =>
  Effect.gen(function* additionalOwner() {
    const options = yield* optionsFrom({ DEMO_PROFILE: 'n1', DEMO_VERTICALS: 'communications,tax' });
    expect(options.verticals).toEqual(expect.arrayContaining(['communications', 'merchandise', 'tax']));
    expect(options.verticals?.filter((id) => id === 'tax')).toHaveLength(1);
  }),
);

const tenantId = '70000000-0000-4000-8000-000000000010';
const localShell = 'http://localhost:3020';
const providerCredentialFixture = 'private-provider-credential-fixture';
const storefrontClientId = '72000000-0000-4000-8000-000000000012';
const storefrontClientSecret = 'private-storefront-client-secret-fixture';
const environmentFixture = (shellUrl: string, omittedStorefrontKeys: readonly string[] = []) =>
  Effect.gen(function* profileEnvironmentFixture() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = yield* fs.makeTempDirectoryScoped({ prefix: 'n1-profile-' });
    const backend = {
      COMMERCE_CORE_IDENTITY_BASE_URL: `${shellUrl}/shell-super-app-api`,
      COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: 'http://localhost:3071',
      COMMERCE_PORTAL_AUTH_URL: 'http://localhost:3071',
      COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS: '{}',
      COMMERCE_TENANT_CREDENTIALS: providerCredentialFixture,
      N1_LOCAL_OWNER_PRINCIPAL_ID: '72000000-0000-4000-8000-000000000010',
      ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT: '{}',
      ONTOS_STOREFRONT_ROUTE_LIMITS:
        '{"demo-owner-requests.relay":{"deadlineMillis":10000,"maxBodyBytes":16384,"maxOwnerAttempts":3}}',
    };
    const storefront = {
      COMMERCE_TENANT_CREDENTIALS: backend.COMMERCE_TENANT_CREDENTIALS,
      ONTOS_N1_STOREFRONT_API_KEY: 'private-storefront-credential-fixture',
      ONTOS_SHELL_URL: shellUrl,
      ONTOS_STOREFRONT_CLIENT_ID: storefrontClientId,
      ONTOS_STOREFRONT_CLIENT_SECRET: storefrontClientSecret,
      ONTOS_STOREFRONT_LEGAL_ENTITY_ID: '71000000-0000-4000-8000-000000000010',
      ONTOS_STOREFRONT_TENANT_ID: tenantId,
    };
    const files = { n1BackendEnvPath: 'backend.env', n1StorefrontEnvPath: 'storefront.env' };
    const omitted = new Set(omittedStorefrontKeys);
    for (const [file, settings] of [
      [files.n1BackendEnvPath, backend],
      [files.n1StorefrontEnvPath, storefront],
    ] as const) {
      yield* fs.writeFileString(
        path.join(app, file),
        Object.entries(settings)
          .filter(([key]) => file !== files.n1StorefrontEnvPath || !omitted.has(key))
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      );
    }
    return { app, files };
  });

it.effect('keeps provider credentials out of the storefront process environment', () =>
  Effect.gen(function* separatePrivateEnvironments() {
    const { app, files } = yield* environmentFixture('http://127.0.0.1:3020');
    const { backend, storefront: backendTarget } = yield* readN1LocalEnvironment(app, files);
    expect(backend).toHaveProperty('ONTOS_STOREFRONT_ROUTE_LIMITS');
    expect(Object.hasOwn(backendTarget, 'ONTOS_STOREFRONT_ROUTE_LIMITS')).toBe(false);
    const storefront = yield* readN1StorefrontEnvironment(app, files.n1StorefrontEnvPath);
    expect(backend.COMMERCE_TENANT_CREDENTIALS).toBe(providerCredentialFixture);
    expect(storefront.ONTOS_STOREFRONT_TENANT_ID).toBe(tenantId);
    expect(storefront.ONTOS_STOREFRONT_CLIENT_ID).toBe(storefrontClientId);
    expect(storefront.ONTOS_STOREFRONT_CLIENT_SECRET).toBe(storefrontClientSecret);
    expect(Object.hasOwn(storefront, 'ONTOS_N1_STOREFRONT_API_KEY')).toBe(false);
    expect(Object.hasOwn(storefront, 'COMMERCE_TENANT_CREDENTIALS')).toBe(false);
    expect(Object.hasOwn(backendTarget, 'ONTOS_STOREFRONT_CLIENT_SECRET')).toBe(false);
    expect(Object.hasOwn(backendTarget, 'ONTOS_STOREFRONT_CLIENT_ID')).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

for (const missing of ['ONTOS_STOREFRONT_CLIENT_ID', 'ONTOS_STOREFRONT_CLIENT_SECRET']) {
  it.effect(
    `starts the backend but refuses a legacy frontend key when its registered client is missing ${missing}`,
    () =>
      Effect.gen(function* missingRegisteredClient() {
        const { app, files } = yield* environmentFixture(localShell, [missing]);
        const { storefront } = yield* readN1LocalEnvironment(app, files);
        expect(storefront).toEqual({
          ONTOS_SHELL_URL: localShell,
          ONTOS_STOREFRONT_LEGAL_ENTITY_ID: '71000000-0000-4000-8000-000000000010',
          ONTOS_STOREFRONT_TENANT_ID: tenantId,
        });
        const error = yield* readN1StorefrontEnvironment(app, files.n1StorefrontEnvPath).pipe(Effect.flip);
        expect(error.message).toContain('storefront environment is missing or invalid');
        expect(error.message).not.toContain('private-storefront-credential-fixture');
        expect(error.message).not.toContain(storefrontClientSecret);
        expect(error.message).not.toContain(providerCredentialFixture);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect('refuses a remote backend in the local N1 profile', () =>
  Effect.gen(function* remoteBackendRefused() {
    const { app, files } = yield* environmentFixture('https://example.test');
    const error = yield* readN1LocalEnvironment(app, files).pipe(Effect.flip);
    expect(error.message).toContain('local Shell');
    expect(error.message).not.toContain(providerCredentialFixture);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('fails without an environment file before the stack can stop or reset anything', () =>
  Effect.gen(function* missingEnvironment() {
    const { app, files } = yield* environmentFixture(localShell);
    const error = yield* readN1LocalEnvironment(app, { ...files, n1BackendEnvPath: 'missing.env' }).pipe(Effect.flip);
    expect(error.message).toContain('backend environment is missing or invalid');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('reads a real checkout revision for storefront observability', () =>
  Effect.gen(function* checkoutRevision() {
    const path = yield* Path.Path;
    const app = yield* path.fromFileUrl(new URL('../../', import.meta.url));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const expected = yield* spawner.string(
      ChildProcess.make('git', ['log', '-1', '--format=%H'], {
        cwd: app,
        env: { GIT_CEILING_DIRECTORIES: '' },
        extendEnv: true,
      }),
    );
    const revision = yield* readN1SourceRevision(app);
    expect(revision).toBe(expected.trim());
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('refuses to start storefront observability without a real Git revision', () =>
  Effect.gen(function* missingCheckoutRevision() {
    const fs = yield* FileSystem.FileSystem;
    const app = yield* fs.makeTempDirectoryScoped({ prefix: 'n1-no-revision-' });
    const error = yield* readN1SourceRevision(app).pipe(Effect.flip);
    expect(error.message).toContain('Git HEAD');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('loads standalone frontend configuration without a backend provider file', () =>
  Effect.gen(function* standaloneFrontend() {
    const { app, files } = yield* environmentFixture(localShell);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(path.join(app, files.n1BackendEnvPath));
    const storefront = yield* readN1StorefrontEnvironment(app, files.n1StorefrontEnvPath);
    expect(storefront.ONTOS_STOREFRONT_TENANT_ID).toBe(tenantId);
    expect(Object.hasOwn(storefront, 'COMMERCE_TENANT_CREDENTIALS')).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('runs the native frontend child in its own project directory with the actual revision', () =>
  Effect.gen(function* storefrontWorkingDirectory() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const app = yield* fs.makeTempDirectoryScoped({ prefix: 'n1-launcher-' });
    const directory = path.join(app, 'n1-storefront');
    const outputFile = path.join(app, 'launcher-proof.json');
    const next = path.join(directory, 'node_modules/next/dist/bin/next');
    yield* fs.makeDirectory(path.dirname(next), { recursive: true });
    yield* fs.writeFileString(
      next,
      'require("node:fs").writeFileSync(process.env.N1_LAUNCHER_PROOF_PATH, JSON.stringify({ cwd: process.cwd(), revision: process.env.GITHUB_SHA, edge: process.env.ONTOS_STOREFRONT_API_URL, args: process.argv.slice(2) }));',
    );
    const revision = 'a'.repeat(40);
    const child = yield* spawner.spawn(n1StorefrontCommand(app, { N1_LAUNCHER_PROOF_PATH: outputFile }, revision));
    expect(yield* child.exitCode).toBe(0);
    const output = yield* fs.readFileString(outputFile);
    expect(JSON.parse(output)).toEqual({
      args: ['dev', '--webpack', '--hostname', '127.0.0.1', '--port', '3071'],
      cwd: directory,
      edge: 'http://127.0.0.1:4134',
      revision,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
