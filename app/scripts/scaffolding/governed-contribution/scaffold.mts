import { Array as EffectArray, Effect, FileSystem, Option, Result, Schema } from 'effect';
import { SyntaxKind } from 'tsrs/ast';
import { nativeHttpApiTopology } from '../../native-http-api-topology.mts';
import {
  GOVERNED_HTTP_API_ADDITION_SLOT_END,
  GOVERNED_HTTP_API_ADDITION_SLOT_START,
  GOVERNED_HTTP_API_IMPORT_SLOT_END,
  GOVERNED_HTTP_API_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_IMPORT_SLOT_END,
  GOVERNED_HTTP_HANDLER_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
  MODULE_MANIFEST_API_SLOT_END,
  MODULE_MANIFEST_API_SLOT_START,
  MODULE_MANIFEST_OPERATION_SLOT_START,
  MODULE_MANIFEST_OPERATION_SLOT_END,
  MODULE_MANIFEST_COMPONENT_SLOT_END,
  MODULE_MANIFEST_COMPONENT_SLOT_START,
  MODULE_MANIFEST_IMPORT_SLOT_END,
  MODULE_MANIFEST_IMPORT_SLOT_START,
  MODULE_MANIFEST_REPORT_SLOT_END,
  MODULE_MANIFEST_REPORT_SLOT_START,
  MODULE_MANIFEST_SEARCH_SLOT_END,
  MODULE_MANIFEST_SEARCH_SLOT_START,
  MODULE_MANIFEST_SHELL_COMPONENT_SLOT_END,
  MODULE_MANIFEST_SHELL_COMPONENT_SLOT_START,
  MODULE_MANIFEST_SHELL_REPORT_SLOT_END,
  MODULE_MANIFEST_SHELL_REPORT_SLOT_START,
  MODULE_MANIFEST_SHELL_SEARCH_SLOT_END,
  MODULE_MANIFEST_SHELL_SEARCH_SLOT_START,
  MODULE_REGISTRATION_API_SLOT_END,
  MODULE_REGISTRATION_API_SLOT_START,
  MODULE_REGISTRATION_IMPORT_SLOT_START,
  MODULE_REGISTRATION_IMPORT_SLOT_END,
  MODULE_REGISTRATION_READ_SLOT_START,
  MODULE_REGISTRATION_READ_SLOT_END,
  MODULE_REGISTRATION_WORKER_SLOT_START,
  MODULE_REGISTRATION_COMPONENT_SLOT_END,
  MODULE_REGISTRATION_COMPONENT_SLOT_START,
  MODULE_REGISTRATION_REPORT_SLOT_END,
  MODULE_REGISTRATION_REPORT_SLOT_START,
  MODULE_REGISTRATION_SEARCH_SLOT_END,
  MODULE_REGISTRATION_SEARCH_SLOT_START,
  createOrAcceptGeneratedMutationEffect,
  createMutationEffect,
  DEFAULT_ACCESS_RISK,
  asJsonObject,
  discoverOntosModuleEffect,
  ensureUniqueMutationPaths,
  generatedSlotContainsExactEntry,
  insertSortedSlot,
  insertModuleFederationExposure,
  isModuleManifestImport,
  isModuleRegistrationImport,
  maskNonCode,
  raiseScaffoldFailure,
  readGeneratedSlotEntries,
  renderAccessDeclaration,
  renderAccessTarget,
  renderReadAuthorizationLiteral,
  requireCanonicalSlug,
  SCAFFOLD_RECORD_KEY_FIELD,
  replaceGeneratedSlotEntry,
  resolveContainedPath,
  scaffoldFailure,
  stabilizeGovernedHttpApiAdditionSlot,
  toCamelCase,
  toPascalCase,
  toReadAccessDeclarationKey,
  toTitle,
  tryScaffold,
  updateMutation,
  withExactDependencies,
} from '../shared.mts';
import { renderLegacyReadPermissionResolver, renderLegacyReadPermissionTarget } from '../read-permission-compat.mts';
import {
  governedApiBinding,
  governedRedemptionRuntimeTarget,
  hasValidGovernedHttpCompositionRoot,
} from '../../generated-governed-http-boundary.mts';
import { OWNER_APPROVAL_AUTHENTICATION_SUPPORT_IMPORT } from '../microvertical-action-boundary/owner-approval-publication.mts';
import { planActionBoundaryScaffold, renderActionGatewayClient } from '../microvertical-action-boundary/scaffold.mts';
import {
  MODULE_API_CLIENT_POLICY_MARKER,
  ModuleApiClientPolicyJson,
  hasGeneratedOperationGatewayContract,
  hasGeneratedGovernedClientContract,
  readModuleApiClientPolicy,
  hasGeneratedModuleApiContract,
  hasNamedImportBinding,
  hasGeneratedProviderApiContract,
  hasGeneratedOperationPrincipalContract,
  hasUniqueExactNamedImport,
  tokenizeGovernedClient,
} from '../../generated-module-api-boundary.mts';
import type { ModuleApiClientPolicy } from '../../generated-module-api-boundary.mts';
import type {
  GovernedContributionScaffoldConfig,
  Mutation,
  OntosVerticalMetadata,
  ScaffoldFailure,
} from '../shared.mts';

const MODULE_API_KIND = 'module-api';
const PUBLIC_COMPONENT_KIND = 'public-component';
const REPORT_KIND = 'report';
const SEARCH_PROVIDER_KIND = 'search-provider';
const WORKSPACE_DEPENDENCY = 'workspace:*';

interface GovernedContributionInput extends GovernedContributionScaffoldConfig {
  readonly clientPolicy?: ModuleApiClientPolicy;
}
const ContractOwnerAppIdSchema = Schema.String.pipe(Schema.brand('ContractOwnerAppId'));
const ContractOwnerModuleIdSchema = Schema.String.pipe(Schema.brand('ContractOwnerModuleId'));

const PublicContractPackageSchema = Schema.Struct({
  dependencies: Schema.Record(Schema.String, Schema.String),
  exports: Schema.Record(Schema.String, Schema.String),
  name: Schema.String,
  ontosContractOwner: Schema.Struct({
    appId: ContractOwnerAppIdSchema,
    moduleApis: Schema.Array(Schema.String),
    moduleId: ContractOwnerModuleIdSchema,
    packageName: Schema.String,
  }),
});

export interface PublicContractPackage {
  readonly clientPath: string;
  readonly clientSpecifier: string;
  readonly contractPath: string;
  readonly contractSpecifier: string;
  /** The generated contract exports a Core SDK operation reference, so the package must depend on Core. */
  readonly dependsOnCoreRuntime: boolean;
  readonly directory: string;
  readonly packageName: string;
}

type PublicContractPackageManifest = typeof PublicContractPackageSchema.Type;

const GovernedContributionKindSchema = Schema.Literals([
  MODULE_API_KIND,
  PUBLIC_COMPONENT_KIND,
  REPORT_KIND,
  SEARCH_PROVIDER_KIND,
]);
export type GovernedContributionKind = typeof GovernedContributionKindSchema.Type;

const ProviderContributionKindSchema = Schema.Literals([REPORT_KIND, SEARCH_PROVIDER_KIND]);
type ProviderContributionKind = typeof ProviderContributionKindSchema.Type;
const isProviderContribution = Schema.is(ProviderContributionKindSchema);

type GovernedToken = ReturnType<typeof tokenizeGovernedClient>[number];

const propertyValueKind = (tokens: readonly GovernedToken[], property: string): SyntaxKind | undefined => {
  const [key, colon, value] = tokens;
  return key?.kind === SyntaxKind.Identifier && key.value === property && colon?.kind === SyntaxKind.ColonToken
    ? value?.kind
    : undefined;
};

const directPropertyIndexes = (
  tokens: readonly GovernedToken[],
  property: string,
  kind: SyntaxKind,
): readonly number[] => {
  const indexes: number[] = [];
  let braceDepth = 0;
  for (const [index, token] of tokens.slice(0, -2).entries()) {
    if (braceDepth === 1 && propertyValueKind(tokens.slice(index, index + 3), property) === kind) {
      indexes.push(index);
    }
    if (token.kind === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
    } else if (token.kind === SyntaxKind.CloseBraceToken) {
      braceDepth -= 1;
    }
  }
  return indexes;
};

const directTokenStringProperty = (tokens: readonly GovernedToken[], property: string): string | undefined => {
  const indexes = directPropertyIndexes(tokens, property, SyntaxKind.StringLiteral);
  const [index] = indexes;
  return indexes.length === 1 && index !== undefined ? tokens[index + 2]?.value : undefined;
};

const identityTokenKinds = new Set([SyntaxKind.Identifier, SyntaxKind.StringLiteral]);

const governedPrincipalImport =
  "import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';";
const governedRedemptionImport =
  "import { GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';";
const normalizeSupportImport = (candidate: string): string =>
  candidate
    .replaceAll(/\s+/gu, ' ')
    .replace(/,\s*\}/u, ' }')
    .replace(
      /\{ (?<bindings>[^}]+) \}/u,
      (_clause, bindings: string) =>
        `{ ${bindings
          .split(',')
          .map((binding) => binding.trim())
          .toSorted()
          .join(', ')} }`,
    );
const governedRedemptionDatabaseImport =
  "import { GatewayAssertionRedemptionDatabaseLive, GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive, gatewayAssertionRedemptionPgClient } from './auth/gateway-assertion-redemption.ts';";
// Demo owners whose redemption database layer is built by their own runtime import it without the pool client.
const governedRedemptionDatabaseLayerImport =
  "import { GatewayAssertionRedemptionDatabaseLive, GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive } from './auth/gateway-assertion-redemption.ts';";
// Demo-only exception 1 (owner-action approvals): an owner that publishes the approval API keeps main's principal
// verifier import and adds only the approval authenticator binding to it. It stands in for the principal import.
const ownerApprovalPrincipalImport = OWNER_APPROVAL_AUTHENTICATION_SUPPORT_IMPORT;
const isGovernedPrincipalImport = (entry: string) =>
  entry === governedPrincipalImport || entry === ownerApprovalPrincipalImport;
const supportedGovernedImports = new Set([
  governedPrincipalImport,
  ownerApprovalPrincipalImport,
  governedRedemptionImport,
  governedRedemptionDatabaseImport,
  governedRedemptionDatabaseLayerImport,
]);

const compositionIdentity = (source: string): string | undefined => {
  for (const pattern of [
    /^import \{ (?<value>[^}]+) \}/u,
    /^\.addHttpApi\((?<value>[^)]+)\)/u,
    /^(?<value>[A-Za-z][A-Za-z0-9]*ReadApiLive)\.pipe\(/u,
  ]) {
    const value = pattern.exec(source)?.groups?.['value'];
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
};

const slotEntryIdentity = (source: string): string | undefined => {
  const composed = compositionIdentity(source);
  if (composed !== undefined) {
    return composed;
  }
  const tokens = tokenizeGovernedClient(source);
  const [registrationProperty, registrationColon] = tokens;
  if (
    tokens.length === 2 &&
    registrationProperty?.kind === SyntaxKind.Identifier &&
    registrationColon?.kind === SyntaxKind.CommaToken
  ) {
    return `read:${registrationProperty.value}`;
  }
  const operationApiKey = directTokenStringProperty(tokens, 'apiKey');
  const operationKey = directTokenStringProperty(tokens, 'operationKey');
  if (operationApiKey !== undefined && operationKey !== undefined) {
    return `operation:${operationApiKey}:${operationKey}`;
  }
  if (
    registrationColon?.kind === SyntaxKind.ColonToken &&
    registrationProperty !== undefined &&
    identityTokenKinds.has(registrationProperty.kind)
  ) {
    return registrationProperty.value;
  }
  for (const property of ['contributionKey', 'key']) {
    const identity = directTokenStringProperty(tokens, property);
    if (identity !== undefined) {
      return identity;
    }
  }
  return undefined;
};

