import { Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { assetDownloadRead } from '../../src/generated-reads/asset-download.ts';
import { AssetDownloadAuthorizationSchema, AssetDownloadRequestSchema } from '../../src/media/download-contract.ts';

const fieldNamesOf = (ast: SchemaAST.AST): readonly string[] =>
  SchemaAST.isObjects(ast)
    ? ast.propertySignatures.flatMap(({ name, type }) => [String(name), ...fieldNamesOf(type)])
    : [];

const LOCATOR = /storage|provider|locator|version|\bkey\b|url|uri|bucket|credential|signature|token|etag|path/iu;

it('carries no storage locator, key, version, URL or credential in the Read request or result', () => {
  expect(fieldNamesOf(AssetDownloadAuthorizationSchema.ast).toSorted()).toEqual([
    'byteSize',
    'contentSha256',
    'displayFilename',
    'mediaAssetRef',
    'mimeType',
    'moduleId',
    'resourceId',
    'resourceType',
    'tenantId',
  ]);
  for (const schema of [AssetDownloadRequestSchema, AssetDownloadAuthorizationSchema]) {
    for (const name of fieldNamesOf(schema.ast)) {
      expect(name, `${name} looks like a storage locator`).not.toMatch(LOCATOR);
    }
  }
  expect(assetDownloadRead.descriptor.resultSchema).toBe(AssetDownloadAuthorizationSchema);
  // The request has exactly one field: the asset ref. Nothing names where the bytes live.
  expect(Object.keys(AssetDownloadRequestSchema.fields)).toEqual(['mediaAssetRef']);
  expect(Schema.is(AssetDownloadAuthorizationSchema)({ storageKey: 'x' })).toBe(false);
});
