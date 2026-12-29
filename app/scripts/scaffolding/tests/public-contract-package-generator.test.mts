import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { hasCompleteGeneratedModuleApiSeam } from '../../generated-governed-http-boundary.mts';
import { planGovernedContributionScaffold } from '../governed-contribution/scaffold.mts';
import { readWorkspaceManifests } from '../../tests/module-entrypoint-boundaries.fixture.mts';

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

// Main now judges the whole owner entry. Demo's portal layers execute other owner reads, so the proof keeps the
// real Customer Context seam and the providers it reaches rather than erasing unrelated read files from the fixture.
const loadCustomerContractSources = () =>
  loadSources([
    customerVerticalPath,
    'packages',
    'verticals/commerce-market-catalog',
    'verticals/inventory',
    'verticals/party-registry',
    'verticals/privacy',
  ]);

const expectsCompletePaymentSeam = (sources: ReadonlyMap<string, string>): boolean =>
  hasCompleteGeneratedModuleApiSeam(sources, sharedApiFile, paymentVertical);

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'accepts the Payment-owned companion contract package as an idempotent module API scaffold',
    Effect.fn(function* publicContractPackageIdempotence() {
      const before = yield* loadPaymentContractSources();
      const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
        authorization: 'protected',
        name: 'current-payment-terms',
        vertical: paymentVertical,
      });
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

  suite.effect(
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
    }),
  );
});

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

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'accepts the Customer-owned affected-use companion package as an idempotent module API scaffold',
    Effect.fn(function* customerPublicContractPackageIdempotence() {
      const before = yield* loadCustomerContractSources();
      const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
        authorization: 'protected',
        name: 'payment-term-affected-use-assessment',
        vertical: 'commerce-customer-context',
      });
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
        hasCompleteGeneratedModuleApiSeam(after, customerSharedApiFile, 'commerce-customer-context', diagnostics),
        diagnostics.join('\n'),
      ).toBe(true);
    }),
  );
});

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

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'plans a new owner read beside a package read, whose package import the declaration slots accept',
    Effect.fn(function* ownerReadBesidePackageRead() {
      const plan = yield* planGovernedContributionScaffold(appRoot, moduleApiKind, {
        authorization: 'protected',
        name: 'payment-term-probe',
        vertical: paymentVertical,
      });
      const manifest = plan.mutations.find(
        (mutation) => mutation.path === path.join(appRoot, paymentVerticalPath, 'vertical.manifest.ts'),
      );
      expect(manifest?.kind).toBe('update');
      expect(manifest !== undefined && 'content' in manifest ? manifest.content : '').toContain(
        "import { CurrentPaymentTermsApi } from '@app/payment-term-catalog-contracts/current-payment-terms';",
      );
      expect(plan.result.artifactPath).toBe(
        path.join(appRoot, paymentVerticalPath, 'shared/apis/payment-term-probe.ts'),
      );
    }),
  );
});
