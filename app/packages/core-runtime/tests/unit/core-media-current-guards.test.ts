import { Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';

import { AssetCurrentRequestSchema, AssetCurrentResponseSchema } from '../../src/media/current-contract.ts';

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
