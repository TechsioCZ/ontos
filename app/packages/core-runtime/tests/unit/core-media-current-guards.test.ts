import { Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { assetCurrentRead } from '../../src/generated-reads/asset-current.ts';
import { AssetCurrentRequestSchema, AssetCurrentResponseSchema } from '../../src/media/current-contract.ts';
import { coreActionCatalog } from '../../src/index.ts';

const fieldNamesOf = (ast: SchemaAST.AST): readonly string[] => {
  if (SchemaAST.isObjects(ast)) {
    return ast.propertySignatures.flatMap(({ name, type }) => [String(name), ...fieldNamesOf(type)]);
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap(fieldNamesOf);
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap(fieldNamesOf);
  }
  return [];
};

it('carries only owner-qualified refs, states and the constant revision, and no storage value or revisionId', () => {
  const names = [...fieldNamesOf(AssetCurrentRequestSchema.ast), ...fieldNamesOf(AssetCurrentResponseSchema.ast)];
  expect(new Set(names)).toEqual(
    new Set([
      'mediaAssetRefs',
      'entries',
      'kind',
      'resourceRef',
      'current',
      'revision',
      'moduleId',
      'resourceId',
      'resourceType',
      'tenantId',
    ]),
  );
  expect(Schema.is(AssetCurrentResponseSchema)({ entries: [] })).toBe(true);
});

it('adds no Current-switch Action: the only publication is the D27 public use of one image, which Current never reads', () => {
  expect(
    coreActionCatalog
      .filter(({ owningModuleKey }) => owningModuleKey === 'core.media')
      .map(({ actionKey }) => actionKey)
      .toSorted(),
  ).toEqual([
    'core.media.confirm-asset',
    'core.media.grant-public-use',
    'core.media.record-asset-integrity-failure',
    'core.media.rename-display-filename',
    'core.media.revoke-public-use',
    'core.media.upload-asset',
  ]);
});

it('is one tenant-wide read with no record target and no write mode', () => {
  expect(assetCurrentRead.descriptor.accessTarget).toBeUndefined();
  expect(assetCurrentRead.descriptor.accessDeclaration).toMatchObject({
    kind: 'read',
    modes: ['run'],
    selectors: [],
  });
});
