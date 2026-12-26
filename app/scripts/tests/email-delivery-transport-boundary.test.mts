import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { Array as EffectArray, Order, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';

/**
 * [#1615, ADR-0022] `@app/email-delivery` is a provider transport and nothing else: no owner SQL, no planner, no business
 * ledger, no queue. The demo dispatcher (`987b04163`) grew all four inside this package. Each list below is the reviewed
 * state; a new dependency, export, file, import, member of an imported name or runtime global fails here and has to be
 * reviewed as a change of the boundary, with `docs/architecture/MESSAGING_ADAPTER.md`. A second provider transport extends
 * these lists, it does not remove them.
 *
 * The limits: this reads names, not behaviour. It does not see logic built from reviewed names (a loop, a recursion), a
 * second request through the injected client's own methods, state kept in a plain object or array, a global reached through
 * a prototype chain or hidden by a local of the same name, or anything outside this package. The unit tests count the
 * requests of one `send`; review judges the rest. Who may depend on the package is pinned in
 * `communications-core-absence.test.mts`.
 */
const packageRoot = path.resolve(import.meta.dirname, '../../packages/email-delivery');

const PACKAGE_ENTRIES = ['package.json', 'rstest.config.ts', 'src', 'tests', 'tsconfig.json'] as const;
/** Installed packages and tool output, which are not part of the package's source. */
const GENERATED_ENTRIES: ReadonlySet<string> = new Set(['coverage', 'dist', 'node_modules']);
const MODULES = [
  'cloudflare-api.ts',
  'configuration-error.ts',
  'indeterminate.ts',
  'invalid-message.ts',
  'rejected.ts',
  'resend.ts',
  'server.ts',
  'submission.ts',
  'unavailable.ts',
] as const;

/**
 * Every name a module may import, with the members it may take from it: what a single submission needs, and nothing that
 * retries, forks, schedules, queues, persists or remembers.
 */
const IMPORTABLE = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>([
  [
    'effect',
    new Map([
      ['Config', new Set(['Redacted', 'String', 'all', 'withDefault'])],
      ['ConfigProvider', new Set(['fromEnv', 'fromEnvRecord'])],
      ['Context', new Set(['Service', 'add'])],
      // a type only
      ['Duration', new Set<string>()],
      [
        'Effect',
        new Set([
          'catchTag',
          'catchTags',
          'fail',
          'flatMap',
          'fn',
          'gen',
          'map',
          // an unreadable refusal body is no name; the refusal status alone still answers (#1649 F3, F4)
          'orElseSucceed',
          'succeedNone',
          'timeoutOrElse',
          'updateContext',
        ]),
      ],
      ['Layer', new Set(['effect'])],
      // pure matching of the error name Resend answers a 409 or 429 with; no behaviour beyond choosing a typed refusal
      ['Match', new Set(['is', 'orElse', 'value', 'when'])],
      // the name of a refusal, present or not
      ['Option', new Set(['getOrElse', 'getOrUndefined', 'none', 'some'])],
      ['Redacted', new Set(['value'])],
      [
        'Schema',
        new Set([
          // Cloudflare names accepted and refused recipients in separate lists under a success flag.
          'Array',
          'Int',
          'Literal',
          'Literals',
          'String',
          'Struct',
          'TaggedError',
          'isGreaterThanOrEqualTo',
          'isMaxLength',
          'isMinLength',
          'optionalKey',
        ]),
      ],
    ]),
  ],
  [
    'effect/http',
    new Map([
      ['FetchHttpClient', new Set(['RequestInit'])],
      ['HttpClient', new Set(['HttpClient', 'transformResponse'])],
      ['HttpClientRequest', new Set(['bodyJsonUnsafe', 'post', 'setHeader'])],
      ['HttpClientResponse', new Set(['schemaBodyJson'])],
    ]),
  ],
]);
/**
 * The runtime globals a module may name: no `fetch`, timer, `eval`, `require`, `process`, `Map`, `Worker` or `Bun`.
 * `Object` is there for reading a message's tags only; like an imported name, it may be used for nothing else.
 */
// `Number` converts a `retry-after` the provider sent as digits to seconds, nothing else
const GLOBALS: ReadonlySet<string> = new Set(['Number', 'URL', 'undefined']);
const GLOBAL_MEMBERS = new Map<string, ReadonlySet<string>>([['Object', new Set(['entries'])]]);
const COMPUTED = 'computed load';
const GLOBAL_REQUIRE = 'global require';
const EFFECT_AS_A_VALUE = 'Effect as a value';
const PASSED_ON_EFFECT = 'effect#Effect';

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

interface Span {
  readonly end: number;
  readonly start: number;
}
const within = (spans: readonly Span[], node: Span) =>
  spans.some((span) => span.start <= node.start && node.end <= span.end);

/**
 * What a source takes beyond the reviewed members and globals. A name imported from a package, and a global listed with its
 * members, may only appear as the object of a reviewed member (or in a type), so it cannot be renamed, destructured or
 * passed on. Every other value name has to be declared in the module or be a reviewed global.
 */
const violationsOfUse = (program: ReturnType<typeof parseSync>['program']): readonly string[] => {
  const capabilities = new Map([
    ...GLOBAL_MEMBERS,
    ...program.body.flatMap((statement) => {
      if (statement.type !== 'ImportDeclaration') {
        return [];
      }
      const importable = IMPORTABLE.get(statement.source.value);
      return statement.specifiers.flatMap((specifier) => {
        const members =
          specifier.type === 'ImportSpecifier' && specifier.imported.type === 'Identifier'
            ? importable?.get(specifier.imported.name)
            : undefined;
        return members === undefined ? [] : [[specifier.local.name, members] as const];
      });
    }),
  ]);
  const identifiers: (Span & { readonly name: string })[] = [];
  const types: Span[] = [];
  /** Names that are not value references: member and property keys, import and export specifiers. */
  const keys: Span[] = [];
  const declarations: Span[] = [];
  const defaults: Span[] = [];
  const memberObjects: Span[] = [];
  const found: string[] = [];
  const typePosition = (node: Span) => {
    types.push(node);
  };
  const declareFunction = (node: { readonly id: Span | null; readonly params: readonly Span[] }) => {
    declarations.push(...node.params, ...(node.id === null ? [] : [node.id]));
  };
  const keyOf = (node: { readonly computed: boolean; readonly key: Span }) => {
    if (!node.computed) {
      keys.push(node.key);
    }
  };
  new Visitor({
    ArrowFunctionExpression: declareFunction,
    AssignmentPattern: (node) => {
      defaults.push(node.right);
    },
    CatchClause: (node) => {
      declarations.push(...(node.param === null ? [] : [node.param]));
    },
    ClassDeclaration: (node) => {
      declarations.push(...(node.id === null ? [] : [node.id]));
    },
    ExportNamedDeclaration: (node) => {
      keys.push(...node.specifiers);
    },
    FunctionDeclaration: declareFunction,
    FunctionExpression: declareFunction,
    Identifier: (node) => {
      identifiers.push(node);
    },
    ImportDeclaration: (node) => {
      keys.push(...node.specifiers);
      declarations.push(...node.specifiers.map((specifier) => specifier.local));
    },
    ImportExpression: () => {
      found.push(COMPUTED);
    },
    MemberExpression: (node) => {
      if (!node.computed) {
        keys.push(node.property);
      }
      if (node.object.type !== 'Identifier') {
        return;
      }
      const members = capabilities.get(node.object.name);
      if (members !== undefined && !node.computed && node.property.type === 'Identifier') {
        memberObjects.push(node.object);
        if (!members.has(node.property.name)) {
          found.push(`${node.object.name}.${node.property.name}`);
        }
      }
    },
    MetaProperty: (node) => {
      keys.push(node);
      found.push('import.meta');
    },
    MethodDefinition: keyOf,
    Property: (node) => {
      if (!node.shorthand) {
        keyOf(node);
      }
    },
    PropertyDefinition: keyOf,
    TSImportEqualsDeclaration: (node) => {
      declarations.push(node.id);
      found.push(COMPUTED);
    },
    TSImportType: (node) => {
      types.push(node);
      found.push(COMPUTED);
    },
    TSInterfaceDeclaration: typePosition,
    TSTypeAliasDeclaration: typePosition,
    TSTypeAnnotation: typePosition,
    TSTypeParameterDeclaration: typePosition,
    TSTypeParameterInstantiation: typePosition,
    TSTypeQuery: typePosition,
    TSTypeReference: typePosition,
    VariableDeclarator: (node) => {
      declarations.push(node.id);
    },
  }).visit(program);

  const values = identifiers.filter((node) => !within(types, node) && !within(keys, node));
  const declared = new Set(
    identifiers
      .filter((node) => within(declarations, node) && !within(types, node) && !within(defaults, node))
      .map(({ name }) => name),
  );
  for (const node of values) {
    if (capabilities.has(node.name)) {
      if (!within(memberObjects, node)) {
        found.push(`${node.name} as a value`);
      }
    } else if (!declared.has(node.name) && !GLOBALS.has(node.name)) {
      found.push(`global ${node.name}`);
    }
  }
  return found;
};

/** What a source loads or takes beyond the reviewed boundary, each once. */
const violationsOf = (source: string): readonly string[] => {
  const { errors, module, program } = parseSync('transport.ts', source);
  if (errors.length > 0) {
    return ['unparsed source'];
  }
  const imported = module.staticImports.flatMap(({ entries, moduleRequest }) =>
    violationsOfLoad(
      moduleRequest.value,
      entries.map(({ importName }) => importName.name ?? '*'),
    ),
  );
  // Nothing taken from a package may be passed on: a sibling could then take any member of it from a relative path,
  // where the members are not read.
  const reexported = module.staticExports.flatMap(({ entries }) =>
    entries.flatMap(({ importName, moduleRequest }) => {
      if (moduleRequest === null) {
        return [];
      }
      const name = importName.name ?? '*';
      return moduleRequest.value.startsWith('.')
        ? violationsOfLoad(moduleRequest.value, [name])
        : [`${moduleRequest.value}#${name}`];
    }),
  );
  return EffectArray.dedupe(EffectArray.sort([...imported, ...reexported, ...violationsOfUse(program)], Order.String));
};

const StringMapSchema = Schema.Record(Schema.String, Schema.String);
const ManifestSchema = Schema.Struct({
  bin: Schema.optionalKey(Schema.Unknown),
  bundledDependencies: Schema.optionalKey(Schema.Unknown),
  bundleDependencies: Schema.optionalKey(Schema.Unknown),
  dependencies: Schema.optionalKey(StringMapSchema),
  devDependencies: Schema.optionalKey(StringMapSchema),
  exports: StringMapSchema,
  imports: Schema.optionalKey(Schema.Unknown),
  optionalDependencies: Schema.optionalKey(StringMapSchema),
  peerDependencies: Schema.optionalKey(StringMapSchema),
  scripts: Schema.optionalKey(StringMapSchema),
});
const sortedEntries = (names: readonly string[]) => EffectArray.sort(names, Order.String);

describe('the shared email package stays a transport (#1615)', () => {
  it('depends on effect alone, runs only its checks and publishes only the neutral seam, Cloudflare and Resend', () => {
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
      readFileSync(path.join(packageRoot, 'package.json'), 'utf-8'),
    );
    expect(Object.keys(manifest.dependencies ?? {})).toStrictEqual(['effect']);
    expect(sortedEntries(Object.keys(manifest.devDependencies ?? {}))).toStrictEqual([
      '@rstest/core',
      '@types/node',
      'effect-rstest',
    ]);
    expect(sortedEntries(Object.keys(manifest.scripts ?? {}))).toStrictEqual(['test:unit', 'typecheck']);
    expect(manifest.bin).toBeUndefined();
    expect(manifest.bundleDependencies).toBeUndefined();
    expect(manifest.bundledDependencies).toBeUndefined();
    expect(manifest.optionalDependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    expect(manifest.imports).toBeUndefined();
    expect(manifest.exports).toStrictEqual({
      './cloudflare': './src/cloudflare-api.ts',
      './resend': './src/resend.ts',
      './server': './src/server.ts',
    });
  });

  it('holds no source beside src and tests', () => {
    const found = readdirSync(packageRoot).filter((name) => !name.startsWith('.') && !GENERATED_ENTRIES.has(name));
    expect(sortedEntries(found)).toStrictEqual([...PACKAGE_ENTRIES]);
  });

  it('is made of exactly the reviewed transport modules', () => {
    const found = readdirSync(path.join(packageRoot, 'src'), { recursive: true }).map(String);
    expect(sortedEntries(found)).toStrictEqual([...MODULES]);
  });

  it.each(MODULES)('%s takes nothing beyond one provider submission', (module) => {
    expect(violationsOf(readFileSync(path.join(packageRoot, 'src', module), 'utf-8'))).toStrictEqual([]);
  });

  // The negative controls: what the demo dispatcher did, and the obvious ways around the lists above.
  it.each([
    ["import { PgClient } from '@effect/sql-pg';", ['@effect/sql-pg']],
    ["import type { SqlError } from 'effect/sql/SqlError';", ['effect/sql/SqlError']],
    ["import { drizzle } from 'drizzle-orm';", ['drizzle-orm']],
    ["import { CalendarDateSchema } from '@app/shared-contracts';", ['@app/shared-contracts']],
    ["import { ledger } from './dispatcher/ledger.ts';", ['./dispatcher/ledger.ts']],
    ["export * from '../../core-runtime/src/db/schema.ts';", ['../../core-runtime/src/db/schema.ts']],
    ["import { PersistedQueue } from 'effect/persistence';", ['effect/persistence']],
    ["import { Effect, Queue } from 'effect';", ['effect#Queue']],
    ["export { Schedule } from 'effect';", ['effect#Schedule']],
    // a reviewed name passed on would reach a sibling module without its members being read
    ["export { Effect } from 'effect';", [PASSED_ON_EFFECT]],
    ["import { Effect } from 'effect';\nexport { Effect };", [PASSED_ON_EFFECT]],
    ["import { Effect as Held } from 'effect';\nexport { Held as Again };", [PASSED_ON_EFFECT]],
    ["import {\n  Ref as Memory,\n} from 'effect';", ['effect#Ref']],
    ["import * as All from 'effect';", ['effect#*']],
    ["import 'node:net';", ['node:net']],
    ['export const load = (name: string) => import(name);', [COMPUTED]],
    ["export type Client = import('pg').Client;", [COMPUTED]],
    ["import sql = require('pg');", [COMPUTED]],
  ])('rejects the load %s', (source, violations) => {
    expect(violationsOf(source)).toStrictEqual(violations);
  });

  it.each([
    [
      "import { Effect } from 'effect';\nexport const again = <A>(send: A) => Effect.retry(send, { times: 3 });",
      ['Effect.retry'],
    ],
    [
      "import { Effect, Layer } from 'effect';\nexport const loop = Layer.effectDiscard(Effect.forkDetach(Effect.forever(Effect.sleep('1 second'))));",
      ['Effect.forever', 'Effect.forkDetach', 'Effect.sleep', 'Layer.effectDiscard'],
    ],
    [
      "import { HttpClientRequest } from 'effect/http';\nexport const read = HttpClientRequest.get('/rest/v1/orders');",
      ['HttpClientRequest.get'],
    ],
    ["import { Effect } from 'effect';\nexport const E = Effect;", [EFFECT_AS_A_VALUE]],
    ["import { Effect } from 'effect';\nexport const { retry } = Effect;", [EFFECT_AS_A_VALUE]],
    ["import { Effect } from 'effect';\nexport const retry = Effect['retry'];", [EFFECT_AS_A_VALUE]],
    ['export const sent = new Map<string, string>();', ['global Map']],
    ["export const read = () => fetch('/rest/v1/orders');", ['global fetch']],
    ['export const run = (send = fetch) => send;', ['global fetch']],
    ['export const open = (url: string) => new Bun.SQL(url);', ['global Bun']],
    ['export const run = (tick: () => void) => setInterval(tick, 10);', ['global setInterval']],
    ["const sql = require('pg');", [GLOBAL_REQUIRE]],
    ["const load = require;\nload('pg');", [GLOBAL_REQUIRE]],
    ["module['require']('pg');", ['global module']],
    ['eval("import(\'pg\')");', ['global eval']],
    ["export const made = new Function('return 1');", ['global Function']],
    ['export const keep = (a: object, b: object) => Object.assign(a, b);', ['Object.assign']],
    ['export const O = Object;', ['Object as a value']],
    ["export const worker = new Worker(new URL('../x.ts', import.meta.url));", ['global Worker', 'import.meta']],
  ])('rejects the use %s', (source, violations) => {
    expect(violationsOf(source)).toStrictEqual(violations);
  });
});
