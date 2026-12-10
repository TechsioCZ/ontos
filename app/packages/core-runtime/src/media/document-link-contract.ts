import { Schema } from 'effect';

import { MediaAssetRefSchema } from '../resources/media-asset.ts';
import { CATALOG_DOCUMENT_OWNER_MODULE_ID } from './linked-owner.ts';

/* The public shape of the document link change: which document of the document owner one asset is, or no longer is. */

const DocumentLinkChangeSchema = Schema.Literals(['END', 'LINK']);
const DocumentIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('LinkedDocumentId'),
);
const DocumentTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));

export const ChangeDocumentLinkPayloadSchema = Schema.Struct({
  change: DocumentLinkChangeSchema,
  documentRef: Schema.Struct({
    moduleId: Schema.Literal(CATALOG_DOCUMENT_OWNER_MODULE_ID),
    resourceId: Schema.toEncoded(DocumentIdSchema),
    resourceType: Schema.String.check(
      Schema.isMaxLength(200),
      Schema.isPattern(/^commerce\.catalog\.[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
    ),
    tenantId: Schema.toEncoded(DocumentTenantIdSchema),
  }),
  mediaAssetRef: MediaAssetRefSchema,
});
export type ChangeDocumentLinkPayload = typeof ChangeDocumentLinkPayloadSchema.Type;

export const ChangeDocumentLinkResultSchema = Schema.Struct({
  change: DocumentLinkChangeSchema,
  mediaAssetRef: MediaAssetRefSchema,
});
