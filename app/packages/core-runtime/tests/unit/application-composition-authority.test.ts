import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { ConfigProvider, Context, DateTime, Effect, Fiber, Layer, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ActiveApplicationCompositionSourceLive } from '../../src/modules/active-application-composition-source.node.ts';
import { ActiveApplicationCompositionSourceReadError } from '../../src/modules/active-application-composition-source-errors.ts';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  ActiveApplicationCompositionUnavailableError,
  canonicalizeApplicationComposition,
  loadActiveApplicationComposition,
  makeActiveApplicationCompositionLayer,
} from '../../src/index.ts';

const unrevisedComposition = {
  modules: [],
  revision: '0'.repeat(64),
  schemaVersion: '2',
  shell: {
    contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
    coreCapabilities: [],
    deployment: { appId: 'shell-super-app', buildMarker: 'shell-build-1' },
    federationManifest: {
      sha256: 'a'.repeat(64),
      url: 'https://shell.example/releases/shell-build-1/mf-manifest.json',
    },
    runtimeContract: {
      sha256: 'b'.repeat(64),
      url: 'https://shell.example/releases/shell-build-1/ontos-shell-runtime.json',
    },
    sharedSingletons: [],
  },
} as const;
const revision = Hex.encode(sha256(utf8ToBytes(canonicalizeApplicationComposition(unrevisedComposition))));
const composition = { ...unrevisedComposition, revision };

const encodedSnapshot = {
  composition,
  observedAt: '2026-09-22T09:59:00.000Z',
  validUntil: '2026-09-22T10:01:00.000Z',
} as const;
const snapshot = Schema.decodeSync(ActiveApplicationCompositionSnapshotSchema)(encodedSnapshot);
const snapshotJsonSchema = Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema);
const snapshotJson = Schema.encodeSync(snapshotJsonSchema)(snapshot);
const invalidSnapshotJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
  ...encodedSnapshot,
  validUntil: encodedSnapshot.observedAt,
});

