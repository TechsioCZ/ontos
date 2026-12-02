import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Layer, Logger, References, Result, Schema, Tracer } from 'effect';

import { commerceSearchApi } from '../shared/api.ts';
import { CommerceSearchInfrastructureHealthSchema } from '../shared/infrastructure-health.ts';
import { ultramodernApiMarker } from '../shared/ultramodern-build.ts';
import { commerceSearchManifest } from '../vertical.manifest.ts';
// <generated-governed-http-handler-support-imports>
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
// </generated-governed-http-handler-imports>

const runtimeObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

const infrastructureHealth = Result.getOrThrow(
  Schema.decodeUnknownResult(CommerceSearchInfrastructureHealthSchema)({
    activationDefault: commerceSearchManifest.activation.defaultState,
    marker: ultramodernApiMarker,
    moduleId: commerceSearchManifest.module.id,
    searchPublished: Object.keys(commerceSearchManifest.publicSurface.api).length > 0,
    status: 'foundation_only',
  }),
);

const infrastructureHealthLive = HttpApiBuilder.group(commerceSearchApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () => Effect.succeed(infrastructureHealth)),
);

export const governedReadApiHandlersLive = Layer.mergeAll(
  Layer.empty,
  // <generated-governed-http-handler-layers>
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  // </generated-governed-http-handler-support-layers>
  Layer.provide(Layer.empty),
);

/** The one infrastructure route does not publish or admit customer Search. */
export const makeCommerceSearchApiRuntime = () =>
  assembleEffectBffRuntime({
    api: commerceSearchApi,
    handlers: Layer.mergeAll(infrastructureHealthLive, governedReadApiHandlersLive),
    transport: runtimeObservabilityLive,
  });

export default makeCommerceSearchApiRuntime();
