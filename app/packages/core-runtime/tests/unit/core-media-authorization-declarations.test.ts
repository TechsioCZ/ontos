import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  collectAccessCatalog,
  decodeAccessDeclarationOrThrow,
  missingAccessCarrierIssue,
} from '../../src/authorization/access-declaration.ts';
import type { AccessDeclarationInput } from '../../src/authorization/access-declaration.ts';
import {
  assetCurrentRead,
  assetDownloadRead,
  assetMetadataRead,
  changeDocumentLinkAction,
  confirmAssetAction,
  coreActionCatalog,
  grantPublicUseAction,
  recordAssetDisposalOutcomeAction,
  recordAssetIntegrityFailureAction,
  renameDisplayFilenameAction,
  requestAssetDisposalAction,
  revokePublicUseAction,
  uploadAssetAction,
} from '../../src/index.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { MediaAssetRefSchema } from '../../src/resources/media-asset.ts';

/*
 * The authorization audit of every Core Media capability that exists (lane d20-08). The matrix lives in one place
 * so a reader sees the whole picture and a new declaration cannot slip in beside it: separate keys, the kind, risk
 * tier, placement and selectors ADR-0030 asks for, an exact record target on exactly the record-scoped ones, and
 * the dual carrier only where machines ingest. A declaration here only creates a catalog entry; it grants nobody
 * anything, which the SpiceDB-backed matrix proves.
 */

const mediaAssetId = '00000000-0000-4000-8000-0000000000a1';
const tenantId = '00000000-0000-4000-8000-0000000000a2';

const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-0000000000a3',
    authContextRef: 'core-media-audit',
    authMethod: 'session',
    principalId: '00000000-0000-4000-8000-0000000000a4',
    tenantId,
  }),
  correlationId: 'core-media-audit',
};
const mediaAssetRef = Schema.decodeUnknownSync(MediaAssetRefSchema)({
  moduleId: 'core.media',
  resourceId: mediaAssetId,
  resourceType: 'core.media.asset',
  tenantId,
});

const upload = uploadAssetAction.descriptor;
const confirm = confirmAssetAction.descriptor;
const rename = renameDisplayFilenameAction.descriptor;
const integrity = recordAssetIntegrityFailureAction.descriptor;
const metadata = assetMetadataRead.descriptor;
const download = assetDownloadRead.descriptor;
const current = assetCurrentRead.descriptor;
// Public use (D27, #1722, #1730): the two Actions that publish and unpublish one image.
const publish = grantPublicUseAction.descriptor;
const unpublish = revokePublicUseAction.descriptor;
const documentLink = changeDocumentLinkAction.descriptor;
// Disposal of one asset's content (ADR-0042, #1558).
const dispose = requestAssetDisposalAction.descriptor;
const recordDisposal = recordAssetDisposalOutcomeAction.descriptor;
const ACTIONS = [
  upload,
  confirm,
  rename,
  integrity,
  documentLink,
  publish,
  unpublish,
  dispose,
  recordDisposal,
] as const;
const ALL = [
  upload,
  confirm,
  rename,
  integrity,
  documentLink,
  publish,
  unpublish,
  dispose,
  recordDisposal,
  metadata,
  download,
  current,
] as const;

/** The declarations of the twelve capabilities that exist, as ADR-0030 and the design (D-H, A09, A11) fix them. */
const EXPECTED = {
  confirm: {
    key: 'core.media.asset.confirm',
    kind: 'action',
    modes: ['run'],
    placement: { group: 'media', level: 'extended' },
    risk: 'routine',
    selectors: [],
  },
  // The bytes of a file leave Core: the one sensitive capability, a read that agents never run on their own.
  // Current V1 for Catalog (#1443): one tenant-wide capability for the whole set, so a denial is the whole call's and
  // a filtered-out asset can never look absent. It grants neither metadata nor bytes.
  current: {
    key: 'core.media.asset-current.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'media', level: 'basic' },
    risk: 'routine',
    selectors: [],
  },
  // Erasing content cannot be undone, so it is critical; a person or a proposing agent holds it, never a machine.
  dispose: {
    key: 'core.media.asset.dispose',
    kind: 'action',
    meaningVersion: 'scope.optional',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'media', level: 'extended' },
    risk: 'critical',
    selectors: ['all'],
  },
  // Recording what an erasure proved: its own key beside `dispose`, run only because a proposal keeps no proof.
  recordDisposal: {
    key: 'core.media.asset.disposal.record',
    kind: 'action',
    meaningVersion: 'scope.optional',
    modes: ['run'],
    placement: { group: 'media', level: 'extended' },
    risk: 'routine',
    selectors: ['all'],
  },
  // Which document of a document owner an asset is (#1791): it bounds what the owner workload may download, so it is
  // critical and held by a person.
  documentLink: {
    key: 'core.media.document-link.change',
    kind: 'action',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'media', level: 'extended' },
    risk: 'critical',
    selectors: ['all'],
  },
  download: {
    key: 'core.media.asset-download.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'media', level: 'extended' },
    risk: 'sensitive',
    selectors: ['all'],
  },
  integrity: {
    key: 'core.media.asset-integrity.fail',
    kind: 'action',
    modes: ['run'],
    placement: { group: 'media', level: 'extended' },
    risk: 'routine',
    selectors: [],
  },
  metadata: {
    key: 'core.media.asset-metadata.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'media', level: 'basic' },
    risk: 'routine',
    selectors: ['all'],
  },
  // Publishing makes the bytes readable by anyone, so both directions are sensitive and name their record.
  publish: {
    key: 'core.media.public-use.grant',
    kind: 'action',
    meaningVersion: 'scope.optional',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'media', level: 'extended' },
    risk: 'sensitive',
    selectors: ['all'],
  },
  rename: {
    key: 'core.media.display-filename.rename',
    kind: 'action',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'media', level: 'extended' },
    risk: 'routine',
    selectors: ['all'],
  },
  unpublish: {
    key: 'core.media.public-use.revoke',
    kind: 'action',
    meaningVersion: 'scope.optional',
    modes: ['run', 'propose', 'approve'],
    placement: { group: 'media', level: 'extended' },
    risk: 'sensitive',
    selectors: ['all'],
  },
  upload: {
    key: 'core.media.asset.upload',
    kind: 'action',
    modes: ['run'],
    placement: { group: 'media', level: 'extended' },
    risk: 'routine',
    selectors: [],
  },
} as const satisfies Record<string, AccessDeclarationInput>;

