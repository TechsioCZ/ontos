import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { hasCompleteGeneratedModuleApiSeam } from '../../generated-governed-http-boundary.mts';
import { planGovernedContributionScaffold } from '../governed-contribution/scaffold.mts';
import { readWorkspaceManifests } from '../../tests/module-entrypoint-boundary-fixtures.mts';
import { readGeneratedSlotEntries, removeGeneratedSlotEntry } from '../shared.mts';

const paymentVertical = 'payment-term-catalog';
const moduleApiKind = 'module-api';

const appRoot = path.resolve(import.meta.dirname, '../../..');
const paymentVerticalPath = 'verticals/payment-term-catalog';
const publicContractPackagePath = 'packages/payment-term-catalog-contracts';
const sharedApiFile = `${paymentVerticalPath}/shared/api.ts`;
const packageManifestFile = `${publicContractPackagePath}/package.json`;
const canonicalContractFile = `${publicContractPackagePath}/src/apis/current-payment-terms.ts`;
const canonicalClientFile = `${publicContractPackagePath}/src/api/current-payment-terms-client.ts`;
const canonicalGatewayFile = `${publicContractPackagePath}/src/api/action-gateway.ts`;
const ownerContractFile = `${paymentVerticalPath}/shared/apis/current-payment-terms.ts`;
const ownerClientFile = `${paymentVerticalPath}/src/api/current-payment-terms-client.ts`;
const governedContractFiles = [canonicalClientFile, canonicalContractFile, canonicalGatewayFile] as const;
const customerVerticalPath = 'verticals/commerce-customer-context';
const customerContractPackagePath = 'packages/customer-payment-term-contracts';
const customerValueContractPackagePath = 'packages/commerce-customer-context-contracts';
const customerSharedApiFile = `${customerVerticalPath}/shared/api.ts`;
const customerCanonicalContractFile = `${customerContractPackagePath}/src/apis/payment-term-affected-use-assessment.ts`;
const customerCanonicalClientFile = `${customerContractPackagePath}/src/api/payment-term-affected-use-assessment-client.ts`;
const customerCanonicalGatewayFile = `${customerContractPackagePath}/src/api/action-gateway.ts`;
const customerGovernedContractFiles = [
  customerCanonicalClientFile,
  customerCanonicalContractFile,
  customerCanonicalGatewayFile,
] as const;

const readSourceTree = async (relativeDirectory: string, sources: Map<string, string>): Promise<void> => {
  const absoluteDirectory = path.join(appRoot, relativeDirectory);
  const entries = await readdir(absoluteDirectory, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (['.modern-js', 'dist', 'node_modules'].includes(entry.name)) {
        return;
      }
      const relativePath = path.posix.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        await readSourceTree(relativePath, sources);
      } else if (entry.isFile() && (relativePath.endsWith('.json') || relativePath.endsWith('.ts'))) {
        sources.set(relativePath, await readFile(path.join(appRoot, relativePath), 'utf-8'));
      }
    }),
  );
};

/** The workspace's package manifests, then the folders: a check resolves every `@app/…` specifier through them. */
const loadSources = Effect.fn(function* loadSources(folders: readonly string[]) {
  const sources = new Map(yield* readWorkspaceManifests(appRoot, ['packages', 'verticals']));
  yield* Effect.promise(
    async () => await Promise.all(folders.map(async (folder) => await readSourceTree(folder, sources))),
  );
  return sources;
});

const loadPaymentContractSources = () => loadSources([paymentVerticalPath, publicContractPackagePath]);

const loadCustomerContractSources = () =>
  loadSources([
    customerVerticalPath,
    customerContractPackagePath,
    // The module's other contract packages: a seam reads every contract package its module owns.
    customerValueContractPackagePath,
    'packages/customer-market-retirement-contracts',
    'packages/portal-auth-contracts',
    'packages/counterparty-invitation-contracts',
    publicContractPackagePath,
  ]);

/** The reads the module's other contract packages publish, which stay beside the focused one. */
const otherPackageReads = [
  'market-affected-use-assessment',
  'market-subject-restrictions-current',
  'market-retirement-reservation-recovery',
  'portal-auth-issuance-source',
  'portal-auth-protected-release',
  'counterparty-invitation-assessment',
  'counterparty-invitation-history-visibility',
  'counterparty-invitation-release',
];

const PackageManifestSchema = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({
      exports: Schema.Record(Schema.String, Schema.String),
      ontosContractOwner: Schema.Record(Schema.String, Schema.Json),
    }),
    [Schema.Record(Schema.String, Schema.Json)],
  ),
);
const decodePackageManifest = Schema.decodeUnknownSync(PackageManifestSchema);
const encodePackageManifest = Schema.encodeSync(PackageManifestSchema);

