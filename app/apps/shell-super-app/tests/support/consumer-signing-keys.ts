import { ConfigProvider, Effect, Schema } from 'effect';
import { exportJWK, generateKeyPair } from 'jose';

import type { GatewayIssuerConfigValue } from '../../api/auth/gateway-issuer-config.ts';

const jsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** One Shell signing key, as the issuer is configured with it, and the matching public configuration of a verifier. */
export const makeConsumerSigningKeys = (issuer: string) =>
  Effect.gen(function* makeKeys() {
    const { privateKey, publicKey } = yield* Effect.promise(
      async () => await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
    );
    const privateJwk = yield* Effect.promise(async () => await exportJWK(privateKey));
    const publicJwk = yield* Effect.promise(async () => await exportJWK(publicKey));
    const configuration: GatewayIssuerConfigValue = {
      issuer,
      privateJwk: {
        alg: 'EdDSA',
        crv: 'Ed25519',
        d: privateJwk.d ?? '',
        kid: 'current',
        kty: 'OKP',
        use: 'sig',
        x: privateJwk.x ?? '',
      },
    };
    const jwks = yield* jsonText({
      keys: [{ alg: 'EdDSA', crv: 'Ed25519', kid: 'current', kty: 'OKP', use: 'sig', x: publicJwk.x }],
    }).pipe(Effect.orDie);
    const provider = ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: issuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks });
    return { configuration, provider };
  });
