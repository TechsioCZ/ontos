import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';

import { hasCompleteGeneratedModuleRead } from '../generated-governed-http-boundary.mts';

// The Catalog Assortment classification reads start their load from an owner-local read dependency, and the
// Assortment configuration/decision/purchase reads start theirs from the read's own typed services projection.
// Both are the generated shape of a native scoped Read; these tests pin the real sources and the tampering
// shapes (foreign receiver, foreign transform, foreign dependency, swapped arguments) that must stay rejected.
const root = path.resolve(import.meta.dirname, '../..');
const excluded = new Set(['.git', '.modern', '.output', 'coverage', 'dist', 'node_modules']);
const sources = new Map<string, string>();
const collect = (directory: string): void => {
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !excluded.has(entry.name)) {
      collect(file);
    } else if (entry.isFile() && /\.(?:ts|mts|json)$/u.test(file)) {
      sources.set(file, readFileSync(path.join(root, file), 'utf-8'));
    }
  }
};
collect('verticals');
collect('packages');

interface OwnerRead {
  readonly moduleId: string;
  readonly name: string;
  readonly owner: string;
}

const catalog = (name: string): OwnerRead => ({ moduleId: 'commerce.catalog', name, owner: 'verticals/catalog' });
const assortment = (name: string): OwnerRead => ({
  moduleId: 'commerce.assortment',
  name,
  owner: 'verticals/assortment',
});

const readFile = (read: OwnerRead): string => `${read.owner}/src/api/${read.name}.read.ts`;
const readSource = (read: OwnerRead): string => sources.get(readFile(read)) ?? '';
const accepts = (read: OwnerRead, source: string, diagnostics?: string[]): boolean =>
  hasCompleteGeneratedModuleRead(
    new Map([...sources, [readFile(read), source]]),
    readFile(read),
    read.owner,
    read.moduleId,
    read.name,
    diagnostics,
  );

const assortmentClassification = catalog('assortment-product-classification-v1');
const assortmentClassificationBatch = catalog('assortment-product-classification-batch-v1');
const customerProductPage = catalog('customer-product-page');
const assortmentSetComposition = catalog('assortment-set-composition-v1');
const customerContext = (name: string): OwnerRead => ({
  moduleId: 'commerce.customer-context',
  name,
  owner: 'verticals/commerce-customer-context',
});
const customerProfile = customerContext('customer-profile-read');
const portalSubjects = customerContext('portal-access-subjects');
const portalCounterparties = customerContext('portal-counterparty-subjects');
const retailConsent = customerContext('retail-consent-binding');
const configuration = assortment('configuration');
const configurationLoadCall = 'context.services.configuration.read(input)';
const purchase = assortment('purchase');
const destructuredServicesParameter = '{ services }: ReadLoadContext';
const sdkAnswerImport = "from '@app/core-runtime/sdk/read'";
const scopedServicesReceiver = 'context.services';

const retailConsentSdkAnswer = () =>
  readSource(retailConsent)
    .replace(
      "import { Effect } from 'effect';",
      "import { Effect } from 'effect';\nimport { readAnswer } from '@app/core-runtime/sdk/read';",
    )
    .replace('context: ReadLoadContext', destructuredServicesParameter)
    .replace(scopedServicesReceiver, 'services')
    .replace('({ evidence: { resultCount: 1 }, result })', 'readAnswer(result, { resultCount: 1 })');

it('proves a destructured scoped service and the actual public SDK answer constructor', () => {
  const source = retailConsentSdkAnswer();
  expect(parseSync(readFile(retailConsent), source).errors).toEqual([]);
  const diagnostics: string[] = [];
  expect(accepts(retailConsent, source, diagnostics), diagnostics.join('\n')).toBe(true);
});

it('refuses substituted SDK answers and altered destructured service authority', () => {
  const source = retailConsentSdkAnswer();
  for (const [before, after] of [
    [sdkAnswerImport, "from '@app/foreign-sdk/read'"],
    ['import { readAnswer }', 'import type { readAnswer }'],
    ['readAnswer(result,', 'readAnswer(input,'],
    [destructuredServicesParameter, '{ services = foreign }: ReadLoadContext'],
    [destructuredServicesParameter, '{ services: foreign }: ReadLoadContext'],
    ['.readConsentBinding(input)', '.readConsentBinding(foreign)'],
  ] as const) {
    const invalid = source.replace(before, after);
    expect(invalid).not.toBe(source);
    expect(parseSync(readFile(retailConsent), invalid).errors).toEqual([]);
    expect(accepts(retailConsent, invalid)).toBe(false);
  }
});

