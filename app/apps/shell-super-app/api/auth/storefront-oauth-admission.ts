import { LegalEntityIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { resolveStorefrontOAuthClient } from '@app/core-runtime/auth/storefront-oauth-client-binding';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import type { GatewayContextResponse } from '@app/shared-contracts';
import {
  StorefrontApplicationIdSchema,
  StorefrontChannelSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { currentStorefrontClientBindingOperation } from '@app/storefront-registry-contracts/current-storefront-client-binding';
import { Effect, Predicate, Schema } from 'effect';

import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import type { GatewayIssuerError } from './gateway-issuer.ts';
import { StorefrontOAuthIssuer } from './service.ts';
import { NativeAuthErrorStatus, oauthNativeCall } from './storefront-oauth-http.ts';

export const storefrontRegistryAudience = 'storefront-registry';
export const StorefrontOAuthRequestScopeSchema = Schema.Struct({
  channel: StorefrontChannelSchema,
  legalEntityId: LegalEntityIdSchema,
  storefrontAppId: StorefrontApplicationIdSchema,
  tenantId: TenantIdSchema,
});
export type StorefrontOAuthRequestScope = typeof StorefrontOAuthRequestScopeSchema.Type;

export class StorefrontOAuthAdmissionError extends Schema.TaggedError<StorefrontOAuthAdmissionError>()(
  'StorefrontOAuthAdmissionError',
  { cause: Schema.optionalKey(Schema.Defect()), status: Schema.Literals([401, 403, 503]) },
) {}
const failure = (status: 401 | 403 | 503) => (cause?: unknown) => new StorefrontOAuthAdmissionError({ cause, status });

interface MachinePrincipal {
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authenticationNamespaceId: typeof STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID;
  readonly authMethod: 'oauth_client';
  readonly principalId: string;
  readonly tenantId: string;
}

const registryRequestJson = Schema.fromJsonString(currentStorefrontClientBindingOperation.request);
const registryResponseJson = Schema.fromJsonString(currentStorefrontClientBindingOperation.response);
const readCurrentBinding = Effect.fn('StorefrontOAuth.readCurrentBinding')(function* readCurrentBinding(input: {
  readonly assertion: GatewayContextResponse;
  readonly catalog: ShellInstalledCatalog;
  readonly headers: Headers;
  readonly principal: MachinePrincipal;
  readonly scope: StorefrontOAuthRequestScope;
}) {
  const { assertion, catalog, headers, principal, scope } = input;
  const { provider, route } = currentStorefrontClientBindingOperation;
  const registry = catalog.composition.modules.find(
    (module) => module.moduleId === provider.moduleId && module.deployment.appId === storefrontRegistryAudience,
  );
  if (registry === undefined || !Predicate.isTagged(route, 'Module')) {
    return yield* failure(503)();
  }
  const body = yield* Schema.encodeUnknownEffect(registryRequestJson)({
    principalRef: { principalId: principal.principalId, tenantId: principal.tenantId },
    requestedChannel: scope.channel,
    storefrontAppId: scope.storefrontAppId,
  }).pipe(Effect.mapError(failure(503)));
  const result = yield* moduleReleaseFetch(
    new Request(`https://module.invalid/storefront-registry-api${route.path}`, {
      body,
      headers: {
        authorization: `Bearer ${assertion.token}`,
        'content-type': 'application/json',
        'x-correlation-id': headers.get('x-correlation-id') ?? 'storefront-oauth',
        'x-ontos-composition-revision': catalog.composition.revision,
      },
      method: 'POST',
      redirect: 'manual',
    }),
    registry,
  ).pipe(Effect.mapError(failure(503)));
  if (result.status !== 200) {
    const stream = result.body;
    if (stream !== null) {
      yield* oauthNativeCall(stream.cancel.bind(stream), failure(503));
    }
    return yield* failure([401, 403, 404].includes(result.status) ? 403 : 503)();
  }
  return yield* oauthNativeCall(result.text.bind(result), failure(503)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(registryResponseJson, { onExcessProperty: 'error' })),
    Effect.mapError(failure(503)),
  );
});

export interface StorefrontOAuthAdmissionRequest {
  readonly catalog: ShellInstalledCatalog;
  readonly headers: Headers;
  readonly scope: StorefrontOAuthRequestScope;
}

/** Current provider and Registry observations are used only within one assertion issuance. */
export const readStorefrontOAuthScope = Effect.fn('StorefrontOAuth.readScope')(function* readScope(input: {
  readonly catalog: ShellInstalledCatalog;
  readonly headers: Headers;
  readonly issueRegistryLookup: (
    principal: MachinePrincipal,
  ) => Effect.Effect<GatewayContextResponse, GatewayIssuerError>;
  readonly scope: StorefrontOAuthRequestScope;
}) {
  const { catalog, headers, scope } = input;
  const authorization = headers.get('authorization');
  if (authorization === null || headers.has('origin') || headers.has('sec-fetch-site')) {
    return yield* failure(401)();
  }
  const issuer = yield* StorefrontOAuthIssuer;
  const { authContextRef, clientId } = yield* oauthNativeCall(
    issuer.inspectStorefrontBearerForGateway.bind(undefined, { headers: new Headers({ authorization }) }),
    (cause) => failure(Schema.is(NativeAuthErrorStatus)(cause) && cause.status === 'UNAUTHORIZED' ? 401 : 503)(cause),
  );
  const identity = yield* resolveStorefrontOAuthClient(clientId).pipe(
    Effect.mapError((cause) =>
      failure(Predicate.isTagged(cause, 'PrincipalResolverUnavailableError') ? 503 : 401)(cause),
    ),
  );
  if (identity.tenantId !== scope.tenantId || scope.channel !== 'B2C') {
    return yield* failure(403)();
  }
  const principal: MachinePrincipal = {
    authBindingId: identity.authBindingId,
    authContextRef,
    authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'oauth_client',
    principalId: identity.principalId,
    tenantId: identity.tenantId,
  };
  const assertion = yield* input.issueRegistryLookup(principal).pipe(Effect.mapError(failure(503)));
  const binding = yield* readCurrentBinding({ assertion, catalog, headers, principal, scope });
  if (binding.outcome === 'UNAVAILABLE') {
    return yield* failure(503)();
  }
  if (
    binding.outcome !== 'CURRENT' ||
    binding.fact.principalRef.tenantId !== principal.tenantId ||
    binding.fact.principalRef.principalId !== principal.principalId ||
    binding.fact.storefrontAppId !== scope.storefrontAppId ||
    binding.fact.requestedChannel !== scope.channel ||
    !binding.fact.allowedChannels.includes(scope.channel)
  ) {
    return yield* failure(403)();
  }
  return {
    ...principal,
    legalEntityId: scope.legalEntityId,
    trustedStorefrontChannel: binding.fact.requestedChannel,
    trustedStorefrontId: binding.fact.storefrontAppId,
  };
});
