import { Cause, Config, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';

const HKDF = 'HKDF';
const RAW = 'raw';
const SHA256 = 'SHA-256';
export const CURSOR_ENCRYPTION_ALGORITHM = 'AES-GCM';
export const CURSOR_BINDING_ALGORITHM = 'HMAC';
export const CURSOR_KEY_DERIVATION_INFO = 'commerce.search.cursor.v1';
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
  const material = yield* cursorCrypto(() =>
    globalThis.crypto.subtle.importKey.bind(
      globalThis.crypto.subtle,
      RAW,
      new TextEncoder().encode(Redacted.value(entry.credential)),
      HKDF,
      false,
      ['deriveBits'],
    ),
  );
  // One HKDF expansion, disjoint halves for encryption and request authentication.
  const bits = yield* cursorCrypto(() =>
    globalThis.crypto.subtle.deriveBits.bind(
      globalThis.crypto.subtle,
      { hash: SHA256, info: new TextEncoder().encode(CURSOR_KEY_DERIVATION_INFO), name: HKDF, salt: new Uint8Array() },
      material,
      512,
    ),
  );
  const [encryption, binding] = yield* Effect.all(
    [
      cursorCrypto(() =>
        globalThis.crypto.subtle.importKey.bind(
          globalThis.crypto.subtle,
          RAW,
          bits.slice(0, 32),
          CURSOR_ENCRYPTION_ALGORITHM,
          false,
          ['encrypt', 'decrypt'],
        ),
      ),
      cursorCrypto(() =>
        globalThis.crypto.subtle.importKey.bind(
          globalThis.crypto.subtle,
          RAW,
          bits.slice(32),
          { hash: SHA256, name: CURSOR_BINDING_ALGORITHM },
          false,
          ['sign'],
        ),
      ),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        new Uint8Array(bits).fill(0);
      }),
    ),
  );
  return { binding: Redacted.make(binding), encryption: Redacted.make(encryption), id };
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

/** The variable a Commerce Search host reads its provisioned module credential from. */
const MODULE_CREDENTIAL_VARIABLE = 'ONTOS_GATEWAY_MODULE_API_KEY';
const moduleKeyId = 'module';

/**
 * The keyring of the host's provisioned Commerce Search module credential (PLAN §1): none when the host has no
 * credential, so its pages carry no `next`; a provisioned credential that derives no key fails the host instead.
 * No secret is added and no key is ever generated.
 */
export const moduleCursorKeyring = Effect.gen(function* moduleCursorKeyring() {
  const credential = yield* Config.option(Config.Redacted(MODULE_CREDENTIAL_VARIABLE));
  if (Option.isNone(credential)) {
    return Option.none<ActiveCursorKeyring>();
  }
  const keyring = yield* makeCursorKeyring({
    activeKeyId: moduleKeyId,
    credentials: [{ credential: credential.value, id: moduleKeyId }],
  });
  return Option.some(keyring);
});
