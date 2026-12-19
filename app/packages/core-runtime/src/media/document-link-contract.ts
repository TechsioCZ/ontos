import { Schema } from 'effect';

import { MediaAssetRefSchema } from '../resources/media-asset.ts';
import { LinkedDocumentRefSchema } from './linked-owner.ts';

/* The public shape of the document link change: which document of the document owner one asset is, or no longer is. */

const DocumentLinkChangeSchema = Schema.Literals(['END', 'LINK', 'RECOVER_RESTRICTION']);
export const ChangeDocumentLinkPayloadSchema = Schema.Struct({
  change: DocumentLinkChangeSchema,
  documentRef: LinkedDocumentRefSchema,
  mediaAssetRef: MediaAssetRefSchema,
});
export type ChangeDocumentLinkPayload = typeof ChangeDocumentLinkPayloadSchema.Type;

export const ChangeDocumentLinkResultSchema = Schema.Struct({
  change: DocumentLinkChangeSchema,
  mediaAssetRef: MediaAssetRefSchema,
});