const insertSortedSlotIdempotently = (
  content: string,
  start: string,
  end: string,
  entry: string,
  validateEntry: (candidate: string) => boolean,
): string => {
  const entries = readGeneratedSlotEntries(content, start, end);
  if (entries.some((candidate) => !validateEntry(candidate))) {
    return raiseScaffoldFailure(`generated owner slot contains unsupported developer content: ${start}`);
  }
  if (generatedSlotContainsExactEntry(content, start, end, entry)) {
    return content;
  }
  const expectedIdentity = slotEntryIdentity(entry);
  if (
    expectedIdentity !== undefined &&
    entries.some((candidate) => slotEntryIdentity(candidate) === expectedIdentity)
  ) {
    return raiseScaffoldFailure(`generated owner slot contains drift for ${expectedIdentity}`);
  }
  return insertSortedSlot(content, start, end, [entry], validateEntry);
};

const isGovernedHttpHandlerLayerSlotEntry = (candidate: string): boolean => {
  const isRead =
    /^[A-Za-z][A-Za-z0-9]*ReadApiLive\.pipe\(/u.test(candidate) &&
    candidate.includes('GovernedReadLayer.provide(governedReadRuntimeLive)');
  const isAction =
    /^[A-Za-z][A-Za-z0-9]*ActionApiLive\.pipe\(/u.test(candidate) &&
    candidate.includes('GovernedReadLayer.provide(governedActionRuntimeLive)');
  return (isRead || isAction) && candidate.endsWith('),');
};

const generatedHeader = (kind: GovernedContributionKind) =>
  isProviderContribution(kind)
    ? `// @generated by OntOS Codesmith Governed Contribution v1\n// @ontos-contribution-kind ${kind}`
    : `// @generated by OntOS Codesmith ${kind} v1`;

/** How each owner file names a module read's contract and client: in the owner, or in the one package publishing it. */
interface ModuleApiContractImports {
  readonly manifest: string;
  readonly read: string;
  readonly registration: string;
  readonly server: string;
  readonly sharedApi: string;
}

const moduleApiContractImports = (
  name: string,
  publicContractPackage: PublicContractPackage | undefined,
): ModuleApiContractImports =>
  publicContractPackage === undefined
    ? {
        manifest: `./shared/apis/${name}.ts`,
        read: `../../shared/apis/${name}.ts`,
        registration: `./src/api/${name}-client.ts`,
        server: `../shared/apis/${name}.ts`,
        sharedApi: `./apis/${name}.ts`,
      }
    : {
        manifest: publicContractPackage.contractSpecifier,
        read: publicContractPackage.contractSpecifier,
        registration: publicContractPackage.clientSpecifier,
        server: publicContractPackage.contractSpecifier,
        sharedApi: publicContractPackage.contractSpecifier,
      };

const manifestImportIdentity = (
  kind: GovernedContributionKind,
  name: string,
  publicContractPackage: PublicContractPackage | undefined,
) => ({
  binding: `${toPascalCase(name)}${kind === PUBLIC_COMPONENT_KIND ? '' : 'Api'}`,
  specifier:
    kind === PUBLIC_COMPONENT_KIND
      ? `./src/components/${name}.tsx`
      : moduleApiContractImports(name, publicContractPackage).manifest,
});

const manifestImport = (
  kind: GovernedContributionKind,
  name: string,
  publicContractPackage: PublicContractPackage | undefined,
): string | undefined => {
  if (kind !== PUBLIC_COMPONENT_KIND && kind !== MODULE_API_KIND) {
    return undefined;
  }
  const { binding, specifier } = manifestImportIdentity(kind, name, publicContractPackage);
  return `import { ${binding} } from '${specifier}';`;
};

const renderPublicComponent = (name: string): string => {
  const value = toPascalCase(name);
  return `${generatedHeader(PUBLIC_COMPONENT_KIND)}
export const ${value} = () => null;
`;
};

const claimsPublicContractModuleApi = (
  manifest: PublicContractPackageManifest,
  vertical: OntosVerticalMetadata,
  name: string,
): boolean => {
  const owner = manifest.ontosContractOwner;
  return (
    owner.appId === vertical.appId &&
    owner.moduleId === vertical.moduleId &&
    owner.packageName === vertical.packageName &&
    owner.moduleApis.includes(name)
  );
};

const hasGeneratedPublicContractPackageContract = (manifest: PublicContractPackageManifest, name: string): boolean =>
  manifest.exports[`./${name}`] === `./src/apis/${name}.ts` &&
  manifest.exports[`./${name}/client`] === `./src/api/${name}-client.ts` &&
  manifest.dependencies['@app/shared-contracts'] === WORKSPACE_DEPENDENCY &&
  manifest.dependencies['effect'] !== undefined;

export const discoverPublicContractPackage = Effect.fn('GovernedContributionScaffold.discoverPublicContractPackage')(
  function* discoverPublicContractPackage(workspaceRoot: string, vertical: OntosVerticalMetadata, name: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const packagesDirectory = yield* tryScaffold('failed to resolve package root', () =>
      resolveContainedPath(workspaceRoot, 'packages'),
    );
    const entries = (yield* fileSystem.exists(packagesDirectory))
      ? yield* fileSystem
          .readDirectory(packagesDirectory)
          .pipe(Effect.mapError((cause) => scaffoldFailure('failed to inspect public contract packages', cause)))
      : [];
    const matches: PublicContractPackage[] = [];
    // oxlint-disable-next-line sonarjs/too-many-break-or-continue-in-loop -- Discovery intentionally skips missing manifests and packages that do not claim this contract before validating matching candidates.
    for (const entry of entries.toSorted()) {
      const packagePath = yield* tryScaffold('failed to resolve public contract package path', () =>
        resolveContainedPath(packagesDirectory, entry, 'package.json'),
      );
      if (!(yield* fileSystem.exists(packagePath))) {
        continue;
      }
      const source = yield* fileSystem
        .readFileString(packagePath)
        .pipe(
          Effect.mapError((cause) => scaffoldFailure(`failed to read public contract package ${packagePath}`, cause)),
        );
      const manifest = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(PublicContractPackageSchema))(source),
      );
      if (manifest === undefined || !claimsPublicContractModuleApi(manifest, vertical, name)) {
        continue;
      }
      if (!hasGeneratedPublicContractPackageContract(manifest, name)) {
        return yield* scaffoldFailure(
          `public contract package ${manifest.name} has invalid generated exports or dependencies for ${name}`,
        );
      }
      const directory = yield* tryScaffold('failed to resolve public contract package directory', () =>
        resolveContainedPath(packagesDirectory, entry),
      );
      matches.push({
        clientPath: yield* tryScaffold('failed to resolve public contract client path', () =>
          resolveContainedPath(directory, 'src', 'api', `${name}-client.ts`),
        ),
        clientSpecifier: `${manifest.name}/${name}/client`,
        contractPath: yield* tryScaffold('failed to resolve public contract path', () =>
          resolveContainedPath(directory, 'src', 'apis', `${name}.ts`),
        ),
        contractSpecifier: `${manifest.name}/${name}`,
        dependsOnCoreRuntime: manifest.dependencies['@app/core-runtime'] === WORKSPACE_DEPENDENCY,
        directory,
        packageName: manifest.name,
      });
    }
    if (matches.length > 1) {
      return yield* scaffoldFailure(`multiple public contract packages claim ${vertical.moduleId}.api.${name}`);
    }
    return matches[0];
  },
);

const apiRequestSchema = (config: ReadAuthorizationConfig): string =>
  (config.accessSelectors ?? []).length === 0
    ? 'Schema.Struct({})'
    : `Schema.Struct({\n  ${SCAFFOLD_RECORD_KEY_FIELD}: Schema.String.check(Schema.isUUID())\n})`;

const renderApiContract = (
  vertical: OntosVerticalMetadata,
  name: string,
  config: ReadAuthorizationConfig,
  policyMarker: string,
): string => {
  const type = toPascalCase(name);
  const value = `${toPascalCase(name)}Api`;
  return `${generatedHeader(MODULE_API_KIND)}${policyMarker}
import { moduleOperation } from '@app/core-runtime/sdk';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

export const ${type}RequestSchema = ${apiRequestSchema(config)};
export type ${type}Request = typeof ${type}RequestSchema.Type;
export const ${type}ResponseSchema = Schema.Struct({ ok: Schema.Literal(true) });

/** The typed operation reference a consumer passes to the Core SDK's \`call\`. */
export const ${toCamelCase(name)}Operation = moduleOperation({
  kind: 'read',
  path: '/reads/${name}',
  provider: { entrypointKey: '${vertical.moduleId}.api.${name}', moduleId: '${vertical.moduleId}', schemaVersion: '1' },
  request: ${type}RequestSchema,
  response: ${type}ResponseSchema,
});

export const ${type}AuthenticationProblemSchema = makeProblemDetailsSchema(
  '${type}AuthenticationProblem',
  401,
);
export const ${type}InvalidProblemSchema = makeProblemDetailsSchema('${type}InvalidProblem', 400);
export const ${type}UnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  '${type}UnavailableProblem',
  503,
);
export const ${type}ForbiddenProblemSchema = makeProblemDetailsSchema('${type}ForbiddenProblem', 403);
export const ${type}NotFoundProblemSchema = makeProblemDetailsSchema('${type}NotFoundProblem', 404);
export const ${type}PolicyProblemSchema = makeProblemDetailsSchema('${type}PolicyProblem', 422);
export const ${type}PolicyConflictProblemSchema = makeProblemDetailsSchema(
  '${type}PolicyConflictProblem',
  409,
);
export const ${type}InternalProblemSchema = makeProblemDetailsSchema('${type}InternalProblem', 500);

export const ${value} = HttpApi.make('${value}').add(
  HttpApiGroup.make('${toCamelCase(name)}').add(
    HttpApiEndpoint.post('execute', '/reads/${name}', {
      error: [
        ${type}InvalidProblemSchema,
        ${type}AuthenticationProblemSchema,
        ${type}ForbiddenProblemSchema,
        ${type}NotFoundProblemSchema,
        ${type}PolicyConflictProblemSchema,
        ${type}PolicyProblemSchema,
        ${type}UnavailableProblemSchema,
        ${type}InternalProblemSchema,
      ],
      payload: ${type}RequestSchema,
      success: ${type}ResponseSchema,
    }),
  ),
);
`;
};

type ReadAuthorizationConfig = Pick<
  GovernedContributionScaffoldConfig,
  'accessRisk' | 'accessSelectors' | 'authorization'
>;

const renderReadAuthorization = (config: ReadAuthorizationConfig): string =>
  renderReadAuthorizationLiteral(config.authorization);

/** Only a protected read carries a declaration; the two unprotected kinds must not (O62). */
const renderReadAccessDeclaration = (
  config: ReadAuthorizationConfig,
  moduleId: string,
  slug: string,
  verb: string,
): string => {
  if (config.authorization !== 'protected') {
    return '';
  }
  const selectors = config.accessSelectors ?? [];
  const declaration = renderAccessDeclaration(
    {
      group: slug,
      key: toReadAccessDeclarationKey(moduleId, slug, verb),
      kind: 'read',
      level: 'basic',
      modes: ['run'],
      risk: config.accessRisk ?? DEFAULT_ACCESS_RISK,
      selectors,
    },
    '    ',
  );
  return selectors.length === 0 ? declaration : `${declaration}${renderAccessTarget(moduleId, '    ')}\n`;
};

