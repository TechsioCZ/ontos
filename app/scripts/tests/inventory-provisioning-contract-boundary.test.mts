import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';

import {
  checkModuleEntrypointBoundaries,
  makeCatalogPublication,
  publicationFixture,
  write,
  writePublishedSources,
} from './module-entrypoint-boundaries.fixture.mts';

const selectedCodecImport = (source: string) => {
  const selected = parseSync('codec-import.ts', source).program.body.find(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      statement.importKind !== 'type' &&
      statement.source.value === '@app/inventory/source-provisioning' &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'ProvisionSourceStockItemPayloadSchema',
      ),
  );
  return selected === undefined ? undefined : source.slice(selected.start, selected.end);
};

for (const declaration of [
  "import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/source-provisioning';",
  "import {\n  ProvisionSourceStockItemPayloadSchema,\n} from '@app/inventory/source-provisioning';",
  "import { ProvisionSourceStockItemPayloadSchema as Payload } from '@app/inventory/source-provisioning';",
]) {
  it(`selects the public codec import independently of layout and local name: ${declaration}`, () => {
    expect(selectedCodecImport(declaration)).toBe(declaration);
  });
}

it('does not select an identically named codec from a private module', () => {
  expect(
    selectedCodecImport("import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/src/private-codec';"),
  ).toBeUndefined();
});

it.live('publishes the real Inventory request codec selected by Symmy across the owner boundary', () =>
  Effect.gen(function* selectedInventoryCodec() {
    const root = yield* makeCatalogPublication(['inventory']);
    const workspace = path.resolve(import.meta.dirname, '../..');
    yield* writePublishedSources(root, [
      'verticals/inventory/package.json',
      'verticals/inventory/shared/domain/source-provisioning.ts',
      'packages/catalog-selection-contracts/src/domain/catalog-selection.ts',
      'packages/catalog-selection-contracts/src/resources/product-unit.ts',
    ]);
    const manifest = yield* Effect.promise(() =>
      readFile(path.join(workspace, 'verticals/inventory/vertical.manifest.ts'), 'utf-8'),
    );
    yield* write(root, 'verticals/inventory/vertical.manifest.ts', `${manifest.split('\n').slice(0, 3).join('\n')}\n`);
    const consumer = 'apps/shell-super-app/src/api/inventory-provisioning.ts';
    const intents = yield* Effect.promise(() =>
      readFile(
        path.join(workspace, 'verticals/symmy-integration/shared/domain/symmy-catalog-pricing-inventory-intents.ts'),
        'utf-8',
      ),
    );
    const selectedImport = selectedCodecImport(intents);
    expect(selectedImport).toBeDefined();
    yield* write(root, consumer, selectedImport ?? '');
    const accepted = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.isSuccess(accepted), Exit.isFailure(accepted) ? Cause.pretty(accepted.cause) : '').toBe(true);
  }),
);

it.live('rejects unsafe payload transforms and eager policy initialization across the Inventory boundary', () =>
  Effect.gen(function* publicProvisioningContract() {
    const root = yield* publicationFixture(['inventory']);
    yield* write(
      root,
      'verticals/inventory/package.json',
      JSON.stringify({
        exports: { './source-provisioning': './shared/domain/source-provisioning.ts' },
        modernjs: {
          appId: 'inventory',
          ontosModule: { manifest: './vertical.manifest.ts', moduleId: 'commerce.inventory' },
        },
        name: '@app/inventory',
      }),
    );
    const consumer = 'apps/shell-super-app/src/api/inventory-provisioning.ts';
    yield* write(
      root,
      consumer,
      "import { ProvisionSourceStockItemPayloadSchema } from '@app/inventory/source-provisioning';",
    );
    const contract = 'verticals/inventory/shared/domain/source-provisioning.ts';
    const policy = 'Schema.Struct({ issuer: SourceProvisioningPolicySchema.fields.issuer })';
    const payload = `Schema.Struct({
      ...ProvisionSourceStockItemInputSchema.fields,
      expectedPolicy: ProvisionSourceStockItemInputSchema.fields.expectedPolicy.pipe(Schema.decode({ decode: canonicalTerms, encode: canonicalTerms })),
    })`;
    const source = `import { Schema, SchemaGetter, Struct } from 'effect';
const SourceProvisioningPolicySchema = Schema.Struct({ issuer: Schema.String });
const SourceProvisioningExpectedPolicySchema = ${policy};
const ProvisionSourceStockItemInputSchema = Schema.Struct({ expectedPolicy: SourceProvisioningExpectedPolicySchema });
const canonicalTerms = SchemaGetter.transform((value) => value);
export const ProvisionSourceStockItemPayloadSchema = ${payload};`;
    yield* write(root, contract, source);
    yield* checkModuleEntrypointBoundaries(root);
    const invalidPayload = source.replace(
      payload,
      `ProvisionSourceStockItemInputSchema.mapFields(
      (fields) => ({ ...fields, expectedPolicy: fields.expectedPolicy.pipe(Schema.decode({ decode: canonicalTerms, encode: canonicalTerms })) }),
      { unsafePreserveChecks: true },
    )`,
    );
    const invalidInitialization = source.replace(
      policy,
      "Schema.Struct(Struct.pick(SourceProvisioningPolicySchema.fields, ['issuer']))",
    );
    for (const invalid of [invalidPayload, invalidInitialization]) {
      yield* write(root, contract, invalid);
      const rejected = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
      expect(Exit.findErrorOption(rejected)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
      if (Exit.isFailure(rejected)) {
        expect(Cause.pretty(rejected.cause)).toContain(`foreign private implementation ${contract}`);
      }
    }
  }),
);
