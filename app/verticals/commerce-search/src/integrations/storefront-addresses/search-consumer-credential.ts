import { FetchHttpClient } from 'effect/http';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { executeStorefrontAddressesWithAuthorization } from '@app/storefront-url-contracts/storefront-addresses/client';
import type {
  StorefrontAddressesRequest,
  StorefrontAddressesResponseSchema,
} from '@app/storefront-url-contracts/storefront-addresses';
import { Context, Effect, Layer, Predicate } from 'effect';
import type { Redacted } from 'effect';
import { SearchConsumerCredentialUnavailableError } from './search-consumer-credential-unavailable-error.ts';

export interface SearchConsumerKey {
  readonly apiKey: Redacted.Redacted;
  readonly principalId: string;
  readonly tenantId: string;
}

interface RegistryCall {
  readonly compositionRevision: string;
  readonly payload: StorefrontAddressesRequest;
  readonly requestCorrelation: string;
}

export class SearchConsumerCredential extends Context.Service<
  SearchConsumerCredential,
  {
    readonly hasUniqueKey: (tenantId: string) => boolean;
    readonly read: (
      call: RegistryCall,
    ) => Effect.Effect<typeof StorefrontAddressesResponseSchema.Type, SearchConsumerCredentialUnavailableError>;
  }
>()('@app/commerce-search/integrations/storefront-addresses/search-consumer-credential/SearchConsumerCredential') {}

const strictly =
  <Answer>(send: (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit) => Answer) =>
  (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Answer =>
    send(input, { ...init, cache: 'no-store', redirect: 'manual' });

const unavailable = (cause?: unknown) =>
  new SearchConsumerCredentialUnavailableError({
    reason:
      cause === undefined
        ? 'The Registry scope is invalid'
        : 'The scoped Registry read could not be authenticated or completed',
  });

/** One managed service key per Tenant. The assertion is single-use, including for consecutive batches. */
export const searchConsumerCredentialLayer = ({
  keys,
  shellUrl,
}: {
  readonly keys: readonly SearchConsumerKey[];
  readonly shellUrl: string;
}) => {
  const byTenant = Map.groupBy(keys, (key) => key.tenantId);
  const keyFor = (tenantId: string) => {
    const matches = byTenant.get(tenantId);
    return matches?.length === 1 ? matches[0] : undefined;
  };
  return Layer.succeed(SearchConsumerCredential, {
    hasUniqueKey: (tenantId) => keyFor(tenantId) !== undefined,
    read: Effect.fn('SearchRegistry.read')(function* read({
      compositionRevision,
      payload,
      requestCorrelation,
    }: RegistryCall) {
      const key = keyFor(payload.application.tenantId);
      if (key === undefined || !Predicate.isTagged(payload.query, 'LINKS')) {
        return yield* unavailable();
      }
      const issued = yield* issueApiKeyGatewayContext(
        { audience: 'storefront-registry', compositionRevision },
        {
          apiKey: key.apiKey,
          baseUrl: shellUrl,
          requestCorrelation,
        },
      ).pipe(Effect.updateService(FetchHttpClient.Fetch, strictly), Effect.mapError(unavailable));
      if (
        issued.compositionRevision !== compositionRevision ||
        (issued.machineContext !== undefined && issued.machineContext.principalId !== key.principalId)
      ) {
        return yield* unavailable();
      }
      const base = new URL(issued.apiBaseUrl, shellUrl);
      if (
        base.origin !== new URL(shellUrl).origin ||
        !/^\/(?:shell-super-app-api\/module-api\/storefront-registry\/[a-zA-Z0-9._~-]+\/)?storefront-registry-api$/u.test(
          base.pathname,
        )
      ) {
        return yield* unavailable();
      }
      return yield* executeStorefrontAddressesWithAuthorization(payload, `Bearer ${issued.token}`, requestCorrelation, {
        baseUrl: base.href,
        compositionRevision,
      }).pipe(Effect.updateService(FetchHttpClient.Fetch, strictly), Effect.mapError(unavailable));
    }),
  });
};
