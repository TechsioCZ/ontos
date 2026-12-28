import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { Effect, HttpApiBuilder, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';

import {
  commerceStorefrontApiApi,
  commerceStorefrontApiApiContract,
  commerceStorefrontApiOperationContexts,
} from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';

import { Layer, References, Tracer, Logger } from 'effect';

import {
  storefrontDocumentationLive,
  storefrontOpenApiResponse,
  storefrontSwaggerResponse,
} from '@app/commerce-storefront-api-contracts/openapi';
import { STOREFRONT_CONSENT_ID_MAX_LENGTH } from '@app/commerce-storefront-api-contracts/retail-consents';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfigLive,
  ModuleStateGateLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { GatewayPrincipalVerifierLive } from '@app/gateway-principal-verifier/server';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { FetchHttpClient } from 'effect/http';

// <generated-governed-http-handler-support-imports>
import { ChannelClientSlotsLive } from './ingress/channel-concurrency.ts';
import { SearchReadSharesLive } from './ingress/search-read-shares.ts';
import { channelOutboundTransport } from './ingress/channel-gateway.ts';
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
import { contextChannelIngressLive } from './ingress/context-ingress.ts';
import { counterpartyAccessChangeChannelIngressLive } from './ingress/counterparty-access-change-ingress.ts';
import { counterpartyAccessChannelIngressLive } from './ingress/counterparty-access-ingress.ts';
import { counterpartyAddressBookChannelIngressLive } from './ingress/counterparty-address-book-ingress.ts';
import { counterpartyPaymentTermsChannelIngressLive } from './ingress/counterparty-payment-terms-ingress.ts';
import { counterpartyProfileChannelIngressLive } from './ingress/counterparty-profile-ingress.ts';
import { meChannelIngressLive } from './ingress/me-ingress.ts';
import { productsChannelIngressLive } from './ingress/products-ingress.ts';
import { retailAddressBookChannelIngressLive } from './ingress/retail-address-book-ingress.ts';
import { retailPaymentTermsChannelIngressLive } from './ingress/retail-payment-terms-ingress.ts';
import { retailProductPriceChannelIngressLive } from './ingress/retail-product-price-ingress.ts';
import { retailProfileChannelIngressLive } from './ingress/retail-profile-ingress.ts';
import { contentsChannelIngressLive } from './ingress/contents-ingress.ts';
import { counterpartyInvitationDetailChannelIngressLive } from './ingress/counterparty-invitation-detail-ingress.ts';
import { counterpartyInvitationChannelIngressLive } from './ingress/counterparty-invitation-ingress.ts';
import { invitationAcceptanceChannelIngressLive } from './ingress/invitation-acceptance-ingress.ts';
import { cartChangesChannelIngressLive } from './ingress/cart-changes-ingress.ts';
import { cartsChannelIngressLive } from './ingress/carts-ingress.ts';
import { checkoutChangesChannelIngressLive } from './ingress/checkout-changes-ingress.ts';
import { checkoutChannelIngressLive } from './ingress/checkout-ingress.ts';
import { invoicesChannelIngressLive } from './ingress/invoices-ingress.ts';
import { retailConsentChangeChannelIngressLive } from './ingress/retail-consent-change-ingress.ts';
import { retailConsentsChannelIngressLive } from './ingress/retail-consents-ingress.ts';
import { retailPaymentTermPreferenceChannelIngressLive } from './ingress/retail-payment-term-preference-ingress.ts';
import { searchChannelIngressLive } from './ingress/search-ingress.ts';
import { marketsChannelIngressLive } from './ingress/markets-ingress.ts';
import { storefrontInquiriesChannelIngressLive } from './ingress/storefront-inquiries-ingress.ts';
import { storefrontMerchandiseChannelIngressLive } from './ingress/storefront-merchandise-ingress.ts';
import { storefrontOrdersChannelIngressLive } from './ingress/storefront-orders-ingress.ts';
import { storefrontLiveChangesChannelIngressLive } from './ingress/storefront-live-changes-ingress.ts';
import { storefrontCatalogReadsChannelIngressLive } from './ingress/storefront-catalog-reads-ingress.ts';
import { customerEnrollmentsChannelIngressLive } from './ingress/customer-enrollments-ingress.ts';
import { customerEnrollmentDetailChannelIngressLive } from './ingress/customer-enrollment-detail-ingress.ts';
import { portalAccountChannelIngressLive } from './ingress/portal-account-ingress.ts';
import { portalAccountChangesChannelIngressLive } from './ingress/portal-account-changes-ingress.ts';

// </generated-governed-http-handler-imports>

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

// Readiness only: a public route is published when its owner capability is real (ADR-0034).
const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  return operationContext.traceId === undefined
    ? attributes
    : { ...attributes, 'modernjs.trace.id': operationContext.traceId };
};

/** The native assembly installs handlers; the owner composes actual logging and span services here. */
const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

