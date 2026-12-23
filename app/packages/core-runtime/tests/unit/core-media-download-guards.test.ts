import { SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { assetDownloadRead } from '../../src/generated-reads/asset-download.ts';
import { AssetDownloadRequestSchema } from '../../src/media/download-contract.ts';

/** Every key of a (nested) Schema struct, so a locator hidden in a sub-object is seen too. */
const fieldNamesOf = (ast: SchemaAST.AST): readonly string[] =>
  SchemaAST.isObjects(ast)
    ? ast.propertySignatures.flatMap(({ name, type }) => [String(name), ...fieldNamesOf(type)])
    : [];

const LOCATOR = /storage|provider|locator|version|\bkey\b|url|uri|bucket|credential|signature|token|etag|path/iu;

it('carries no storage locator, key, version, URL or credential in the Read request or result', () => {
  expect(fieldNamesOf(assetDownloadRead.descriptor.resultSchema.ast).toSorted()).toEqual([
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
  for (const schema of [AssetDownloadRequestSchema, assetDownloadRead.descriptor.resultSchema]) {
    for (const name of fieldNamesOf(schema.ast)) {
      expect(name, `${name} looks like a storage locator`).not.toMatch(LOCATOR);
    }
  }
  // The request names the asset and, for an owner workload, its document. Nothing names where the bytes live.
  expect(Object.keys(AssetDownloadRequestSchema.fields).toSorted()).toEqual(['documentRef', 'mediaAssetRef']);
});
