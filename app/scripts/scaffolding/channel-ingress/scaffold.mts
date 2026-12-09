import { Array as EffectArray, Effect, FileSystem, Schema } from 'effect';

import { createCodesmithGenerator } from '../generator-adapter.mts';
import { governedApiBinding } from '../../generated-governed-http-boundary.mts';
import {
  createMutationEffect,
  createOrAcceptGeneratedMutationEffect,
  createOrUpdateOwnedGeneratedMutationEffect,
  discoverOntosModuleEffect,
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
  insertSortedSlot,
  MODULE_MANIFEST_API_SLOT_END,
  MODULE_MANIFEST_API_SLOT_START,
  MODULE_MANIFEST_IMPORT_SLOT_END,
  MODULE_MANIFEST_IMPORT_SLOT_START,
  MODULE_REGISTRATION_API_SLOT_END,
  MODULE_REGISTRATION_API_SLOT_START,
  patchJsonObjectProperty,
  PLATFORM_NODE_DEPENDENCY,
  raiseScaffoldFailure,
  readGeneratedSlotEntries,
  requireCanonicalSlug,
  resolveContainedPath,
  scaffoldFailure,
  stabilizeGovernedHttpApiAdditionSlot,
  toCamelCase,
  toPascalCase,
  tryScaffold,
  updateMutation,
  withExactDependencies,
} from '../shared.mts';
import type { Mutation, OntosVerticalMetadata, ScaffoldPlan } from '../shared.mts';
import { renderChannelGatewayAdapter } from './adapter-template.mts';
import {
  channelBoundaryContractHeader,
  channelGatewayHostComposition,
  channelGatewayHostImports,
  channelIngressAdapterHeader,
  channelIngressServerHeader,
  orderedPublishedChanges,
  publishedChangesOf,
  renderChannelBoundaryContract,
  renderChannelIngressContract,
  renderChannelIngressHandlers,
  renderChannelIngressServer,
  renderChannelRequestContract,
  renderEndpointIngressContract,
  renderEndpointIngressHandlers,
} from './templates.mts';
import type { ChannelIngressEndpoint, ChannelIngressGroupNames } from './templates.mts';

export interface ChannelIngressScaffoldConfig {
  readonly channels: readonly string[];
  /** Customer endpoints as `name=METHOD:path`; none of both lists generates the group's one public read. */
  readonly endpoints?: readonly string[];
  /** Public reads as `name=GET:path`, without a customer session. */
  readonly publicEndpoints?: readonly string[];
  readonly routeGroup: string;
  readonly vertical: string;
}

export interface ChannelIngressScaffoldResult {
  readonly adapterPath: string;
  readonly contractPath: string;
  readonly handlersPath: string;
}

const CHANNELS = ['B2C', 'B2B'] as const;
const WORKSPACE_DEPENDENCY = 'workspace:*';
const GATEWAY_DEPENDENCIES = {
  '@app/commerce-customer-context-contracts': WORKSPACE_DEPENDENCY,
  '@app/gateway-principal-verifier': WORKSPACE_DEPENDENCY,
  '@app/storefront-registry-contracts': WORKSPACE_DEPENDENCY,
  [PLATFORM_NODE_DEPENDENCY[0]]: PLATFORM_NODE_DEPENDENCY[1],
} as const;
const GATEWAY_REFERENCES = [
  'commerce-customer-context-contracts',
  'gateway-principal-verifier',
  'storefront-registry-contracts',
] as const;

