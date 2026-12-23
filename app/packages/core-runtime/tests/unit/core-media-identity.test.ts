import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CORE_MEDIA_ASSET_RESOURCE_TYPE,
  CoreMediaOwnerResourceRefSchema,
  CORE_MEDIA_MODULE_ID,
  MediaAssetIdSchema,
  TenantMediaAssetKeySchema,
  mediaAssetRefFor,
  mediaAssetTarget,
  resolveMediaAssetRef,
} from '../../src/media/identity.ts';
import { assetDownloadRead } from '../../src/generated-reads/asset-download.ts';
import { assetMetadataRead } from '../../src/generated-reads/asset-metadata.ts';
import { changeDocumentLinkAction } from '../../src/modules/actions/change-document-link.action.ts';
import { grantPublicUseAction } from '../../src/modules/actions/grant-public-use.action.ts';
import { recordAssetDisposalOutcomeAction } from '../../src/modules/actions/record-asset-disposal-outcome.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { requestAssetDisposalAction } from '../../src/modules/actions/request-asset-disposal.action.ts';
import { revokePublicUseAction } from '../../src/modules/actions/revoke-public-use.action.ts';
import { MediaAssetNotFound, mediaAssetNotFound } from '../../src/media/errors.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { MediaAssetRefSchema, mediaAssetResourceDescriptor } from '../../src/resources/media-asset.ts';
import { OntosResourceTypeSchema } from '../../src/modules/manifest.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const otherTenantId = '00000000-0000-4000-8000-000000000009';
const mediaAssetId = '00000000-0000-4000-8000-000000000002';
const ref = {
  moduleId: 'core.media',
  resourceId: mediaAssetId,
  resourceType: 'core.media.asset',
  tenantId,
};

const CatalogUuid = Schema.String.check(Schema.isUUID());
const CatalogModuleId = Schema.String.pipe(Schema.brand('CatalogModuleId'));
const CatalogResourceId = CatalogUuid.pipe(Schema.brand('CatalogResourceId'));
const CatalogTenantId = CatalogUuid.pipe(Schema.brand('CatalogTenantId'));
/** The Catalog contract's rule, restated: Core must not import a vertical's private source. */
const CatalogOwnerResourceRefContract = Schema.Struct({
  moduleId: CatalogModuleId,
  resourceId: CatalogResourceId,
  resourceType: Schema.String,
  tenantId: CatalogTenantId,
}).check(
  Schema.makeFilter(({ moduleId, resourceType }) =>
    resourceType.startsWith(`${moduleId}.`) ? undefined : 'Resource type must be qualified by its owner',
  ),
);

it('accepts exactly the owner-qualified Core Media Asset ref and round-trips it', () => {
  const decoded = Schema.decodeUnknownSync(MediaAssetRefSchema)(ref);
  expect(Schema.encodeSync(MediaAssetRefSchema)(decoded)).toEqual(ref);
  expect(CORE_MEDIA_MODULE_ID).toBe(ref.moduleId);
  expect(CORE_MEDIA_ASSET_RESOURCE_TYPE).toBe(ref.resourceType);
  expect(CORE_MEDIA_ASSET_RESOURCE_TYPE.startsWith(`${CORE_MEDIA_MODULE_ID}.`)).toBe(true);
});

it('rejects a ref of another module, another resource type prefix, a malformed id or extra identity fields', () => {
  for (const invalid of [
    { ...ref, moduleId: 'core.identity' },
    { ...ref, moduleId: 'catalog' },
    { ...ref, resourceType: 'core.identity.legal-entity' },
    { ...ref, resourceType: 'core.media' },
    { ...ref, resourceType: 'core.mediaasset' },
    { ...ref, resourceType: 'catalog.media.asset' },
    { ...ref, resourceId: 'not-a-uuid' },
    { ...ref, resourceId: `${mediaAssetId} ` },
    { ...ref, resourceId: 'file.png' },
    { ...ref, tenantId: 'not-a-uuid' },
    Object.fromEntries(Object.entries(ref).filter(([field]) => field !== 'tenantId')),
  ]) {
    expect(Exit.isFailure(Schema.decodeUnknownExit(MediaAssetRefSchema)(invalid))).toBe(true);
  }
});

it('decodes a tenant-qualified key and refuses a malformed asset id', () => {
  expect(Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({ mediaAssetId, tenantId })).toEqual({
    mediaAssetId,
    tenantId,
  });
  expect(() => Schema.decodeUnknownSync(MediaAssetIdSchema)('00000000-0000-4000-8000-00000000000z')).toThrow();
  expect(() => Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({ mediaAssetId })).toThrow();
});

