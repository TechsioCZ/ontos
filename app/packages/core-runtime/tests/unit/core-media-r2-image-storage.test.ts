import { NodeCrypto } from '@effect/platform-node';
import { Cause, ConfigProvider, Context, Effect, Exit, Layer, Result, Schema, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { insideDatabaseTransaction, IoInsideDatabaseTransaction } from '../../src/db/transaction-io-guard.ts';
import { MEDIA_IMAGE_LIMITS } from '../../src/media/media-image-contract.ts';
import {
  ImageObjectStorage,
  ObjectStorage,
  ObjectStorageNetworkError,
  ObjectStorageObjectExists,
  unconfiguredObjectStorage,
} from '../../src/media/object-storage.ts';
import { r2ImageHostLayer, r2ImageLifecycleLayer, r2ImageStorageLayer } from '../../src/media/r2-image-storage.ts';
import { MediaRestoreHold } from '../../src/media/restore-hold.ts';
import { ObjectStorageConfigError } from '../../src/media/s3-config.ts';
import type { S3ObjectStorageEnvironment } from '../../src/media/s3-config.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';

type ImageEnvironment = S3ObjectStorageEnvironment & {
  readonly CORE_MEDIA_IMAGE_S3_CATALOG_ACCESS_KEY_ID?: string;
  readonly CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY?: string;
} & {
  readonly [
    K in keyof S3ObjectStorageEnvironment as K extends `CORE_MEDIA_S3_${infer Name}`
      ? `CORE_MEDIA_IMAGE_S3_${Name}`
      : never
  ]?: string;
};

const account = '0'.repeat(32);
const settings = {
  CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'synthetic-access',
  CORE_MEDIA_IMAGE_S3_ADDRESSING_STYLE: 'path',
  CORE_MEDIA_IMAGE_S3_BUCKET: 'synthetic-images',
  CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE: 'supported',
  CORE_MEDIA_IMAGE_S3_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
  CORE_MEDIA_IMAGE_S3_REGION: 'auto',
  CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS: '10000',
  CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
} satisfies ImageEnvironment;
const ownerSettings = {
  ...settings,
  CORE_MEDIA_IMAGE_S3_CATALOG_ACCESS_KEY_ID: 'synthetic-catalog',
  CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY: 'synthetic-catalog-secret',
};
const key = deriveMediaStorageKey({
  mediaAssetId: '00000000-0000-4000-8000-0000000000a1',
  tenantId: '00000000-0000-4000-8000-000000000001',
});
const configuration = (values: ImageEnvironment) => ConfigProvider.layer(ConfigProvider.fromUnknown(values));
const strict = (values: ImageEnvironment) =>
  Layer.build(r2ImageStorageLayer.pipe(Layer.provide(configuration(values)))).pipe(
    Effect.map(Context.get(ObjectStorage)),
  );
const buildHost = (values: ImageEnvironment, hold = '') =>
  Layer.build(
    r2ImageHostLayer('catalog', {
      environment: { CORE_MEDIA_RESTORE_HOLD: hold },
      envPath: '/nonexistent/r2-test-config',
    }).pipe(Layer.provide(configuration(values))),
  );
const host = (values: ImageEnvironment) => buildHost(values).pipe(Effect.map(Context.get(ObjectStorage)));

it.layer(Layer.merge(NodeCrypto.layer, FetchHttpClient.layer))('private R2 image storage', (suite) => {
  suite.effect('accepts account and jurisdiction endpoints with distinct provider identities', () =>
    Effect.gen(function* endpoints() {
      const providers = new Set<string>();
      for (const jurisdiction of ['', '.eu', '.fedramp']) {
        const storage = yield* strict({
          ...settings,
          CORE_MEDIA_IMAGE_S3_ENDPOINT: `https://${account}${jurisdiction}.r2.cloudflarestorage.com`,
        });
        expect(storage.conditionalCreate).toBe(true);
        expect(storage.providerId).toMatch(/^r2-image:[0-9a-f]{16}$/u);
        providers.add(storage.providerId);
      }
      expect(providers.size).toBe(3);
    }),
  );

  suite.effect('rejects absent, public, unsafe and overwrite-capable settings without exposing rejected values', () =>
    Effect.gen(function* invalid() {
      const overrides: readonly ImageEnvironment[] = [
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: 'https://public.r2.dev' },
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: 'https://storage.example.test' },
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: `${settings.CORE_MEDIA_IMAGE_S3_ENDPOINT}.example.test` },
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: `${settings.CORE_MEDIA_IMAGE_S3_ENDPOINT}:8080` },
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: `${settings.CORE_MEDIA_IMAGE_S3_ENDPOINT}/bucket` },
        { CORE_MEDIA_IMAGE_S3_ENDPOINT: `https://synthetic-secret@${account}.r2.cloudflarestorage.com` },
        { CORE_MEDIA_IMAGE_S3_BUCKET: 'not.valid' },
        { CORE_MEDIA_S3_BUCKET: settings.CORE_MEDIA_IMAGE_S3_BUCKET },
        { CORE_MEDIA_S3_ACCESS_KEY_ID: settings.CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID },
        { CORE_MEDIA_S3_SECRET_ACCESS_KEY: settings.CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY },
        { CORE_MEDIA_IMAGE_S3_ADDRESSING_STYLE: 'virtual-host' },
        { CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE: 'unsupported' },
        { CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE: settings.CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY },
        { CORE_MEDIA_IMAGE_S3_REGION: 'us-east-1' },
        { CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: '' },
        { CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: '' },
        { CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS: '' },
        { CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS: '2147483648' },
      ];
      for (const override of overrides) {
        const error = yield* Effect.flip(strict({ ...settings, ...override }));
        expect(error).toBeInstanceOf(ObjectStorageConfigError);
        expect(error.cause).toBeUndefined();
        expect(error.reason).not.toContain('synthetic');
      }
    }),
  );

  suite.effect('never inherits the Shell credentials and never gives the image port document authority', () =>
    Effect.gen(function* isolated() {
      const shell = {
        CORE_MEDIA_S3_ACCESS_KEY_ID: 'synthetic-shell-id',
        CORE_MEDIA_S3_BUCKET: 'synthetic-documents',
        CORE_MEDIA_S3_SECRET_ACCESS_KEY: 'synthetic-shell-secret',
      };
      const { CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: _secret, ...partial } = settings;
      const failure = yield* Effect.flip(strict({ ...partial, ...shell }));
      expect(failure.reason).toContain('CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY');
      const images = yield* strict({ ...settings, ...shell });
      const request = yield* host(ownerSettings);
      expect(request.providerId).toBe(images.providerId);
      expect(yield* host({ ...ownerSettings, CORE_MEDIA_S3_BUCKET: settings.CORE_MEDIA_IMAGE_S3_BUCKET })).toBe(
        unconfiguredObjectStorage,
      );
      const lifecycle = (providerId: string) =>
        Layer.build(
          r2ImageLifecycleLayer.pipe(
            Layer.provideMerge(Layer.succeed(ObjectStorage, { ...unconfiguredObjectStorage, providerId })),
            Layer.provide(
              configuration({
                ...settings,
                CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'lifecycle-access',
                CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'lifecycle-secret',
              }),
            ),
          ),
        );
      const bound = yield* lifecycle('s3:document-bucket');
      expect(Context.get(bound, ObjectStorage).providerId).toBe('s3:document-bucket');
      expect(Context.get(bound, ImageObjectStorage).providerId).toBe(images.providerId);
      const conflict = yield* lifecycle(images.providerId.replace('r2-image:', 's3:'));
      expect(Context.get(conflict, ImageObjectStorage)).toBe(unconfiguredObjectStorage);
    }),
  );

  suite.effect('never substitutes lifecycle or another owner credentials for absent request credentials', () =>
    Effect.gen(function* credentials() {
      expect(yield* host(settings)).toBe(unconfiguredObjectStorage);
      const cli = yield* strict(settings);
      expect((yield* host(ownerSettings)).providerId).toBe(cli.providerId);
      for (const owner of ['content', 'merchandise'] as const) {
        const context = yield* Layer.build(
          r2ImageHostLayer(owner, { environment: {}, envPath: '/nonexistent/r2-test-config' }).pipe(
            Layer.provide(configuration(ownerSettings)),
          ),
        );
        expect(Context.get(context, ObjectStorage)).toBe(unconfiguredObjectStorage);
        const authorized = yield* Layer.build(
          r2ImageHostLayer(owner, { environment: {}, envPath: '/nonexistent/r2-test-config' }).pipe(
            Layer.provide(
              configuration({
                ...settings,
                [`CORE_MEDIA_IMAGE_S3_${owner.toUpperCase()}_ACCESS_KEY_ID`]: `${owner}-access`,
                [`CORE_MEDIA_IMAGE_S3_${owner.toUpperCase()}_SECRET_ACCESS_KEY`]: `${owner}-secret`,
              }),
            ),
          ),
        );
        expect(Context.get(authorized, ObjectStorage).providerId).toBe(cli.providerId);
        expect(Context.get(authorized, ImageObjectStorage)).toBe(Context.get(authorized, ObjectStorage));
      }
    }),
  );

  suite.effect('isolates proposal and approval storage from ambient document authority, even when unconfigured', () =>
    Effect.gen(function* approvalStorage() {
      const documents = {
        ...unconfiguredObjectStorage,
        conditionalCreate: true as const,
        providerId: 's3:0123456789abcdef',
      };
      for (const values of [ownerSettings, settings]) {
        const context = yield* buildHost(values, '[{"tenantId":"*"}]').pipe(
          Effect.provideService(ObjectStorage, documents),
        );
        const proposal = Context.get(context, ImageObjectStorage);
        expect(proposal).toBe(Context.get(context, ObjectStorage));
        expect(proposal).not.toBe(documents);
        if (values === ownerSettings) {
          expect(proposal.conditionalCreate).toBe(true);
          expect(proposal.providerId).toBe((yield* strict(settings)).providerId);
        } else {
          expect(proposal).toBe(unconfiguredObjectStorage);
        }
        const hold = Context.get(context, MediaRestoreHold);
        expect(yield* Effect.isFailure(hold.assertReleased('00000000-0000-4000-8000-000000000001'))).toBe(true);
      }
    }),
  );

  suite.effect('binds the deployment restore gate even when the object store is unavailable', () =>
    Effect.gen(function* restoreGate() {
      const tenantId = '00000000-0000-4000-8000-000000000001';
      for (const values of [ownerSettings, {}]) {
        for (const policy of ['[{"tenantId":"*"}]', 'invalid']) {
          const context = yield* buildHost(values, policy);
          const gate = Context.get(context, MediaRestoreHold);
          expect(yield* Effect.isFailure(gate.assertReleased(tenantId))).toBe(true);
        }
      }
      const released = Context.get(yield* buildHost(ownerSettings), MediaRestoreHold);
      expect(yield* Effect.isSuccess(released.assertReleased(tenantId))).toBe(true);
    }),
  );

  suite.effect('keeps the host available without configuration but refuses both reads and writes', () =>
    Effect.gen(function* unavailable() {
      const storage = yield* host({});
      expect(storage.conditionalCreate).toBeUndefined();
      expect(yield* Effect.flip(storage.get(key))).toBeInstanceOf(ObjectStorageNetworkError);
      expect(yield* Effect.flip(storage.put({ body: Stream.empty, contentType: 'image/png', key }))).toBeInstanceOf(
        ObjectStorageNetworkError,
      );
    }),
  );

  suite.effect('does not bypass the owner transaction guard by capturing a transport at startup', () => {
    const requests: RequestInit[] = [];
    const fetch: typeof globalThis.fetch = (_input, init) => {
      requests.push(init ?? {});
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    return Effect.gen(function* guarded() {
      const storage = yield* host(ownerSettings);
      const exit = yield* storage.get(key).pipe(insideDatabaseTransaction('test.image'), Effect.exit);
      const defect = Exit.isFailure(exit) ? exit.cause.pipe(Cause.findDefect, Result.getOrUndefined) : undefined;
      expect(defect).toBeInstanceOf(IoInsideDatabaseTransaction);
      expect(requests).toHaveLength(0);
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  });

  suite.effect('sends one conditional PUT even at the full image limit, then permits readback after 412', () => {
    const requests: RequestInit[] = [];
    const bytes = new Uint8Array(MEDIA_IMAGE_LIMITS.fullMaxBytes);
    const fetch: typeof globalThis.fetch = (input, init) => {
      requests.push(init ?? {});
      expect(Schema.is(Schema.instanceOf(Request))(input) ? input.url : input.toString()).toBe(
        `${settings.CORE_MEDIA_IMAGE_S3_ENDPOINT}/${settings.CORE_MEDIA_IMAGE_S3_BUCKET}/${key}`,
      );
      return Promise.resolve(
        init?.method === 'PUT'
          ? new Response(null, { status: 412 })
          : new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } }),
      );
    };
    return Effect.gen(function* immutable() {
      const storage = yield* host(ownerSettings);
      expect(storage.conditionalCreate).toBe(true);
      const failure = yield* Effect.flip(
        storage.put({ body: Stream.make(bytes), byteSize: bytes.byteLength, contentType: 'image/png', key }),
      );
      expect(Schema.is(ObjectStorageObjectExists)(failure)).toBe(true);
      const readback = yield* storage.get(key);
      expect(
        yield* Stream.runFold(
          readback.body,
          () => 0,
          (size, chunk) => size + chunk.byteLength,
        ),
      ).toBe(bytes.byteLength);
      expect(requests.map(({ method }) => method)).toStrictEqual(['PUT', 'GET']);
      const headers = new Headers(requests[0]?.headers);
      expect(headers.get('if-none-match')).toBe('*');
      expect(headers.get('authorization')).toContain('SignedHeaders=content-type;host;if-none-match;');
      expect(headers.get('authorization')).toContain('Credential=synthetic-catalog/');
      expect(headers.get('authorization')).not.toContain(ownerSettings.CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY);
      for (const request of requests) {
        expect(request.redirect).toBe('manual');
        expect(request.cache).toBe('no-store');
      }
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  });
});