const focusOnCustomerAffectedUseSeam = (sources: ReadonlyMap<string, string>): ReadonlyMap<string, string> => {
  const manifestApiStart = '// <generated-module-manifest-apis>';
  const kept = ['payment-term-affected-use-assessment', ...otherPackageReads];
  const keptBindings =
    /[Pp]aymentTermAffectedUseAssessment|[Mm]arketAffectedUseAssessment|[Mm]arketSubjectRestrictionsCurrent|[Mm]arketRetirementReservationRecovery|[Pp]ortalAuthIssuanceSource|[Pp]ortalAuthProtectedRelease|[Cc]ounterpartyInvitation(?:Assessment|HistoryVisibility|Release)|ActionApi/u;
  const manifestApiEnd = '// </generated-module-manifest-apis>';
  // Only the owner's read contracts leave; its Action contracts stay, in its companion as in the module, since the code
  // beyond the slots still uses them.
  // The module's own companion publishes only reads outside the focused seam: they leave with their clients and claims,
  // and its value contracts (domain, outbox, resources) stay for the module code that imports them.
  const companionManifest = `${customerValueContractPackagePath}/package.json`;
  const focused = new Map(
    [...sources].filter(
      ([file]) =>
        (!file.startsWith(`${customerVerticalPath}/shared/apis/`) || file.endsWith('-action.ts')) &&
        (!file.startsWith(`${customerValueContractPackagePath}/src/apis/`) || file.endsWith('-action.ts')) &&
        (!(file.startsWith(`${customerValueContractPackagePath}/src/api/`) && file.endsWith('-client.ts')) ||
          file.endsWith('-action-client.ts')),
    ),
  );
  const companionPackage = decodePackageManifest(focused.get(companionManifest) ?? '');
  focused.set(
    companionManifest,
    encodePackageManifest({
      ...companionPackage,
      exports: Object.fromEntries(
        Object.entries(companionPackage.exports).filter(([, target]) =>
          focused.has(path.posix.join(customerValueContractPackagePath, target)),
        ),
      ),
      ontosContractOwner: { ...companionPackage.ontosContractOwner, moduleApis: [] },
    }),
  );
  // The client files of the reads that leave go with them.
  for (const [file, source] of focused) {
    const contracts = [...source.matchAll(/'\.\.\/\.\.\/shared\/(?<contract>apis\/[^']+)'/gu)].map(
      (match) => `${customerVerticalPath}/shared/${match.groups?.['contract']}`,
    );
    if (file.startsWith(`${customerVerticalPath}/src/api/`) && contracts.some((contract) => !focused.has(contract))) {
      focused.delete(file);
    }
  }
  // `./api` and the client aggregate pass on nothing that is gone.
  for (const file of [customerSharedApiFile, `${customerVerticalPath}/src/api/commerce-customer-context-client.ts`]) {
    focused.set(
      file,
      (focused.get(file) ?? '')
        .split('\n')
        .filter((line) => {
          const passed = /^export \* from '(?<target>\.\/[^']+)';$/u.exec(line)?.groups?.['target'];
          return passed === undefined || focused.has(path.posix.join(path.posix.dirname(file), passed));
        })
        .join('\n'),
    );
  }
  for (const [file, start, end] of [
    [`${customerVerticalPath}/vertical.manifest.ts`, manifestApiStart, manifestApiEnd],
    [
      `${customerVerticalPath}/vertical.registration.ts`,
      '// <generated-module-registration-apis>',
      '// </generated-module-registration-apis>',
    ],
  ] as const) {
    const source = focused.get(file);
    if (source === undefined) {
      continue;
    }
    let insideSlot = false;
    let keepTargetEntry = false;
    focused.set(
      file,
      source
        .split('\n')
        .filter((line) => {
          if (line.includes(start)) {
            insideSlot = true;
            return true;
          }
          if (line.includes(end)) {
            insideSlot = false;
            return true;
          }
          if (!insideSlot) {
            return true;
          }
          if (kept.some((name) => line.includes(`'${name}'`))) {
            keepTargetEntry = !line.trimEnd().endsWith(',');
            return true;
          }
          if (keepTargetEntry) {
            keepTargetEntry = !line.trimEnd().endsWith(',');
            return true;
          }
          return false;
        })
        .join('\n'),
    );
  }
  // The owner's mounts and handler layers keep only the focused read of its reads, as its declarations do, and every
  // Action, whose contracts stay.
  for (const [file, start, end] of [
    [customerSharedApiFile, '// <generated-governed-http-api-imports>', '// </generated-governed-http-api-imports>'],
    [
      customerSharedApiFile,
      '// <generated-governed-http-api-additions>',
      '// </generated-governed-http-api-additions>',
    ],
    [
      `${customerVerticalPath}/api/index.ts`,
      '// <generated-governed-http-handler-imports>',
      '// </generated-governed-http-handler-imports>',
    ],
    [
      `${customerVerticalPath}/api/index.ts`,
      '// <generated-governed-http-handler-layers>',
      '// </generated-governed-http-handler-layers>',
    ],
  ] as const) {
    let source = focused.get(file) ?? '';
    for (const entry of readGeneratedSlotEntries(source, start, end)) {
      if (!keptBindings.test(entry)) {
        source = removeGeneratedSlotEntry(source, start, end, (candidate) => candidate === entry, 'unfocused entry');
      }
    }
    focused.set(file, source);
  }
  const manifestFile = `${customerVerticalPath}/vertical.manifest.ts`;
  const operationStart = '// <generated-module-manifest-operation-contracts>';
  const operationEnd = '// </generated-module-manifest-operation-contracts>';
  let manifest = focused.get(manifestFile);
  if (manifest === undefined) {
    expect.unreachable(`expected ${manifestFile}`);
  }
  const originalManifest = sources.get(manifestFile);
  if (originalManifest === undefined) {
    expect.unreachable(`expected original ${manifestFile}`);
  }
  const focusedApis = new Set(readGeneratedSlotEntries(manifest, manifestApiStart, manifestApiEnd));
  const prunedApis = readGeneratedSlotEntries(originalManifest, manifestApiStart, manifestApiEnd).filter(
    (entry) => !focusedApis.has(entry),
  );
  const operations = readGeneratedSlotEntries(manifest, operationStart, operationEnd);
  const keptOperations = operations.filter((entry) => kept.some((name) => entry.includes(`apiKey: '${name}'`)));
  expect(
    keptOperations.filter((entry) => entry.includes("apiKey: 'payment-term-affected-use-assessment'")),
  ).toHaveLength(1);
  for (const operation of operations) {
    const apiKey = /\bapiKey:\s*'(?<apiKey>[^']+)'/u.exec(operation)?.groups?.['apiKey'];
    if (apiKey !== undefined && prunedApis.some((entry) => entry.startsWith(`'${apiKey}':`))) {
      manifest = removeGeneratedSlotEntry(
        manifest,
        operationStart,
        operationEnd,
        (entry) => entry === operation,
        'unfocused operation',
      );
    }
  }
  expect(readGeneratedSlotEntries(manifest, operationStart, operationEnd)).toEqual(keptOperations);
  focused.set(manifestFile, manifest);
  return focused;
};

