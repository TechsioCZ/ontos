import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { microVerticalApiBaselineViolation } from '@modern-js/code-tools/microvertical-api-boundary';
import { Cause, Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  hasGeneratedGovernedClientContract,
  hasGeneratedProviderApiContract,
} from '../generated-module-api-boundary.mts';
import {
  checkModuleEntrypointBoundaries,
  publicationFixture,
  PARTY_DEPLOYMENT_ID,
  PARTY_VERTICAL_PATH,
  SHELL_PACKAGE_JSON_PATH,
  SHELL_TSCONFIG_PATH,
  write,
} from './module-entrypoint-boundary-fixtures.mts';

const clientFile = `${PARTY_VERTICAL_PATH}/src/api/search-client.ts`;
const consumer = 'apps/shell-super-app/api/index.ts';
const headersFile = `${PARTY_VERTICAL_PATH}/shared/apis/search-headers.ts`;
const ownerPackage = '@app/party-registry';
const publicClient = `${ownerPackage}/apis/search/client`;
const nativeImport = "import { HttpApiClient } from 'effect/http-api';";
const invocation = 'parties.partiesSearch.execute({ ...request, headers })';
const workspace = path.resolve(import.meta.dirname, '../..');
const strictSuccessOption = "onExcessProperty: 'error'";
const acceptsPartySearchContract = (source: string): boolean =>
  hasGeneratedProviderApiContract(source, 'PartiesSearchApi', 'party.registry', 'parties', 'search');

const makeNativeClientFixture = Effect.gen(function* makeNativeClientFixture() {
  const root = yield* publicationFixture([PARTY_DEPLOYMENT_ID]);
  yield* write(
    root,
    `${PARTY_VERTICAL_PATH}/package.json`,
    JSON.stringify({
      exports: { './apis/search/client': './src/api/search-client.ts' },
      modernjs: {
        apiRuntime: 'effect',
        appId: PARTY_DEPLOYMENT_ID,
        ontosModule: { manifest: './vertical.manifest.ts', moduleId: 'party.registry' },
      },
      name: ownerPackage,
    }),
  );
  yield* write(
    root,
    headersFile,
    "import { Schema } from 'effect'; export const SearchInvocationHeadersSchema = Schema.Struct({ authorization: Schema.String });",
  );
  for (const [name, type] of [
    ['parties', 'Parties'],
    ['counterparties', 'Counterparties'],
  ] as const) {
    yield* write(
      root,
      `${PARTY_VERTICAL_PATH}/shared/${name}-search.ts`,
      `import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
export type ${type}ProviderRequest = string;
export const ${type}SearchApi = HttpApi.make('${type}SearchApi').add(HttpApiGroup.make('${name}Search').add(HttpApiEndpoint.post('execute', '/search')));`,
    );
  }
  yield* write(
    root,
    clientFile,
    `import { Context, Effect, Layer, Schema } from 'effect';
import { HttpClient } from 'effect/http';
${nativeImport}
import { CounterpartiesSearchApi } from '../../shared/counterparties-search.ts';
import { PartiesSearchApi } from '../../shared/parties-search.ts';
import { SearchInvocationHeadersSchema } from '../../shared/apis/search-headers.ts';
export const SearchInvocationAuthoritySchema = Schema.toType(SearchInvocationHeadersSchema);
type SearchInvocationAuthority = typeof SearchInvocationAuthoritySchema.Type;
const validateAuthority = Schema.decodeUnknownEffect(SearchInvocationAuthoritySchema, { onExcessProperty: 'error' });
const makeSearchClient = Effect.gen(function* makeSearchClient() {
  const nativeClient = yield* HttpClient.HttpClient;
  const httpClient = nativeClient.pipe(HttpClient.withScope);
  const parties = yield* HttpApiClient.makeWith(PartiesSearchApi, { httpClient });
  const counterparties = yield* HttpApiClient.makeWith(CounterpartiesSearchApi, { httpClient });
  return {
    counterparties: (request, authority: SearchInvocationAuthority) => validateAuthority(authority).pipe(
      Effect.flatMap((headers) => counterparties.counterpartiesSearch.execute({ ...request, headers }))),
    parties: (request: { readonly payload: PartiesProviderRequest; }, authority: SearchInvocationAuthority) => validateAuthority(authority).pipe(
      Effect.flatMap((headers) => ${invocation})),
  };
});
export class PartyRegistrySearchClient extends Context.Service<PartyRegistrySearchClient, Effect.Success<typeof makeSearchClient>>()('@app/party-registry/api/search-client/PartyRegistrySearchClient') {}
export const PartyRegistrySearchClientLive = Layer.effect(PartyRegistrySearchClient, makeSearchClient);`,
  );
  yield* write(root, SHELL_TSCONFIG_PATH, JSON.stringify({ references: [{ path: '../../verticals/party-registry' }] }));
  const rootSource = yield* Effect.promise(() => readFile(path.join(root, consumer), 'utf-8'));
  yield* write(
    root,
    consumer,
    `${rootSource}\nimport { PartyRegistrySearchClient, PartyRegistrySearchClientLive } from '${publicClient}';\n`,
  );
  return root;
});