it('declares each existing capability under its own key with the audited kind, risk, placement and selectors', () => {
  expect(upload.accessDeclaration).toEqual(EXPECTED.upload);
  expect(confirm.accessDeclaration).toEqual(EXPECTED.confirm);
  expect(rename.accessDeclaration).toEqual(EXPECTED.rename);
  expect(integrity.accessDeclaration).toEqual(EXPECTED.integrity);
  expect(metadata.accessDeclaration).toEqual(EXPECTED.metadata);
  expect(download.accessDeclaration).toEqual(EXPECTED.download);
  expect(documentLink.accessDeclaration).toEqual(EXPECTED.documentLink);
  expect(current.accessDeclaration).toEqual(EXPECTED.current);
  expect(publish.accessDeclaration).toEqual(EXPECTED.publish);
  expect(unpublish.accessDeclaration).toEqual(EXPECTED.unpublish);
  expect(dispose.accessDeclaration).toEqual(EXPECTED.dispose);
  expect(recordDisposal.accessDeclaration).toEqual(EXPECTED.recordDisposal);
});

it('declares no field groups, lineage, ephemeral flags or amount limits', () => {
  for (const descriptor of ALL) {
    expect(descriptor.accessDeclaration).not.toHaveProperty('lineage');
    expect(descriptor.accessDeclaration).not.toHaveProperty('ephemeral');
    expect(descriptor.accessDeclaration).not.toHaveProperty('amountInput');
    expect(descriptor.accessDeclaration).not.toHaveProperty('fieldClass');
    expect(descriptor.accessFieldGroups ?? []).toEqual([]);
  }
});

it('is protected and Core-owned on every entrypoint, so the one gate always asks', () => {
  for (const descriptor of ALL) {
    expect(descriptor.entrypoint).toMatchObject({
      authorization: { kind: 'protected' },
      moduleKey: 'core.media',
      scope: 'system',
    });
    expect(descriptor.owningModuleKey).toBe('core.media');
    expect(descriptor.legalEntityScope).toBe('optional');
  }
  for (const descriptor of ACTIONS) {
    expect(descriptor.entrypoint).toMatchObject({ access: 'write', role: 'action' });
  }
  expect(metadata.entrypoint).toMatchObject({ access: 'read', role: 'api' });
  expect(download.entrypoint).toMatchObject({ access: 'read', role: 'api' });
  expect(current.entrypoint).toMatchObject({ access: 'read', role: 'api' });
});

