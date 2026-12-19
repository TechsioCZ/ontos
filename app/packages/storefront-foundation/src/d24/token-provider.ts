import type { ConnectionValue } from '../host/deployment.ts';
import './server-only.ts';
import type { StorefrontSellingLegalEntityId } from '@app/storefront-url-contracts';
import { Cache, Context, Duration, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { StorefrontDeployment, StorefrontConnection } from '../host/deployment.ts';
import { basicCredential } from '../basic-credential.ts';
import { withOptional } from '../optional-key.ts';
import { StorefrontCredentialRejectedError } from './storefront-credential-rejected-error.ts';
import { StorefrontTokenUnavailableError } from './storefront-token-unavailable-error.ts';

/** Which seller a token is for. A token is issued for exactly one Selling Legal Entity, so it is kept per seller. */
export interface TokenSeller {
  readonly sellingLegalEntityId?: StorefrontSellingLegalEntityId;
}

export type StorefrontTokenError = StorefrontCredentialRejectedError | StorefrontTokenUnavailableError;

export interface StorefrontTokenProviderService {
  /** The token this application holds for the seller; the issuer is asked only when none is held. */
  readonly bearer: (seller: TokenSeller) => Effect.Effect<Redacted.Redacted, StorefrontTokenError>;
  /** Drops the token the API refused, so the next read asks the issuer again. */
  readonly forget: (seller: TokenSeller) => Effect.Effect<void>;
}

const TokenAnswerSchema = Schema.Struct({
  access_token: Schema.String.check(Schema.isNonEmpty()),
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  token_type: Schema.Literal('Bearer'),
});
const IssuerRefusalSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

/** A token is renewed this long before the issuer says it ends, so none is sent while it expires on the way. */
const RENEW_BEFORE_EXPIRY = Duration.seconds(30);
/** A refusal is remembered this briefly, so a burst of visitors does not become a burst against a failing issuer. */
const REMEMBER_FAILURE = Duration.seconds(2);
const MAXIMUM_SELLERS = 64;
const ANY_SELLER = 'ANY' as const;

interface HeldToken {
  readonly lifetime: Duration.Duration;
  readonly token: Redacted.Redacted;
}

const sellerKey = ({ sellingLegalEntityId }: TokenSeller): string => sellingLegalEntityId ?? ANY_SELLER;

const decodeAnswer = Schema.decodeUnknownEffect(TokenAnswerSchema);
const decodeRefusal = Schema.decodeUnknownEffect(IssuerRefusalSchema);

const retryAfterHeader = (value: string | undefined): number | undefined => {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : undefined;
};

/** The issuer could not be used; what went wrong is kept redacted and never reaches a visitor. */
const unavailable = (reason: string, detail?: Redacted.Redacted<unknown>, retryAfterSeconds?: number) => {
  const stated = withOptional({ reason }, 'retryAfterSeconds', retryAfterSeconds);
  return new StorefrontTokenUnavailableError(withOptional(stated, 'cause', detail));
};

const noRefusal: typeof IssuerRefusalSchema.Type = {};
const ISSUER_TIMEOUT = Duration.seconds(5);

const make = Effect.fn('StorefrontTokenProvider.make')(function* makeProvider<R>(
  source: Effect.Effect<ConnectionValue, never, R>,
) {
  const { credentials, profile } = yield* source;
  const http = yield* HttpClient.HttpClient;
  const authorization = basicCredential(credentials.clientId, credentials.clientSecret);

  const issue = Effect.fn('StorefrontTokenProvider.issue')(function* issueToken(key: string) {
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (key !== ANY_SELLER) {
      form.set('legal_entity_id', key);
    }
    const request = HttpClientRequest.post(profile.d24.tokenUrl).pipe(
      HttpClientRequest.setHeader('authorization', Redacted.value(authorization)),
      HttpClientRequest.setHeader('accept', 'application/json, application/problem+json'),
      HttpClientRequest.bodyText(form.toString(), 'application/x-www-form-urlencoded'),
    );
    const response = yield* http.execute(request).pipe(
      Effect.timeout(ISSUER_TIMEOUT),
      Effect.mapError((detail) => unavailable('The token issuer could not be reached', Redacted.make(detail))),
    );
    const body: unknown = Option.getOrUndefined(yield* Effect.option(response.json));
    if (response.status === 200) {
      const answer = yield* decodeAnswer(body).pipe(
        Effect.mapError((detail) =>
          unavailable('The token issuer answered something that is not a token', Redacted.make(detail)),
        ),
      );
      return {
        lifetime: Duration.seconds(answer.expires_in),
        token: Redacted.make(answer.access_token),
      } satisfies HeldToken;
    }
    const refusal = yield* decodeRefusal(body).pipe(Effect.orElseSucceed(() => noRefusal));
    if (response.status === 400 || response.status === 401) {
      return yield* new StorefrontCredentialRejectedError(
        withOptional({ reason: 'The token issuer refused this application' }, 'issuerError', refusal.error),
      );
    }
    const retryAfterSeconds = refusal.retryAfterSeconds ?? retryAfterHeader(response.headers['retry-after']);
    return yield* unavailable(`The token issuer answered ${response.status}`, undefined, retryAfterSeconds);
  });

  const held = yield* Cache.makeWith<string, HeldToken, StorefrontTokenError>(issue, {
    capacity: MAXIMUM_SELLERS,
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? exit.value.lifetime.pipe(Duration.subtract(RENEW_BEFORE_EXPIRY), Duration.max(Duration.seconds(1)))
        : REMEMBER_FAILURE,
  });

  const service: StorefrontTokenProviderService = {
    bearer: (seller: TokenSeller) => Cache.get(held, sellerKey(seller)).pipe(Effect.map(({ token }) => token)),
    forget: (seller: TokenSeller) => Cache.invalidate(held, sellerKey(seller)),
  };
  return service;
});

/**
 * The application's OAuth2 Client Credentials token, held on the server only. It is issued for 300 s, for one seller,
 * without a refresh token; it is renewed shortly before it ends, and a refused client is never answered with an old one.
 */
export class StorefrontTokenProvider extends Context.Service<StorefrontTokenProvider, StorefrontTokenProviderService>()(
  '@app/storefront-foundation/d24/token-provider/StorefrontTokenProvider',
) {
  static readonly connectionLayer = StorefrontConnection.pipe(
    Effect.service,
    make,
    Layer.effect(StorefrontTokenProvider),
  );
  static readonly layer = StorefrontDeployment.pipe(Effect.service, make, Layer.effect(StorefrontTokenProvider));
}