it('keeps the Party Registry root API on the MicroVertical baseline', () => {
  const require = createRequire(import.meta.url);
  const baselinePackageDirectory = path.dirname(require.resolve('@modern-js/bff-effect/package.json'));
  expect(
    microVerticalApiBaselineViolation(PARTY_DEPLOYMENT_ID, path.join(workspace, PARTY_VERTICAL_PATH, 'shared/api.ts'), {
      additionalPaths: {},
      apiPrefix: '/party-registry-api',
      baselinePackage: '@modern-js/bff-effect/microvertical-api',
      baselinePackageDirectory,
      basePath: '/party-registry-api/party-registry',
      effectClientPackage: '@modern-js/bff-effect/effect-client',
      ownerId: PARTY_DEPLOYMENT_ID,
      readinessPath: '/party-registry-api/party-registry/readiness',
    }),
  ).toBeUndefined();
});

const sourceCases = [
  {
    name: 'spoofed native constructor',
    rewrite: (source: string) => source.replace(nativeImport, "import { HttpApiClient } from './fake-client.ts';"),
  },
  {
    name: 'private owner dependency',
    rewrite: (source: string) =>
      source.replace('../../shared/apis/search-headers.ts', '../handlers/private-search-headers.ts'),
  },
  {
    name: 'non-owner API',
    rewrite: (source: string) =>
      source.replace('../../shared/parties-search.ts', '../../../inventory-stock/shared/parties-search.ts'),
  },
  {
    name: 'raw Fetch bypass',
    rewrite: (source: string) => source.replace(invocation, "globalThis.fetch('/private-owner-data')"),
  },
  { name: 'raw generated client escape', rewrite: (source: string) => source.replace(invocation, 'parties') },
  {
    name: 'extra private function export',
    rewrite: (source: string) => `${source}\nexport const privateOwnerCallable = () => globalThis;\n`,
  },
  { name: 'raw API export', rewrite: (source: string) => `${source}\nexport { PartiesSearchApi };\n` },
  {
    name: 'namespace mutation',
    rewrite: (source: string) => `${source}\nObject.assign(HttpApiClient, { makeWith: () => globalThis });\n`,
  },
  {
    name: 'shadowed generated client',
    rewrite: (source: string) =>
      source
        .replace(
          'request: { readonly payload: PartiesProviderRequest;',
          'parties: { readonly payload: PartiesProviderRequest;',
        )
        .replace(invocation, 'parties.partiesSearch.execute({ ...parties, headers })'),
  },
];

