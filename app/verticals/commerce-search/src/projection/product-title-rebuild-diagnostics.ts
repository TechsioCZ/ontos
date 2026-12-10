import { Cause, Effect, Schema } from 'effect';

export const ProductTitleRebuildFailureStage = Schema.Literals([
  'delivery-context',
  'read-generation',
  'inventory-delegation',
  'inventory-response',
  'detail-delegation',
  'detail-response',
  'observe-catalog',
  'build-manifest',
  'generation-key',
  'begin-generation',
  'stage-generation',
  'verify-manifest',
  'verify-catalog-epoch',
  'activate-generation',
]);

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
const prefix = 'product-title-rebuild-failure';

export const readProductTitleRebuildStage = (message: string, requestId: string) => {
  const marker = `${prefix} ${requestId} `;
  const stage = message.slice(marker.length);
  return isUuid(requestId) && message.startsWith(marker) && Schema.is(ProductTitleRebuildFailureStage)(stage)
    ? stage
    : undefined;
};

const reportProductTitleRebuildFailure = (
  requestId: string | undefined,
  stage: typeof ProductTitleRebuildFailureStage.Type,
) => (isUuid(requestId) ? Effect.logWarning(`${prefix} ${requestId} ${stage}`) : Effect.void);

export const atProductTitleRebuildStage =
  (context: { readonly originatorInvocationId?: string }, stage: typeof ProductTitleRebuildFailureStage.Type) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.tapCause(effect, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : reportProductTitleRebuildFailure(context.originatorInvocationId, stage),
    );
