import { Context, ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { PreviewKeys } from '../../src/query/preview-authorization.ts';
import { CommerceSearchCapabilities, CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import { previewCapabilitiesLayer, previewKeysLayer } from '../../api/preview-keys.ts';

const active = { id: 'current', key: Base64Url.encode(new Uint8Array(32).fill(1)) };
const previous = { id: 'previous', key: Base64Url.encode(new Uint8Array(32).fill(2)) };
const configured = (value?: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({ COMMERCE_SEARCH_PREVIEW_KEYS: value }),
  );

const previewState = (value?: string) =>
  Layer.build(previewCapabilitiesLayer.pipe(Layer.provide(CommerceSearchCapabilitiesLive))).pipe(
    Effect.flatMap((registry) => Context.get(registry, CommerceSearchCapabilities).read),
    Effect.map((states) => states['preview.guest-test-scope'].kind),
    configured(value),
  );

describe('protected preview keys', () => {
  it.effect('imports both generations without export access and wipes their handles on release', () =>
    Effect.gen(function* custody() {
      expect(yield* previewState(JSON.stringify([active, previous]))).toBe('installed');
      const handles = yield* Effect.gen(function* handles() {
        const { open } = Context.get(yield* Layer.build(previewKeysLayer), PreviewKeys);
        const ring = yield* Effect.scoped(open);
        expect(yield* Effect.scoped(open)).toBe(ring);
        expect(ring.activeKeyId).toBe(active.id);
        expect([...ring.keys.keys()]).toEqual([active.id, previous.id]);
        for (const handle of ring.keys.values()) {
          const key = Redacted.value(handle);
          expect(key.extractable).toBe(false);
          expect(key.algorithm).toMatchObject({ length: 256, name: 'AES-GCM' });
          expect(key.usages).toEqual(['encrypt', 'decrypt']);
        }
        return [...ring.keys.values()];
      }).pipe(Effect.scoped, configured(JSON.stringify([active, previous])));
      for (const handle of handles) {
        expect(Result.isFailure(Result.try(() => Redacted.value(handle)))).toBe(true);
      }
    }),
  );

  it.effect('fails privately for missing, malformed or duplicate credentials', () =>
    Effect.forEach(
      [
        undefined,
        '[]',
        'private-invalid-json',
        JSON.stringify([{ ...active, key: 'private-invalid-key' }]),
        JSON.stringify([{ ...active, key: Base64Url.encode(new Uint8Array(16)) }]),
        JSON.stringify([active, { ...previous, key: `${previous.key.slice(0, -1)}J` }]),
        JSON.stringify([active, { ...previous, id: active.id }]),
        JSON.stringify([active, { ...previous, key: active.key }]),
      ],
      (value) =>
        Effect.gen(function* invalidConfig() {
          expect(yield* previewState(value)).toBe('not_installed');
          const error = yield* Layer.build(previewKeysLayer).pipe(
            Effect.flatMap((services) => Context.get(services, PreviewKeys).open),
            Effect.scoped,

            configured(value),
            Effect.flip,
          );
          expect(Schema.is(QueryUnavailable)(error)).toBe(true);
          expect(JSON.stringify(error)).not.toContain('private-invalid');
          expect(JSON.stringify(error)).not.toContain(active.key);
        }),
      { concurrency: 1, discard: true },
    ),
  );
});