const expectsCompletePaymentSeam = (sources: ReadonlyMap<string, string>): boolean =>
  hasCompleteGeneratedModuleApiSeam(sources, sharedApiFile, paymentVertical);

it.effect(
  'accepts the Payment-owned companion contract package as an idempotent module API scaffold',
  Effect.fn(function* publicContractPackageIdempotence() {
    const before = yield* loadPaymentContractSources();
    const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
      authorization: 'protected',
      name: 'current-payment-terms',
      vertical: paymentVertical,
    }).pipe(Effect.provide(NodeServices.layer));
    const after = yield* loadPaymentContractSources();

    expect(plan.mutations).toEqual([]);
    expect(governedContractFiles.map((file) => after.get(file))).toEqual(
      governedContractFiles.map((file) => before.get(file)),
    );
    expect(plan.result).toEqual({
      artifactPath: path.join(appRoot, canonicalContractFile),
      clientPath: path.join(appRoot, canonicalClientFile),
      serverPath: path.join(appRoot, paymentVerticalPath, 'api/current-payment-terms-read-server.ts'),
    });
    // The read lives in its package alone: the owner keeps no contract or client file for it.
    expect([ownerContractFile, ownerClientFile].filter((file) => after.has(file))).toEqual([]);
    expect(expectsCompletePaymentSeam(after)).toBe(true);
  }),
);

it.effect(
  'rejects unknown, renamed and duplicate governed support imports without writing owner files',
  Effect.fn(function* rejectsSupportImportDrift() {
    const filesystem = yield* FileSystem.FileSystem;
    const handlerPath = path.join(appRoot, paymentVerticalPath, 'api/index.ts');
    const original = yield* filesystem.readFileString(handlerPath);
    for (const changed of [
      original.replace('GatewayAssertionRedemptionDatabaseLive,', 'UnknownDatabaseLive,'),
      original.replace(
        'GatewayAssertionRedemptionDatabaseLive,',
        'GatewayAssertionRedemptionDatabaseLive as OtherDatabase,',
      ),
      original.replace(
        '// </generated-governed-http-handler-support-imports>',
        "import { GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';\n// </generated-governed-http-handler-support-imports>",
      ),
    ]) {
      expect(changed).not.toBe(original);
      const error = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
        authorization: 'protected',
        name: 'current-payment-terms',
        vertical: paymentVertical,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...filesystem,
          readFileString: (file, encoding) =>
            file === handlerPath ? Effect.succeed(changed) : filesystem.readFileString(file, encoding),
        }),
        Effect.flip,
      );
      expect(String(error)).toMatch(/unsupported developer content/u);
      expect(yield* filesystem.readFileString(handlerPath)).toBe(original);
    }
  }, Effect.provide(NodeServices.layer)),
);