it('names the one exact record on exactly the record-scoped capabilities, never a name, key or storage location', () => {
  // The reserve leg names no record (the asset does not exist yet) and confirm acts on the reservation: both are scope-wide.
  expect(upload.accessTarget).toBeUndefined();
  expect(confirm.accessTarget).toBeUndefined();
  // Current answers a whole set under one tenant-wide capability: no record selector, no record target.
  expect(current.accessTarget).toBeUndefined();
  expect(current.accessDeclaration?.selectors).toEqual([]);
  expect(upload.accessDeclaration?.selectors).toEqual([]);
  expect(confirm.accessDeclaration?.selectors).toEqual([]);
  // Record-scoped: the target is the asset id; the tenant half comes from the trusted scope.
  expect(metadata.accessTarget?.({ mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  expect(download.accessTarget?.({ mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  expect(download.accessDeclaration?.selectors).toEqual(['all']);
  const renamePayload = {
    displayFilename: Schema.decodeUnknownSync(rename.payloadSchema.fields.displayFilename)('new.pdf'),
    mediaAssetRef,
  };
  expect(rename.accessTarget?.(renamePayload, scope)).toEqual({ moduleKey: 'core.media', recordKey: mediaAssetId });
  expect(metadata.accessDeclaration?.selectors).toEqual(['all']);
  expect(rename.accessDeclaration?.selectors).toEqual(['all']);
  expect(publish.accessTarget?.({ mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  expect(unpublish.accessTarget?.({ mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  const decision = {
    blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
    decisionRef: 'decision-1',
    decisionRevision: 1,
    disposition: 'DELETE',
  } as const;
  expect(dispose.accessTarget?.({ decision, mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  expect(recordDisposal.accessTarget?.({ mediaAssetRef }, scope)).toEqual({
    moduleKey: 'core.media',
    recordKey: mediaAssetId,
  });
  expect(recordDisposal.accessWorkload).toBeUndefined();
  expect(recordDisposal.accessActor).toBeUndefined();
  // No bound machine disposes of content, and no module relays it.
  expect(dispose.accessWorkload).toBeUndefined();
  expect(dispose.accessActor).toBeUndefined();
  // Publishing is a person's or agent's decision, or the Shell's for an image one module stored for itself.
  expect(publish.accessWorkload?.workloads).toEqual(['core.media.module-ingest']);
  expect(unpublish.accessWorkload).toBeUndefined();
});

it('rides the machine carrier on the upload legs, the integrity record and the download only', () => {
  expect(upload.accessWorkload?.workloads).toEqual(['core.media.ingest', 'core.media.module-ingest']);
  expect(confirm.accessWorkload?.workloads).toEqual(['core.media.ingest', 'core.media.module-ingest']);
  // Recording proven corruption is its own workload: the ingest binding of an uploader never records integrity.
  expect(integrity.accessWorkload?.workloads).toEqual(['core.media.integrity']);
  expect(integrity.accessTarget).toBeUndefined();
  // Rename remains declaration-only; metadata has an independent own-upload workload.
  expect(rename.accessWorkload).toBeUndefined();
  expect(metadata.accessWorkload?.workloads).toEqual(['core.media.own-upload-metadata']);
  // The download admits one document owner workload beside people (#1791); an agent is refused (sensitive read).
  expect(download.accessWorkload?.workloads).toEqual(['core.media.catalog-document-download']);
  // The owner workload cannot change the link that bounds what it downloads.
  expect(documentLink.accessWorkload).toBeUndefined();
  // Current is a consumer's read decided as the requester: no machine carrier.
  expect(current.accessWorkload).toBeUndefined();
  // Only Current accepts a module that relays its requester, and only Catalog and Content; the requester's own right
  // decides.
  expect(current.accessActor).toMatchObject({ callers: ['catalog', 'content'], subject: 'rights' });
  for (const other of [upload, confirm, rename, integrity, documentLink, metadata, download]) {
    expect(other.accessActor).toBeUndefined();
  }
});

it('lists exactly the twelve existing keys in the access catalog, with no duplicate and no workload entry', () => {
  const descriptors = ALL.flatMap((descriptor) =>
    descriptor.accessDeclaration === undefined
      ? []
      : [{ accessDeclaration: descriptor.accessDeclaration, entrypoint: descriptor.entrypoint }],
  );
  const catalog = Result.getOrThrow(collectAccessCatalog([{ descriptors, moduleId: 'core.media' }]));
  const keys = catalog.entries.map(({ accessDeclaration }) => accessDeclaration.key);
  expect(keys.toSorted()).toEqual([
    'core.media.asset-current.read',
    'core.media.asset-download.read',
    'core.media.asset-integrity.fail',
    'core.media.asset-metadata.read',
    'core.media.asset.confirm',
    'core.media.asset.disposal.record',
    'core.media.asset.dispose',
    'core.media.asset.upload',
    'core.media.display-filename.rename',
    'core.media.document-link.change',
    'core.media.public-use.grant',
    'core.media.public-use.revoke',
  ]);
});

it('has no Core Media Action beyond the audited ones', () => {
  const mediaActions = coreActionCatalog.filter(({ owningModuleKey }) => owningModuleKey === 'core.media');
  expect(mediaActions.map(({ actionKey }) => actionKey).toSorted()).toEqual([
    'core.media.change-document-link',
    'core.media.confirm-asset',
    'core.media.grant-public-use',
    'core.media.record-asset-disposal-outcome',
    'core.media.record-asset-integrity-failure',
    'core.media.rename-display-filename',
    'core.media.request-asset-disposal',
    'core.media.revoke-public-use',
    'core.media.upload-asset',
  ]);
});

it('makes a missing declaration on any Core Media entrypoint a definition-time error, never a reported gap', () => {
  for (const descriptor of ALL) {
    // The same entrypoint with no carrier at all is refused by the descriptor rules before it can be registered.
    expect(missingAccessCarrierIssue({ entrypoint: descriptor.entrypoint })).toBeDefined();
    expect(
      missingAccessCarrierIssue(
        descriptor.accessDeclaration === undefined
          ? { entrypoint: descriptor.entrypoint }
          : {
              accessDeclaration: decodeAccessDeclarationOrThrow(descriptor.accessDeclaration, descriptor.entrypoint),
              entrypoint: descriptor.entrypoint,
            },
      ),
    ).toBeUndefined();
  }
});
