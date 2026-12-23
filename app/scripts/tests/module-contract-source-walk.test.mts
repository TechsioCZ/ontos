import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  OntosModuleContractCheckError,
  checkSharedSourceFile,
  walkSourceFiles,
} from '../check-ontos-module-contracts.mts';

/*
 * The module-contract gate reads a module's own sources. Gitignored build output is not source: a compiled bundle
 * repeats the text of what it was built from and would fail the gate on a machine that had built the module.
 */

it.layer(NodeServices.layer)('module contract source walk', (suite) => {
  suite.effect('reads sources and skips installed dependencies and build output', () =>
    Effect.gen(function* walk() {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const files = [
        'src/owned.ts',
        '.codex/module-contract-bundles/active/entry.mts',
        '.codex-source/owned.ts',
        'node_modules/a/index.js',
        'dist/b.js',
        '.output/server/c.mjs',
      ];
      for (const file of files) {
        const target = path.join(root, file);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, 'registerSystemWorkload');
      }
      const sources = yield* walkSourceFiles(root);
      expect(sources).toHaveLength(2);
      expect(sources).toEqual(
        expect.arrayContaining([path.join(root, 'src/owned.ts'), path.join(root, '.codex-source/owned.ts')]),
      );
    }),
  );

  suite.effect('rejects a shared source that imports a private deployment file or private vertical source', () =>
    Effect.gen(function* sharedImports() {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const target = path.join(yield* fileSystem.makeTempDirectoryScoped(), 'shared.ts');
      const outcome = (source: string) =>
        fileSystem
          .writeFileString(target, source)
          .pipe(
            Effect.andThen(checkSharedSourceFile(fileSystem, target)),
            Effect.match({ onFailure: (error) => error, onSuccess: () => 'accepted' }),
          );

      expect(yield* outcome("import { a } from '@app/pricing-contracts';\n")).toBe('accepted');
      expect(yield* outcome("import { a } from '@app/core-runtime/src/modules/manifest.ts';\n")).toBe('accepted');
      expect(yield* outcome("import { a } from '@app/pricing/sources';\n")).toBe('accepted');
      expect(yield* outcome("import { a } from '@app/pricing/src/domain.ts';\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
      expect(yield* outcome("export * from\n  '../../verticals/pricing/db';\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
      expect(yield* outcome("const owner = await import('@app/tax/vertical.registration/parts');\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
      expect(yield* outcome("const owner = await import('@app/tax/vertical.registration');\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
      expect(yield* outcome("const owner = require('../vertical.manifest.ts');\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
      expect(yield* outcome("import { a } from './vertical.runtime-declaration';\n")).toBeInstanceOf(
        OntosModuleContractCheckError,
      );
    }),
  );
});
