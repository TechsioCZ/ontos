import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';
import { hasCompleteGeneratedModuleRead } from '../generated-governed-http-boundary.mts';

const root = path.resolve(import.meta.dirname, '../..');
const owner = 'verticals/commerce-customer-context';
const readFile = `${owner}/src/api/staff-search-visibility.read.ts`;
const serviceFile = `${owner}/src/services/saved-address-staff-search.service.ts`;
const factory = 'staffSearchVisibilityServicesForTransaction';
const visibilityCall = '.visible(input)';
const returnedServices = 'return { visible };';
const sources = new Map<string, string>();
const collect = (directory: string): void => {
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== 'tests') {
      collect(file);
    } else if (entry.isFile() && file.endsWith('.ts')) {
      sources.set(file, readFileSync(path.join(root, file), 'utf-8').replaceAll('\r\n', '\n'));
    }
  }
};
collect(`${owner}/src`);
collect(`${owner}/shared`);
collect('packages/commerce-customer-context-contracts/src');
// The owner replaced this HTTP Read with SQL visibility functions. These source-only
// fixtures retain the scoped-factory grammar from c6cc1eabab28 without restoring a route.
for (const [file, fixture] of [
  [readFile, 'read'],
  [serviceFile, 'service'],
  [`${owner}/shared/apis/staff-search-visibility.ts`, 'api'],
] as const) {
  sources.set(
    file,
    readFileSync(
      path.join(import.meta.dirname, `fixtures/staff-search-visibility/${fixture}.ts.txt`),
      'utf-8',
    ).replaceAll('\r\n', '\n'),
  );
}
for (const directory of ['packages', 'verticals']) {
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}/package.json`;
    if (entry.isDirectory() && existsSync(path.join(root, file))) {
      sources.set(file, readFileSync(path.join(root, file), 'utf-8'));
    }
  }
}

const accepts = (input: ReadonlyMap<string, string>, diagnostics?: string[]): boolean =>
  hasCompleteGeneratedModuleRead(
    input,
    readFile,
    owner,
    'commerce.customer-context',
    'staff-search-visibility',
    diagnostics,
  );

it('proves a staff visibility load through the Effect success of its scoped service factory', () => {
  const diagnostics: string[] = [];
  expect(accepts(sources, diagnostics), diagnostics.join('\n')).toBe(true);
});

for (const [name, file, before, after] of [
  ['foreign receiver', readFile, 'context.services', 'foreign.services'],
  ['different request', readFile, visibilityCall, '.visible(foreign)'],
  ['missing request', readFile, visibilityCall, '.visible()'],
  ['extra request', readFile, visibilityCall, '.visible(input, input)'],
  ['unpublished member', readFile, visibilityCall, '.foreign(input)'],
  ['another inferred factory', readFile, `ReturnType<typeof ${factory}>`, 'ReturnType<typeof foreignFactory>'],
  ['forged success alias', readFile, `Effect.Success<ReturnType<typeof ${factory}>>`, 'ForeignSuccess'],
  ['foreign Effect', readFile, "from 'effect'", "from './foreign-effect.ts'"],
  ['replaced result', readFile, '}, result }', '}, result: foreign }'],
  ['effectful evidence', readFile, 'resultCount: result.visible.length', 'resultCount: fetch("/leak")'],
  [
    'extra transform',
    readFile,
    'result.visible.length }, result })))',
    'result.visible.length }, result })), Effect.asVoid)',
  ],
  ['missing factory member', serviceFile, returnedServices, 'return {};'],
  [
    'foreign transaction',
    serviceFile,
    'transaction: ScopedTransactionExecutor,\n    scope: OperationalScope',
    'transaction: ForeignTransaction,\n    scope: OperationalScope',
  ],
  [
    'foreign scope',
    serviceFile,
    'transaction: ScopedTransactionExecutor,\n    scope: OperationalScope',
    'transaction: ScopedTransactionExecutor,\n    scope: ForeignScope',
  ],
  ['rebound method', serviceFile, returnedServices, 'visible = foreign; return { visible };'],
  [
    'wrong method arity',
    serviceFile,
    'request: CoreSearchStaffVisibilityRequest,',
    'request: CoreSearchStaffVisibilityRequest, extra: unknown,',
  ],
  ['forged method', serviceFile, returnedServices, 'return { visible: foreign };'],
  [
    'duplicate type alias',
    readFile,
    'type StaffSearchVisibilityServices =',
    'type StaffSearchVisibilityServices = Foreign;\ntype StaffSearchVisibilityServices =',
  ],
] as const) {
  it(`rejects staff visibility with ${name}`, () => {
    const source = sources.get(file) ?? '';
    expect(source).toContain(before);
    const invalid = source.replace(before, after);
    expect(parseSync(file, invalid).errors).toEqual([]);
    expect(accepts(new Map([...sources, [file, invalid]]))).toBe(false);
  });
}