it('requires the actual SDK answer implementation and a direct package-contained export', () => {
  const sdkFile = 'packages/core-runtime/src/sdk/read.ts';
  const manifestFile = 'packages/core-runtime/package.json';
  const sdk = sources.get(sdkFile) ?? '';
  const manifest = sources.get(manifestFile) ?? '';
  const outsideFile = 'verticals/commerce-customer-context/src/sdk/read.ts';
  for (const [file, original, before, after] of [
    [sdkFile, sdk, 'Object.freeze({ evidence, result })', 'Object.freeze({ evidence: result, result: evidence })'],
    [sdkFile, sdk, 'Object.freeze({ evidence, result })', 'Object.seal({ evidence, result })'],
    [manifestFile, manifest, '"./sdk/read": "./src/sdk/read.ts"', '"./sdk/read": { "node": "./src/sdk/read.ts" }'],
    [
      manifestFile,
      manifest,
      '"./sdk/read": "./src/sdk/read.ts"',
      '"./sdk/read": "./../../verticals/commerce-customer-context/src/sdk/read.ts"',
    ],
  ] as const) {
    const invalid = original.replace(before, after);
    expect(invalid).not.toBe(original);
    const edited = new Map([
      ...sources,
      [sdkFile, sdk],
      [outsideFile, sdk],
      [file, invalid],
      [readFile(retailConsent), retailConsentSdkAnswer()],
    ]);
    expect(
      hasCompleteGeneratedModuleRead(
        edited,
        readFile(retailConsent),
        retailConsent.owner,
        retailConsent.moduleId,
        retailConsent.name,
      ),
    ).toBe(false);
  }
});

it('proves an imported readonly retail consent service selected with inferred return type', () => {
  const diagnostics: string[] = [];
  expect(accepts(retailConsent, readSource(retailConsent), diagnostics), diagnostics.join('\n')).toBe(true);
});

it('refuses substituted retail consent input, service and result projections', () => {
  const original = readSource(retailConsent);
  for (const [before, after] of [
    ['.readConsentBinding(input)', '.readConsentBinding(foreign)'],
    [scopedServicesReceiver, 'foreign.services'],
    ['({ retailConsentBinding }) => retailConsentBinding', '({ retailConsentBinding }) => foreign'],
    ["from '../persistence/profile-persistence.ts'", "from '../../../foreign/profile-persistence.ts'"],
    ['resultCount: 1 }, result', 'resultCount: 1 }, result: input'],
  ] as const) {
    const invalid = original.replace(before, after);
    expect(invalid).not.toBe(original);
    expect(parseSync(readFile(retailConsent), invalid).errors).toEqual([]);
    expect(accepts(retailConsent, invalid)).toBe(false);
  }
});

it('proves an owner-local scoped routine record wrapped in the native Effect factory', () => {
  const diagnostics: string[] = [];
  expect(accepts(portalCounterparties, readSource(portalCounterparties), diagnostics), diagnostics.join('\n')).toBe(
    true,
  );
});

it('keeps the wrapped scoped routine factory tied to its own transaction and scope', () => {
  const original = readSource(portalCounterparties);
  for (const [before, after] of [
    [
      'counterpartySubjectServicesForTransaction(transaction, scope)',
      'counterpartySubjectServicesForTransaction(scope, transaction)',
    ],
    [
      'counterpartySubjectServicesForTransaction(transaction, scope)',
      'counterpartySubjectServicesForTransaction(transaction, input.scope)',
    ],
    [
      'Effect.succeed(counterpartySubjectServicesForTransaction',
      'foreign.succeed(counterpartySubjectServicesForTransaction',
    ],
  ] as const) {
    const invalid = original.replace(before, after);
    expect(invalid).not.toBe(original);
    expect(parseSync(readFile(portalCounterparties), invalid).errors).toEqual([]);
    expect(accepts(portalCounterparties, invalid)).toBe(false);
  }
});