const PackageSchema = Schema.fromJsonString(
  Schema.Struct({
    exports: Schema.Record(Schema.String, Schema.String),
    name: Schema.String,
  }),
);
const TsconfigSchema = Schema.fromJsonString(
  Schema.Struct({
    include: Schema.optionalKey(Schema.Array(Schema.String)),
    references: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
);

const readRequired = Effect.fn('ChannelIngressScaffold.read')(function* readRequired(filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem
    .readFileString(filePath)
    .pipe(Effect.mapError((cause) => scaffoldFailure(`channel ingress requires ${filePath}`, cause)));
});

/** The published changes the vertical's generated server guard lists now, with this group's changes added. */
const serverGuardChanges = Effect.fn('ChannelIngressScaffold.serverGuardChanges')(function* serverGuardChanges(
  serverPath: string,
  appId: string,
  endpoints: readonly ChannelIngressEndpoint[],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = yield* fileSystem
    .exists(serverPath)
    .pipe(Effect.mapError((cause) => scaffoldFailure(`failed to inspect ${serverPath}`, cause)));
  const current = exists ? yield* readRequired(serverPath) : '';
  const listed = current.startsWith(channelIngressServerHeader(appId)) ? publishedChangesOf(current) : [];
  return orderedPublishedChanges([
    ...listed,
    ...endpoints.flatMap(({ method, path }) => (method === 'GET' ? [] : [{ method, path: `/storefront/v1/${path}` }])),
  ]);
});

const pathIn = (workspaceRoot: string, ...segments: readonly string[]) =>
  tryScaffold('failed to resolve a channel ingress path', () => resolveContainedPath(workspaceRoot, ...segments));

/** Adds one entry to a generated slot unless the exact entry already stands there. */
const addSlotEntry = (content: string, start: string, end: string, entry: string): string =>
  readGeneratedSlotEntries(content, start, end).includes(entry)
    ? content
    : insertSortedSlot(content, start, end, [entry], () => true);

const mutationOf = (filePath: string, previous: string, content: string): readonly Mutation[] => {
  const mutation = updateMutation(filePath, previous, content);
  return mutation === undefined ? [] : [mutation];
};

const patchSharedApi = (source: string, names: ChannelIngressGroupNames): string => {
  const stable = stabilizeGovernedHttpApiAdditionSlot(source);
  const imported = addSlotEntry(
    stable,
    GOVERNED_HTTP_API_IMPORT_SLOT_START,
    GOVERNED_HTTP_API_IMPORT_SLOT_END,
    `import { ${names.pascal}ChannelApi } from '${names.contractsPackage}/${names.group}';`,
  );
  return insertSortedSlot(
    imported,
    GOVERNED_HTTP_API_ADDITION_SLOT_START,
    GOVERNED_HTTP_API_ADDITION_SLOT_END,
    [`.addHttpApi(${names.pascal}ChannelApi)`],
    (entry) => /^\.addHttpApi\([A-Za-z][A-Za-z0-9]*\)$/u.test(entry),
  );
};

/** The host composes what the boundary needs; tests substitute exactly that one layer. */
const withGatewayDependencies = (source: string, verticalPascal: string): string => {
  if (/\(\s*channelGatewayDependencies: typeof channelGatewayDependenciesLive/u.test(source)) {
    return source;
  }
  const factory = `export const make${verticalPascal}ApiRuntime = () =>`;
  const observability = /Layer\.mergeAll\(runtimeObservabilityLive, RequestSchemaProblemLive\)/u;
  if (!source.includes(factory) || !observability.test(source)) {
    return raiseScaffoldFailure(
      'api/index.ts does not have the generated runtime factory the channel gateway dependencies attach to',
    );
  }
  return source
    .replace(
      GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
      `${channelGatewayHostImports}${GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START}`,
    )
    .replace(
      factory,
      `${channelGatewayHostComposition}export const make${verticalPascal}ApiRuntime = (\n  channelGatewayDependencies: typeof channelGatewayDependenciesLive = channelGatewayDependenciesLive,\n) =>`,
    )
    .replace(
      observability,
      // One count of requests in flight per instance, shared by every route group.
      'Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive, channelGatewayDependencies, ChannelClientSlotsLive)',
    );
};

/**
 * The framework's batch alias would run up to 16 route calls under one outer Authorization. The assembly helper has
 * no option for it, so the runtime becomes the native definition it builds, with batching off for every host.
 */
const withoutBatching = (source: string): string => {
  if (source.includes('dataPlatform: { batch: { enabled: false } },')) {
    return source;
  }
  const assembly =
    /^ {2}assembleEffectBffRuntime\(\{\n {4}api: (?<api>\w+),\n {4}handlers: (?<handlers>[\s\S]*?),\n {2}\}\);\n/mu;
  const assemblyImport = "import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';\n";
  const effectEdgeImport = /(?<names>import \{[^}]*?) \} from '@modern-js\/bff-effect\/effect-edge';/u;
  if (!assembly.test(source) || !source.includes(assemblyImport) || !effectEdgeImport.test(source)) {
    return raiseScaffoldFailure('api/index.ts does not have the generated runtime factory batching is disabled in');
  }
  return source
    .replace(assemblyImport, '')
    .replace(effectEdgeImport, "$<names>, defineEffectBff } from '@modern-js/bff-effect/effect-edge';")
    .replace(assembly, (_match, api: string, handlers: string) =>
      [
        '  defineEffectBff({',
        `    api: ${api},`,
        "    // The framework's batch alias would run up to 16 route calls under one outer Authorization.",
        '    dataPlatform: { batch: { enabled: false } },',
        `    layer: HttpApiBuilder.layer(${api}).pipe(`,
        '      Layer.provide(',
        `        ${handlers.replaceAll('\n', '\n    ')},`,
        '      ),',
        '    ),',
        '  });\n',
      ].join('\n'),
    );
};

const patchApiRuntime = (source: string, names: ChannelIngressGroupNames, verticalPascal: string): string => {
  const slots = addSlotEntry(
    source,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
    "import { ChannelClientSlotsLive } from './ingress/channel-concurrency.ts';",
  );
  const support = addSlotEntry(
    slots,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
    GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_END,
    "import { channelOutboundTransport } from './ingress/channel-gateway.ts';",
  );
  const imported = addSlotEntry(
    support,
    GOVERNED_HTTP_HANDLER_IMPORT_SLOT_START,
    GOVERNED_HTTP_HANDLER_IMPORT_SLOT_END,
    `import { ${names.camel}ChannelIngressLive } from './ingress/${names.group}-ingress.ts';`,
  );
  const mounted = insertSortedSlot(
    imported,
    GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
    GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
    [`${names.camel}ChannelIngressLive,`],
    () => true,
  );
  return withoutBatching(withGatewayDependencies(mounted, verticalPascal));
};

const patchManifest = (source: string, names: ChannelIngressGroupNames): string => {
  const imported = addSlotEntry(
    source,
    MODULE_MANIFEST_IMPORT_SLOT_START,
    MODULE_MANIFEST_IMPORT_SLOT_END,
    `import { ${names.pascal}ChannelApi } from '${names.contractsPackage}/${names.group}';`,
  );
  return insertSortedSlot(
    imported,
    MODULE_MANIFEST_API_SLOT_START,
    MODULE_MANIFEST_API_SLOT_END,
    [`'${names.group}': ${names.pascal}ChannelApi,`],
    () => true,
  );
};

const patchRegistration = (source: string, group: string): string =>
  insertSortedSlot(
    source,
    MODULE_REGISTRATION_API_SLOT_START,
    MODULE_REGISTRATION_API_SLOT_END,
    [`'${group}': () => import('./api/ingress/${group}-ingress.ts'),`],
    () => true,
  );

const requireChannels = (channels: readonly string[]) =>
  channels.length > 0 &&
  new Set(channels).size === channels.length &&
  channels.every((channel) => CHANNELS.some((candidate) => candidate === channel))
    ? Effect.succeed(channels)
    : Effect.fail(scaffoldFailure('channels must be a distinct, non-empty list of B2C and B2B'));

/** `name=METHOD:path`; path segments are literal words or `:name` selectors, never `.` or `..`. */
const endpointSpecification = /^(?<name>[^=]*)=(?<method>GET|POST|PUT):(?<path>.*)$/u;
const endpointName = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;
const endpointPathSegment = /^(?:[a-z0-9-]+|:[a-z][A-Za-z0-9]*)$/u;

const requireEndpoints = Effect.fn('ChannelIngressScaffold.endpoints')(function* requireEndpoints(
  specifications: readonly string[],
) {
  const endpoints = yield* Effect.forEach(
    specifications,
    (specification) => {
      const { method, name, path } = endpointSpecification.exec(specification)?.groups ?? {};
      return (method === 'GET' || method === 'POST' || method === 'PUT') &&
        name !== undefined &&
        endpointName.test(name) &&
        path !== undefined &&
        path.split('/').every((segment) => endpointPathSegment.test(segment))
        ? Effect.succeed<ChannelIngressEndpoint>({ method, name, path })
        : Effect.fail(scaffoldFailure(`endpoint '${specification}' must be name=<GET|POST|PUT>:<path>`));
    },
    { concurrency: 1 },
  );
  if (new Set(endpoints.map(({ name }) => name)).size !== endpoints.length) {
    return yield* scaffoldFailure('endpoint names must be distinct');
  }
  if (new Set(endpoints.map(({ method }) => method === 'GET')).size > 1) {
    return yield* scaffoldFailure('one group has one access class: either GET reads or POST and PUT changes');
  }
  return endpoints;
});

/** One group has one access path: customer endpoints behind the session handoff, or public reads. */
const requireGroupEndpoints = Effect.fn('ChannelIngressScaffold.groupEndpoints')(function* requireGroupEndpoints({
  endpoints: customer = [],
  publicEndpoints = [],
}: ChannelIngressScaffoldConfig) {
  if (customer.length > 0 && publicEndpoints.length > 0) {
    return yield* scaffoldFailure('one group has either customer endpoints or public endpoints');
  }
  if (publicEndpoints.length === 0) {
    return {
      access: customer.length === 0 ? ('public' as const) : ('customer' as const),
      endpoints: yield* requireEndpoints(customer),
    };
  }
  const endpoints = yield* requireEndpoints(publicEndpoints);
  if (endpoints.some(({ method }) => method !== 'GET')) {
    return yield* scaffoldFailure('a public endpoint is a GET read; a change needs a customer session');
  }
  return { access: 'public' as const, endpoints };
});

/** The group contract and the once-only boundary and request contracts live in the vertical's own public contract package. */
const planContractPackage = Effect.fn('ChannelIngressScaffold.contracts')(function* planContractPackage(
  workspaceRoot: string,
  vertical: OntosVerticalMetadata,
  names: ChannelIngressGroupNames,
) {
  const directory = `${vertical.slug}-contracts`;
  const packagePath = yield* pathIn(workspaceRoot, 'packages', directory, 'package.json');
  const packageSource = yield* readRequired(packagePath);
  const manifest = yield* Schema.decodeUnknownEffect(PackageSchema)(packageSource).pipe(
    Effect.mapError((cause) => scaffoldFailure('the public contract package manifest is invalid', cause)),
  );
  const problems = yield* readRequired(yield* pathIn(workspaceRoot, 'packages', directory, 'src', 'problems.ts'));
  if (manifest.name !== names.contractsPackage || !problems.includes('export const storefrontProblemSchemas')) {
    return yield* scaffoldFailure(
      `${names.contractsPackage} must declare the public problem schemas before a channel route is generated`,
    );
  }
  const contractPath = yield* pathIn(workspaceRoot, 'packages', directory, 'src', `${names.group}.ts`);
  const onceOnly = Effect.fnUntraced(function* onceOnlyContract(file: string, content: string) {
    return yield* createOrAcceptGeneratedMutationEffect(
      yield* pathIn(workspaceRoot, 'packages', directory, 'src', file),
      content,
      (current) => current.startsWith(channelBoundaryContractHeader(vertical.appId)),
    );
  });
  const boundary = yield* onceOnly('channel-boundary.ts', renderChannelBoundaryContract(vertical.appId));
  const request = yield* onceOnly('channel-request.ts', renderChannelRequestContract(vertical.appId));
  const exports = patchJsonObjectProperty(packageSource, [], 'exports', {
    ...manifest.exports,
    './channel-boundary': './src/channel-boundary.ts',
    './channel-request': './src/channel-request.ts',
    [`./${names.group}`]: `./src/${names.group}.ts`,
  });
  return {
    contractPath,
    mutations: [
      yield* createMutationEffect(
        contractPath,
        names.endpoints.length === 0 ? renderChannelIngressContract(names) : renderEndpointIngressContract(names),
      ),
      ...EffectArray.getSomes([boundary, request]),
      ...mutationOf(packagePath, packageSource, exports),
    ],
  };
});

const planOwnerDependencies = Effect.fn('ChannelIngressScaffold.dependencies')(function* planOwnerDependencies(
  workspaceRoot: string,
  vertical: OntosVerticalMetadata,
) {
  const tsconfigPath = yield* pathIn(workspaceRoot, 'verticals', vertical.slug, 'tsconfig.json');
  const tsconfigSource = yield* readRequired(tsconfigPath);
  const { include, references } = yield* Schema.decodeUnknownEffect(TsconfigSchema)(tsconfigSource).pipe(
    Effect.mapError((cause) => scaffoldFailure('the vertical tsconfig is invalid', cause)),
  );
  const known = new Set(references.map(({ path }) => path));
  const added = GATEWAY_REFERENCES.map((name) => `../../packages/${name}`).filter((path) => !known.has(path));
  const referenced =
    added.length === 0
      ? tsconfigSource
      : patchJsonObjectProperty(
          tsconfigSource,
          [],
          'references',
          [...known, ...added].toSorted().map((path) => ({ path })),
        );
  // The server guard is typechecked with the rest of the unit.
  const tsconfig =
    include === undefined || include.includes('server')
      ? referenced
      : patchJsonObjectProperty(referenced, [], 'include', [...include, 'server']);
  const dependencies = yield* tryScaffold('failed to add the channel gateway dependencies', () =>
    withExactDependencies(vertical, GATEWAY_DEPENDENCIES),
  );
  return [...(dependencies === undefined ? [] : [dependencies]), ...mutationOf(tsconfigPath, tsconfigSource, tsconfig)];
});

/** The mounted composition: HTTP contract, runtime, manifest and private registration, patched together. */
const planComposition = Effect.fn('ChannelIngressScaffold.composition')(function* planComposition(
  workspaceRoot: string,
  vertical: OntosVerticalMetadata,
  names: ChannelIngressGroupNames,
  sharedApiSource: string,
) {
  const sharedApiPath = yield* pathIn(workspaceRoot, 'verticals', vertical.slug, 'shared', 'api.ts');
  const runtimePath = yield* pathIn(workspaceRoot, 'verticals', vertical.slug, 'api', 'index.ts');
  const runtimeSource = yield* readRequired(runtimePath);
  const patched = yield* tryScaffold('failed to mount the channel route', () => ({
    manifest: patchManifest(vertical.manifestContent, names),
    registration: patchRegistration(vertical.registrationContent, names.group),
    runtime: patchApiRuntime(runtimeSource, names, toPascalCase(vertical.slug)),
    sharedApi: patchSharedApi(sharedApiSource, names),
  }));
  return [
    ...mutationOf(sharedApiPath, sharedApiSource, patched.sharedApi),
    ...mutationOf(runtimePath, runtimeSource, patched.runtime),
    ...mutationOf(vertical.manifestPath, vertical.manifestContent, patched.manifest),
    ...mutationOf(vertical.registrationPath, vertical.registrationContent, patched.registration),
  ];
});

const planChannelIngressScaffold = Effect.fn('ChannelIngressScaffold.plan')(function* planChannelIngress(
  workspaceRoot: string,
  config: ChannelIngressScaffoldConfig,
) {
  const group = yield* tryScaffold('route group name is invalid', () =>
    requireCanonicalSlug(config.routeGroup, 'route group'),
  );
  const channels = yield* requireChannels(config.channels);
  const vertical = yield* discoverOntosModuleEffect(workspaceRoot, config.vertical);
  const apiDirectory = ['verticals', vertical.slug, 'api'] as const;
  const routes = yield* readRequired(yield* pathIn(workspaceRoot, ...apiDirectory, 'ingress', 'channel-routes.ts'));
  const { access, endpoints } = yield* requireGroupEndpoints(config);
  const declared = endpoints.length === 0 ? ['read'] : endpoints.map(({ name }) => name);
  const undeclared = declared.find((name) => !routes.includes(`'${group}.${name}':`));
  if (undeclared !== undefined) {
    return yield* scaffoldFailure(
      `api/ingress/channel-routes.ts must declare '${group}.${undeclared}' before it is generated`,
    );
  }
  const sharedApi = yield* readRequired(yield* pathIn(workspaceRoot, 'verticals', vertical.slug, 'shared', 'api.ts'));
  const apiRoot = governedApiBinding(sharedApi);
  if (apiRoot === undefined) {
    return yield* scaffoldFailure('shared/api.ts is not bound to a generated HTTP composition root');
  }
  const names: ChannelIngressGroupNames = {
    access,
    apiRoot,
    camel: toCamelCase(group),
    channels,
    contractsPackage: `@app/${vertical.slug}-contracts`,
    endpoints,
    group,
    moduleId: vertical.moduleId,
    pascal: toPascalCase(group),
  };
  const handlersPath = yield* pathIn(workspaceRoot, ...apiDirectory, 'ingress', `${group}-ingress.ts`);
  const adapterPath = yield* pathIn(workspaceRoot, ...apiDirectory, 'ingress', 'channel-gateway.ts');
  const adapter = yield* createOrAcceptGeneratedMutationEffect(
    adapterPath,
    renderChannelGatewayAdapter({ appId: vertical.appId, contractsPackage: names.contractsPackage }),
    (current) => current.startsWith(channelIngressAdapterHeader(vertical.appId)),
  );
  const serverPath = yield* pathIn(workspaceRoot, 'verticals', vertical.slug, 'server', 'modern.server.ts');
  const server = yield* createOrUpdateOwnedGeneratedMutationEffect(
    serverPath,
    renderChannelIngressServer(vertical.appId, yield* serverGuardChanges(serverPath, vertical.appId, names.endpoints)),
    (current) => current.startsWith(channelIngressServerHeader(vertical.appId)),
  );
  const handlers = yield* createMutationEffect(
    handlersPath,
    names.endpoints.length === 0 ? renderChannelIngressHandlers(names) : renderEndpointIngressHandlers(names),
  );
  const contracts = yield* planContractPackage(workspaceRoot, vertical, names);
  return {
    mutations: [
      handlers,
      ...EffectArray.getSomes([adapter, server]),
      ...contracts.mutations,
      ...(yield* planOwnerDependencies(workspaceRoot, vertical)),
      ...(yield* planComposition(workspaceRoot, vertical, names, sharedApi)),
    ],
    result: { adapterPath, contractPath: contracts.contractPath, handlersPath },
  } satisfies ScaffoldPlan<ChannelIngressScaffoldResult>;
});

export default createCodesmithGenerator(planChannelIngressScaffold);