/** The Shell contribution of a protected read repeats that read's declaration on one manifest line (O62). */
const renderContributionAccessDeclaration = (
  config: ReadAuthorizationConfig,
  moduleId: string,
  slug: string,
  verb: string,
): string => {
  if (config.authorization !== 'protected') {
    return '';
  }
  const selectors = (config.accessSelectors ?? []).map((selector) => `'${selector}'`).join(', ');
  return `accessDeclaration: { key: '${toReadAccessDeclarationKey(moduleId, slug, verb)}', kind: 'read', modes: ['run'], placement: { group: '${slug}', level: 'basic' }, risk: '${config.accessRisk ?? DEFAULT_ACCESS_RISK}', selectors: [${selectors}] }, `;
};

const renderModuleApiRead = (
  vertical: OntosVerticalMetadata,
  name: string,
  config: ReadAuthorizationConfig,
  contractImport: string,
): string => {
  const type = toPascalCase(name);
  return `${generatedHeader(MODULE_API_KIND)}
import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect } from 'effect';
import { ${type}RequestSchema, ${type}ResponseSchema } from '${contractImport}';

const ${toCamelCase(name)}Entrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: ${renderReadAuthorization(config)},
  entrypointKey: '${vertical.moduleId}.api.${name}',
  moduleKey: '${vertical.moduleId}',
  role: 'api',
});

export const ${toCamelCase(name)}Read = defineRead(
  {
${renderReadAccessDeclaration(config, vertical.moduleId, name, 'read')}    accessKind: 'detail',
    entrypoint: ${toCamelCase(name)}Entrypoint,
    evidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: '${vertical.moduleId}.api.${name}.evidence.v1',
    },
    inputSchema: ${type}RequestSchema,
    legalEntityScope: 'required',
    owningModuleKey: '${vertical.moduleId}',
${renderLegacyReadPermissionTarget(config.authorization)}    policies: [],
    readKey: '${vertical.moduleId}.api.${name}',
    resultSchema: ${type}ResponseSchema,
    schemaVersion: '1',
  },
  () => Effect.succeed({ evidence: { resultCount: 1 }, result: { ok: true as const } }),
  () => Effect.succeed({})${renderLegacyReadPermissionResolver(config.authorization, vertical.moduleId)}
);
`;
};

const renderGovernedClientConstruction = (
  vertical: Pick<OntosVerticalMetadata, 'appId'>,
  apiValue: string,
  clientName: string,
  optionsType: string,
  requestCache?: 'no-store',
): string => `const ${clientName} = (
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: ${optionsType},
) =>
  makeGovernedEffectBffClient(
    {
      api: ${apiValue},
      credential,
      defaultApiPrefix: '/${vertical.appId}-api',
      requestCorrelation,
    },
    ${requestCache === undefined ? 'options' : `{ ...options, requestCache: '${requestCache}' }`},
  );`;

interface ModuleApiClientRenderOptions extends ModuleApiClientPolicy {
  readonly contractImport?: string;
}

/** The request a generated client sends when its contract declares no header codec. */
const PAYLOAD_ONLY_REQUEST = '{ payload }';

export const renderApiClient = (
  vertical: Pick<OntosVerticalMetadata, 'appId'>,
  name: string,
  {
    authorizationCredential = 'string',
    contractImport = `../../shared/apis/${name}.ts`,
    requestCache,
  }: ModuleApiClientRenderOptions = {},
  requestEnvelope = PAYLOAD_ONLY_REQUEST,
): string => {
  const acceptsRedacted = authorizationCredential === 'redacted';
  const type = toPascalCase(name);
  const value = `${toPascalCase(name)}Api`;
  const clientName = `${toCamelCase(name)}Client`;
  const optionsType = `${type}ClientOptions`;
  const authorizedInvocationType = `${type}AuthorizedInvocation`;
  const operationInvocationType = `${type}OperationInvocation`;
  return `${generatedHeader(MODULE_API_KIND)}
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';
import { ${value} } from '${contractImport}';
import type { ${type}Request } from '${contractImport}';
import { operationGateway } from './action-gateway.ts';

export interface ${optionsType} {
  readonly baseUrl?: string | URL;
  readonly compositionRevision?: string;
}

type ${authorizedInvocationType} = readonly [
  credential: ${acceptsRedacted ? 'Redacted.Redacted' : 'string'},
  requestCorrelation: string,
  options?: ${optionsType},
];

type ${operationInvocationType} = readonly [
  requestCorrelation: string,
  options?: ${optionsType},
];

${renderGovernedClientConstruction(vertical, value, clientName, optionsType, requestCache)}

export const execute${type}WithAuthorization = (
  payload: ${type}Request,
  ...[credential, requestCorrelation, options = {}]: ${authorizedInvocationType}
) =>
  ${clientName}(${acceptsRedacted ? 'credential' : 'Redacted.make(credential)'}, requestCorrelation, options).pipe(
    Effect.flatMap((client) =>
      client.${toCamelCase(name)}.execute(${requestEnvelope}),
    ),
  );

export const execute${type} = (
  payload: ${type}Request,
  ...[requestCorrelation, options = {}]: ${operationInvocationType}
) =>
  operationGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
    execute${type}WithAuthorization(payload, ${acceptsRedacted ? 'Redacted.make(credential)' : 'credential'}, requestCorrelation, {
      ...options,
      baseUrl: apiBaseUrl,
      compositionRevision,
    }),
  );
`;
};

const renderProvider = (
  kind: ProviderContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  config: ReadAuthorizationConfig,
): string => {
  const type = toPascalCase(name);
  const role = kind === REPORT_KIND ? REPORT_KIND : 'search';
  const contract = `${name}-${kind === REPORT_KIND ? REPORT_KIND : 'search'}`;
  const inputSchema = `${type}ProviderRequestSchema`;
  const inputType = `${type}ProviderRequest`;
  const resultSchema = `${type}ProviderResponseSchema`;
  const resultType = `${type}ProviderResponse`;
  const emptyResult = kind === REPORT_KIND ? '{ rows: [] }' : '[]';
  const resultCount = kind === REPORT_KIND ? 'result.rows.length' : 'result.length';
  return `${generatedHeader(kind)}
import { Effect } from 'effect';
import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { ${inputSchema}, ${resultSchema} } from '../../shared/apis/${contract}.ts';
import type { ${inputType}, ${resultType} } from '../../shared/apis/${contract}.ts';

const ${toCamelCase(name)}Entrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: ${renderReadAuthorization(config)},
  entrypointKey: '${vertical.moduleId}.${role}.${name}',
  moduleKey: '${vertical.moduleId}',
  role: '${role}',
});

const load${type} = (_input: ${inputType}) =>
  Effect.succeed(${emptyResult} satisfies ${resultType});

export const ${toCamelCase(name)}Read = defineRead(
  {
${renderReadAccessDeclaration(config, vertical.moduleId, name, role)}    accessKind: '${kind === REPORT_KIND ? REPORT_KIND : 'search'}',
    entrypoint: ${toCamelCase(name)}Entrypoint,
    evidencePolicy: {
      captureMode: 'metadata_only',
      policyKey: '${vertical.moduleId}.${role}.${name}.evidence.v1',
    },
    inputSchema: ${inputSchema},
    legalEntityScope: 'required',
    owningModuleKey: '${vertical.moduleId}',
${renderLegacyReadPermissionTarget(config.authorization)}    policies: [],
    readKey: '${vertical.moduleId}.${role}.${name}',
    resultSchema: ${resultSchema},
    schemaVersion: '1',
  },
  (input, context) =>
    context.services.load(input).pipe(
      Effect.map((result) => ({
        evidence: { resultCount: ${resultCount} },
        result,
      })),
    ),
  () => Effect.succeed({ load: load${type} })${renderLegacyReadPermissionResolver(config.authorization, vertical.moduleId, { resultResolverFollows: kind === SEARCH_PROVIDER_KIND })}
${kind === SEARCH_PROVIDER_KIND ? '  (result) => result.map(({ ref }) => ref),\n' : ''});
`;
};

const renderProviderClient = (
  kind: ProviderContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  requestEnvelope = PAYLOAD_ONLY_REQUEST,
): string => {
  const type = toPascalCase(name);
  const apiValue = `${type}${kind === REPORT_KIND ? 'Report' : 'Search'}Api`;
  const group = `${toCamelCase(name)}${kind === REPORT_KIND ? 'Report' : 'Search'}`;
  const clientName = `${toCamelCase(name)}Client`;
  const optionsType = `${type}ClientOptions`;
  const invocationTypePrefix = `${type}${kind === REPORT_KIND ? 'Report' : 'Search'}`;
  return `${generatedHeader(kind)}
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';
import { ${apiValue} } from '../../shared/apis/${name}-${kind === REPORT_KIND ? REPORT_KIND : 'search'}.ts';
import type { ${type}ProviderRequest } from '../../shared/apis/${name}-${kind === REPORT_KIND ? REPORT_KIND : 'search'}.ts';
import { operationGateway } from './action-gateway.ts';

export interface ${optionsType} {
  readonly baseUrl?: string | URL;
  readonly compositionRevision?: string;
}

type ${invocationTypePrefix}AuthorizedInvocation = readonly [
  credential: string,
  requestCorrelation: string,
  options?: ${optionsType},
];

type ${invocationTypePrefix}OperationInvocation = readonly [
  requestCorrelation: string,
  options?: ${optionsType},
];

${renderGovernedClientConstruction(vertical, apiValue, clientName, optionsType)}

export const load${type}ClientWithAuthorization = (
  payload: ${type}ProviderRequest,
  ...[credential, requestCorrelation, options = {}]: ${invocationTypePrefix}AuthorizedInvocation
) =>
  ${clientName}(Redacted.make(credential), requestCorrelation, options).pipe(
    Effect.flatMap((client) => client.${group}.execute(${requestEnvelope})),
  );

export const load${type}Client = (
  payload: ${type}ProviderRequest,
  ...[requestCorrelation, options = {}]: ${invocationTypePrefix}OperationInvocation
) =>
  operationGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
    load${type}ClientWithAuthorization(payload, credential, requestCorrelation, {
      ...options,
      baseUrl: apiBaseUrl,
      compositionRevision,
    }),
  );
`;
};