it('rejects foreign invokers, unscoped routine descriptors and hidden I/O in the owner record', () => {
  const file = 'verticals/commerce-customer-context/src/persistence/counterparty-subject-persistence.ts';
  const original = sources.get(file) ?? '';
  for (const [before, after] of [
    ["Pick<ScopedTransactionExecutor, 'invoke'>", "Pick<ForeignExecutor, 'invoke'>"],
    ["{ source: 'tenantId', type: 'uuid' }", "{ source: 'input', type: 'uuid' }"],
    ['transaction.invoke(', 'foreign.invoke('],
    ['[scope.principalId,', '[foreign.principalId,'],
    ['defineScopedRoutine({', 'foreignRoutine({'],
    ["ownerModuleKey: 'commerce.customer-context'", "ownerModuleKey: 'foreign.module'"],
    ['Effect.mapError((failure)', 'foreign.mapError((failure)'],
    ['{ counterparties }: typeof PayloadSchema.Type', '{ counterparties = foreign() }: typeof PayloadSchema.Type'],
    ['subjectsOf(scope.tenantId, row.payload)', "(fetch('/private'), subjectsOf(scope.tenantId, row.payload))"],
  ] as const) {
    const invalid = original.replace(before, after);
    expect(invalid).not.toBe(original);
    expect(parseSync(file, invalid).errors).toEqual([]);
    expect(
      hasCompleteGeneratedModuleRead(
        new Map([...sources, [file, invalid]]),
        readFile(portalCounterparties),
        portalCounterparties.owner,
        portalCounterparties.moduleId,
        portalCounterparties.name,
      ),
      after,
    ).toBe(false);
  }
});

it('proves a zero-argument scoped service read with pure evidence projection', () => {
  const diagnostics: string[] = [];
  expect(accepts(portalSubjects, readSource(portalSubjects), diagnostics), diagnostics.join('\n')).toBe(true);
});

it('rejects undeclared scoped methods and executable evidence in a zero-argument read', () => {
  const original = readSource(portalSubjects);
  for (const [before, after] of [
    ['.readSubjects()', '.forged()'],
    [scopedServicesReceiver, 'foreign.services'],
    ['Effect.map((result)', 'foreign.map((result)'],
    ['resultCount: resultCountOf(result)', 'resultCount: fetch(result)'],
    ['retailProfiles.length', "(fetch('/private'), retailProfiles.length)"],
    ['resultCountOf(result)', 'foreignCount(result)'],
    ['resultCount: resultCountOf(result) }, result', 'resultCount: resultCountOf(result) }, result: input'],
    ['readonly readSubjects:', 'readSubjects:'],
  ] as const) {
    const invalid = original.replace(before, after);
    expect(invalid).not.toBe(original);
    expect(parseSync(readFile(portalSubjects), invalid).errors).toEqual([]);
    expect(accepts(portalSubjects, invalid), after).toBe(false);
  }
});

it('proves the real owner-dependency and typed-services native scoped Read loads', () => {
  for (const read of [
    assortmentClassification,
    assortmentClassificationBatch,
    customerProductPage,
    assortmentSetComposition,
    configuration,
    purchase,
    customerProfile,
  ]) {
    const diagnostics: string[] = [];
    expect(accepts(read, readSource(read), diagnostics), `${readFile(read)}\n${diagnostics.join('\n')}`).toBe(true);
  }
});