it.live(
  'rejects canonical companion contract and client drift at the complete module API seam',
  Effect.fn(function* publicContractDrift() {
    const valid = yield* loadPaymentContractSources();
    expect(expectsCompletePaymentSeam(valid)).toBe(true);

    const wrongEndpoint = new Map([
      ...valid,
      [
        canonicalContractFile,
        valid.get(canonicalContractFile)?.replace('/reads/current-payment-terms', '/reads/not-current-payment-terms') ??
          '',
      ],
    ]);
    expect(expectsCompletePaymentSeam(wrongEndpoint)).toBe(false);

    const wrongAudience = new Map([
      ...valid,
      [
        canonicalClientFile,
        valid.get(canonicalClientFile)?.replace('/payment-term-catalog-api', '/customer-context-api') ?? '',
      ],
    ]);
    expect(expectsCompletePaymentSeam(wrongAudience)).toBe(false);

    const handwrittenOwnerFacade = new Map([
      ...valid,
      [
        ownerContractFile,
        "export * from '@app/payment-term-catalog-contracts/current-payment-terms';\nexport const unsafeOwnerExtension = true;\n",
      ],
    ]);
    expect(expectsCompletePaymentSeam(handwrittenOwnerFacade)).toBe(false);
  }),
);

it.effect(
  'accepts the Customer-owned affected-use companion package as an idempotent module API scaffold',
  Effect.fn(function* customerPublicContractPackageIdempotence() {
    const before = yield* loadCustomerContractSources();
    const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
      authorization: 'protected',
      name: 'payment-term-affected-use-assessment',
      vertical: 'commerce-customer-context',
    }).pipe(Effect.provide(NodeServices.layer));
    const after = yield* loadCustomerContractSources();

    expect(plan.mutations).toEqual([]);
    expect(customerGovernedContractFiles.map((file) => after.get(file))).toEqual(
      customerGovernedContractFiles.map((file) => before.get(file)),
    );
    expect(plan.result).toEqual({
      artifactPath: path.join(appRoot, customerCanonicalContractFile),
      clientPath: path.join(appRoot, customerCanonicalClientFile),
      serverPath: path.join(appRoot, customerVerticalPath, 'api/payment-term-affected-use-assessment-read-server.ts'),
    });
    const diagnostics: string[] = [];
    expect(
      hasCompleteGeneratedModuleApiSeam(
        focusOnCustomerAffectedUseSeam(after),
        customerSharedApiFile,
        'commerce-customer-context',
        diagnostics,
      ),
      diagnostics.join('\n'),
    ).toBe(true);
  }),
);

it.live(
  'rejects a companion package whose ownership metadata no longer matches the Payment module',
  Effect.fn(function* publicContractOwnership() {
    const valid = yield* loadPaymentContractSources();
    const manifest = valid.get(packageManifestFile);
    if (manifest === undefined) {
      expect.unreachable(`expected ${packageManifestFile}`);
    }

    for (const invalidManifest of [
      manifest.replace('"appId": "payment-term-catalog"', '"appId": "commerce-customer-context"'),
      manifest.replace('"moduleId": "payment.term-catalog"', '"moduleId": "commerce.customer-context"'),
      manifest.replace('"packageName": "@app/payment-term-catalog"', '"packageName": "@app/commerce-customer-context"'),
      manifest.replace('"current-payment-terms"', '"unrelated-api"'),
    ]) {
      const sources = new Map([...valid, [packageManifestFile, invalidManifest]]);
      expect(expectsCompletePaymentSeam(sources)).toBe(false);
    }
  }),
);

it.effect(
  'plans a new owner read beside a package read, whose package import the declaration slots accept',
  Effect.fn(function* ownerReadBesidePackageRead() {
    const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
      authorization: 'protected',
      name: 'payment-term-probe',
      vertical: paymentVertical,
    }).pipe(Effect.provide(NodeServices.layer));
    const manifest = plan.mutations.find(
      (mutation) => mutation.path === path.join(appRoot, paymentVerticalPath, 'vertical.manifest.ts'),
    );
    expect(manifest?.kind).toBe('update');
    expect(manifest !== undefined && 'content' in manifest ? manifest.content : '').toContain(
      "import { CurrentPaymentTermsApi } from '@app/payment-term-catalog-contracts/current-payment-terms';",
    );
    expect(plan.result.artifactPath).toBe(path.join(appRoot, paymentVerticalPath, 'shared/apis/payment-term-probe.ts'));
  }),
);