const renderProviderApiContract = (
  kind: ProviderContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
): string => {
  const type = toPascalCase(name);
  const apiValue = `${type}${kind === REPORT_KIND ? 'Report' : 'Search'}Api`;
  const group = `${toCamelCase(name)}${kind === REPORT_KIND ? 'Report' : 'Search'}`;
  const payloadField = kind === REPORT_KIND ? 'parameters' : 'query';
  const success =
    kind === REPORT_KIND
      ? `Schema.Struct({ rows: Schema.Array(Schema.Record(Schema.String, Schema.String)) })`
      : `Schema.Array(
  Schema.Struct({
    ref: Schema.Struct({ moduleId: Schema.String, resourceId: Schema.String, resourceType: Schema.String }),
    title: Schema.String,
  }),
)`;
  return `${generatedHeader(kind)}
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

export const ${type}ProviderRequestSchema = Schema.Struct({
  ${payloadField}: ${kind === REPORT_KIND ? 'Schema.Record(Schema.String, Schema.String)' : 'Schema.String'},
});
export type ${type}ProviderRequest = typeof ${type}ProviderRequestSchema.Type;

export const ${type}ProviderResponseSchema = ${success};
export type ${type}ProviderResponse = typeof ${type}ProviderResponseSchema.Type;

export const ${type}ProviderUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  '${type}ProviderUnavailableProblem',
  503,
);

export const ${type}ProviderAuthenticationProblemSchema = makeProblemDetailsSchema(
  '${type}ProviderAuthenticationProblem',
  401,
);
export const ${type}ProviderInvalidProblemSchema = makeProblemDetailsSchema('${type}ProviderInvalidProblem', 400);
export const ${type}ProviderForbiddenProblemSchema = makeProblemDetailsSchema(
  '${type}ProviderForbiddenProblem',
  403,
);
export const ${type}ProviderNotFoundProblemSchema = makeProblemDetailsSchema(
  '${type}ProviderNotFoundProblem',
  404,
);
export const ${type}ProviderPolicyProblemSchema = makeProblemDetailsSchema('${type}ProviderPolicyProblem', 422);
export const ${type}ProviderPolicyConflictProblemSchema = makeProblemDetailsSchema(
  '${type}ProviderPolicyConflictProblem',
  409,
);
export const ${type}ProviderInternalProblemSchema = makeProblemDetailsSchema(
  '${type}ProviderInternalProblem',
  500,
);

export const ${apiValue} = HttpApi.make('${apiValue}').add(
  HttpApiGroup.make('${group}').add(
    HttpApiEndpoint.post('execute', '/${vertical.moduleId}/${kind === REPORT_KIND ? 'reports' : 'search'}/${name}', {
      error: [
        ${type}ProviderInvalidProblemSchema,
        ${type}ProviderAuthenticationProblemSchema,
        ${type}ProviderForbiddenProblemSchema,
        ${type}ProviderNotFoundProblemSchema,
        ${type}ProviderPolicyConflictProblemSchema,
        ${type}ProviderPolicyProblemSchema,
        ${type}ProviderUnavailableProblemSchema,
        ${type}ProviderInternalProblemSchema,
      ],
      payload: ${type}ProviderRequestSchema,
      success: ${type}ProviderResponseSchema,
    }),
  ),
);
`;
};

const renderGovernedServer = (
  apiBinding: string,
  kind: Exclude<GovernedContributionKind, typeof PUBLIC_COMPONENT_KIND>,
  name: string,
  moduleApiContractImport: string,
): string => {
  const type = toPascalCase(name);
  const names = {
    [MODULE_API_KIND]: {
      contract: moduleApiContractImport,
      group: toCamelCase(name),
      problemStem: type,
      readImport: `../src/api/${name}.read.ts`,
    },
    [REPORT_KIND]: {
      contract: `../shared/apis/${name}-report.ts`,
      group: `${toCamelCase(name)}Report`,
      problemStem: `${type}Provider`,
      readImport: `../src/reports/${name}.provider.ts`,
    },
    [SEARCH_PROVIDER_KIND]: {
      contract: `../shared/apis/${name}-search.ts`,
      group: `${toCamelCase(name)}Search`,
      problemStem: `${type}Provider`,
      readImport: `../src/search/${name}.provider.ts`,
    },
  };
  const { contract, group, problemStem, readImport } = names[kind];
  const readValue = `${toCamelCase(name)}Read`;
  return `${generatedHeader(kind)}
import {
  makeGovernedReadHttpHandler,
} from '@app/core-runtime/http/governed-read';
import { makeGovernedReadProblems } from '@app/shared-contracts/server/effect-bff-runtime';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { ${apiBinding} } from '../shared/api.ts';
import {
  ${problemStem}AuthenticationProblemSchema,
  ${problemStem}ForbiddenProblemSchema,
  ${problemStem}InternalProblemSchema,
  ${problemStem}InvalidProblemSchema,
  ${problemStem}NotFoundProblemSchema,
  ${problemStem}PolicyConflictProblemSchema,
  ${problemStem}PolicyProblemSchema,
  ${problemStem}UnavailableProblemSchema,
} from '${contract}';
import { ${readValue} } from '${readImport}';
import { authenticateOperationPrincipal } from './auth/action-principal.ts';

const problems = makeGovernedReadProblems({
  authentication: ${problemStem}AuthenticationProblemSchema,
  forbidden: ${problemStem}ForbiddenProblemSchema,
  internal: ${problemStem}InternalProblemSchema,
  invalid: ${problemStem}InvalidProblemSchema,
  notFound: ${problemStem}NotFoundProblemSchema,
  policyConflict: ${problemStem}PolicyConflictProblemSchema,
  policyIneligible: ${problemStem}PolicyProblemSchema,
  unavailable: ${problemStem}UnavailableProblemSchema,
});

export const ${toCamelCase(name)}ReadApiLive = HttpApiBuilder.group(
  ${apiBinding},
  '${group}',
  (handlers) =>
    handlers.handle(
      'execute',
      makeGovernedReadHttpHandler({
        authenticatePrincipal: authenticateOperationPrincipal,
        problems,
        registration: ${readValue},
      }),
    ),
);
`;
};

const patchGovernedHttpComposition = Effect.fn('GovernedContributionScaffold.patchHttpComposition')(
  function* patchGovernedHttpComposition(
    vertical: OntosVerticalMetadata,
    kind: Exclude<GovernedContributionKind, typeof PUBLIC_COMPONENT_KIND>,
    name: string,
    publicContractPackage: PublicContractPackage | undefined,
  ) {
    const isModuleApi = kind === MODULE_API_KIND;
    const type = toPascalCase(name);
    const contractSuffix = kind === REPORT_KIND ? REPORT_KIND : 'search';
    const contractImport = isModuleApi
      ? moduleApiContractImports(name, publicContractPackage).sharedApi
      : `./apis/${name}-${contractSuffix}.ts`;
    const apiValue = isModuleApi ? `${type}Api` : `${type}${kind === REPORT_KIND ? 'Report' : 'Search'}Api`;
    const serverSuffix = isModuleApi ? 'read' : contractSuffix;
    const layerValue = `${toCamelCase(name)}ReadApiLive`;
    const sharedApiPath = yield* tryScaffold('failed to resolve governed HTTP API path', () =>
      resolveContainedPath(vertical.directory, 'shared', 'api.ts'),
    );
    const handlerRootPath = yield* tryScaffold('failed to resolve governed HTTP handler root path', () =>
      resolveContainedPath(vertical.directory, 'api', 'index.ts'),
    );
    const fileSystem = yield* FileSystem.FileSystem;
    const [sharedApi, handlerRoot] = yield* Effect.all([
      fileSystem
        .readFileString(sharedApiPath)
        .pipe(
          Effect.mapError((cause) => scaffoldFailure(`failed to read governed HTTP API root ${sharedApiPath}`, cause)),
        ),
      fileSystem
        .readFileString(handlerRootPath)
        .pipe(
          Effect.mapError((cause) =>
            scaffoldFailure(`failed to read governed HTTP handler root ${handlerRootPath}`, cause),
          ),
        ),
    ]);
    const redemptionSources = new Map<string, string>();
    const redemptionFacade = yield* tryScaffold('failed to resolve owner Auth facade', () =>
      resolveContainedPath(vertical.directory, 'api', 'auth', 'gateway-assertion-redemption.ts'),
    );
    if (
      yield* fileSystem
        .exists(redemptionFacade)
        .pipe(Effect.mapError((cause) => scaffoldFailure('failed to inspect owner Auth facade', cause)))
    ) {
      const facade = yield* fileSystem
        .readFileString(redemptionFacade)
        .pipe(Effect.mapError((cause) => scaffoldFailure('failed to read owner Auth facade', cause)));
      redemptionSources.set(redemptionFacade, facade);
      const target = governedRedemptionRuntimeTarget(facade, vertical.directory);
      if (
        target !== undefined &&
        (yield* fileSystem
          .exists(target)
          .pipe(Effect.mapError((cause) => scaffoldFailure('failed to inspect owner Auth runtime', cause))))
      ) {
        redemptionSources.set(
          target,
          yield* fileSystem
            .readFileString(target)
            .pipe(Effect.mapError((cause) => scaffoldFailure('failed to read owner Auth runtime', cause))),
        );
      }
    }
    if (
      !hasValidGovernedHttpCompositionRoot(sharedApi, handlerRoot, {
        ownerPath: vertical.directory,
        sources: redemptionSources,
      })
    ) {
      return raiseScaffoldFailure('governed HTTP composition slots are not bound to the exported runtime root');
    }
    const nextSharedApi = yield* tryScaffold('failed to patch governed HTTP API root', () =>
      insertSortedSlotIdempotently(
        insertSortedSlotIdempotently(
          stabilizeGovernedHttpApiAdditionSlot(sharedApi).replace(
            /(?:\/\*\* Canonical composition-root binding consumed by generated governed HTTP adapters\. \*\/\n)?export const governedHttpApi = [A-Za-z][A-Za-z0-9]*;\n?/u,
            '',
          ),
          GOVERNED_HTTP_API_IMPORT_SLOT_START,
          GOVERNED_HTTP_API_IMPORT_SLOT_END,
          `import { ${apiValue} } from '${contractImport}';`,
          (candidate) => candidate.startsWith('import { ') && candidate.endsWith("';"),
        ),
        GOVERNED_HTTP_API_ADDITION_SLOT_START,
        GOVERNED_HTTP_API_ADDITION_SLOT_END,
        `.addHttpApi(${apiValue})`,
        (candidate) => candidate.startsWith('.addHttpApi(') && candidate.endsWith(')'),
      ),
    );
    const nextHandlerRoot = yield* tryScaffold('failed to patch governed HTTP handler root', () => {
      let next = insertSortedSlotIdempotently(
        insertSortedSlotIdempotently(
          handlerRoot,
          GOVERNED_HTTP_HANDLER_IMPORT_SLOT_START,
          GOVERNED_HTTP_HANDLER_IMPORT_SLOT_END,
          `import { ${layerValue} } from './${name}-${serverSuffix}-server.ts';`,
          (candidate) => candidate.startsWith('import { ') && candidate.endsWith("';"),
        ),
        GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
        GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
        `${layerValue}.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),`,
        isGovernedHttpHandlerLayerSlotEntry,
      );
      if (next.includes(GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START)) {
        const supportEntries = readGeneratedSlotEntries(
          next,
          GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
          GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
        ).map(normalizeSupportImport);
        if (
          supportEntries.some((entry) => !supportedGovernedImports.has(entry)) ||
          supportEntries.filter(isGovernedPrincipalImport).length > 1 ||
          supportEntries.filter(
            (entry) =>
              entry === governedRedemptionImport ||
              entry === governedRedemptionDatabaseImport ||
              entry === governedRedemptionDatabaseLayerImport,
          ).length > 1
        ) {
          return raiseScaffoldFailure(
            `generated owner slot contains unsupported developer content: ${GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START}`,
          );
        }
        for (const supportImport of [governedPrincipalImport, governedRedemptionImport]) {
          if (
            supportEntries.includes(supportImport) ||
            (supportImport === governedPrincipalImport && supportEntries.includes(ownerApprovalPrincipalImport)) ||
            (supportImport === governedRedemptionImport &&
              (supportEntries.includes(governedRedemptionDatabaseImport) ||
                supportEntries.includes(governedRedemptionDatabaseLayerImport)))
          ) {
            continue;
          }
          next = insertSortedSlotIdempotently(
            next,
            GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
            GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
            supportImport,
            (candidate) => supportedGovernedImports.has(normalizeSupportImport(candidate)),
          );
        }
      }
      if (next.includes(GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START)) {
        const databaseSupport = `GovernedReadLayer.provide(GovernedReadLayer.mergeAll(
          GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
          GovernedGatewayAssertionRedemptionLive.pipe(GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive))
        )),`;
        const standardSupport =
          'GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive)),';
        const start = GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START;
        const end = GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END;
        const support = generatedSlotContainsExactEntry(next, start, end, databaseSupport)
          ? databaseSupport
          : standardSupport;
        next = insertSortedSlotIdempotently(
          next,
          start,
          end,
          support,
          (candidate) => candidate.startsWith('GovernedReadLayer.provide(') && candidate.endsWith('),'),
        );
      }
      return next;
    });
    const mutations: Mutation[] = [];
    const sharedApiMutation = yield* tryScaffold('failed to update governed HTTP API root', () =>
      updateMutation(sharedApiPath, sharedApi, nextSharedApi),
    );
    const handlerRootMutation = yield* tryScaffold('failed to update governed HTTP handler root', () =>
      updateMutation(handlerRootPath, handlerRoot, nextHandlerRoot),
    );
    if (sharedApiMutation !== undefined) {
      mutations.push(sharedApiMutation);
    }
    if (handlerRootMutation !== undefined) {
      mutations.push(handlerRootMutation);
    }
    return mutations;
  },
);

