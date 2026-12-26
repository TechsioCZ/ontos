import '../d24/server-only.ts';
import { Clock, Context, Duration, Effect, Layer, Redacted } from 'effect';
import { Kdf, Mac, SecureRandom } from 'effect/crypto';

import type { StorefrontDeploymentValue } from '../host/deployment.ts';
import { StorefrontConnection, StorefrontDeployment } from '../host/deployment.ts';

/** What an anti-forgery token is for: the host it was issued on and the session it was issued to, if the visitor has one. */
export interface CsrfBinding {
  readonly host: string;
  readonly session?: string;
}

export interface CsrfTokensService {
  /** A fresh token for the binding: a random part and a keyed tag over it, the host and the session. */
  readonly mint: (binding: CsrfBinding) => Effect.Effect<Redacted.Redacted>;
  /** Whether the token was minted by this deployment for exactly this host and session. A malformed one is not. */
  readonly verify: (token: string, binding: CsrfBinding) => Effect.Effect<boolean>;
}

/** How long a token is good for from the second it was issued: a token that leaks or is planted does not outlive it. */
export const CSRF_TOKEN_LIFETIME = Duration.hours(12);

/** How far ahead of this server's clock a token's issue time may stand (another instance's clock) before it is refused. */
const ISSUE_TIME_LEEWAY_SECONDS = 60;

const VERSION = 'v2';
const PART = /^[\w-]{43}$/u;
const ISSUED_AT = /^\d{1,12}$/u;
const encoder = new TextEncoder();

/** What the tag's key is derived for, so the key is of no use for any other purpose of the client secret. */
const KEY_PURPOSE = encoder.encode('ontos-storefront/csrf-token-key/v2');

const messageOf = (nonce: string, issuedAt: string, { host, session }: CsrfBinding): Uint8Array =>
  encoder.encode(['ontos-storefront-csrf', VERSION, nonce, issuedAt, host, session ?? ''].join('\n'));

const secondsNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => Math.floor(millis / 1000)));

/**
 * The anti-forgery tokens of one deployment. A token is `v2.<nonce>.<issued at, in seconds>.<tag>`, the tag an HMAC-SHA-256
 * over the nonce, the issue time, the host and the visitor's session. The key is derived (HKDF-SHA-256, for the purpose
 * above) from the client secret, which only this deployment holds and no browser ever sees, so the secret itself is never a
 * MAC key. A token another browser, another session or another host holds therefore verifies for none of the others, a
 * token that is merely equal to the cookie proves nothing, one planted by a sibling host is not this deployment's, and
 * none is good for longer than `CSRF_TOKEN_LIFETIME`.
 */
export class CsrfTokens extends Context.Service<CsrfTokens, CsrfTokensService>()(
  '@app/storefront-foundation/bff/csrf-token/CsrfTokens',
) {
  private static readonly fromSource = <R>(
    source: Effect.Effect<Pick<StorefrontDeploymentValue, 'credentials'>, never, R>,
  ) =>
    Layer.effect(
      CsrfTokens,
      Effect.gen(function* makeTokens() {
        const { credentials } = yield* source;
        const mac = yield* Mac.Mac;
        const kdf = yield* Kdf.Kdf;
        const random = yield* SecureRandom.SecureRandom;
        const keyBytes = yield* kdf
          .derive(Kdf.hkdfSha256, encoder.encode(Redacted.value(credentials.clientSecret)), {
            info: KEY_PURPOSE,
            length: 32,
            salt: new Uint8Array(32),
          })
          .pipe(Effect.orDie);
        const key = yield* Mac.key(Mac.hmacSha256, keyBytes).pipe(Effect.orDie);
        const service: CsrfTokensService = {
          mint: Effect.fn('CsrfTokens.mint')(function* mintToken(binding: CsrfBinding) {
            const nonce = Buffer.from(yield* random.randomBytes(32)).toString('base64url');
            const issuedAt = String(yield* secondsNow);
            const tag = yield* mac.sign(key, messageOf(nonce, issuedAt, binding)).pipe(Effect.orDie);
            return Redacted.make(`${VERSION}.${nonce}.${issuedAt}.${Buffer.from(tag).toString('base64url')}`);
          }),
          verify: Effect.fn('CsrfTokens.verify')(function* verifyToken(token: string, binding: CsrfBinding) {
            const [version, nonce, issuedAt, tag, ...rest] = token.split('.');
            if (version !== VERSION || nonce === undefined || issuedAt === undefined || tag === undefined) {
              return false;
            }
            if (rest.length > 0 || !PART.test(nonce) || !ISSUED_AT.test(issuedAt) || !PART.test(tag)) {
              return false;
            }
            const age = (yield* secondsNow) - Number(issuedAt);
            if (age < -ISSUE_TIME_LEEWAY_SECONDS || age >= Duration.toSeconds(CSRF_TOKEN_LIFETIME)) {
              return false;
            }
            return yield* mac
              .verify(key, Buffer.from(tag, 'base64url'), messageOf(nonce, issuedAt, binding))
              .pipe(Effect.orElseSucceed(() => false));
          }),
        };
        return service;
      }),
    );

  /** The tokens of one admitted request's deployment. */
  static readonly layer = CsrfTokens.fromSource(Effect.service(StorefrontDeployment));

  /** The tokens of the process: for a route that answers before any page is read, such as a BFF route. */
  static readonly connectionLayer = CsrfTokens.fromSource(Effect.service(StorefrontConnection));
}
