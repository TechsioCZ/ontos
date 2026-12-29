import path from 'node:path';

import { ONTOS_MODULE_CONTRACT_PATH } from '@app/core-runtime';
import { NodeHttpServer, NodeServices } from '@effect/platform-node';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { ConfigProvider, Context, Effect, FileSystem, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

import {
  decodeDevelopmentArtifactText,
  developmentDatabaseName,
  DevelopmentCompositionError,
  DevelopmentTopologySchema,
  observeDevelopmentModule,
  validateDevelopmentArtifactUrl,
  validateDevelopmentDatabase,
} from '../development-composition.mts';

const urls = {
  DATABASE_ADMIN_URL: 'postgresql://ontos_admin:admin-secret@127.0.0.1:5432/siampark_demo',
  DATABASE_URL: 'postgresql://ontos_runtime:runtime-secret@127.0.0.1:5432/siampark_demo',
};
const commerceId = 'commerce-customer-context';
const privacyId = 'privacy';
const federationManifestPath = '/mf-manifest.json';
const workspaceRoot = path.resolve(import.meta.dirname, '../../..');
const readTopology = Effect.gen(function* readTopologyEffect() {
  const fs = yield* FileSystem.FileSystem;
  return yield* Schema.decodeEffect(DevelopmentTopologySchema)(
    yield* fs.readFileString(path.join(workspaceRoot, 'topology/reference-topology.json')),
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'decodes the native topology with API-only Commerce and browser Privacy without inventing a UI remote',
    () =>
      Effect.gen(function* decodesMixedTopology() {
        const topology = yield* readTopology;
        const commerce = topology.verticals.find(({ id }) => id === commerceId);
        const privacy = topology.verticals.find(({ id }) => id === privacyId);
        expect(commerce?.surfaceProfile).toBe('api-only');
        expect(commerce).not.toHaveProperty('moduleFederation');
        expect(privacy?.surfaceProfile).toBeUndefined();
        if (privacy === undefined || privacy.surfaceProfile === 'api-only') {
          return yield* Effect.die('Missing browser Privacy');
        }
        expect(privacy.moduleFederation.manifestUrl.href).toBe('http://localhost:4113/mf-manifest.json');
        return yield* Effect.void;
      }),
  );
});

it.effect('reads a uniquely named demo database from CLI configuration without weakening endpoint validation', () =>
  Effect.gen(function* readsIsolatedDatabaseName() {
    const name = 'siampark_demo_composition_test_20261208';
    const databaseName = yield* developmentDatabaseName.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_DEMO_DATABASE_NAME: name }),
      ),
    );
    expect(databaseName).toBe(name);
    const pair = yield* validateDevelopmentDatabase(
      'development',
      {
        DATABASE_ADMIN_URL: urls.DATABASE_ADMIN_URL.replace('siampark_demo', name),
        DATABASE_URL: urls.DATABASE_URL.replace('siampark_demo', name),
      },
      databaseName,
    );
    expect(pair.admin.database).toBe(name);
    const failure = yield* validateDevelopmentDatabase('development', urls, databaseName).pipe(Effect.flip);
    expect(failure.reason).toContain('explicitly selected');
    expect(
      yield* developmentDatabaseName.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      ),
    ).toBe('siampark_demo');
  }),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('requires a backend artifact for API-only owners and a frontend artifact for browser owners', () =>
    Effect.gen(function* rejectsIncompleteOwnerArtifacts() {
      const topology = yield* readTopology;
      for (const [id, missing] of [
        [commerceId, 'backendFederation'],
        [privacyId, 'moduleFederation'],
      ] as const) {
        const owner = topology.verticals.find((entry) => entry.id === id);
        const failure = yield* Schema.decodeEffect(DevelopmentTopologySchema)(
          JSON.stringify({ ...topology, verticals: [{ ...owner, [missing]: null }] }),
        ).pipe(Effect.flip);
        expect(failure.message).toContain(missing);
      }
    }),
  );
});

