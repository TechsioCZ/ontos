import { deriveSearchCursorKeys, GatewaySearchCursorKeys } from '@app/shared-contracts/gateway-context-server';
import { Cause, Context, Effect, Layer, Redacted, Schema } from 'effect';

export const CURSOR_ENCRYPTION_ALGORITHM = 'AES-GCM';
export const CURSOR_BINDING_ALGORITHM = 'HMAC';
export { SEARCH_CURSOR_KEY_INFO as CURSOR_KEY_DERIVATION_INFO } from '@app/shared-contracts/gateway-context-server';
const CURSOR_CRYPTO_TIMEOUT = '2 seconds';

export const cursorCrypto = <A>(prepare: () => () => Promise<A>) =>
  Effect.try(prepare).pipe(
    Effect.flatMap((run) =>
      Effect.tryPromise({ catch: (cause) => new Cause.UnknownError(cause), try: run }).pipe(
        Effect.timeout(CURSOR_CRYPTO_TIMEOUT),
      ),
    ),
  );

const KeyIdSchema = Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/u)).pipe(Schema.brand('CursorKeyId'));

export class CursorKeyringUnavailable extends Schema.TaggedError<CursorKeyringUnavailable>()(
  'CursorKeyringUnavailable',
  {},
) {}

export interface CursorKey {
  readonly binding: Redacted.Redacted<CryptoKey>;
  readonly encryption: Redacted.Redacted<CryptoKey>;
  readonly id: string;
}

export interface ActiveCursorKeyring {
  readonly active: CursorKey;
}

/** No credential or extractable key is exposed in the service or in failure diagnostics. */
export const CursorKeyring = Context.Service<ActiveCursorKeyring, ActiveCursorKeyring>()(
  '@app/commerce-search/query/cursor-keyring/CursorKeyring',
);

export interface CursorKeyringConfiguration {
  readonly activeKeyId: string;
  readonly credentials: readonly {
    readonly credential: Redacted.Redacted;
    readonly id: string;
  }[];
}

const deriveKey = Effect.fnUntraced(function* deriveKey(entry: CursorKeyringConfiguration['credentials'][number]) {
  const id = yield* Schema.decodeUnknownEffect(KeyIdSchema)(entry.id);
  const keys = yield* deriveSearchCursorKeys(entry.credential).pipe(Effect.timeout(CURSOR_CRYPTO_TIMEOUT));
  return { ...keys, id };
});

/** The keyring of these credentials; a missing, duplicate or empty credential is not a keyring. */
export const makeCursorKeyring = Effect.fn('CursorKeyring.makeCursorKeyring')(
  function* makeCursorKeyring(configuration: CursorKeyringConfiguration) {
    const { activeKeyId, credentials } = configuration;
    if (
      credentials.length === 0 ||
      new Set(credentials.map(({ id }) => id)).size !== credentials.length ||
      credentials.some(({ credential }) => Redacted.value(credential).length === 0)
    ) {
      return yield* new CursorKeyringUnavailable();
    }
    const keys = yield* Effect.forEach(credentials, deriveKey, { concurrency: 2 });
    const active = keys.find(({ id }) => id === activeKeyId);
    if (active === undefined) {
      return yield* new CursorKeyringUnavailable();
    }
    const keyring: ActiveCursorKeyring = { active };
    return keyring;
  },
  Effect.catchTags({
    SchemaError: () => new CursorKeyringUnavailable(),
    TimeoutError: () => new CursorKeyringUnavailable(),
    UnknownError: () => new CursorKeyringUnavailable(),
  }),
);

/** Only provide this layer when a module credential exists; absence never creates a key. */
export const cursorKeyringLayer = (configuration: CursorKeyringConfiguration) =>
  Layer.effect(CursorKeyring, makeCursorKeyring(configuration));

/** Fail closed without exposing provider or WebCrypto diagnostics to the storefront. */
export const moduleCursorKeyring = GatewaySearchCursorKeys.pipe(
  Effect.flatMap(({ read }) => read),
  Effect.catchTags({
    ConfigError: () => new CursorKeyringUnavailable(),
    TimeoutError: () => new CursorKeyringUnavailable(),
    UnknownError: () => new CursorKeyringUnavailable(),
  }),
);
