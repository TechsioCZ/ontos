import { executeRecordOrderErpImportWithAuthorization } from '@app/merchandise/apis/record-order-erp-import-action/client';
import { recordOrderErpImportActionErrors } from '@app/merchandise/apis/record-order-erp-import-action';
import { RecordOrderErpImportPayloadSchema } from '@app/merchandise/contracts/record-order-erp-import';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { symmyInvalidProblem, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  symmyDemoCatalogDigest as digest,
  symmyDemoCatalogScopeIdentity as scopeIdentity,
} from './demo-catalog-identity.ts';
import type { SymmyDemoCatalogContext } from './demo-catalog.ts';
import { SymmyDemoOrderErpImportResponseSchema, symmyDemoOrderErpImportCommand } from './demo-orders-contract.ts';
import type { SymmyDemoOrderErpImportRequest } from './demo-orders-contract.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';

const ownerProblemSchema = Schema.Union(recordOrderErpImportActionErrors);
const isOwnerProblem = Schema.is(ownerProblemSchema);

export const symmyDemoOrderErpImportOwnerOperation = {
  entrypointKey: 'demo.merchandise.record-order-erp-import',
  moduleId: 'demo.merchandise',
  schemaVersion: '1',
} as const;

const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current integration route cannot report order imports for this company.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Order import report forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

const requireScope = (context: SymmyDemoCatalogContext) =>
  context.scope.legalEntityId !== undefined &&
  context.idempotencyKey.length > 0 &&
  context.idempotencyKey.length <= 200 &&
  context.scope.allowedOwnerOperations.some(
    ({ entrypointKey, moduleId, schemaVersion }) =>
      entrypointKey === symmyDemoOrderErpImportOwnerOperation.entrypointKey &&
      moduleId === symmyDemoOrderErpImportOwnerOperation.moduleId &&
      schemaVersion === symmyDemoOrderErpImportOwnerOperation.schemaVersion,
  )
    ? Effect.succeed(context.scope.legalEntityId)
    : Effect.fail(forbidden);

/**
 * One report per call, under the enrolled company and a fresh owner assertion. The owner key binds the caller's key to
 * the enrolled source and the order, so a retry with the same key and body writes nothing twice.
 */
export const executeSymmyDemoOrderErpImport = Effect.fn('SymmyDemoOrders.erpImport')(function* erpImport(
  context: SymmyDemoCatalogContext,
  orderId: string,
  request: SymmyDemoOrderErpImportRequest,
) {
  const company = yield* requireScope(context);
  const payload = yield* Schema.decodeUnknownEffect(RecordOrderErpImportPayloadSchema)(
    symmyDemoOrderErpImportCommand(orderId, request),
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  if (context.admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const assertion = yield* context.admission.acquireOwnerAssertion({ audience: 'merchandise', legalEntityId: company });
  if (assertion.compositionRevision !== context.admission.compositionRevision) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, 'merchandise');
  const idempotencyKey = yield* Schema.encodeEffect(Schema.String.pipe(Schema.Array, Schema.fromJsonString))([
    yield* scopeIdentity(context.scope),
    context.idempotencyKey,
    `order-erp-import:${orderId}`,
  ]).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
    Effect.flatMap(digest),
  );
  const result = yield* executeRecordOrderErpImportWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* context.newRequestIdentifier,
    { baseUrl, compositionRevision: assertion.compositionRevision, idempotencyKey },
  ).pipe(Effect.mapError((error) => (isOwnerProblem(error) ? error : symmyUnavailableProblem)));
  if (!('entityIds' in result) || result.entityIds.length !== 1 || String(result.entityIds[0]) !== orderId) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  yield* Effect.annotateCurrentSpan('ontos.erp.outcome', request.outcome);
  return yield* Schema.decodeUnknownEffect(SymmyDemoOrderErpImportResponseSchema)({
    orderId,
    outcome: request.outcome,
    ownerModuleId: symmyDemoOrderErpImportOwnerOperation.moduleId,
    revision: result.revision,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
});

export type SymmyDemoOrderErpImportProblem = SymmyIngressProblem | typeof ownerProblemSchema.Type;
