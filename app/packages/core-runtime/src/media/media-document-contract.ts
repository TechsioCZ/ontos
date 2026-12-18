// Core Media contract for documents (the browser-safe half): the upload shape, the limit and the content-signature
// detection of the business documents a module attaches to its own resources (an ERP invoice of an order).
import { Schema } from 'effect';

/** Document types Core accepts, detected from content, never from a filename or a client-supplied MIME type. */
export const MEDIA_DOCUMENT_MIME_TYPES = ['application/pdf'] as const;
export type MediaDocumentMimeType = (typeof MEDIA_DOCUMENT_MIME_TYPES)[number];

/**
 * Stored byte limit of one document. A document is delivered as base64 inside a JSON answer, and the Storefront API
 * edge reads at most 4 MiB of an owner answer: 2 MiB is about 2.7 MiB of base64. An ERP invoice is far smaller.
 */
export const MEDIA_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

/** One uploaded document: its file name and its bytes as base64. */
export const MediaDocumentUploadSchema = Schema.Struct({
  contentBase64: Schema.String.check(
    Schema.isMinLength(8),
    Schema.isMaxLength(Math.ceil(MEDIA_DOCUMENT_MAX_BYTES / 3) * 4),
  ),
  filename: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
});
export type MediaDocumentUpload = typeof MediaDocumentUploadSchema.Type;

// `%PDF-`: every PDF starts with its header (ISO 32000-1, 7.5.2).
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

/** The document type proven by the content's signature; undefined for anything Core does not accept. */
export const detectDocumentMimeType = (bytes: Uint8Array): MediaDocumentMimeType | undefined =>
  bytes.length >= PDF_SIGNATURE.length && PDF_SIGNATURE.every((value, index) => bytes[index] === value)
    ? 'application/pdf'
    : undefined;
