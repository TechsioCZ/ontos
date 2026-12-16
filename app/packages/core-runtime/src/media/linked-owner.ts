import { Schema } from 'effect';

/*
 * The first document owner of Core Media (#1791). Another owner is another declared module and another workload key,
 * never a wildcard. Plain values, so the public contracts can name them without the persistence.
 */
export const CATALOG_DOCUMENT_OWNER_MODULE_ID = 'commerce.catalog';
export const CATALOG_DOCUMENT_DOWNLOAD_WORKLOAD = 'core.media.catalog-document-download';

/** The exact owner read required to open a linked document, pinned against Catalog's registration in its boundary test. */
export const CATALOG_DOCUMENT_READER = {
  accessDeclaration: {
    key: 'commerce.catalog.catalog-document-current.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'catalog-document', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  entrypoint: {
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: 'commerce.catalog.api.catalog-document-current',
    moduleKey: CATALOG_DOCUMENT_OWNER_MODULE_ID,
    role: 'api',
    scope: 'tenant',
  },
  legalEntityScope: 'optional',
  schemaVersion: '1',
} as const;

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