interface GovernedContributionSlots {
  readonly manifest: readonly [string, string, string][];
  readonly registration: readonly [string, string, string][];
}

const manifestOwnerSlots = [
  [MODULE_MANIFEST_API_SLOT_START, MODULE_MANIFEST_API_SLOT_END],
  [MODULE_MANIFEST_OPERATION_SLOT_START, MODULE_MANIFEST_OPERATION_SLOT_END],
  [MODULE_MANIFEST_COMPONENT_SLOT_START, MODULE_MANIFEST_COMPONENT_SLOT_END],
  [MODULE_MANIFEST_REPORT_SLOT_START, MODULE_MANIFEST_REPORT_SLOT_END],
  [MODULE_MANIFEST_SEARCH_SLOT_START, MODULE_MANIFEST_SEARCH_SLOT_END],
  [MODULE_MANIFEST_SHELL_COMPONENT_SLOT_START, MODULE_MANIFEST_SHELL_COMPONENT_SLOT_END],
  [MODULE_MANIFEST_SHELL_REPORT_SLOT_START, MODULE_MANIFEST_SHELL_REPORT_SLOT_END],
  [MODULE_MANIFEST_SHELL_SEARCH_SLOT_START, MODULE_MANIFEST_SHELL_SEARCH_SLOT_END],
] as const;

const registrationOwnerSlots = [
  [MODULE_REGISTRATION_API_SLOT_START, MODULE_REGISTRATION_API_SLOT_END],
  [MODULE_REGISTRATION_READ_SLOT_START, MODULE_REGISTRATION_READ_SLOT_END],
  [MODULE_REGISTRATION_COMPONENT_SLOT_START, MODULE_REGISTRATION_COMPONENT_SLOT_END],
  [MODULE_REGISTRATION_REPORT_SLOT_START, MODULE_REGISTRATION_REPORT_SLOT_END],
  [MODULE_REGISTRATION_SEARCH_SLOT_START, MODULE_REGISTRATION_SEARCH_SLOT_END],
] as const;

const slotLine = (
  kind: GovernedContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  resource: string | undefined,
  config: ReadAuthorizationConfig,
  publicContractPackage: PublicContractPackage | undefined,
): GovernedContributionSlots => {
  const key = `${vertical.moduleId}.${name}`;
  if (kind === PUBLIC_COMPONENT_KIND) {
    return {
      manifest: [
        [MODULE_MANIFEST_COMPONENT_SLOT_START, MODULE_MANIFEST_COMPONENT_SLOT_END, `'${name}': ${toPascalCase(name)},`],
        [
          MODULE_MANIFEST_SHELL_COMPONENT_SLOT_START,
          MODULE_MANIFEST_SHELL_COMPONENT_SLOT_END,
          `publicComponentContribution({ ${renderContributionAccessDeclaration({ ...config, accessSelectors: [] }, vertical.moduleId, name, 'view')}componentKey: '${key}', contributionKey: '${vertical.moduleId}.component.${name}', entrypoint: { access: 'read', authorization: ${renderReadAuthorization(config)}, entrypointKey: '${vertical.moduleId}.component.${name}', moduleKey: '${vertical.moduleId}', role: 'public_component', scope: 'tenant' }, expose: './${toPascalCase(name)}' }),`,
        ],
      ],
      registration: [
        [
          MODULE_REGISTRATION_COMPONENT_SLOT_START,
          MODULE_REGISTRATION_COMPONENT_SLOT_END,
          `'${name}': () => import('./src/components/${name}.tsx'),`,
        ],
      ],
    };
  }
  if (kind === MODULE_API_KIND) {
    return {
      manifest: [
        [MODULE_MANIFEST_API_SLOT_START, MODULE_MANIFEST_API_SLOT_END, `'${name}': ${toPascalCase(name)}Api,`],
        [
          MODULE_MANIFEST_OPERATION_SLOT_START,
          MODULE_MANIFEST_OPERATION_SLOT_END,
          `{ apiKey: '${name}', operationKey: '${toCamelCase(name)}.execute', registration: ${toCamelCase(name)}Read },`,
        ],
      ],
      registration: [
        [MODULE_REGISTRATION_READ_SLOT_START, MODULE_REGISTRATION_READ_SLOT_END, `${toCamelCase(name)}Read,`],
        [
          MODULE_REGISTRATION_API_SLOT_START,
          MODULE_REGISTRATION_API_SLOT_END,
          `'${name}': () => import('${moduleApiContractImports(name, publicContractPackage).registration}'),`,
        ],
      ],
    };
  }
  if (resource === undefined) {
    return raiseScaffoldFailure(`--resource is required for ${kind}`);
  }
  const resourceKey = `${vertical.moduleId}.${resource}`;
  if (kind === SEARCH_PROVIDER_KIND) {
    return {
      manifest: [
        [
          MODULE_MANIFEST_SEARCH_SLOT_START,
          MODULE_MANIFEST_SEARCH_SLOT_END,
          `{ accessFiltering: 'resource_permission', accessKey: '${toReadAccessDeclarationKey(vertical.moduleId, name, 'search')}', key: '${key}', owningModuleId: '${vertical.moduleId}', resourceType: '${resourceKey}' },`,
        ],
        [
          MODULE_MANIFEST_SHELL_SEARCH_SLOT_START,
          MODULE_MANIFEST_SHELL_SEARCH_SLOT_END,
          `searchContribution({ ${renderContributionAccessDeclaration(config, vertical.moduleId, name, 'search')}contributionKey: '${vertical.moduleId}.search.${name}', entrypoint: { access: 'read', authorization: ${renderReadAuthorization(config)}, entrypointKey: '${vertical.moduleId}.search.${name}', moduleKey: '${vertical.moduleId}', role: 'search', scope: 'tenant' }, searchKey: '${key}' }),`,
        ],
      ],
      registration: [
        [
          MODULE_REGISTRATION_SEARCH_SLOT_START,
          MODULE_REGISTRATION_SEARCH_SLOT_END,
          `'${name}': () => import('./src/api/${name}-search-client.ts'),`,
        ],
      ],
    };
  }
  return {
    manifest: [
      [
        MODULE_MANIFEST_REPORT_SLOT_START,
        MODULE_MANIFEST_REPORT_SLOT_END,
        `{ accessFiltering: 'resource_permission', dimensions: [], key: '${key}', label: '${toTitle(name)}', owningModuleId: '${vertical.moduleId}', resourceTypes: ['${resourceKey}'] },`,
      ],
      [
        MODULE_MANIFEST_SHELL_REPORT_SLOT_START,
        MODULE_MANIFEST_SHELL_REPORT_SLOT_END,
        `reportContribution({ ${renderContributionAccessDeclaration(config, vertical.moduleId, name, 'report')}contributionKey: '${vertical.moduleId}.report.${name}', entrypoint: { access: 'read', authorization: ${renderReadAuthorization(config)}, entrypointKey: '${vertical.moduleId}.report.${name}', moduleKey: '${vertical.moduleId}', role: 'report', scope: 'tenant' }, reportKey: '${key}' }),`,
      ],
    ],
    registration: [
      [
        MODULE_REGISTRATION_REPORT_SLOT_START,
        MODULE_REGISTRATION_REPORT_SLOT_END,
        `'${name}': () => import('./src/api/${name}-report-client.ts'),`,
      ],
    ],
  };
};

/* eslint-disable unicorn/no-array-reduce -- Slot patches intentionally flow through the accumulated document. */

const readStringArray = (
  tokens: ReturnType<typeof tokenizeGovernedClient>,
  start: number,
): readonly string[] | undefined => {
  const values: string[] = [];
  for (let cursor = start; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor];
    if (token?.kind === SyntaxKind.CloseBracketToken) {
      return values;
    }
    if (token?.kind === SyntaxKind.StringLiteral) {
      values.push(token.value);
    } else if (token?.kind !== SyntaxKind.CommaToken) {
      return undefined;
    }
  }
  return undefined;
};

const directStringProperty = (source: string, property: string): string | undefined =>
  directTokenStringProperty(tokenizeGovernedClient(source), property);

const directStringArrayProperty = (source: string, property: string): readonly string[] | undefined => {
  const tokens = tokenizeGovernedClient(source);
  const [index] = directPropertyIndexes(tokens, property, SyntaxKind.OpenBracketToken);
  return index === undefined ? undefined : readStringArray(tokens, index + 3);
};

// Owners may adapt the report label/dimensions and request filters. These describe presentation and
// report shape; the generated provider identity, access key and resource ownership stay fixed.
const acceptsAdaptedProviderDescriptor = (start: string, current: string, expected: string): boolean => {
  if (start !== MODULE_MANIFEST_SEARCH_SLOT_START && start !== MODULE_MANIFEST_REPORT_SLOT_START) {
    return false;
  }
  const requiredStringProperties = ['key', 'owningModuleId', 'resourceType'];
  if (
    requiredStringProperties.some(
      (property) => directStringProperty(current, property) !== directStringProperty(expected, property),
    )
  ) {
    return false;
  }
  const expectedResourceTypes = directStringArrayProperty(expected, 'resourceTypes');
  const currentResourceTypes = directStringArrayProperty(current, 'resourceTypes');
  if (
    expectedResourceTypes !== undefined &&
    (currentResourceTypes === undefined ||
      currentResourceTypes.length !== expectedResourceTypes.length ||
      expectedResourceTypes.some((value, index) => currentResourceTypes[index] !== value))
  ) {
    return false;
  }
  // Search descriptors carry the deciding access key beside the coarse filter; reports carry none.
  const expectedAccessKey = directStringProperty(expected, 'accessKey');
  return expectedAccessKey === undefined || directStringProperty(current, 'accessKey') === expectedAccessKey;
};

