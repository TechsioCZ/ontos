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
import { SymmyDemoOrderErpStateResponseSchema, symmyDemoOrderErpStateResult } from './demo-order-erp-state-contract.ts';
import type { SymmyDemoOrderErpStateRequest } from './demo-order-erp-state-contract.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';

const ownerProblemSchema = Schema.Union(recordOrderErpImportActionErrors);
const isOwnerProblem = Schema.is(ownerProblemSchema);
const decodePayload = Schema.decodeUnknownEffect(Schema.toType(RecordOrderErpImportPayloadSchema));
/** What the integrator reports on one order. */
type OwnerReport = (typeof RecordOrderErpImportPayloadSchema.Type)['command']['result'];

const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current integration route cannot report the ERP state or documents of orders for this company.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Order ERP state report forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

/** The same owner operation records import results, ERP state and ERP documents, so the same enrolment admits all. */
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
 * One owner report on an imported order (its ERP state, or the PDF of one of its documents) under the enrolled company
 * and a fresh owner assertion. The owner decides what the report does to the order; its key binds the caller's key to
 * the enrolled source, to this order and to the kind of report (`keyScope`), so a retry with the same key and body
 * writes nothing twice.
 */
export const recordSymmyDemoOrderErpReport = Effect.fn('SymmyDemoOrders.erpReport')(function* erpReport(
  context: SymmyDemoCatalogContext,
  orderId: string,
  report: OwnerReport,
  keyScope: string,
) {
  const company = yield* requireScope(context);
  // The order's ERP state is its own, so no catalog revision applies.
  const payload = yield* decodePayload({
    command: { _tag: 'RecordOrderErpImport', orderId, result: report },
    expectedRevision: 0,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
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
    `${keyScope}:${orderId}`,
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
  return result;
});

/** One ERP state report per call (`recordSymmyDemoOrderErpReport`): the order's status and payment status after it. */
export const executeSymmyDemoOrderErpState = Effect.fn('SymmyDemoOrders.erpState')(function* erpState(
  context: SymmyDemoCatalogContext,
  orderId: string,
  request: SymmyDemoOrderErpStateRequest,
) {
  const result = yield* recordSymmyDemoOrderErpReport(
    context,
    orderId,
    symmyDemoOrderErpStateResult(request),
    'order-erp-state',
  );
  if (result.erpState === undefined) {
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
