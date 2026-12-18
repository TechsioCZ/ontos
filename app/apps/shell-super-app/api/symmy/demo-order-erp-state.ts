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
import { symmyDemoOrderErpImportOwnerOperation as ownerOperation } from './demo-order-erp-import.ts';
import {
  SymmyDemoOrderErpStateResponseSchema,
  symmyDemoOrderErpStateCommand,
} from './demo-order-erp-state-contract.ts';
import type { SymmyDemoOrderErpStateRequest } from './demo-order-erp-state-contract.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';

const ownerProblemSchema = Schema.Union(recordOrderErpImportActionErrors);
const isOwnerProblem = Schema.is(ownerProblemSchema);
const decodePayload = Schema.decodeUnknownEffect(Schema.toType(RecordOrderErpImportPayloadSchema));

const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current integration route cannot report the ERP state of orders for this company.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Order ERP state report forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

/** The same owner operation records import results and ERP state, so the same enrolment admits both. */
const requireScope = (context: SymmyDemoCatalogContext) =>
  context.scope.legalEntityId !== undefined &&
  context.idempotencyKey.length > 0 &&
  context.idempotencyKey.length <= 200 &&
  context.scope.allowedOwnerOperations.some(
    ({ entrypointKey, moduleId, schemaVersion }) =>
      entrypointKey === ownerOperation.entrypointKey &&
      moduleId === ownerOperation.moduleId &&
      schemaVersion === ownerOperation.schemaVersion,
  )
    ? Effect.succeed(context.scope.legalEntityId)
    : Effect.fail(forbidden);

/**
 * One ERP state report per call, under the enrolled company and a fresh owner assertion. The owner decides what the
 * report does to the order; its key binds the caller's key to the enrolled source and to this order's state reports,
 * apart from its import reports, so a retry with the same key and body writes nothing twice.
 */
export const executeSymmyDemoOrderErpState = Effect.fn('SymmyDemoOrders.erpState')(function* erpState(
  context: SymmyDemoCatalogContext,
  orderId: string,
  request: SymmyDemoOrderErpStateRequest,
) {
  const company = yield* requireScope(context);
  const payload = yield* decodePayload(symmyDemoOrderErpStateCommand(orderId, request)).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
  );
  if (context.admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const assertion = yield* context.admission.acquireOwnerAssertion({ audience: 'merchandise', legalEntityId: company });
  if (assertion.compositionRevision !== context.admission.compositionRevision) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, 'merchandise');
  const idempotencyKey = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))([
    yield* scopeIdentity(context.scope),
    context.idempotencyKey,
    `order-erp-state:${orderId}`,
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
  if (
    !('entityIds' in result) ||
    result.entityIds.length !== 1 ||
    String(result.entityIds[0]) !== orderId ||
    result.erpState === undefined
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return yield* Schema.decodeUnknownEffect(SymmyDemoOrderErpStateResponseSchema)({
    ...result.erpState,
    orderId,
    ownerModuleId: ownerOperation.moduleId,
    revision: result.revision,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
});

export type SymmyDemoOrderErpStateProblem = SymmyIngressProblem | typeof ownerProblemSchema.Type;