const structurallyMatchesGeneratedEntry = (current: string, expected: string): boolean => {
  const currentTokens = tokenizeGovernedClient(current);
  const expectedTokens = tokenizeGovernedClient(expected);
  if (currentTokens.length !== expectedTokens.length) {
    return false;
  }
  return expectedTokens.every((expectedToken, index) => {
    const currentToken = currentTokens[index];
    if (currentToken === undefined) {
      return false;
    }
    const carriesIdentity = identityTokenKinds.has(expectedToken.kind);
    const isPropertyKey = index === 0 && carriesIdentity && identityTokenKinds.has(currentToken.kind);
    return (
      (isPropertyKey || currentToken.kind === expectedToken.kind) &&
      (!carriesIdentity || currentToken.value === expectedToken.value)
    );
  });
};

const patchSlots = (
  content: string,
  slots: readonly [string, string, string][],
  ownerSlots: readonly (readonly [string, string])[],
): string =>
  slots.reduce((current, [start, end, line]) => {
    const entries = readGeneratedSlotEntries(current, start, end);
    if (entries.some((candidate) => !candidate.endsWith(','))) {
      return raiseScaffoldFailure(`generated owner slot contains unsupported developer content: ${start}`);
    }
    const identity = slotEntryIdentity(line);
    const allOwnerEntries = ownerSlots.flatMap(([ownerStart, ownerEnd]) =>
      current.includes(ownerStart) && current.includes(ownerEnd)
        ? readGeneratedSlotEntries(current, ownerStart, ownerEnd).map((entry) => ({ entry, start: ownerStart }))
        : [],
    );
    if (allOwnerEntries.some(({ entry }) => slotEntryIdentity(entry) === undefined)) {
      return raiseScaffoldFailure(`generated owner slot contains unsupported developer content: ${start}`);
    }
    const identityMatches = allOwnerEntries.filter(
      ({ entry }) => identity !== undefined && slotEntryIdentity(entry) === identity,
    );
    if (identityMatches.some((match) => match.start !== start)) {
      return raiseScaffoldFailure(
        `generated owner slot contains mismatched identity in the wrong contribution category: ${identity}`,
      );
    }
    if (identityMatches.length > 1) {
      return raiseScaffoldFailure(`generated owner slot contains duplicate identity: ${identity}`);
    }
    if (generatedSlotContainsExactEntry(current, start, end, line)) {
      return current;
    }
    const [identityMatch] = identityMatches;
    if (
      identityMatch !== undefined &&
      (structurallyMatchesGeneratedEntry(identityMatch.entry, line) ||
        acceptsAdaptedProviderDescriptor(start, identityMatch.entry, line))
    ) {
      if (start === MODULE_MANIFEST_API_SLOT_START) {
        return replaceGeneratedSlotEntry(current, start, end, identityMatch.entry, line);
      }
      return current;
    }
    if (identityMatch !== undefined) {
      return raiseScaffoldFailure(`generated owner slot contains mismatched identity: ${identity}`);
    }
    return insertSortedSlot(current, start, end, [line], (candidate) => candidate.endsWith(','));
  }, content);
/* eslint-enable unicorn/no-array-reduce */

const patchFederationExposure = Effect.fn('GovernedContributionScaffold.patchFederationExposure')(
  function* patchFederationExposure(vertical: OntosVerticalMetadata, name: string) {
    const configPath = yield* tryScaffold('failed to resolve Module Federation config path', () =>
      resolveContainedPath(vertical.directory, 'module-federation.config.ts'),
    );
    const fileSystem = yield* FileSystem.FileSystem;
    const content = yield* fileSystem
      .readFileString(configPath)
      .pipe(
        Effect.mapError((cause) => scaffoldFailure(`failed to read Module Federation config ${configPath}`, cause)),
      );
    const next = yield* tryScaffold('failed to patch Module Federation exposure', () =>
      insertModuleFederationExposure(content, `./${toPascalCase(name)}`, `./src/components/${name}.tsx`),
    );
    return { content: next, kind: 'update' as const, path: configPath };
  },
);

const acceptsGeneratedClient = (
  kind: GovernedContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  { contractImport = `../../shared/apis/${name}.ts`, ...clientPolicy }: ModuleApiClientRenderOptions = {},
): ((current: string) => boolean) => {
  const type = toPascalCase(name);
  const isModuleApi = kind === MODULE_API_KIND;
  const providerKind = {
    [MODULE_API_KIND]: '',
    [PUBLIC_COMPONENT_KIND]: '',
    [REPORT_KIND]: 'Report',
    [SEARCH_PROVIDER_KIND]: 'Search',
  }[kind];
  const operationStem = isModuleApi ? `execute${type}` : `load${type}Client`;
  const expectedGroups = isModuleApi
    ? [toCamelCase(name)]
    : [kind === REPORT_KIND ? 'reports' : 'search', `${toCamelCase(name)}${providerKind}`];
  return (current) =>
    expectedGroups.some((endpointGroup) =>
      hasGeneratedGovernedClientContract(current, {
        authorizedOperation: `${operationStem}WithAuthorization`,
        clientPolicy,
        defaultApiPrefix: `/${vertical.appId}-api`,
        endpointGroup,
        generatedHeader: `${generatedHeader(kind)}\n`,
        invocationKind: isModuleApi ? 'module-api' : 'provider',
        ownerApiValue: isModuleApi ? `${type}Api` : `${type}${providerKind}Api`,
        ownerContractImport: isModuleApi
          ? contractImport
          : `../../shared/apis/${name}-${kind === REPORT_KIND ? REPORT_KIND : 'search'}.ts`,
        publicOperation: operationStem,
      }),
    );
};

const operationBoundaryPaths = (vertical: OntosVerticalMetadata) => ({
  gatewayPath: `${vertical.directory}/src/api/action-gateway.ts`,
  principalPath: `${vertical.directory}/api/auth/action-principal.ts`,
});

const hasExistingOperationBoundary = (
  vertical: OntosVerticalMetadata,
): Effect.Effect<boolean, ScaffoldFailure, FileSystem.FileSystem> =>
  Effect.gen(function* hasExistingOperationBoundaryEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const { gatewayPath, principalPath } = operationBoundaryPaths(vertical);
    const exists = yield* Effect.all([fileSystem.exists(principalPath), fileSystem.exists(gatewayPath)]).pipe(
      Effect.mapError((cause) => scaffoldFailure('failed to inspect operation boundary', cause)),
    );
    if (!exists.every(Boolean)) {
      return false;
    }
    const [principal, gateway] = yield* Effect.all([
      fileSystem.readFileString(principalPath),
      fileSystem.readFileString(gatewayPath),
    ]).pipe(Effect.mapError((cause) => scaffoldFailure('failed to read operation boundary', cause)));
    const header = `// @generated by OntOS Codesmith MicroVertical Action Boundary v1\n// @ontos-action-boundary-owner ${vertical.appId}\n`;
    return (
      principal.startsWith(header) &&
      hasGeneratedOperationPrincipalContract(principal) &&
      hasGeneratedOperationGatewayContract(gateway, vertical.appId)
    );
  });

const planOperationBoundary = Effect.fn('GovernedContributionScaffold.planOperationBoundary')(
  function* planOperationBoundary(workspaceRoot: string, vertical: OntosVerticalMetadata) {
    if (!(yield* hasExistingOperationBoundary(vertical))) {
      const fileSystem = yield* FileSystem.FileSystem;
      const { gatewayPath, principalPath } = operationBoundaryPaths(vertical);
      const existingBoundaryFiles = yield* Effect.all([
        fileSystem.exists(principalPath),
        fileSystem.exists(gatewayPath),
      ]).pipe(Effect.mapError((cause) => scaffoldFailure('failed to inspect operation boundary files', cause)));
      if (existingBoundaryFiles.every(Boolean)) {
        return yield* Effect.fail(scaffoldFailure('refusing to overwrite existing business file: operation boundary'));
      }
      const boundary = yield* planActionBoundaryScaffold(workspaceRoot, {
        vertical: vertical.slug,
      });
      return boundary.mutations;
    }
    const dependencyMutation = yield* tryScaffold('failed to ensure governed client dependency', () =>
      withExactDependencies(vertical, {
        '@app/shared-contracts': 'workspace:*',
      }),
    );
    return EffectArray.getSomes([Option.fromNullishOr(dependencyMutation)]);
  },
);

const readRole = (kind: typeof MODULE_API_KIND | ProviderContributionKind): 'api' | 'report' | 'search' => {
  if (kind === MODULE_API_KIND) {
    return 'api';
  }
  return kind === REPORT_KIND ? 'report' : 'search';
};

/** Line-anchored proof: a comment or a string literal never owns a whole line on its own. */
const hasExactLine = (source: string, text: string): boolean => source.split('\n').some((line) => line.trim() === text);

/**
 * Codesmith owns these reads, so an existing file is accepted only while its identity, its
 * classification and the declaration that classifies it are still exactly what the generator
 * writes; the handler body stays the owner's to implement. Proven here rather than through the
 * boundary tooling, whose v2 vocabulary lands with the contract-final lane (O62).
 */
const acceptsGeneratedRead = (
  kind: typeof MODULE_API_KIND | ProviderContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  config: ReadAuthorizationConfig,
): ((current: string) => boolean) => {
  const role = readRole(kind);
  const identity = `${vertical.moduleId}.${role}.${name}`;
  return (current) =>
    current.startsWith(`${generatedHeader(kind)}\n`) &&
    hasExactLine(current, `export const ${toCamelCase(name)}Read = defineRead(`) &&
    hasExactLine(current, `authorization: ${renderReadAuthorization(config)},`) &&
    hasExactLine(current, `entrypointKey: '${identity}',`) &&
    hasExactLine(current, `readKey: '${identity}',`) &&
    current.split('\n').some((line) => line.trim().startsWith("legalEntityScope: '")) &&
    hasExactLine(current, 'accessDeclaration: {') === (config.authorization === 'protected');
};

const acceptsGovernedArtifact = (
  kind: typeof MODULE_API_KIND | ProviderContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  config: ReadAuthorizationConfig,
): ((current: string) => boolean) => {
  if (kind === MODULE_API_KIND) {
    return (current) =>
      current.startsWith(`${generatedHeader(kind)}\n`) &&
      hasGeneratedModuleApiContract(current, `${toPascalCase(name)}Api`, toCamelCase(name), name);
  }
  if (!isProviderContribution(kind)) {
    return () => false;
  }
  return acceptsGeneratedRead(kind, vertical, name, config);
};

/** Preserve an existing owner contract; derive the generated request from its native codec declaration. */
const governedClientRequestEnvelope = Effect.fn('GovernedContributionScaffold.clientRequestEnvelope')(
  function* governedClientRequestEnvelope(
    kind: typeof MODULE_API_KIND | ProviderContributionKind,
    vertical: OntosVerticalMetadata,
    name: string,
    artifact: string,
    publicContractPackage: PublicContractPackage | undefined,
  ) {
    const isApi = kind === MODULE_API_KIND;
    const providerSuffix = kind === REPORT_KIND ? 'report' : 'search';
    const contractStem = isApi ? name : `${name}-${providerSuffix}`;
    const contractPath =
      publicContractPackage?.contractPath ??
      (yield* tryScaffold('failed to resolve client contract', () =>
        resolveContainedPath(vertical.directory, 'shared', 'apis', `${contractStem}.ts`),
      ));
    const fileSystem = yield* FileSystem.FileSystem;
    const exists = yield* fileSystem
      .exists(contractPath)
      .pipe(Effect.mapError((cause) => scaffoldFailure('failed to inspect client contract', cause)));
    const generatedSource = isApi ? artifact : renderProviderApiContract(kind, vertical, name);
    const source = exists
      ? yield* fileSystem
          .readFileString(contractPath)
          .pipe(Effect.mapError((cause) => scaffoldFailure('failed to read client contract', cause)))
      : generatedSource;
    const apiSuffix = { [MODULE_API_KIND]: '', [REPORT_KIND]: 'Report', [SEARCH_PROVIDER_KIND]: 'Search' }[kind];
    const apiValue = `${toPascalCase(name)}${apiSuffix}Api`;
    const topology = nativeHttpApiTopology(source, apiValue);
    const options = topology?.options;
    if (
      options?.type !== 'ObjectExpression' ||
      options.properties.some(
        (property) => property.type !== 'Property' || property.computed || property.method || property.kind !== 'init',
      )
    ) {
      return yield* scaffoldFailure(`client contract ${contractPath} has no bounded native endpoint options`);
    }
    const keys = options.properties.flatMap((property) =>
      property.type === 'Property' && property.key.type === 'Identifier' ? [property.key.name] : [],
    );
    if (new Set(keys).size !== options.properties.length) {
      return yield* scaffoldFailure(`client contract ${contractPath} has ambiguous endpoint options`);
    }
    return keys.includes('headers') ? '{ headers: {}, payload }' : PAYLOAD_ONLY_REQUEST;
  },
);

