import path from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { hasCompleteGeneratedModuleRead } from '../generated-governed-http-boundary.mts';
import { readPricingSourceTree } from './module-entrypoint-boundaries.fixture.mts';

const principalOption = 'principalId: scope.principalId,';
const projectionMethod = '() => readProjectionStatus(transaction)';
const projectionInvocation = 'services.readProjectionStatus()';
const owner = 'verticals/commerce-search';
const moduleId = 'commerce.search';
const factoryFile = `${owner}/src/configuration/lifecycle/reads.ts`;
const reads = [
  'search-configuration-activation-status',
  'search-configuration-capabilities',
  'search-configuration-current',
  'search-configuration-revisions',
] as const;

it.live('proves projection status from the original transaction without a request-selected service', () =>
  Effect.gen(function* projectionStatusRead() {
    const root = path.resolve(import.meta.dirname, '../..');
    const trees = yield* Effect.all([owner, 'packages'].map((folder) => readPricingSourceTree(root, folder)));
    const sources = new Map(trees.flat());
    const name = 'search-projection-status';
    const readFile = `${owner}/src/api/${name}.read.ts`;
    const serviceFile = `${owner}/src/configuration/lifecycle/status.ts`;
    const service = sources.get(serviceFile) ?? '';
    const read = sources.get(readFile) ?? '';
    const accepts = (file: string, value: string) => {
      const diagnostics: string[] = [];
      const valid = hasCompleteGeneratedModuleRead(
        new Map([...sources, [file, value]]),
        readFile,
        owner,
        moduleId,
        name,
        diagnostics,
      );
      return { diagnostics, valid };
    };
    const original = accepts(serviceFile, service);
    expect(original.valid, original.diagnostics.join('\n')).toBe(true);
    for (const [before, after] of [
      [projectionMethod, '() => readProjectionStatus(foreignTransaction)'],
      [projectionMethod, '(input) => readProjectionStatus(transaction)'],
      [projectionMethod, 'async () => readProjectionStatus(transaction)'],
      [projectionMethod, '() => readProjectionStatus(transaction).pipe(Effect.map(override))'],
      ['= (transaction) =>', '= (transaction = foreignTransaction) =>'],
      ['Effect.succeed({ readProjectionStatus:', 'Effect.succeed({ ...foreignServices, readProjectionStatus:'],
      ['Effect.succeed({ readProjectionStatus:', 'Effect.succeed(publishScope(transaction), { readProjectionStatus:'],
      [`${projectionMethod} });`, `${projectionMethod} }, publishScope(transaction));`],
      ["from '@app/core-runtime';", "from './counterfeit-core.ts';"],
    ] as const) {
      expect(service).toContain(before);
      expect(accepts(serviceFile, service.replace(before, after)).valid, before).toBe(false);
    }
    for (const [before, after] of [
      [projectionInvocation, 'services.readProjectionStatus(_input)'],
      [projectionInvocation, '_input.services.readProjectionStatus()'],
      ['{ services }: ReadLoadContext', '{ services = foreignServices }: ReadLoadContext'],
      ['readAnswer(result,', 'readAnswer(_input,'],
      ["from '@app/core-runtime/sdk/read'", "from './counterfeit-sdk.ts'"],
      ['Effect.fail(', 'Effect.succeed('],
    ] as const) {
      expect(read).toContain(before);
      expect(accepts(readFile, read.replace(before, after)).valid, before).toBe(false);
    }
  }),
);

it.live('proves the original scoped synchronous configuration factory and refuses substituted authority', () =>
  Effect.gen(function* configurationReadFactory() {
    const root = path.resolve(import.meta.dirname, '../..');
    const trees = yield* Effect.all([owner, 'packages'].map((folder) => readPricingSourceTree(root, folder)));
    const sources = new Map(trees.flat());
    const original = sources.get(factoryFile);
    expect(original).toBeDefined();
    if (original === undefined) {
      return;
    }
    const accepts = (name: (typeof reads)[number], changed = original) => {
      const diagnostics: string[] = [];
      const valid = hasCompleteGeneratedModuleRead(
        new Map([...sources, [factoryFile, changed]]),
        `${owner}/src/api/${name}.read.ts`,
        owner,
        moduleId,
        name,
        diagnostics,
      );
      return { diagnostics, valid };
    };
    for (const name of reads) {
      const result = accepts(name);
      expect(result.valid, result.diagnostics.join('\n')).toBe(true);
    }
    for (const [before, after] of [
      ['makeConfigurationRepository(transaction, {', 'makeConfigurationRepository(foreignTransaction, {'],
      [principalOption, 'principalId: request.principalId,'],
      [principalOption, 'principalId: configurationStorageCodecs,'],
      [principalOption, ''],
      ['transaction.scope.legalEntityId === undefined', 'transaction.scope.legalEntityId !== undefined'],
      ['? read\n        : Effect.fail', '? read\n        : Effect.succeed'],
      ['readStatus(transaction, request)', 'readStatus(foreignTransaction, request)'],
      ['readHistory(transaction, request)', 'readHistory(transaction, foreignRequest)'],
      ['readView(transaction, records, request)', 'readView(transaction, foreignRecords, request)'],
      ['readCapabilities(transaction, records, request)', 'readCapabilities(foreignTransaction, records, request)'],
      ["from '@app/core-runtime';", "from './counterfeit-core.ts';"],
      ['Effect.sync(() => {', 'Effect.sync(() => { publishScope(transaction);'],
      ['Effect.sync(() => {', 'Effect.sync(async () => {'],
      ['= (transaction, scope) =>', '= async (transaction, scope) =>'],
      ['readActivationStatus: (request) =>', 'readActivationStatus: async (request) =>'],
      [
        'readActivationStatus: (request) => tenantWide(readStatus(transaction, request))',
        'readActivationStatus: (transaction) => tenantWide(readStatus(transaction, transaction))',
      ],
      ['readActivationStatus: (request) =>', '...foreignMethods, readActivationStatus: (request) =>'],
    ] as const) {
      expect(original).toContain(before);
      const changed = original.replace(before, after);
      for (const name of reads) {
        expect(accepts(name, changed).valid, `${name}: ${before}`).toBe(false);
      }
    }
    for (const name of reads) {
      const readFile = `${owner}/src/api/${name}.read.ts`;
      const read = sources.get(readFile) ?? '';
      for (const [before, after] of [
        ['{ services }: ReadLoadContext', '{ services = foreignServices }: ReadLoadContext'],
        ['import type { ReadLoadContext }', 'import type { ActionContext as ReadLoadContext }'],
        ['services.', 'request.services.'],
        ['readAnswer(result,', 'readAnswer(input,'],
        ["from '@app/core-runtime/sdk/read'", "from './counterfeit-read-sdk.ts'"],
        ['Effect.map((result)', 'Effect.tap(() => publishScope(services)), Effect.map((result)'],
        ['Effect.fail(new ReadInputValidationError', 'Effect.succeed(new ReadInputValidationError'],
      ] as const) {
        expect(read).toContain(before);
        const diagnostics: string[] = [];
        const changed = new Map([...sources, [readFile, read.replace(before, after)]]);
        expect(
          hasCompleteGeneratedModuleRead(changed, readFile, owner, moduleId, name, diagnostics),
          `${name}: ${before}`,
        ).toBe(false);
      }
    }
  }),
);
