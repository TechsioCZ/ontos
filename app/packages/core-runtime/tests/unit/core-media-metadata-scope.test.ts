import { expect, it } from 'effect-rstest';

import { assetMetadataRead, renameDisplayFilenameAction } from '../../src/index.ts';
import { MediaAssetMetadataSchema } from '../../src/media/public-contract.ts';

it('classifies the metadata read as a detail read', () => {
  // The read is a single exact-record detail read: a list, search or report read cannot declare an access target.
  expect(assetMetadataRead.descriptor.accessKind).toBe('detail');
});

it('has no field on the metadata answer or the rename result that could stand in for a revision or a storage value', () => {
  const metadataFields = Object.keys(MediaAssetMetadataSchema.fields);
  const renameFields = Object.keys(renameDisplayFilenameAction.descriptor.resultSchema.fields);
  for (const field of [
    'revision',
    'revisionId',
    'version',
    'versionId',
    'current',
    'storageObjectVersionRef',
    'storageProvider',
    'storageKey',
    'url',
    'signedUrl',
    'credentials',
    'locator',
  ]) {
    expect(metadataFields).not.toContain(field);
    expect(renameFields).not.toContain(field);
  }
  // The only identity-bearing field is the owner-qualified ref; the content fields exist only as verified values.
  expect(metadataFields.toSorted()).toEqual([
    'byteSize',
    'contentDisposal',
    'contentSha256',
    'contentVerified',
    'displayFilename',
    'ingestionSource',
    'mediaAssetRef',
    'mimeType',
    'originalFilename',
    'processingStatus',
  ]);
});