const planGovernedTransport = Effect.fn('GovernedContributionScaffold.transport')(function* planGovernedTransport(
  workspaceRoot: string,
  kind: GovernedContributionKind,
  vertical: OntosVerticalMetadata,
  name: string,
  clientPolicy: ModuleApiClientPolicy,
  publicContractPackage: PublicContractPackage | undefined,
  artifact: string,
) {
  const isApi = kind === MODULE_API_KIND;
  const mutations: Mutation[] = [];
  let clientPath: string | undefined;
  let serverPath: string | undefined;
  if (kind !== PUBLIC_COMPONENT_KIND) {
    if (isProviderContribution(kind)) {
      const providerContractPath = yield* tryScaffold('failed to resolve provider contract path', () =>
        resolveContainedPath(
          vertical.directory,
          'shared',
          'apis',
          `${name}-${kind === REPORT_KIND ? REPORT_KIND : 'search'}.ts`,
        ),
      );
      const providerContractMutation = yield* createOrAcceptGeneratedMutationEffect(
        providerContractPath,
        renderProviderApiContract(kind, vertical, name),
        (current) =>
          current.startsWith(`${generatedHeader(kind)}\n`) &&
          hasGeneratedProviderApiContract(
            current,
            `${toPascalCase(name)}${kind === REPORT_KIND ? 'Report' : 'Search'}Api`,
            vertical.moduleId,
            name,
            kind === REPORT_KIND ? 'report' : 'search',
          ),
      );
      mutations.push(...EffectArray.getSomes([providerContractMutation]));
    }
    const requestEnvelope = yield* governedClientRequestEnvelope(kind, vertical, name, artifact, publicContractPackage);
    const suffix = {
      [MODULE_API_KIND]: 'client',
      [REPORT_KIND]: 'report-client',
      [SEARCH_PROVIDER_KIND]: 'search-client',
    }[kind];
    if (isApi && publicContractPackage !== undefined) {
      ({ clientPath } = publicContractPackage);
      const clientOptions = { ...clientPolicy, contractImport: `../apis/${name}.ts` };
      const canonicalClientMutation = yield* createOrAcceptGeneratedMutationEffect(
        publicContractPackage.clientPath,
        renderApiClient(vertical, name, clientOptions, requestEnvelope),
        acceptsGeneratedClient(kind, vertical, name, clientOptions),
      );
      const packageGatewayPath = yield* tryScaffold('failed to resolve public contract operation gateway path', () =>
        resolveContainedPath(publicContractPackage.directory, 'src', 'api', 'action-gateway.ts'),
      );
      const packageGatewayMutation = yield* createOrAcceptGeneratedMutationEffect(
        packageGatewayPath,
        renderActionGatewayClient(vertical),
        (current) => hasGeneratedOperationGatewayContract(current, vertical.appId),
      );
      mutations.push(...EffectArray.getSomes([canonicalClientMutation, packageGatewayMutation]));
    } else {
      clientPath = yield* tryScaffold('failed to resolve governed client path', () =>
        resolveContainedPath(vertical.directory, 'src', 'api', `${name}-${suffix}.ts`),
      );
      const clientMutation = yield* createOrAcceptGeneratedMutationEffect(
        clientPath,
        isApi
          ? renderApiClient(vertical, name, clientPolicy, requestEnvelope)
          : renderProviderClient(kind, vertical, name, requestEnvelope),
        acceptsGeneratedClient(kind, vertical, name, clientPolicy),
      );
      mutations.push(...EffectArray.getSomes([clientMutation]));
    }
    serverPath = yield* tryScaffold('failed to resolve governed server path', () =>
      resolveContainedPath(
        vertical.directory,
        'api',
        `${name}-${{ [MODULE_API_KIND]: 'read', [REPORT_KIND]: REPORT_KIND, [SEARCH_PROVIDER_KIND]: 'search' }[kind]}-server.ts`,
      ),
    );
    const sharedApiPath = yield* tryScaffold('failed to resolve governed API binding', () =>
      resolveContainedPath(vertical.directory, 'shared', 'api.ts'),
    );
    const fileSystem = yield* FileSystem.FileSystem;
    const sharedApi = yield* fileSystem
      .readFileString(sharedApiPath)
      .pipe(Effect.mapError((cause) => scaffoldFailure('failed to read governed API binding', cause)));
    const apiBinding = governedApiBinding(sharedApi);
    if (apiBinding === undefined) {
      return raiseScaffoldFailure('governed HTTP composition slots are not bound to the exported runtime root');
    }
    const serverMutation = yield* createOrAcceptGeneratedMutationEffect(
      serverPath,
      renderGovernedServer(apiBinding, kind, name, moduleApiContractImports(name, publicContractPackage).server),
    );
    mutations.push(
      ...EffectArray.getSomes([serverMutation]),
      ...(yield* patchGovernedHttpComposition(vertical, kind, name, publicContractPackage)),
      ...(yield* planOperationBoundary(workspaceRoot, vertical)),
    );
  }
  return { clientPath, mutations, serverPath };
});

const renderGovernedContributionArtifact = Effect.fn('GovernedContributionScaffold.renderArtifact')(
  function* renderGovernedContributionArtifact(
    kind: GovernedContributionKind,
    vertical: OntosVerticalMetadata,
    name: string,
    config: GovernedContributionScaffoldConfig,
    clientPolicy: ModuleApiClientPolicy | undefined,
  ) {
    if (kind === PUBLIC_COMPONENT_KIND) {
      return renderPublicComponent(name);
    }
    if (kind === MODULE_API_KIND) {
      const encoded =
        clientPolicy === undefined
          ? undefined
          : yield* Schema.encodeEffect(ModuleApiClientPolicyJson)(clientPolicy).pipe(
              Effect.mapError((cause) => scaffoldFailure('failed to encode module API client policy', cause)),
            );
      const marker = encoded === undefined ? '' : `\n${MODULE_API_CLIENT_POLICY_MARKER}${encoded}`;
      return renderApiContract(vertical, name, config, marker);
    }
    return yield* tryScaffold('failed to render governed provider', () => renderProvider(kind, vertical, name, config));
  },
);

const planGovernedArtifactMutations = Effect.fn('GovernedContributionScaffold.artifact')(
  function* planGovernedArtifactMutations(
    kind: GovernedContributionKind,
    vertical: OntosVerticalMetadata,
    name: string,
    config: GovernedContributionScaffoldConfig,
    artifactPath: string,
    artifact: string,
    publicContractPackage?: PublicContractPackage,
  ) {
    if (kind === PUBLIC_COMPONENT_KIND) {
      return [yield* createMutationEffect(artifactPath, artifact)];
    }
    if (kind === MODULE_API_KIND && publicContractPackage !== undefined) {
      const canonicalArtifactMutation = yield* createOrAcceptGeneratedMutationEffect(
        publicContractPackage.contractPath,
        artifact,
        acceptsGovernedArtifact(kind, vertical, name, config),
      );
      if (Option.isSome(canonicalArtifactMutation) && !publicContractPackage.dependsOnCoreRuntime) {
        return yield* scaffoldFailure(
          `public contract package ${publicContractPackage.packageName} must depend on @app/core-runtime (${WORKSPACE_DEPENDENCY}) for the operation reference of ${name}`,
        );
      }
      const dependencyMutation = yield* tryScaffold('failed to ensure public contract package dependency', () =>
        withExactDependencies(vertical, {
          [publicContractPackage.packageName]: WORKSPACE_DEPENDENCY,
        }),
      );
      return EffectArray.getSomes([canonicalArtifactMutation, Option.fromNullishOr(dependencyMutation)]);
    }
    const artifactMutation = yield* createOrAcceptGeneratedMutationEffect(
      artifactPath,
      artifact,
      acceptsGovernedArtifact(kind, vertical, name, config),
    );
    return EffectArray.getSomes([artifactMutation]);
  },
);

const patchGovernedManifestImport = Effect.fn('GovernedContributionScaffold.manifestImport')(
  function* patchGovernedManifestImport(
    manifest: string,
    kind: GovernedContributionKind,
    name: string,
    publicContractPackage: PublicContractPackage | undefined,
  ) {
    const ownerImport = manifestImport(kind, name, publicContractPackage);
    const ownerImportIdentity = manifestImportIdentity(kind, name, publicContractPackage);
    if (
      ownerImport === undefined ||
      hasUniqueExactNamedImport(manifest, ownerImportIdentity.binding, ownerImportIdentity.specifier)
    ) {
      return manifest;
    }
    if (hasNamedImportBinding(manifest, ownerImportIdentity.binding)) {
      return yield* scaffoldFailure(`generated owner import binding conflicts with ${ownerImportIdentity.binding}`);
    }
    return yield* tryScaffold('failed to patch module manifest imports', () =>
      insertSortedSlotIdempotently(
        manifest,
        MODULE_MANIFEST_IMPORT_SLOT_START,
        MODULE_MANIFEST_IMPORT_SLOT_END,
        ownerImport,
        isModuleManifestImport,
      ),
    );
  },
);

const ensureOperationBindingSlot = (
  source: string,
  property: string,
  start: string,
  end: string,
  anchor: string,
  anchorProperty: string,
): string => {
  if (source.includes(start) && source.includes(end)) {
    return source;
  }
  const structure = maskNonCode(source);
  if (source.includes(start) || source.includes(end) || new RegExp(`\\b${property}\\s*:`, 'u').test(structure)) {
    return raiseScaffoldFailure(`cannot initialize conflicting operation binding slot ${property}`);
  }
  const anchorIndex = source.indexOf(anchor);
  const prefix = structure.slice(0, anchorIndex);
  const match = new RegExp(`\\b${anchorProperty}\\s*:\\s*[\\[{]\\s*$`, 'u').exec(prefix);
  if (anchorIndex === -1 || match === null) {
    return raiseScaffoldFailure(
      `cannot initialize operation binding slot ${property} without its generated owner anchor`,
    );
  }
  const insertion = match.index;
  return `${source.slice(0, insertion)}${property}: [\n${start}\n${end}\n],\n${source.slice(insertion)}`;
};

