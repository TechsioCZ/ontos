import { Effect, Schema } from 'effect';
import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyDemoCatalogContext } from './demo-catalog.ts';
import { symmyDemoOrderErpImportOwnerOperation as ownerOperation } from './demo-order-erp-import.ts';
import {
  SymmyDemoOrderErpDocumentResponseSchema,
  symmyDemoOrderErpDocumentResult,
} from './demo-order-erp-documents-contract.ts';
import type { SymmyDemoOrderErpDocumentRequest } from './demo-order-erp-documents-contract.ts';
import { recordSymmyDemoOrderErpReport } from './demo-order-erp-state.ts';

/**
 * One document's PDF per call, through the same owner operation as the order's ERP state. Merchandise stores it in Core
 * Media linked to the order, so the customer and staff can download it; the key is scoped to this document of this
 * order, so a retry with the same key and body stores nothing twice.
 */
export const executeSymmyDemoOrderErpDocument = Effect.fn('SymmyDemoOrders.erpDocument')(function* erpDocument(
  context: SymmyDemoCatalogContext,
  orderId: string,
  request: SymmyDemoOrderErpDocumentRequest,
) {
  const result = yield* recordSymmyDemoOrderErpReport(
    context,
    orderId,
    symmyDemoOrderErpDocumentResult(request),
    `order-erp-document:${request.kind}:${request.number}`,
  );
  if (result.erpDocument === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const { mediaAssetId: _internal, ...file } = result.erpDocument.file;
  return yield* Schema.decodeUnknownEffect(SymmyDemoOrderErpDocumentResponseSchema)({
    document: { file, kind: request.kind, number: request.number },
    orderId,
    outcome: result.erpDocument.outcome,
    ownerModuleId: ownerOperation.moduleId,
    revision: result.revision,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
});
