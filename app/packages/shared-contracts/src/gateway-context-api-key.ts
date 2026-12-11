import {
  GatewayContextApi,
  GatewayContextRequestSchema,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from './gateway-context.ts';
import type {
  GatewayContextClientError,
  GatewayContextRequest,
  GatewayContextResponse,
  GatewayDelegatedContextRequest,
} from './gateway-context.ts';
import { makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { Context, Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

/**
 * Names the one storefront request a delegated exchange belongs to: an identifier the storefront edge generated for
 * that request alone, never a value its client supplied. Shell shares a storefront client's binding read only between
 * exchanges naming the same request.
 */
export const STOREFRONT_REQUEST_HEADER = 'x-ontos-storefront-request';

export interface ApiKeyGatewayContextClientOptions {
  readonly apiKey: Redacted.Redacted;
  readonly baseUrl: string | URL;
  readonly requestCorrelation: string;
  /** The edge-generated identifier of the storefront request this exchange serves (`STOREFRONT_REQUEST_HEADER`). */
  readonly storefrontRequest?: string;
}

interface ApiKeyGatewayContextTransportOptions {
  readonly baseUrl: string | URL;
  readonly requestCorrelation: string;
  readonly storefrontRequest?: string;
}

const ApiKeyGatewayContextTransport = Context.Reference<Option.Option<ApiKeyGatewayContextTransportOptions>>(
  '@app/shared-contracts/gateway-context-api-key/ApiKeyGatewayContextTransport',
  {
    defaultValue: Option.none,
  },
);

const apiKeyGatewayContextClient = makeEffectHttpApiClient(GatewayContextApi, {
  transformClient: HttpClient.mapRequestEffect((request) =>
    ApiKeyGatewayContextTransport.pipe(
      Effect.map(
        Option.match({
          onNone: () => request,
          onSome: (options) => {
            const correlated = HttpClientRequest.setHeader(
              HttpClientRequest.prependUrl(request, options.baseUrl.toString()),
              'x-correlation-id',
              options.requestCorrelation,
            );
            return options.storefrontRequest === undefined
              ? correlated
              : HttpClientRequest.setHeader(correlated, STOREFRONT_REQUEST_HEADER, options.storefrontRequest);
          },
        }),
      ),
    ),
  ),
});

/** One request-scoped transport seam shared by the two API-key-authenticated issuer operations. */
const withApiKeyGatewayContextTransport =
  (options: ApiKeyGatewayContextTransportOptions) =>
  <Success, Failure, Requirements>(effect: Effect.Effect<Success, Failure, Requirements>) =>
    effect.pipe(
      // oxlint-disable-next-line effect-native/no-effect-provide-in-library -- Request-scoped server transport options must remain private to this server-only client and must not become a caller-visible application service. expires: 2027-03-31.
      Effect.provideService(ApiKeyGatewayContextTransport, Option.some(options)),
    );

/**
 * Server-only client for Shell-owned API-key capability issuance.
 *
 * The API key authenticates the calling deployment to Shell. Shell resolves its bound Principal
 * and Tenant, validates the requested Legal Entity, and issues a fresh audience-scoped assertion.
 */
export const issueApiKeyGatewayContext = (
  payload: GatewayContextRequest,
  options: ApiKeyGatewayContextClientOptions,
): Effect.Effect<GatewayContextResponse, GatewayContextClientError> =>
  Schema.decodeEffect(GatewayContextRequestSchema)(payload).pipe(
    Effect.flatMap((decodedPayload) =>
      apiKeyGatewayContextClient.pipe(
        Effect.flatMap((client) =>
          client.gatewayContext.issueApiKeyGatewayContext({
            headers: { 'x-api-key': Redacted.value(options.apiKey) },
            payload: decodedPayload,
          }),
        ),
      ),
    ),
    withApiKeyGatewayContextTransport(options),
  );

export const defaultShellGatewayApiBaseUrl = shellGatewayContextContract.apiPrefix;

/**
 * The module credential authenticates only the calling deployment. Shell takes the subject from the
 * payload and derives the calling module (the actor) from that credential's binding.
 */
export const issueDelegatedGatewayContext = (
  payload: GatewayDelegatedContextRequest,
  options: ApiKeyGatewayContextClientOptions,
): Effect.Effect<GatewayContextResponse, GatewayContextClientError> =>
  Schema.decodeEffect(GatewayDelegatedContextRequestSchema)(payload).pipe(
    Effect.flatMap((decodedPayload) =>
      apiKeyGatewayContextClient.pipe(
        Effect.flatMap((client) =>
          client.gatewayContext.issueDelegatedGatewayContext({
            headers: { 'x-api-key': Redacted.value(options.apiKey) },
            payload: decodedPayload,
          }),
        ),
      ),
    ),
    withApiKeyGatewayContextTransport(options),
  );
