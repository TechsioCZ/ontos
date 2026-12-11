import {
  ApiKeyGatewayContextRequestSchema,
  GatewayContextApi,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from './gateway-context.ts';
import type {
  ApiKeyGatewayContextRequest,
  GatewayContextClientError,
  GatewayContextResponse,
  GatewayDelegatedContextRequest,
} from './gateway-context.ts';
import { makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { Context, Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { refuseRedirects, withoutFollowingRedirects } from './key-transport.ts';
import {
  STOREFRONT_REQUEST_HEADER,
  STOREFRONT_SEARCH_READ,
  STOREFRONT_SEARCH_READ_HEADER,
} from './storefront-request.ts';

export interface ApiKeyGatewayContextClientOptions {
  readonly apiKey: Redacted.Redacted;
  readonly baseUrl: string | URL;
  readonly requestCorrelation: string;
  /** The edge-generated identifier of the storefront request this exchange serves (`STOREFRONT_REQUEST_HEADER`). */
  readonly storefrontRequest?: string;
  /** The exchange serves a read-only storefront search (`STOREFRONT_SEARCH_READ_HEADER`). */
  readonly storefrontSearchRead?: boolean;
}

interface ApiKeyGatewayContextTransportOptions {
  readonly baseUrl: string | URL;
  readonly requestCorrelation: string;
  readonly storefrontRequest?: string;
  readonly storefrontSearchRead?: boolean;
}

const ApiKeyGatewayContextTransport = Context.Reference<Option.Option<ApiKeyGatewayContextTransportOptions>>(
  '@app/shared-contracts/gateway-context-api-key/ApiKeyGatewayContextTransport',
  {
    defaultValue: Option.none,
  },
);

const attachTransport = HttpClient.mapRequestEffect((request) =>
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
          const named =
            options.storefrontRequest === undefined
              ? correlated
              : HttpClientRequest.setHeader(correlated, STOREFRONT_REQUEST_HEADER, options.storefrontRequest);
          return options.storefrontSearchRead === true
            ? HttpClientRequest.setHeader(named, STOREFRONT_SEARCH_READ_HEADER, STOREFRONT_SEARCH_READ)
            : named;
        },
      }),
    ),
  ),
);

const apiKeyGatewayContextClient = makeEffectHttpApiClient(GatewayContextApi, {
  transformClient: (client) => client.pipe(attachTransport, refuseRedirects),
});

/** One request-scoped transport seam shared by the two API-key-authenticated issuer operations. */
const withApiKeyGatewayContextTransport =
  (options: ApiKeyGatewayContextTransportOptions) =>
  <Success, Failure, Requirements>(effect: Effect.Effect<Success, Failure, Requirements>) =>
    effect.pipe(
      withoutFollowingRedirects,
      Effect.updateService(ApiKeyGatewayContextTransport, () => Option.some(options)),
    );

/**
 * Server-only client for Shell-owned API-key capability issuance.
 *
 * The API key authenticates the calling deployment to Shell. Shell resolves its bound Principal
 * and Tenant, validates the requested Legal Entity, and issues a fresh audience-scoped assertion.
 */
export const issueApiKeyGatewayContext = (
  payload: ApiKeyGatewayContextRequest,
  options: ApiKeyGatewayContextClientOptions,
): Effect.Effect<GatewayContextResponse, GatewayContextClientError> =>
  Schema.decodeEffect(ApiKeyGatewayContextRequestSchema)(payload).pipe(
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
