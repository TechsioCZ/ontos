import { Config, Duration, Effect, Layer, RcRef, Redacted, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { QueryUnavailable } from '../src/query/outcome.ts';
import { PreviewKeys, previewKeyId } from '../src/query/preview-authorization.ts';

const configuration = Schema.fromJsonString(
  Schema.NonEmptyArray(
    Schema.Struct({
      id: previewKeyId,
      key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
    }),
  ),
);
const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const failUnavailable = () => Effect.fail(unavailable());
const wipe = <A>(secret: Redacted.Redacted<A>) =>
  Effect.sync(() => {
    Redacted.wipeUnsafe(secret);
  });

const importKey = (encoded: string) =>
  Effect.acquireUseRelease(
    Effect.suspend(() => Effect.fromResult(Base64Url.decode(encoded))),
    (bytes) => {
      if (
        bytes.length !== 32 ||
        Base64Url.encode(bytes) !== encoded ||
        !Schema.is(Schema.instanceOf(ArrayBuffer))(bytes.buffer)
      ) {
        return Effect.fail(unavailable());
      }
      const raw = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return Effect.tryPromise((): PromiseLike<CryptoKey> =>
        globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
      ).pipe(
        Effect.timeout('2 seconds'),
        Effect.map((key) => Redacted.make(key)),
        Effect.catchTags({ TimeoutError: failUnavailable, UnknownError: failUnavailable }),
      );
    },
    (bytes) =>
      Effect.sync(() => {
        bytes.fill(0);
      }),
  );

/** Import on first authorized use, share across requests, and wipe on host shutdown. */
export const previewKeysLayer = Layer.effect(
  PreviewKeys,
  RcRef.make({
    acquire: Effect.gen(function* open() {
      const entries = yield* Effect.acquireUseRelease(
        Config.Redacted('COMMERCE_SEARCH_PREVIEW_KEYS'),
        (secret) => Schema.decodeUnknownEffect(configuration)(Redacted.value(secret)),
        wipe,
      );
      if (
        new Set(entries.map(({ key }) => key)).size !== entries.length ||
        new Set(entries.map(({ id }) => id)).size !== entries.length
      ) {
        return yield* unavailable();
      }
      const keys = yield* Effect.forEach(
        entries,
        ({ id, key }) =>
          Effect.acquireRelease(importKey(key), wipe).pipe(Effect.map((handle) => [id, handle] as const)),
        { concurrency: 1 },
      );
      return { activeKeyId: entries[0].id, keys: new Map(keys) };
    }).pipe(
      Effect.catchTags({ ConfigError: failUnavailable, EncodingError: failUnavailable, SchemaError: failUnavailable }),
    ),
    idleTimeToLive: Duration.infinity,
  }).pipe(Effect.map((ring) => ({ open: RcRef.get(ring) }))),
);