const commerceStorefrontApiReadinessLayer = HttpApiBuilder.group(commerceStorefrontApiApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: {
        appId: ultramodernApiMarker.appId,
        build: ultramodernApiMarker.build,
        buildMarker: ultramodernApiMarker.buildMarker,
        deployProfile: ultramodernApiMarker.deployProfile,
        packageName: ultramodernApiMarker.packageName,
        sourceRevision: ultramodernApiMarker.sourceRevision,
        surface: ultramodernApiMarker.surface,
        unitId: ultramodernApiMarker.unitId,
        version: ultramodernApiMarker.version,
      },
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.commerceStorefrontApi.readiness', {
        attributes: operationAttributes(commerceStorefrontApiOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

/** The Storefront API's OpenAPI document and Swagger documentation, generated from the mounted API; public. */
const storefrontDocumentationHandlersLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-documentation',
  (handlers) =>
    handlers.handle('openapi', () => storefrontOpenApiResponse).handle('docs', () => storefrontSwaggerResponse),
);

const apiHandlersLive = Layer.mergeAll(
  commerceStorefrontApiReadinessLayer,
  storefrontDocumentationHandlersLive,
  // <generated-governed-http-handler-layers>
  contextChannelIngressLive,
  counterpartyAccessChangeChannelIngressLive,
  counterpartyAccessChannelIngressLive,
  counterpartyAddressBookChannelIngressLive,
  counterpartyPaymentTermsChannelIngressLive,
  counterpartyProfileChannelIngressLive,
  meChannelIngressLive,
  productsChannelIngressLive,
  retailAddressBookChannelIngressLive,
  retailPaymentTermsChannelIngressLive,
  retailProductPriceChannelIngressLive,
  retailProfileChannelIngressLive,
  contentsChannelIngressLive,
  counterpartyInvitationChannelIngressLive,
  counterpartyInvitationDetailChannelIngressLive,
  retailConsentsChannelIngressLive,
  retailConsentChangeChannelIngressLive,
  invitationAcceptanceChannelIngressLive,
  retailPaymentTermPreferenceChannelIngressLive,
  searchChannelIngressLive,
  marketsChannelIngressLive,
  storefrontInquiriesChannelIngressLive,
  storefrontMerchandiseChannelIngressLive,
  storefrontOrdersChannelIngressLive,
  storefrontLiveChangesChannelIngressLive,
  storefrontCatalogReadsChannelIngressLive,
  customerEnrollmentsChannelIngressLive,
  customerEnrollmentDetailChannelIngressLive,
  portalAccountChannelIngressLive,
  portalAccountChangesChannelIngressLive,
  invoicesChannelIngressLive,
  cartsChannelIngressLive,
  cartChangesChannelIngressLive,
  checkoutChannelIngressLive,
  checkoutChangesChannelIngressLive,
  // </generated-governed-http-handler-layers>
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(
  Layer.provide(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeedContext(channelOutboundTransport)))),
);

/** What the channel boundary needs from its host: the module-state gate, the admitted release and verification keys. */
const channelGatewayDependenciesLive = Layer.mergeAll(
  ModuleStateGateLive.pipe(
    Layer.provide(TenantModuleStateServiceLive),
    Layer.provide(corePersistenceLive),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
    Layer.provide(DatabaseConfigLive),
  ),
  ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSourceLive)),
  GatewayPrincipalVerifierLive,
  nodeCryptoLayer,
);

/**
 * The platform answers an unparsable `application/json` body or data envelope header itself, before any edge code and
 * without the error contract or a correlation id. It reads a body whose content type merely contains that media type;
 * without the content type it passes the body on unread, and HttpApi, whose default media type is JSON, parses it after
 * the edge's admission and answers a failure as the declared `REQUEST_INVALID`. The edge uses no data envelope.
 */
const leaveJsonBodyToHttpApi = <Answer>({
  next,
  request,
}: {
  readonly next: () => Answer;
  readonly request: Request;
}) => {
  if (request.headers.get('content-type')?.toLowerCase().includes('application/json') === true) {
    request.headers.delete('content-type');
  }
  request.headers.delete('x-modernjs-data-envelope');
  return next();
};

// The inferred type of the whole HttpApi runtime is too long for the compiler to write into a declaration file.
type CommerceStorefrontApiApiRuntime = EffectBffDefinition<typeof commerceStorefrontApiApi> &
  EffectBffRuntime<typeof commerceStorefrontApiApi>;

export const makeCommerceStorefrontApiApiRuntime = (
  channelGatewayDependencies: typeof channelGatewayDependenciesLive = channelGatewayDependenciesLive,
): CommerceStorefrontApiApiRuntime =>
  defineEffectBff({
    api: commerceStorefrontApiApi,
    // The framework's batch alias would run up to 16 route calls under one outer Authorization.
    dataPlatform: { batch: { enabled: false } },
    interceptRequest: leaveJsonBodyToHttpApi,
    layer: HttpApiBuilder.layer(commerceStorefrontApiApi).pipe(
      Layer.provide(
        apiHandlersLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              RequestSchemaProblemLive,
              channelGatewayDependencies,
              ChannelClientSlotsLive,
              SearchReadSharesLive,
              storefrontDocumentationLive(commerceStorefrontApiApi, commerceStorefrontApiApiContract.apiPrefix),
            ),
          ),
          Layer.provide(runtimeObservabilityLive),
          Layer.orDie,
        ),
      ),
      Layer.merge(requestTelemetryMiddleware),
      Layer.provideMerge(runtimeObservabilityLive),
    ),
    // Consent IDs are the longest path parameter. Let the endpoint schemas reject shorter fields such as useKey.
    routerConfig: { maxParamLength: STOREFRONT_CONSENT_ID_MAX_LENGTH },
  });
// The server entry reaches contract values only through this bundled composition, never by a plain require.
export { storefrontMethodCarriesBody } from '@app/commerce-storefront-api-contracts/channel-request';
export { storefrontPreflightAnswer } from './ingress/channel-cors.ts';

const apiRuntime: CommerceStorefrontApiApiRuntime = makeCommerceStorefrontApiApiRuntime();

export default apiRuntime;