for (const [name, read, before, after] of [
  ['foreign nested request', assortmentClassificationBatch, 'input.request,', 'foreign.request,'],
  ['foreign batch tenant', assortmentClassificationBatch, 'context.scope.tenantId,', 'input.tenantId,'],
  ['foreign batch services', assortmentClassificationBatch, 'context.services,', 'foreign.services,'],
  ['swapped seller context', customerProfile, 'context.scope.legalEntityId,', 'context.scope.principalId,'],
  ['request-owned tenant', customerProfile, 'context.scope.tenantId,', 'input.profileRef.tenantId,'],
  [
    'foreign page services',
    customerProductPage,
    'readCustomerProductPage(input, context.services)',
    'readCustomerProductPage(input, foreign.services)',
  ],
  [
    'async page dispatcher',
    customerProductPage,
    'readCustomerProductPage = (input:',
    'readCustomerProductPage = async (input:',
  ],
  ['foreign Effect reduce', customerProductPage, 'yield* Effect.reduce(', 'yield* foreign.reduce('],
  [
    'foreign nested Effect factory',
    customerProductPage,
    "Effect.fn('CustomerProductPageRead.item')",
    "foreign.fn('CustomerProductPageRead.item')",
  ],
  // The pipeline may only start from the owner-local read dependency, not from any other callee.
  [
    'foreign read dependency',
    assortmentClassification,
    'observeOrVerifyAssortmentProductClassificationV1(input.request, tenantId, source)',
    'foreignObserve(input.request, tenantId, source)',
  ],
  // A phase may only project its own typed services, never another receiver.
  ['foreign services receiver', configuration, configurationLoadCall, 'foreign.services.configuration.read(input)'],
  ['undeclared service method', configuration, configurationLoadCall, 'context.services.configuration.forged(input)'],
  ['undeclared service member', configuration, configurationLoadCall, 'context.services.forged.read(input)'],
  // Every pipeline stage must stay a native Effect combinator.
  ['foreign Effect transform', assortmentSetComposition, 'Effect.map((result) =>', 'ForeignEffect.map((result) =>'],
  // The trusted projections keep their positions: the input stays first, the services stay last.
  [
    'swapped services projection',
    assortmentSetComposition,
    'readAssortmentSetCompositionV1(input, context.scope.tenantId, context.services)',
    'readAssortmentSetCompositionV1(context.scope.tenantId, input, context.services)',
  ],
] as const) {
  it(`rejects the native scoped Read load with a ${name}`, () => {
    const original = readSource(read);
    const invalid = original.replace(before, after);
    expect(invalid, `${name}: mutation must change the source`).not.toBe(original);
    expect(parseSync(readFile(read), invalid).errors).toEqual([]);
    expect(accepts(read, invalid), name).toBe(false);
  });
}

it('keeps contextual source bindings immutable and refuses hidden I/O in pure owner helper graphs', () => {
  const file = 'verticals/catalog/src/persistence/assortment-product-classification-batch-v1.ts';
  const original = sources.get(file) ?? '';
  const load = 'const snapshot = yield* source.read(productIds);';
  for (const invalid of [
    original.replace(load, 'const snapshot = yield* source.forged(productIds);'),
    original.replace(load, `source = foreign; ${load}`),
    original.replace(load, 'const alias = source; const snapshot = yield* alias.read(productIds);'),
    original.replace(load, `const run = Effect.runPromise; run(Effect.void); ${load}`),
    original.replace(
      'return parent === undefined ? [] : [parent, ...chainOf(parent, parents)];',
      "fetch('/private'); return parent === undefined ? [] : [parent, ...chainOf(parent, parents)];",
    ),
  ]) {
    expect(invalid).not.toBe(original);
    expect(
      hasCompleteGeneratedModuleRead(
        new Map([...sources, [file, invalid]]),
        readFile(assortmentClassificationBatch),
        assortmentClassificationBatch.owner,
        assortmentClassificationBatch.moduleId,
        assortmentClassificationBatch.name,
      ),
    ).toBe(false);
  }
  const domainFile = 'verticals/catalog/shared/domain/category-classification.ts';
  const domain = sources.get(domainFile) ?? '';
  for (const invalid of [
    `${domain}\nclass Map {}\n`,
    domain.replace(
      'const direct: CategoryKey[] = [];',
      "const run = fetch; run('/private'); const direct: CategoryKey[] = [];",
    ),
  ]) {
    expect(invalid).not.toBe(domain);
    expect(
      hasCompleteGeneratedModuleRead(
        new Map([...sources, [domainFile, invalid]]),
        readFile(assortmentClassificationBatch),
        assortmentClassificationBatch.owner,
        assortmentClassificationBatch.moduleId,
        assortmentClassificationBatch.name,
      ),
    ).toBe(false);
  }
});