it('builds the ref from the trusted key and describes it as a non-attachable Core resource', () => {
  const key = Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({ mediaAssetId, tenantId });
  expect(mediaAssetRefFor(key)).toEqual(ref);
  const descriptor = Schema.decodeUnknownSync(OntosResourceTypeSchema)(mediaAssetResourceDescriptor);
  expect(descriptor.key.startsWith(`${descriptor.owningModuleId}.`)).toBe(true);
  expect(descriptor.key).toBe(ref.resourceType);
  expect(Object.values(descriptor.capabilities)).toEqual([false, false, false, false, false]);
});

const decodedRef = Schema.decodeUnknownSync(MediaAssetRefSchema)(ref);

it.effect(
  'resolves a same-tenant ref to its asset id and treats a foreign-tenant ref exactly like a missing asset',
  () =>
    Effect.gen(function* resolvesRef() {
      expect(yield* resolveMediaAssetRef(decodedRef, tenantId)).toBe(mediaAssetId);
      const foreign = yield* Effect.flip(resolveMediaAssetRef(decodedRef, otherTenantId));
      expect(foreign).toEqual(mediaAssetNotFound());
      expect(Schema.is(MediaAssetNotFound)(foreign)).toBe(true);
    }),
);

it('maps the Core ref to the Catalog owner-ref shape and back without widening either', () => {
  const key = Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({ mediaAssetId, tenantId });
  const owner = mediaAssetRefFor(key);
  expect(owner).toEqual(ref);
  expect(Schema.decodeUnknownSync(CoreMediaOwnerResourceRefSchema)(owner)).toEqual(owner);
  expect(Schema.decodeUnknownSync(MediaAssetRefSchema)(owner)).toEqual(ref);
  expect(Schema.is(CatalogOwnerResourceRefContract)(owner)).toBe(true);
  // A Catalog-shaped ref that is not a Core Media Asset never becomes a Core ref.
  expect(Exit.isFailure(Schema.decodeUnknownExit(MediaAssetRefSchema)({ ...owner, moduleId: 'files.center' }))).toBe(
    true,
  );
});

/* A uuid has two spellings the database treats as one; access targets and lookups carry only one of them. */
const spelledId = 'abcdef00-0000-4000-8000-00000000000a';
const capitals = Schema.decodeUnknownSync(MediaAssetRefSchema)({ ...ref, resourceId: spelledId.toUpperCase() });

it.effect('resolves an id sent in capitals to the one canonical spelling', () =>
  Effect.gen(function* resolvesCanonical() {
    expect(yield* resolveMediaAssetRef(capitals, tenantId)).toBe(spelledId);
    expect(mediaAssetTarget(capitals).recordKey).toBe(spelledId);
  }),
);

it('names the canonical spelling in the access target of every media Action and Read that has one', () => {
  const mediaAssetRef = { ...ref, resourceId: spelledId.toUpperCase() };
  const storefrontApplicationId = '00000000-0000-4000-8000-000000000003';
  const scope: OperationalScope = {
    authMethod: 'session',
    correlationId: 'media-target',
    principalId: storefrontApplicationId,
    tenantId,
  };
  const targets = [
    changeDocumentLinkAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(changeDocumentLinkAction.descriptor.payloadSchema)({
        change: 'LINK',
        documentRef: {
          moduleId: 'commerce.catalog',
          resourceId: 'datasheet-1',
          resourceType: 'commerce.catalog.document-assignment',
          tenantId,
        },
        mediaAssetRef,
      }),
      scope,
    ),
    grantPublicUseAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(grantPublicUseAction.descriptor.payloadSchema)({
        mediaAssetRef,
        storefrontApplicationId,
      }),
      scope,
    ),
    revokePublicUseAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(revokePublicUseAction.descriptor.payloadSchema)({
        mediaAssetRef,
        storefrontApplicationId,
      }),
      scope,
    ),
    requestAssetDisposalAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(requestAssetDisposalAction.descriptor.payloadSchema)({
        decision: {
          blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
          decisionRef: 'privacy-decision-1',
          decisionRevision: 1,
          disposition: 'DELETE',
        },
        mediaAssetRef,
      }),
      scope,
    ),
    recordAssetDisposalOutcomeAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(recordAssetDisposalOutcomeAction.descriptor.payloadSchema)({ mediaAssetRef }),
      scope,
    ),
    renameDisplayFilenameAction.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(renameDisplayFilenameAction.descriptor.payloadSchema)({
        displayFilename: 'Renamed.pdf',
        mediaAssetRef,
      }),
      scope,
    ),
    assetMetadataRead.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(assetMetadataRead.descriptor.inputSchema)({ mediaAssetRef }),
      scope,
    ),
    assetDownloadRead.descriptor.accessTarget?.(
      Schema.decodeUnknownSync(assetDownloadRead.descriptor.inputSchema)({ mediaAssetRef }),
      scope,
    ),
  ];
  expect(targets).toHaveLength(8);
  expect(targets).toEqual(targets.map(() => ({ moduleKey: CORE_MEDIA_MODULE_ID, recordKey: spelledId })));
});
