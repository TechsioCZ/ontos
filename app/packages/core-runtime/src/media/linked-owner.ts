import { Schema } from 'effect';

/*
 * The first document owner of Core Media (#1791). Another owner is another declared module and another workload key,
 * never a wildcard. Plain values, so the public contracts can name them without the persistence.
 */
export const CATALOG_DOCUMENT_OWNER_MODULE_ID = 'commerce.catalog';
export const CATALOG_DOCUMENT_DOWNLOAD_WORKLOAD = 'core.media.catalog-document-download';

const DocumentIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('LinkedDocumentId'),
);
const DocumentTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));

/** One document of the document owner: what a link names, and what the owner names when it reads the linked asset. */
export const LinkedDocumentRefSchema = Schema.Struct({
  moduleId: Schema.Literal(CATALOG_DOCUMENT_OWNER_MODULE_ID),
  resourceId: Schema.toEncoded(DocumentIdSchema),
  resourceType: Schema.String.check(
    Schema.isMaxLength(200),
    Schema.isPattern(/^commerce\.catalog\.[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
  ),
  tenantId: Schema.toEncoded(DocumentTenantIdSchema),
});
