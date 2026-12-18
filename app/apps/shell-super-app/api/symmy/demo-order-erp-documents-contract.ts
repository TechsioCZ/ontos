import { recordOrderErpImportActionErrors } from '@app/merchandise/apis/record-order-erp-import-action';
import { OrderErpDocumentOutcomeSchema } from '@app/merchandise/contracts/apply-command';
import { MediaDocumentUploadSchema } from '@app/core-runtime/media/document-contract';
import {
  OrderErpDocumentKindSchema,
  OrderErpDocumentReportSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { Schema, Struct } from 'effect';
import { symmyWriteOptions } from './contract.ts';
import { SymmyDemoOrderIdSchema } from './demo-orders-contract.ts';

/**
 * The PDF of one ERP document of an imported order whose state was reported (`erp-state`): the document by kind and
 * number with its metadata (as in `erp-state` `documents`), and `file`, the PDF as base64 (at most 5 MiB).
 */
export const SymmyDemoOrderErpDocumentRequestSchema = Schema.Struct({
  ...OrderErpDocumentReportSchema.fields,
  file: MediaDocumentUploadSchema,
});
export type SymmyDemoOrderErpDocumentRequest = typeof SymmyDemoOrderErpDocumentRequestSchema.Type;

/** What filing did (`applied`, or `unchanged` for the file already stored) and the stored file, without its storage id. */
export const SymmyDemoOrderErpDocumentResponseSchema = Schema.Struct({
  document: Schema.Struct({
    file: Schema.Struct(Struct.omit(OrderErpDocumentOutcomeSchema.fields.file.fields, ['mediaAssetId'])),
    kind: OrderErpDocumentKindSchema,
    number: OrderErpDocumentReportSchema.fields.number,
  }),
  orderId: SymmyDemoOrderIdSchema,
  outcome: OrderErpDocumentOutcomeSchema.fields.outcome,
  ownerModuleId: Schema.Literal('demo.merchandise'),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SymmyDemoOrderErpDocumentResponse = typeof SymmyDemoOrderErpDocumentResponseSchema.Type;

export const SymmyDemoOrderErpDocumentErrors = [...symmyWriteOptions.error, ...recordOrderErpImportActionErrors];

/** The owner report filing one document (RecordOrderErpImport `DocumentFiled`). */
export const symmyDemoOrderErpDocumentResult = ({ file, ...document }: SymmyDemoOrderErpDocumentRequest) => ({
  _tag: 'DocumentFiled' as const,
  document,
  file,
});
