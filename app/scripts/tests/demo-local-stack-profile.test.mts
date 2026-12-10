import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Exit, FileSystem, Path } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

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
const providerCredentialFixture = 'private-provider-credential-fixture';
const environmentFixture = (shellUrl: string) =>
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
    };
    const storefront = {
      COMMERCE_TENANT_CREDENTIALS: backend.COMMERCE_TENANT_CREDENTIALS,
      ONTOS_N1_STOREFRONT_API_KEY: 'private-storefront-credential-fixture',
      ONTOS_SHELL_URL: shellUrl,
      ONTOS_STOREFRONT_LEGAL_ENTITY_ID: '71000000-0000-4000-8000-000000000010',
      ONTOS_STOREFRONT_TENANT_ID: tenantId,
    };
    const files = { n1BackendEnvPath: 'backend.env', n1StorefrontEnvPath: 'storefront.env' };
    for (const [file, settings] of [
      [files.n1BackendEnvPath, backend],
      [files.n1StorefrontEnvPath, storefront],
    ] as const) {
      yield* fs.writeFileString(
        path.join(app, file),
        Object.entries(settings)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      );
    }
    return { app, files };
  });

it.effect('keeps provider credentials out of the storefront process environment', () =>
  Effect.gen(function* separatePrivateEnvironments() {
    const { app, files } = yield* environmentFixture('http://127.0.0.1:3020');
    const { backend, storefront } = yield* readN1LocalEnvironment(app, files);
    expect(backend.COMMERCE_TENANT_CREDENTIALS).toBe(providerCredentialFixture);
    expect(storefront.ONTOS_STOREFRONT_TENANT_ID).toBe(tenantId);
    expect(Object.hasOwn(storefront, 'COMMERCE_TENANT_CREDENTIALS')).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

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
    const { app, files } = yield* environmentFixture('http://localhost:3020');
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

it.effect('keeps N1 owners and preserved data when the frontend runs in the Windows checkout', () =>
  Effect.gen(function* externalFrontend() {
    const options = yield* optionsFrom({ DEMO_PROFILE: 'n1', N1_LOCAL_FRONTEND_MODE: 'external' });
    expect(options).toMatchObject({ n1FrontendMode: 'external', reset: false });
    expect(options.verticals).toContain('merchandise');
  }),
);

it.effect('rejects an unknown frontend mode before stopping the stack', () =>
  Effect.gen(function* invalidFrontendMode() {
    const exit = yield* optionsFrom({ DEMO_PROFILE: 'n1', N1_LOCAL_FRONTEND_MODE: 'unknown' }).pipe(Effect.exit);
    expect(Exit.isFailure(exit)).toBe(true);
  }),
);

it.effect('loads standalone frontend configuration without a backend provider file', () =>
  Effect.gen(function* standaloneFrontend() {
    const { app, files } = yield* environmentFixture('http://localhost:3020');
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(path.join(app, files.n1BackendEnvPath));
    const storefront = yield* readN1StorefrontEnvironment(app, files.n1StorefrontEnvPath);
    expect(storefront.ONTOS_STOREFRONT_TENANT_ID).toBe(tenantId);
    expect(Object.hasOwn(storefront, 'COMMERCE_TENANT_CREDENTIALS')).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
