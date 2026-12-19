import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import type { PublicDocumentKey } from '@app/channel-publication-contracts/public-document';
import { Context, Effect, Layer, Option } from 'effect';
import { Digest, Mac } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';

import { statedConfig } from '../refresh/stated-config.ts';

/*
 * The opaque public address of one target (#1735). The database keeps only the SHA-256 digest of the key, and a saved
 * Action reply must not hold it either, so the key is derived outside persistence: HMAC-SHA-256 over the Tenant and the
 * target with a secret only the deployment holds. A deployment without that secret derives no key, so it creates no
 * target and names no address. One secret is used; rotating it would change every published address, and no rotation is
 * built.
 */
export class PublicKeyPort extends Context.Service<
  PublicKeyPort,
  {
    /** The same key for the same target, every time; none when the deployment states no secret. */
    readonly keyFor: (tenantId: string, targetId: string) => Effect.Effect<Option.Option<PublicDocumentKey>>;
  }
>()('@app/channel-publication/operations/public-key/PublicKeyPort') {}

/** The variable of the deployment secret the keys are derived with: at least 32 bytes, the same on every host. */
export const PUBLIC_KEY_SECRET_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_PUBLIC_KEY_SECRET';
const MINIMUM_SECRET_BYTES = 32;
/** What is signed: the version of this derivation, then the Tenant and the target. */
const DERIVATION = 'ontos.channel-publication.public-document/v1';

const noKeys = { keyFor: () => Effect.succeed(Option.none<PublicDocumentKey>()) };

/** The derivation of this deployment, from its stated secret. */
export const derivedPublicKeys = Effect.gen(function* derivePublicKeys() {
  const stated = yield* statedConfig(PUBLIC_KEY_SECRET_VARIABLE).pipe(Effect.orDie);
  const secret = stated.pipe(
    Option.map((value) => new TextEncoder().encode(value)),
    Option.filter((bytes) => bytes.byteLength >= MINIMUM_SECRET_BYTES),
  );
  if (Option.isNone(secret)) {
    if (Option.isSome(stated)) {
      yield* Effect.logWarning('The public key secret is shorter than 32 bytes: no public address is derived');
    }
    return noKeys;
  }
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, secret.value).pipe(Effect.orDie);
  const keyFor = (tenantId: string, targetId: string) =>
    mac.sign(key, new TextEncoder().encode(`${DERIVATION}\n${tenantId}\n${targetId}`)).pipe(
      Effect.orDie,
      Effect.map((tag) => Option.some(PublicDocumentKeySchema.make(Base64Url.encode(tag)))),
    );
  return { keyFor };
});

export const PublicKeyPortLive = Layer.effect(PublicKeyPort, derivedPublicKeys);

/** What the database keeps of a key. */
export const publicKeyDigestOf = Effect.fn('PublicKey.digest')(function* publicKeyDigestOf(key: PublicDocumentKey) {
  const digest = yield* Digest.Digest;
  return Buffer.from(yield* digest.digest(Digest.sha256, new TextEncoder().encode(key)).pipe(Effect.orDie));
});
