import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  INVENTORY_PACKAGE_SPECIFIER,
  INVENTORY_VERTICAL_PATH,
  checkModuleEntrypointBoundaries,
  makeGovernedPublication,
  write,
} from './module-entrypoint-boundaries.fixture.mts';

it.live('rejects a private handler re-exported through a public API aggregate', () =>
  Effect.gen(function* privateAggregateHandler() {
    const root = yield* makeGovernedPublication();
    const apiFile = `${INVENTORY_VERTICAL_PATH}/shared/api.ts`;
    const privateOrigin = `${INVENTORY_VERTICAL_PATH}/src/handlers/private-contract.ts`;
    yield* write(root, privateOrigin, 'export const privateAggregateHandler = () => true;\n');
    const source = yield* Effect.promise(() => readFile(path.join(root, apiFile), 'utf-8'));
    yield* write(
      root,
      apiFile,
      `${source}\nexport { privateAggregateHandler } from '../src/handlers/private-contract.ts';\n`,
    );
    yield* write(
      root,
      'apps/shell-super-app/src/customer-context-aggregate-consumer.ts',
      `import { privateAggregateHandler } from '${INVENTORY_PACKAGE_SPECIFIER}/api';\n`,
    );
    const result = yield* Effect.exit(checkModuleEntrypointBoundaries(root));
    expect(Exit.findErrorOption(result)).toMatchObject({ value: { _tag: 'ModuleEntrypointBoundaryError' } });
    if (Exit.isFailure(result)) {
      expect(Cause.pretty(result.cause)).toContain(privateOrigin);
    }
  }),
);
