/* eslint-disable oxc/no-barrel-file, sonarjs/no-wildcard-import -- The published client entrypoint aggregates generated governed Action clients; expires: 2027-03-31. */
import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import type {
  HttpClientError,
  HttpApi,
  HttpApiClient,
  HttpApiGroup,
  Schema,
} from '@modern-js/bff-effect/effect-client';

import {
  storefrontRegistryApi,
  storefrontRegistryApiContract,
  storefrontRegistryOperationContexts,
} from '../../shared/api.ts';
import type { OperationContext, StorefrontRegistryReadiness } from '../../shared/api.ts';

// oxlint-disable-next-line effect-native/no-scattered-browser-effect-run -- This generated public compatibility surface remains until the vertical adds a centralized browser runtime.
export { Effect, runEffectRequest } from '@modern-js/bff-effect/effect-client';
// <generated-action-http-client-exports>
export * from './claim-storefront-host-action-client.ts';
export * from './register-storefront-application-action-client.ts';
export * from './register-storefront-client-binding-action-client.ts';
export * from './release-storefront-host-action-client.ts';
export * from './revise-storefront-application-action-client.ts';
export * from './revoke-storefront-client-binding-action-client.ts';
export * from './transfer-storefront-host-action-client.ts';
export * from './set-storefront-dispatch-time-action-client.ts';
export {
  executeChangeStorefrontAddress,
  executeChangeStorefrontAddressWithAuthorization,
} from './change-storefront-address-action-client.ts';
export type { ChangeStorefrontAddressActionClientOptions } from './change-storefront-address-action-client.ts';
export {
  executeChangeStorefrontLanguage,
  executeChangeStorefrontLanguageWithAuthorization,
} from './change-storefront-language-action-client.ts';
export type { ChangeStorefrontLanguageActionClientOptions } from './change-storefront-language-action-client.ts';
export {
  executeManageStorefrontReader,
  executeManageStorefrontReaderWithAuthorization,
} from './manage-storefront-reader-action-client.ts';
export type { ManageStorefrontReaderActionClientOptions } from './manage-storefront-reader-action-client.ts';
// </generated-action-http-client-exports>

type StorefrontRegistryApiGroups =
  typeof storefrontRegistryApi extends HttpApi.HttpApi<infer _ApiId, infer Groups> ? Groups : never;

export type StorefrontRegistryClient = HttpApiClient.Client<
  Extract<StorefrontRegistryApiGroups, HttpApiGroup.Constraint>
>;

export type StorefrontRegistryClientError = HttpClientError.HttpClientError | Schema.SchemaError;
export type StorefrontRegistryClientEffect<Success> = Effect.Effect<Success, StorefrontRegistryClientError>;

export interface StorefrontRegistryClientOptions {
  baseUrl?: string | URL;
  locale?: string;
  operationContext?: OperationContext;
  // oxlint-disable-next-line effect-native/no-threaded-correlation-parameter -- This public option is the caller-provided W3C wire header consumed by the generated HTTP transport.
  traceparent?: string;
}

export const createStorefrontRegistryClient = (
  options: StorefrontRegistryClientOptions = {},
): StorefrontRegistryClientEffect<StorefrontRegistryClient> => {
  const requestContext = {};
  if (options.locale !== undefined) {
    Object.assign(requestContext, { locale: options.locale });
  }
  if (options.operationContext !== undefined) {
    Object.assign(requestContext, { operationContext: options.operationContext });
  }
  if (options.traceparent !== undefined) {
    Object.assign(requestContext, { traceparent: options.traceparent });
  }
  // oxlint-disable-next-line effect-native/no-per-operation-http-api-client -- The generated public factory binds caller-specific base URL and request metadata for one operation.
  return makeEffectHttpApiClient(storefrontRegistryApi, {
    baseUrl: options.baseUrl ?? storefrontRegistryApiContract.apiPrefix,
    requestContext,
  });
};

export const getStorefrontRegistryReadiness = (
  options: StorefrontRegistryClientOptions = {},
): StorefrontRegistryClientEffect<StorefrontRegistryReadiness> =>
  // oxlint-disable-next-line effect-native/no-per-operation-http-api-client -- The generated public wrapper delegates caller-specific request metadata without shared cross-request state.
  createStorefrontRegistryClient({
    ...options,
    operationContext: options.operationContext ?? storefrontRegistryOperationContexts.readiness,
  }).pipe(Effect.flatMap((client) => client.foundation.readiness({})));