const configuredAuthority = (environment: Readonly<Record<string, string>>, fetch: typeof globalThis.fetch) =>
  ActiveApplicationCompositionConfigLive.pipe(
    Layer.provide(ActiveApplicationCompositionSourceLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
    Layer.build,
    Effect.map(Context.get(ActiveApplicationCompositionService)),
  );
const environmentWithUrl = { ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://authority.example/active' };

it.effect('delivers one decoded, bounded active Application Composition snapshot', () =>
  Effect.gen(function* decodedSnapshot() {
    yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
    const authority = yield* configuredAuthority(environmentWithUrl, () => Promise.resolve(new Response(snapshotJson)));
    const loadedSnapshot = yield* loadActiveApplicationComposition(authority);

    expect(Schema.is(ActiveApplicationCompositionSnapshotSchema)(loadedSnapshot)).toBe(true);
    expect(loadedSnapshot.composition).toEqual(composition);
    expect(loadedSnapshot.composition.revision).toBe(revision);
    expect(DateTime.formatIso(loadedSnapshot.observedAt)).toBe(encodedSnapshot.observedAt);
    expect(DateTime.formatIso(loadedSnapshot.validUntil)).toBe(encodedSnapshot.validUntil);
  }),
);

it.effect('fails with the typed unavailable error when the configured source is missing or invalid', () =>
  Effect.gen(function* unavailableConfig() {
    yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
    for (const { environment, expectedRequests } of [
      { environment: {}, expectedRequests: 0 },
      {
        environment: { ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://authority.example/active' },
        expectedRequests: 1,
      },
    ]) {
      let requests = 0;
      const failure = yield* configuredAuthority(environment, () => {
        requests += 1;
        return Promise.resolve(new Response(invalidSnapshotJson));
      }).pipe(Effect.flatMap(loadActiveApplicationComposition), Effect.flip);
      expect(Schema.is(ActiveApplicationCompositionUnavailableError)(failure)).toBe(true);
      expect(failure.code).toBe('active_application_composition_unavailable');
      expect(requests).toBe(expectedRequests);
      if (expectedRequests === 0) {
        expect(Schema.is(ActiveApplicationCompositionSourceReadError)(failure.cause)).toBe(true);
      } else {
        expect(Schema.isSchemaError(failure.cause)).toBe(true);
      }
    }
  }),
);

it.effect('preserves a typed source-unavailable failure through the service layer', () => {
  const unavailable = new ActiveApplicationCompositionUnavailableError({
    reason: 'Deployment composition publisher is unavailable',
  });
  return Effect.gen(function* sourceUnavailable() {
    const services = yield* Effect.fail(unavailable).pipe(makeActiveApplicationCompositionLayer, Layer.build);
    const failure = yield* services.pipe(
      Context.get(ActiveApplicationCompositionService),
      loadActiveApplicationComposition,
      Effect.flip,
    );
    expect(failure).toBe(unavailable);
  });
});

it.effect('the snapshot authority lease bounds source caching and cannot be extended', () =>
  Effect.gen(function* cachedAuthorityExpiry() {
    yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
    const expires = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)('2026-09-22T10:00:00.500Z');
    const body = yield* Schema.encodeEffect(snapshotJsonSchema)({ ...snapshot, validUntil: expires });
    let requests = 0;
    const authority = yield* configuredAuthority(environmentWithUrl, () => {
      requests += 1;
      return Promise.resolve(new Response(body));
    });
    expect(requests).toBe(0);
    expect((yield* loadActiveApplicationComposition(authority)).composition.revision).toBe(revision);
    expect(requests).toBe(1);
    yield* TestClock.adjust('400 millis');
    expect((yield* loadActiveApplicationComposition(authority)).composition.revision).toBe(revision);
    expect(requests).toBe(1);
    yield* TestClock.adjust('100 millis');
    const failure = yield* Effect.flip(loadActiveApplicationComposition(authority));
    expect(failure).toBeInstanceOf(ActiveApplicationCompositionUnavailableError);
    expect(requests).toBe(2);
  }),
);

it.effect('pins authoritative HTTP transport across caller overrides and cache refresh', () =>
  Effect.gen(function* isolateAuthoritativeTransport() {
    yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
    let sourceRequests = 0;
    let ownerRequests = 0;
    const sourceFetch: typeof globalThis.fetch = (_input, options) => {
      sourceRequests += 1;
      expect(options?.cache).toBe('no-store');
      expect(options?.redirect).toBe('manual');
      return Promise.resolve(new Response(snapshotJson));
    };
    const rejectingOwnerFetch: typeof globalThis.fetch = () => {
      ownerRequests += 1;
      return Promise.reject(new Error('The composition URL is outside the owner relay'));
    };
    const sourceLayer = ActiveApplicationCompositionConfigLive.pipe(
      Layer.provide(ActiveApplicationCompositionSourceLive),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, sourceFetch)),
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://authority.example/active',
          }),
        ),
      ),
    );
    const authority = Context.get(yield* Layer.build(sourceLayer), ActiveApplicationCompositionService);
    const unrelatedOwnerCall = Effect.gen(function* rejectedOwnerTransport() {
      const client = yield* HttpClient.HttpClient;
      return yield* Effect.flip(client.get('https://authority.example/active'));
    }).pipe(Effect.provideContext(yield* Layer.build(FetchHttpClient.layer)));
    const underOwnerRelay = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, rejectingOwnerFetch),
        Effect.provideService(FetchHttpClient.RequestInit, { cache: 'force-cache', redirect: 'follow' }),
      );
    expect((yield* underOwnerRelay(loadActiveApplicationComposition(authority))).composition.revision).toBe(revision);
    expect(sourceRequests).toBe(1);
    expect(ownerRequests).toBe(0);
    expect((yield* underOwnerRelay(loadActiveApplicationComposition(authority))).composition.revision).toBe(revision);
    expect(sourceRequests).toBe(1);
    yield* TestClock.adjust('31 seconds');
    expect((yield* underOwnerRelay(loadActiveApplicationComposition(authority))).composition.revision).toBe(revision);
    expect(sourceRequests).toBe(2);
    yield* underOwnerRelay(unrelatedOwnerCall);
    expect(ownerRequests).toBe(1);
    expect(sourceRequests).toBe(2);
  }),
);

it.effect('builds the live authority service before source configuration is available', () => {
  let requestCount = 0;
  return Effect.gen(function* coldAuthorityBootstrap() {
    const service = Context.get(
      yield* Layer.build(
        ActiveApplicationCompositionConfigLive.pipe(
          Layer.provide(ActiveApplicationCompositionSourceLive),
          Layer.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
                  Layer.succeed(FetchHttpClient.Fetch, () => {
                    requestCount += 1;
                    return Promise.reject(new Error('Bootstrap must not perform HTTP'));
                  }),
                ),
              ),
            ),
          ),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
      ),
      ActiveApplicationCompositionService,
    );
    expect(requestCount).toBe(0);

    const failure = yield* loadActiveApplicationComposition(service).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: 'https://authority.example/active',
        }),
      ),
      Effect.flip,
    );
    expect(Schema.is(ActiveApplicationCompositionUnavailableError)(failure)).toBe(true);
    expect(Schema.is(ActiveApplicationCompositionSourceReadError)(failure.cause)).toBe(true);
    expect(requestCount).toBe(0);
  });
});

it.effect('ends a read the composition source never answers as unavailable after its own five seconds', () =>
  Effect.gen(function* silentSource() {
    yield* TestClock.setTime(Date.parse('2026-09-22T10:00:00.000Z'));
    const authority = yield* configuredAuthority(environmentWithUrl, () => Promise.withResolvers<Response>().promise);
    const waiting = yield* loadActiveApplicationComposition(authority).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust('4999 millis');
    expect(waiting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 millis');
    const failure = yield* Fiber.join(waiting);
    expect(Schema.is(ActiveApplicationCompositionUnavailableError)(failure)).toBe(true);
    expect(Schema.is(ActiveApplicationCompositionSourceReadError)(failure.cause)).toBe(true);
  }),
);
