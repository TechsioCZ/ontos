import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';

import { commerceStorefrontApiApi, commerceStorefrontApiOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';

import { Layer, Logger, References, Tracer } from 'effect';

// <generated-governed-http-handler-support-imports>
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
// </generated-governed-http-handler-imports>

// Readiness only: a public route is published when its owner capability is real (ADR-0032).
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
const runtimeObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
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

const apiHandlersLive = Layer.mergeAll(
  commerceStorefrontApiReadinessLayer,
  // <generated-governed-http-handler-layers>
  // </generated-governed-http-handler-layers>
);
export const makeCommerceStorefrontApiApiRuntime = () =>
  assembleEffectBffRuntime({
    api: commerceStorefrontApiApi,
    handlers: apiHandlersLive.pipe(
      Layer.provide(Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive)),
      Layer.orDie,
    ),
  });
const apiRuntime = makeCommerceStorefrontApiApiRuntime();

export default apiRuntime;