const patchOperationReadImport = (source: string, start: string, end: string, name: string): string => {
  const binding = `${toCamelCase(name)}Read`;
  const specifier = `./src/api/${name}.read.ts`;
  if (hasUniqueExactNamedImport(source, binding, specifier)) {
    return source;
  }
  if (hasNamedImportBinding(source, binding)) {
    return raiseScaffoldFailure(`generated operation Read import conflicts with ${binding}`);
  }
  return insertSortedSlotIdempotently(
    source,
    start,
    end,
    `import { ${binding} } from '${specifier}';`,
    start === MODULE_REGISTRATION_IMPORT_SLOT_START ? isModuleRegistrationImport : isModuleManifestImport,
  );
};

const route = (
  source: string,
  other: string,
  start: string,
  end: string,
  line: string,
  ownerSlots: readonly (readonly [string, string])[],
) => {
  if (source.includes(start) === other.includes(start)) {
    return raiseScaffoldFailure(`shared owner slot must have exactly one authoritative source: ${start}`);
  }
  return source.includes(start) ? patchSlots(source, [[start, end, line]], ownerSlots) : source;
};

const patchSharedDeclarationOwners = Effect.fn('GovernedContributionScaffold.sharedOwners')(
  function* patchSharedDeclarationOwners(
    vertical: OntosVerticalMetadata,
    kind: GovernedContributionKind,
    name: string,
    slots: GovernedContributionSlots,
    publicContractPackage: PublicContractPackage | undefined,
  ) {
    const owner = vertical.runtimeDeclaration;
    if (owner === undefined) {
      return yield* scaffoldFailure('A shared declaration is required for shared owner mutation');
    }
    const isApi = kind === MODULE_API_KIND;
    let declaration = owner.content;
    let manifest = vertical.manifestContent;
    let registration = vertical.registrationContent;
    if (isApi) {
      declaration = yield* tryScaffold('failed to initialize shared operation slots', () =>
        ensureOperationBindingSlot(
          ensureOperationBindingSlot(
            declaration,
            'operationContracts',
            MODULE_MANIFEST_OPERATION_SLOT_START,
            MODULE_MANIFEST_OPERATION_SLOT_END,
            MODULE_MANIFEST_API_SLOT_START,
            'api',
          ),
          'reads',
          MODULE_REGISTRATION_READ_SLOT_START,
          MODULE_REGISTRATION_READ_SLOT_END,
          MODULE_REGISTRATION_WORKER_SLOT_START,
          'outboxWorkers',
        ),
      );
      declaration = yield* patchGovernedManifestImport(declaration, kind, name, publicContractPackage);
      declaration = yield* tryScaffold('failed to patch shared operation Read import', () =>
        patchOperationReadImport(declaration, MODULE_MANIFEST_IMPORT_SLOT_START, MODULE_MANIFEST_IMPORT_SLOT_END, name),
      );
    } else {
      manifest = yield* patchGovernedManifestImport(manifest, kind, name, publicContractPackage);
    }
    for (const [start, end, line] of slots.manifest) {
      const originalManifest = manifest;
      const originalDeclaration = declaration;
      manifest = yield* tryScaffold('failed to patch full UI manifest slot', () =>
        route(originalManifest, originalDeclaration, start, end, line, manifestOwnerSlots),
      );
      declaration = yield* tryScaffold('failed to patch shared manifest slot', () =>
        route(originalDeclaration, originalManifest, start, end, line, manifestOwnerSlots),
      );
    }
    for (const [start, end, line] of slots.registration) {
      const originalRegistration = registration;
      const originalDeclaration = declaration;
      registration = yield* tryScaffold('failed to patch full UI runtime slot', () =>
        route(originalRegistration, originalDeclaration, start, end, line, registrationOwnerSlots),
      );
      declaration = yield* tryScaffold('failed to patch shared runtime slot', () =>
        route(originalDeclaration, originalRegistration, start, end, line, registrationOwnerSlots),
      );
    }
    return [
      updateMutation(owner.path, owner.content, declaration),
      updateMutation(vertical.manifestPath, vertical.manifestContent, manifest),
      updateMutation(vertical.registrationPath, vertical.registrationContent, registration),
    ].filter((mutation) => mutation !== undefined);
  },
);

// An authored contract keeps the opt-in when the CLI is rerun with a missing client.
const resolveModuleApiClientPolicy = Effect.fn('GovernedContributionScaffold.clientPolicy')(
  function* resolveModuleApiClientPolicy(artifactPath: string, requested: ModuleApiClientPolicy | undefined) {
    const fileSystem = yield* FileSystem.FileSystem;
    const exists = yield* fileSystem
      .exists(artifactPath)
      .pipe(Effect.mapError((cause) => scaffoldFailure(`failed to inspect contract ${artifactPath}`, cause)));
    if (!exists) {
      return requested;
    }
    const source = yield* fileSystem
      .readFileString(artifactPath)
      .pipe(Effect.mapError((cause) => scaffoldFailure(`failed to read contract ${artifactPath}`, cause)));
    const parsed = readModuleApiClientPolicy(source);
    if (Result.isFailure(parsed)) {
      return yield* scaffoldFailure(`invalid client policy in ${artifactPath}: ${parsed.failure}`);
    }
    const recorded = parsed.success;
    if (
      requested !== undefined &&
      ((recorded?.authorizationCredential ?? 'string') !== (requested.authorizationCredential ?? 'string') ||
        recorded?.requestCache !== requested.requestCache)
    ) {
      return yield* scaffoldFailure(`requested client policy differs from the policy recorded in ${artifactPath}`);
    }
    return recorded ?? undefined;
  },
);

export const planGovernedContributionScaffold = Effect.fn('GovernedContributionScaffold.plan')(
  function* planGovernedContributionScaffold(
    workspaceRoot: string,
    kind: GovernedContributionKind,
    config: GovernedContributionInput,
  ) {
    const name = yield* tryScaffold('governed contribution name is invalid', () =>
      requireCanonicalSlug(config.name, kind),
    );
    const resource =
      config.resource === undefined
        ? undefined
        : yield* tryScaffold('governed contribution resource is invalid', () =>
            requireCanonicalSlug(config.resource ?? '', 'resource'),
          );
    const vertical = yield* discoverOntosModuleEffect(workspaceRoot, config.vertical);
    const isComponent = kind === PUBLIC_COMPONENT_KIND;
    if (
      isComponent &&
      asJsonObject(vertical.packageJson['modernjs'], `vertical ${vertical.slug} modernjs metadata`)['role'] !==
        'module-federation-remote'
    ) {
      return yield* scaffoldFailure(
        `vertical ${vertical.slug} public components require a browser Module Federation remote`,
      );
    }
    const isApi = kind === MODULE_API_KIND;
    if (!isApi && config.clientPolicy !== undefined) {
      return yield* scaffoldFailure('client policy is supported only for module APIs');
    }
    const publicContractPackage = isApi
      ? yield* discoverPublicContractPackage(workspaceRoot, vertical, name)
      : undefined;
    const artifactSegments = {
      [MODULE_API_KIND]: ['shared', 'apis', `${name}.ts`],
      [PUBLIC_COMPONENT_KIND]: ['src', 'components', `${name}.tsx`],
      [REPORT_KIND]: ['src', 'reports', `${name}.provider.ts`],
      [SEARCH_PROVIDER_KIND]: ['src', 'search', `${name}.provider.ts`],
    };
    const artifactPath =
      publicContractPackage?.contractPath ??
      (yield* tryScaffold('failed to resolve governed contribution path', () =>
        resolveContainedPath(vertical.directory, ...artifactSegments[kind]),
      ));
    const clientPolicy = isApi ? yield* resolveModuleApiClientPolicy(artifactPath, config.clientPolicy) : undefined;
    const artifact = yield* renderGovernedContributionArtifact(kind, vertical, name, config, clientPolicy);
    const mutations = yield* planGovernedArtifactMutations(
      kind,
      vertical,
      name,
      config,
      artifactPath,
      artifact,
      publicContractPackage,
    );
    if (isApi) {
      const readPath = yield* tryScaffold('failed to resolve governed read path', () =>
        resolveContainedPath(vertical.directory, 'src', 'api', `${name}.read.ts`),
      );
      const readSource = yield* tryScaffold('failed to render governed read', () =>
        renderModuleApiRead(vertical, name, config, moduleApiContractImports(name, publicContractPackage).read),
      );
      const readMutation = yield* createOrAcceptGeneratedMutationEffect(
        readPath,
        readSource,
        acceptsGeneratedRead(MODULE_API_KIND, vertical, name, config),
      );
      mutations.push(...EffectArray.getSomes([readMutation]));
    }
    const transport = yield* planGovernedTransport(
      workspaceRoot,
      kind,
      vertical,
      name,
      clientPolicy ?? {},
      publicContractPackage,
      artifact,
    );
    const { clientPath, serverPath } = transport;
    mutations.push(...transport.mutations);
    if (vertical.runtimeDeclaration === undefined) {
      let manifest = yield* patchGovernedManifestImport(vertical.manifestContent, kind, name, publicContractPackage);
      let registrationSource = vertical.registrationContent;
      if (isApi) {
        manifest = yield* tryScaffold('failed to initialize operation contract bindings', () =>
          patchOperationReadImport(
            ensureOperationBindingSlot(
              manifest,
              'operationContracts',
              MODULE_MANIFEST_OPERATION_SLOT_START,
              MODULE_MANIFEST_OPERATION_SLOT_END,
              MODULE_MANIFEST_REPORT_SLOT_START,
              'reports',
            ),
            MODULE_MANIFEST_IMPORT_SLOT_START,
            MODULE_MANIFEST_IMPORT_SLOT_END,
            name,
          ),
        );
        registrationSource = yield* tryScaffold('failed to initialize runtime Read bindings', () =>
          patchOperationReadImport(
            ensureOperationBindingSlot(
              registrationSource,
              'reads',
              MODULE_REGISTRATION_READ_SLOT_START,
              MODULE_REGISTRATION_READ_SLOT_END,
              MODULE_REGISTRATION_WORKER_SLOT_START,
              'outboxWorkers',
            ),
            MODULE_REGISTRATION_IMPORT_SLOT_START,
            MODULE_REGISTRATION_IMPORT_SLOT_END,
            name,
          ),
        );
      }
      const slots = yield* tryScaffold('failed to plan governed contribution owner slots', () =>
        slotLine(kind, vertical, name, resource, config, publicContractPackage),
      );
      const registration = yield* tryScaffold('failed to patch governed contribution slots', () => {
        manifest = patchSlots(manifest, slots.manifest, manifestOwnerSlots);
        return patchSlots(registrationSource, slots.registration, registrationOwnerSlots);
      });
      const manifestMutation = yield* tryScaffold('failed to update module manifest', () =>
        updateMutation(vertical.manifestPath, vertical.manifestContent, manifest),
      );
      const registrationMutation = yield* tryScaffold('failed to update module registration', () =>
        updateMutation(vertical.registrationPath, vertical.registrationContent, registration),
      );
      mutations.push(...[manifestMutation, registrationMutation].filter((mutation) => mutation !== undefined));
    } else {
      const slots = yield* tryScaffold('failed to plan shared contribution slots', () =>
        slotLine(kind, vertical, name, resource, config, publicContractPackage),
      );
      mutations.push(...(yield* patchSharedDeclarationOwners(vertical, kind, name, slots, publicContractPackage)));
    }
    if (isComponent) {
      mutations.push(yield* patchFederationExposure(vertical, name));
    }
    yield* tryScaffold('governed contribution mutation paths are invalid', () => ensureUniqueMutationPaths(mutations));
    const result =
      clientPath === undefined || serverPath === undefined
        ? { artifactPath }
        : { artifactPath, clientPath, serverPath };
    return { mutations, result };
  },
);