const moduleContractBytes = (appId: string, buildMarker: string) =>
  new TextEncoder().encode(
    JSON.stringify({
      deployment: { appId, buildMarker },
      manifest: {
        activation: {
          defaultState: 'inactive',
          preservesHistoryWhenInactive: true,
          scope: 'tenant',
          supportedStates: ['inactive', 'active'],
        },
        module: {
          description: 'Development observation fixture',
          displayName: appId,
          id: appId === 'privacy' ? 'privacy.core' : 'commerce.customer-context',
          implementedAs: 'ultramodern_microvertical',
          kind: 'business_module',
        },
        publicSurface: {
          actions: [],
          api: [],
          businessPermissions: [],
          components: [],
          events: [],
          reports: [],
          resourceTypes: [],
          search: [],
          shellContributions: {
            mediaAttachments: [],
            navigation: [],
            pages: [],
            publicComponents: [],
            reports: [],
            resourceDetails: [],
            search: [],
            timelines: [],
          },
        },
      },
      runtime: { outboxSubscriptions: [] },
      schemaVersion: '2',
    }),
  );

it.layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))((suite) => {
  suite.effect('observes Commerce and Privacy through real HTTP, rejecting stale bytes and missing artifacts', () =>
    Effect.gen(function* observesMixedNativeOutputs() {
      const topology = yield* readTopology;
      for (const id of [commerceId, privacyId]) {
        const owner = topology.verticals.find((entry) => entry.id === id);
        if (owner === undefined) {
          return yield* Effect.die(`Missing ${id}`);
        }
        const identity = resolveUltramodernReleaseIdentity({
          generationBuildMarker: owner.deliveryUnit.buildMarker,
          unitId: owner.deliveryUnit.unitId,
          workspaceRoot,
        });
        const buildMarker =
          identity.sourceRevision === 'workspace' && id === privacyId ? 'b'.repeat(64) : identity.buildMarker;
        const metadataName = 'ultramodern-build.json';
        const metadata = JSON.stringify({
          deliveryUnit: { ...identity, appId: id, build: buildMarker, buildMarker, unitId: owner.deliveryUnit.unitId },
        });
        const bytes = moduleContractBytes(id, buildMarker);
        const requests: string[] = [];
        let contractAvailable = true;
        const context = yield* Layer.build(
          HttpServer.serve(
            Effect.gen(function* serveNativeArtifacts() {
              const request = yield* HttpServerRequest.HttpServerRequest;
              requests.push(request.url);
              if (request.url === ONTOS_MODULE_CONTRACT_PATH && contractAvailable) {
                return HttpServerResponse.uint8Array(bytes, { contentType: 'application/json' });
              }
              if (id === privacyId && request.url === federationManifestPath) {
                return HttpServerResponse.text('{}', { contentType: 'application/json' });
              }
              return HttpServerResponse.empty({ status: 404 });
            }),
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const { address } = Context.get(context, HttpServer.HttpServer);
        if (NetAddress.isUnixPathAddress(address)) {
          return yield* Effect.die('Expected a loopback TCP listener');
        }
        const origin = `http://127.0.0.1:${address.port}`;
        const backendFederation = {
          executionSurfaces: { node: { manifestUrl: new URL('/backend-mf-manifest.json', origin) } },
        };
        const localOwner =
          owner.surfaceProfile === 'api-only'
            ? { ...owner, backendFederation }
            : {
                ...owner,
                backendFederation,
                moduleFederation: { manifestUrl: new URL(federationManifestPath, origin) },
              };
        const files: string[] = [];
        const fs = FileSystem.makeNoop({
          exists: () => Effect.succeed(true),
          readFile: (file) =>
            Effect.sync(() => {
              files.push(file);
              return bytes;
            }),
          readFileString: (file) =>
            Effect.sync(() => {
              files.push(file);
              return metadata;
            }),
        });
        const observed = yield* observeDevelopmentModule(localOwner).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(observed.backend).toEqual({ baseUrl: `${origin}/`, transport: 'node-http' });
        expect(files).toEqual([
          path.join(workspaceRoot, owner.path, 'dist', metadataName),
          path.join(workspaceRoot, owner.path, 'dist/public', ONTOS_MODULE_CONTRACT_PATH),
        ]);
        expect(requests).toEqual([ONTOS_MODULE_CONTRACT_PATH, ...(id === privacyId ? [federationManifestPath] : [])]);
        expect('federationManifest' in observed).toBe(id === privacyId);
        const mismatched = yield* observeDevelopmentModule(localOwner).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              exists: () => Effect.succeed(true),
              readFile: () => Effect.succeed(new TextEncoder().encode('{}')),
              readFileString: () => Effect.succeed(metadata),
            }),
          ),
          Effect.flip,
        );
        if (!Schema.is(DevelopmentCompositionError)(mismatched)) {
          return yield* Effect.die('Expected native artifact mismatch');
        }
        expect(mismatched.reason).toContain('does not match its current local native build');
        contractAvailable = false;
        const unavailable = yield* observeDevelopmentModule(localOwner).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.flip,
        );
        if (!Schema.is(DevelopmentCompositionError)(unavailable)) {
          return yield* Effect.die('Expected missing artifact failure');
        }
        expect(unavailable.reason).toContain('returned HTTP 404');
      }
      return yield* Effect.void;
    }),
  );
});