for (const { name, rewrite } of sourceCases) {
  it.live(`rejects native client publication with ${name}`, () =>
    Effect.gen(function* rejectNativePublicationEscape() {
      const root = yield* makeNativeClientFixture;
      const original = yield* Effect.promise(() => readFile(path.join(root, clientFile), 'utf-8'));
      const rewritten = rewrite(original);
      expect(rewritten, name).not.toBe(original);
      yield* write(root, clientFile, rewritten);
      yield* write(
        root,
        `${PARTY_VERTICAL_PATH}/src/api/fake-client.ts`,
        'export const HttpApiClient = { makeWith: () => globalThis };',
      );
      yield* write(
        root,
        `${PARTY_VERTICAL_PATH}/src/handlers/private-search-headers.ts`,
        yield* Effect.promise(() => readFile(path.join(root, headersFile), 'utf-8')),
      );
      yield* write(
        root,
        'verticals/inventory-stock/shared/parties-search.ts',
        yield* Effect.promise(() =>
          readFile(path.join(root, `${PARTY_VERTICAL_PATH}/shared/parties-search.ts`), 'utf-8'),
        ),
      );
      const checked = yield* checkModuleEntrypointBoundaries(root).pipe(Effect.exit);
      expect(Exit.isFailure(checked), name).toBe(true);
      if (Exit.isFailure(checked)) {
        expect(Cause.pretty(checked.cause)).toContain(consumer);
      }
    }),
  );
}

it.live('an exported native client still requires the consumer workspace dependency and project reference', () =>
  Effect.gen(function* nativePublicationOwnershipMetadata() {
    const root = yield* makeNativeClientFixture;
    yield* checkModuleEntrypointBoundaries(root);
    yield* write(root, SHELL_TSCONFIG_PATH, JSON.stringify({ references: [] }));
    const missingReference = yield* checkModuleEntrypointBoundaries(root).pipe(Effect.exit);
    expect(Exit.isFailure(missingReference)).toBe(true);
    yield* write(
      root,
      SHELL_TSCONFIG_PATH,
      JSON.stringify({ references: [{ path: '../../verticals/party-registry' }] }),
    );
    yield* write(root, SHELL_PACKAGE_JSON_PATH, JSON.stringify({ dependencies: {}, name: '@app/shell-super-app' }));
    const missingDependency = yield* checkModuleEntrypointBoundaries(root).pipe(Effect.exit);
    expect(Exit.isFailure(missingDependency)).toBe(true);
  }),
);

it.live(
  'strict success metadata recognizes only the exact native group annotation and preserves legacy header authority',
  () =>
    Effect.gen(function* strictNativeEndpointMetadata() {
      const contract = yield* Effect.promise(() =>
        readFile(path.join(workspace, `${PARTY_VERTICAL_PATH}/shared/apis/parties-search.ts`), 'utf-8'),
      );
      expect(acceptsPartySearchContract(contract)).toBe(true);
      for (const invalid of [
        contract.replace('HttpApi.SuccessParseOptions', 'HttpApi.HeadersParseOptions'),
        contract.replace(strictSuccessOption, "onExcessProperty: 'ignore'"),
        contract.replace(strictSuccessOption, `...untrusted, ${strictSuccessOption}`),
        contract.replace(strictSuccessOption, 'onExcessProperty: configured'),
        contract.replace("from 'effect/http-api'", "from './fake-api.ts'"),
        contract.replace(`{ ${strictSuccessOption} }`, `{ ${strictSuccessOption}, extra: true }`),
      ]) {
        expect(invalid).not.toBe(contract);
        expect(acceptsPartySearchContract(invalid)).toBe(false);
      }
      const legacy = yield* Effect.promise(() =>
        readFile(path.join(workspace, `${PARTY_VERTICAL_PATH}/src/api/parties-search-client.ts`), 'utf-8'),
      );
      const expectation = {
        authorizedOperation: 'loadPartiesClientWithAuthorization',
        defaultApiPrefix: '/party-registry-api',
        endpointGroup: 'partiesSearch',
        generatedHeader: '// @generated by OntOS Codesmith Governed Contribution v1\n',
        invocationKind: 'provider',
        ownerApiValue: 'PartiesSearchApi',
        ownerContractImport: '../../shared/apis/parties-search.ts',
        publicOperation: 'loadPartiesClient',
      };
      expect(hasGeneratedGovernedClientContract(legacy, { ...expectation, invocationKind: 'provider' })).toBe(true);
      for (const headers of ["{ authorization: 'injected' }", '{ ...untrusted }']) {
        const invalid = legacy.replace('headers: {}', `headers: ${headers}`);
        expect(invalid).not.toBe(legacy);
        expect(hasGeneratedGovernedClientContract(invalid, { ...expectation, invocationKind: 'provider' })).toBe(false);
      }
    }),
);
