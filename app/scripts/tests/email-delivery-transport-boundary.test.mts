import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';

/**
 * [#1615, ADR-0022] `@app/email-delivery` is a provider transport and nothing else: no owner SQL, no planner, no business
 * ledger, no queue. The demo dispatcher (`987b04163`) grew all four inside this package. Each list below is the reviewed
 * state; a new dependency, export, module or import fails here and has to be reviewed as a change of the boundary, with
 * `docs/architecture/MESSAGING_ADAPTER.md`. A second provider transport extends these lists, it does not remove them.
 */
const packageRoot = path.resolve(import.meta.dirname, '../../packages/email-delivery');

const MODULES = [
  'configuration-error.ts',
  'indeterminate.ts',
  'invalid-message.ts',
  'rejected.ts',
  'resend.ts',
  'server.ts',
  'unavailable.ts',
] as const;

/** Only the named capabilities a single submission needs: nothing that persists, queues, schedules or remembers. */
const IMPORTABLE = new Map<string, ReadonlySet<string>>([
  ['effect', new Set(['Config', 'ConfigProvider', 'Context', 'Duration', 'Effect', 'Layer', 'Redacted', 'Schema'])],
  ['effect/http', new Set(['FetchHttpClient', 'HttpClient', 'HttpClientRequest', 'HttpClientResponse'])],
]);

const COMMONJS_LOAD = /\brequire\s*\(|\bgetBuiltinModule\b/u;
const COMPUTED = 'computed load';

/** One specifier with the names taken from it; a name that is not a plain named one is `*`. */
const violationsOfLoad = (specifier: string, names: readonly string[]): readonly string[] => {
  if (specifier.startsWith('.')) {
    return MODULES.some((module) => specifier === `./${module}`) ? [] : [specifier];
  }
  const importable = IMPORTABLE.get(specifier);
  if (importable === undefined || names.length === 0) {
    return [specifier];
  }
  return names.filter((name) => !importable.has(name)).map((name) => `${specifier}#${name}`);
};

/** What a source loads beyond the reviewed boundary. */
const violationsOf = (source: string): readonly string[] => {
  const { errors, module } = parseSync('transport.ts', source);
  if (errors.length > 0) {
    return ['unparsed source'];
  }
  const imported = module.staticImports.flatMap(({ entries, moduleRequest }) =>
    violationsOfLoad(
      moduleRequest.value,
      entries.map(({ importName }) => importName.name ?? '*'),
    ),
  );
  const reexported = module.staticExports.flatMap(({ entries }) =>
    entries.flatMap(({ importName, moduleRequest }) =>
      moduleRequest === null ? [] : violationsOfLoad(moduleRequest.value, [importName.name ?? '*']),
    ),
  );
  const computed = module.dynamicImports.length > 0 || COMMONJS_LOAD.test(source) ? [COMPUTED] : [];
  return [...imported, ...reexported, ...computed];
};

const StringMapSchema = Schema.Record(Schema.String, Schema.String);
const ManifestSchema = Schema.Struct({
  dependencies: Schema.optionalKey(StringMapSchema),
  exports: StringMapSchema,
  imports: Schema.optionalKey(Schema.Unknown),
  optionalDependencies: Schema.optionalKey(StringMapSchema),
  peerDependencies: Schema.optionalKey(StringMapSchema),
});

describe('the shared email package stays a transport (#1615)', () => {
  it('depends on effect alone and publishes only the neutral seam and Resend', () => {
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
      readFileSync(path.join(packageRoot, 'package.json'), 'utf-8'),
    );
    expect(Object.keys(manifest.dependencies ?? {})).toStrictEqual(['effect']);
    expect(manifest.optionalDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    expect(manifest.imports).toBeUndefined();
    expect(manifest.exports).toStrictEqual({ './resend': './src/resend.ts', './server': './src/server.ts' });
  });

  it('is made of exactly the reviewed transport modules', () => {
    const found = readdirSync(path.join(packageRoot, 'src'), { recursive: true }).map(String);
    expect(found.toSorted((left, right) => left.localeCompare(right))).toStrictEqual([...MODULES]);
  });

  it.each(MODULES)('%s loads nothing beyond one provider submission', (module) => {
    expect(violationsOf(readFileSync(path.join(packageRoot, 'src', module), 'utf-8'))).toStrictEqual([]);
  });

  // The negative controls: what the demo dispatcher did, and the obvious ways around the lists above.
  it.each([
    ["import { PgClient } from '@effect/sql-pg';", '@effect/sql-pg'],
    ["import type { SqlError } from 'effect/sql/SqlError';", 'effect/sql/SqlError'],
    ["import { drizzle } from 'drizzle-orm';", 'drizzle-orm'],
    ["import { CalendarDateSchema } from '@app/shared-contracts';", '@app/shared-contracts'],
    ["import { ledger } from './dispatcher/ledger.ts';", './dispatcher/ledger.ts'],
    ["export * from '../../core-runtime/src/db/schema.ts';", '../../core-runtime/src/db/schema.ts'],
    ["import { PersistedQueue } from 'effect/persistence';", 'effect/persistence'],
    ["import { Effect, Queue } from 'effect';", 'effect#Queue'],
    ["export { Schedule } from 'effect';", 'effect#Schedule'],
    ["import {\n  Ref as Memory,\n} from 'effect';", 'effect#Ref'],
    ["import * as All from 'effect';", 'effect#*'],
    ["import 'node:net';", 'node:net'],
    ['const loaded = await import(name);', COMPUTED],
    ["const sql = require('pg');", COMPUTED],
  ])('rejects %s', (source, violation) => {
    expect(violationsOf(source)).toStrictEqual([violation]);
  });
});