it.effect('accepts only distinct native identities on the isolated loopback demo database', () =>
  Effect.gen(function* acceptsDemo() {
    const pair = yield* validateDevelopmentDatabase('development', urls);
    expect(pair.admin.database).toBe('siampark_demo');
    expect(pair.runtime.database).toBe('siampark_demo');
    expect(pair.runtime.user).not.toBe(pair.admin.user);
  }),
);

it.effect('rejects production, the original database, remote hosts and mismatched endpoints without secrets', () =>
  Effect.gen(function* rejectsUnsafeTargets() {
    for (const [environment, input] of [
      ['production', urls],
      ['development', { ...urls, DATABASE_ADMIN_URL: urls.DATABASE_ADMIN_URL.replace('siampark_demo', 'ontos') }],
      ['development', { ...urls, DATABASE_URL: urls.DATABASE_URL.replace('127.0.0.1', 'example.com') }],
      ['development', { ...urls, DATABASE_URL: urls.DATABASE_URL.replace('5432', '5433') }],
      ['development', { ...urls, DATABASE_URL: urls.DATABASE_ADMIN_URL }],
      ['development', { ...urls, DATABASE_ADMIN_URL: 'not-a-url-admin-secret' }],
    ] as const) {
      const failure = yield* validateDevelopmentDatabase(environment, input).pipe(Effect.flip);
      expect(Schema.is(DevelopmentCompositionError)(failure)).toBe(true);
      expect(failure.reason).not.toContain('admin-secret');
      expect(failure.reason).not.toContain('runtime-secret');
    }
  }),
);

it.effect('accepts loopback HTTP artifacts and refuses remote or credential-bearing artifact URLs', () =>
  Effect.gen(function* restrictsArtifacts() {
    for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
      yield* validateDevelopmentArtifactUrl(new URL(`http://${hostname}:4111/mf-manifest.json`));
    }
    for (const url of [
      'https://127.0.0.1:4111/mf-manifest.json',
      'http://example.com:4111/mf-manifest.json',
      'http://user:secret@127.0.0.1:4111/mf-manifest.json',
      'http://127.0.0.1:4111/mf-manifest.json?token=secret',
      'http://127.0.0.1:4111/mf-manifest.json#fragment',
    ]) {
      const failure = yield* validateDevelopmentArtifactUrl(new URL(url)).pipe(Effect.flip);
      expect(Schema.is(DevelopmentCompositionError)(failure)).toBe(true);
      expect(failure.reason).not.toContain('secret');
    }
  }),
);

it.effect('invalid UTF-8 is an expected tagged failure instead of a runtime defect', () =>
  Effect.gen(function* rejectsBrokenArtifactBytes() {
    const url = 'http://127.0.0.1:4111/.well-known/ontos-module-manifest.json';
    expect(yield* decodeDevelopmentArtifactText({ bytes: new TextEncoder().encode('{}'), url })).toBe('{}');
    const failure = yield* decodeDevelopmentArtifactText({ bytes: new Uint8Array([0xff]), url }).pipe(Effect.flip);
    expect(Schema.is(DevelopmentCompositionError)(failure)).toBe(true);
  }),
);
