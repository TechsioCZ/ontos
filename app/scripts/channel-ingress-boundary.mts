/**
 * The governed seam of a channel edge (ADR-0034, ADR-0037). A public route exists only as an endpoint of the HttpApi
 * definition in the unit's contract package: a versioned `/storefront/v<n>/` path, behind the channel boundary, with
 * its facts stated by its group's `storefrontEndpoints` annotation. Each group is handled in one of the gateway
 * adapter's forms behind the channel boundary, and mounted by the HTTP composition, the manifest and the registration.
 * The one other group is the public documentation of the definition, served from the contract package's generator. A change method
 * (POST, PUT, PATCH, DELETE) is published only by a `write` entrypoint, except a question (ADR-0037, decision 8,
 * proposed): a `POST` with a body and no query in a group handled only by `publicRead`. The runtime serves no batch endpoint, and the
 * pinned server guard keeps a body only for a published change. The unit holds no data and runs no Core Action or Read.
 */

import { Array as EffectArray, Order } from 'effect';

import { matchingDelimiter, toCamelCase, toPascalCase } from './boundary-source-structure.mts';
import { CHANNEL_JSON_BODY_SEAM, renderChannelEdgeServerGuard } from './channel-edge-server-guard.mts';
import { governedApiBinding } from './generated-governed-http-boundary.mts';
import { maskNonCode } from './scaffolding/shared.mts';

const GATEWAY_ADAPTER = 'api/ingress/channel-gateway.ts';
const RUNTIME_ENTRY = 'api/index.ts';
const SHARED_API = 'shared/api.ts';
const HANDLER_FORMS = new Set(['customerAction', 'customerRead', 'publicAction', 'publicRead']);
/** The forms that change something: a customer's change, or a visitor's made with the storefront's credential. */
const CHANGE_FORMS = new Set(['customerAction', 'publicAction']);
const ingressFile = /^api\/ingress\/(?<group>[a-z0-9]+(?:-[a-z0-9]+)*)-ingress\.ts$/u;
const productionFile = /^(?:api|shared|src)\/.*\.tsx?$|^vertical\.[a-z-]+\.ts$/u;
const importSpecifier = /(?:\bfrom\s*|\b(?:import|require)\s*\(\s*|^[\t ]*import\s+)['"](?<specifier>[^'"]+)['"]/gmu;
const forbiddenLibraries = /^(?:drizzle-orm|drizzle-kit|@effect\/sql[a-z-]*|pg)(?:\/|$)/u;
const forbiddenCoreSubpaths = /^@app\/core-runtime\/(?:db|actions|reads|outbox|operations)(?:\/|$)/u;
const forbiddenCoreNames =
  /\b(?:ActionRuntime|CoreDatabase|ReadRuntime|defineAction|defineRead|makeActionRuntimeLive|makeReadRuntimeLive|makeTestActionRuntime|makeTestReadRuntime)\b/u;
/** A namespace, star or dynamic import hides which Core names a file takes, so only named imports are allowed. */
const wholeCoreImports = [
  /\b(?:import|export)\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\*[^;'"`]*['"`]@app\/core-runtime/u,
  /\b(?:import|require)\s*\(\s*['"`]@app\/core-runtime/u,
];
const coreImport = /\b(?:import|export)\b[^;]*?\bfrom\s*['"]@app\/core-runtime[^'"]*['"];/gu;
const gatewayImport = /import\s*\{(?<names>[^}]*)\}\s*from\s*'\.\/channel-gateway\.ts';/gu;
const routeAddition = /\.\s*add(?:HttpApi)?\s*(?:<[^()]*>\s*)?\(/u;
const foundationRoute =
  /HttpApi\.make\(\s*'[A-Za-z]+'\s*\)\.add\(\s*HttpApiGroup\.make\(\s*'foundation'\s*\)\.add\(\s*HttpApiEndpoint\.get\(\s*'readiness'/u;
const batchingDisabled =
  /\bdefineEffectBff\(\{\s*api: (?<api>\w+),\s*dataPlatform: \{ batch: \{ enabled: false \} \},\s*(?:interceptRequest: leaveJsonBodyToHttpApi,\s*)?layer: HttpApiBuilder\.layer\(\k<api>\)/u;
/** The Storefront API documentation, generated from the mounted API by the contract package, at the unit's prefix. */
const documentationLive = /\bstorefrontDocumentationLive\(\s*(?<api>\w+)\s*,\s*(?<contract>\w+)\.apiPrefix\s*\),?/gu;
const DOCUMENTATION_API = 'StorefrontDocumentationApi';
/** The documentation group answers its two routes with the contract package's generated answers, and nothing else. */
const documentationHandlers =
  /HttpApiBuilder\.group\((?<api>\w+),'storefront-documentation',\(handlers\)=>handlers\.handle\('openapi',\(\)=>storefrontOpenApiResponse\)\.handle\('docs',\(\)=>storefrontSwaggerResponse\),?\)/gu;

const effectImport = /\bimport \{(?<names>[^{}]*)\} from 'effect';/gu;
const importClause = /\bimport \{[^{}]*\} from\b/gu;

const withoutComments = (source: string): string => source.replaceAll(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/gu, '');
const condensed = (source: string): string => source.replaceAll(/\s+/gu, '');

interface ChannelUnit {
  readonly appId: string;
  readonly files: ReadonlyMap<string, string>;
  readonly source: (relative: string) => string;
  readonly sources: ReadonlyMap<string, string>;
}

const channelUnit = (sources: ReadonlyMap<string, string>, verticalPath: string, appId: string): ChannelUnit => {
  const prefix = `${verticalPath}/`;
  const files = new Map(
    [...sources].flatMap(([file, source]) =>
      file.startsWith(prefix) ? [[file.slice(prefix.length), source] as const] : [],
    ),
  );
  return { appId, files, source: (relative) => files.get(relative) ?? '', sources };
};

const groupsOf = (unit: ChannelUnit): readonly string[] =>
  EffectArray.sort(
    [...unit.files.keys()].flatMap((file) => ingressFile.exec(file)?.groups?.['group'] ?? []),
    Order.String,
  );

/** Whether the unit carries any artifact of the channel seam, complete or not. */
export const hasChannelIngress = (sources: ReadonlyMap<string, string>, verticalPath: string): boolean => {
  const unit = channelUnit(sources, verticalPath, '');
  return groupsOf(unit).length > 0 || unit.files.has(GATEWAY_ADAPTER);
};

const occurrences = (code: string, pattern: RegExp): number => [...code.matchAll(pattern)].length;

/**
 * Demo-only: the demo storefronts' owner relay (`shared/demo-owner-requests.ts`) lives outside the Storefront API
 * definition, so it is no channel group. The edge is judged without it; the relay itself must mount its one group
 * behind `storefrontChannelBoundaryLive`, as every channel group is.
 */
const DEMO_OWNER_RELAY = {
  api: 'DemoOwnerRequestsApi',
  contract: 'shared/demo-owner-requests.ts',
  ingress: 'api/ingress/demo-owner-requests-ingress.ts',
  live: 'demoOwnerRequestsChannelIngressLive',
} as const;
const DEMO_OWNER_RELAY_LINES = new Map([
  [
    SHARED_API,
    [`import { ${DEMO_OWNER_RELAY.api} } from './demo-owner-requests.ts';`, `.addHttpApi(${DEMO_OWNER_RELAY.api})`],
  ],
  [
    RUNTIME_ENTRY,
    [
      `import { ${DEMO_OWNER_RELAY.live} } from './ingress/demo-owner-requests-ingress.ts';`,
      `${DEMO_OWNER_RELAY.live},`,
    ],
  ],
]);
const withoutDemoOwnerRelay = (unit: ChannelUnit) => {
  if (!unit.files.has(DEMO_OWNER_RELAY.contract) && !unit.files.has(DEMO_OWNER_RELAY.ingress)) {
    return { unit, violations: [] };
  }
  const ingress = condensed(withoutComments(unit.source(DEMO_OWNER_RELAY.ingress)));
  const violations =
    unit.files.has(DEMO_OWNER_RELAY.contract) &&
    occurrences(ingress, /HttpApiBuilder\.group\(/gu) === 1 &&
    ingress.includes(`Layer.provide(storefrontChannelBoundaryLive(`)
      ? []
      : [
          `${DEMO_OWNER_RELAY.ingress} must mount the demo owner relay's one group behind storefrontChannelBoundaryLive`,
        ];
  const files = new Map(
    [...unit.files].flatMap(([file, source]) => {
      if (file === DEMO_OWNER_RELAY.contract || file === DEMO_OWNER_RELAY.ingress) {
        return [];
      }
      const relayLines = DEMO_OWNER_RELAY_LINES.get(file);
      return [
        [
          file,
          relayLines === undefined
            ? source
            : source
                .split('\n')
                .filter((line) => !relayLines.includes(line.trim()))
                .join('\n'),
        ],
      ];
    }),
  );
  const relayed: ChannelUnit = { ...unit, files, source: (relative) => files.get(relative) ?? '' };
  return { unit: relayed, violations };
};

/**
 * The name is the gateway adapter's own export: imported from it unaliased, and appearing nowhere else but in its
 * governed use, so nothing can redeclare, shadow or replace it.
 */
const isGatewayBinding = (code: string, name: string, use: string): boolean =>
  [...code.matchAll(gatewayImport)].some(({ groups }) =>
    (groups?.['names'] ?? '').split(',').some((imported) => imported.trim() === name),
  ) &&
  occurrences(code, new RegExp(String.raw`\b${name}\b`, 'gu')) ===
    occurrences(code, new RegExp(String.raw`${use}${name}\s*\(`, 'gu')) + 1;

/** The access class a group's handlers declare: `write` for changes, `read` otherwise. */
const declaredAccessOf = (source: string): string | undefined =>
  /defineTenantModuleEntrypoint\(\{\s*access: '(?<access>[a-z]+)'/u.exec(withoutComments(source))?.groups?.['access'];

const handlerCalls = (code: string) => [
  ...code.matchAll(/\.handle(?<raw>Raw)?\s*\(\s*'[^']*'\s*,\s*(?<form>\w+)(?<call>\s*\(\s*\{\s*channels:\s*\[)?/gu),
];

/** The gateway forms a group's handlers are written in. */
const handlerFormsOf = (code: string): readonly string[] =>
  handlerCalls(code).flatMap(({ groups }) => {
    const form = groups?.['form'] ?? '';
    return HANDLER_FORMS.has(form) ? [form] : [];
  });

const handlerViolations = (source: string, group: string, moduleId: string): readonly string[] => {
  const code = withoutComments(source);
  const violations: string[] = [];
  const handled = handlerCalls(code);
  const forms = handlerFormsOf(code);
  const handlers = handled.every(
    ({ groups }) =>
      groups?.['raw'] === undefined && HANDLER_FORMS.has(groups?.['form'] ?? '') && groups?.['call'] !== undefined,
  );
  if (handled.length === 0 || !handlers || occurrences(code, /\.handle(?:Raw)?\s*\(/gu) !== handled.length) {
    violations.push(
      `api/ingress/${group}-ingress.ts handlers must be publicRead, publicAction, customerRead or customerAction with declared channels`,
    );
  }
  if (
    !forms.every((form) => isGatewayBinding(code, form, String.raw`\.handle\(\s*'[^']*'\s*,\s*`)) ||
    !isGatewayBinding(code, 'storefrontChannelBoundaryLive', String.raw`Layer\.provide\(\s*`)
  ) {
    violations.push(
      `api/ingress/${group}-ingress.ts must use its handler forms and storefrontChannelBoundaryLive as imported from ./channel-gateway.ts, never redeclared`,
    );
  }
  // A change is a write of this module and a read is not: one group declares exactly the class its forms have.
  const changes = forms.some((form) => CHANGE_FORMS.has(form));
  const access = changes ? 'write' : 'read';
  const declaredAccess = declaredAccessOf(source);
  const mixed = changes && forms.some((form) => !CHANGE_FORMS.has(form));
  if (mixed || (declaredAccess !== undefined && declaredAccess !== access)) {
    violations.push(
      `api/ingress/${group}-ingress.ts must declare one access class: write for customerAction or publicAction, read otherwise`,
    );
  }
  const moduleKey = moduleId.replaceAll('.', String.raw`\.`);
  const entrypoint = new RegExp(
    String.raw`defineTenantModuleEntrypoint\(\{\s*access: '(?:read|write)',\s*authorization: \{ kind: 'authenticated_principal' \},\s*entrypointKey: '${moduleKey}\.api\.${group}',\s*moduleKey: '${moduleKey}',\s*role: 'api',?\s*\}\)`,
    'u',
  );
  if (!entrypoint.test(code) || !/storefrontChannelBoundaryLive\s*\(/u.test(code)) {
    violations.push(
      `api/ingress/${group}-ingress.ts must declare its tenant api entrypoint and run behind storefrontChannelBoundaryLive`,
    );
  }
  return violations;
};

interface DefinedEndpoint {
  /** Whether the endpoint declares a request body and no query: the only shape a question may have. */
  readonly bodyOnly: boolean;
  readonly method: string;
  readonly name: string;
  readonly path: string;
  /** Whether the endpoint is declared in the endpoints its group adds and states facts for. */
  readonly stated: boolean;
}

const endpointCall = /\bHttpApiEndpoint\.(?<method>[a-z]+)\s*\(/gu;
const endpointArguments = /^\(\s*'(?<name>[^']*)'\s*,\s*'(?<path>[^']*)'/u;
/** The group adds one list of endpoints, and states their facts by name from that same list. */
const addedEndpoints = /\.\s*add\s*\(\s*\.\.\.(?<endpoints>[A-Za-z_$][\w$]*)\s*\)/u;
const factsOf = (endpoints: string): RegExp =>
  new RegExp(String.raw`\.\s*annotateMerge\s*\(\s*storefrontEndpoints\s*\(\s*${endpoints}\s*,\s*\{`, 'u');

/** Where the list of endpoints the group states facts for is declared, as `const <name> = [...] as const`. */
const statedRange = (masked: string): readonly [number, number] | undefined => {
  const endpoints = addedEndpoints.exec(masked)?.groups?.['endpoints'];
  const declaration =
    endpoints === undefined || !factsOf(endpoints).test(masked)
      ? undefined
      : new RegExp(String.raw`\bconst\s+${endpoints}\s*=\s*\[`, 'u').exec(masked);
  if (declaration === null || declaration === undefined) {
    return undefined;
  }
  const open = declaration.index + declaration[0].length - 1;
  const close = matchingDelimiter(masked, open, '[', ']');
  return close === undefined || !/^\s*as\s+const\b/u.test(masked.slice(close + 1)) ? undefined : [open, close];
};

/**
 * Every endpoint a group contract declares, with whether it is in the list of endpoints its group adds and states
 * facts for with `storefrontEndpoints`; the facts then name exactly those endpoints, or the contract does not compile.
 * Strings and comments are masked first, so neither can open, close or imitate a call.
 */
const definedEndpoints = (source: string): readonly DefinedEndpoint[] => {
  const masked = maskNonCode(source);
  const range = statedRange(masked);
  return [...masked.matchAll(endpointCall)].map((match) => {
    const open = match.index + match[0].length - 1;
    const close = matchingDelimiter(masked, open, '(', ')') ?? masked.length;
    const stated = endpointArguments.exec(source.slice(open, close + 1))?.groups;
    const options = masked.slice(open, close + 1);
    return {
      bodyOnly: /\bpayload\s*:/u.test(options) && !/\bquery\s*:/u.test(options),
      method: (match.groups?.['method'] ?? '').toUpperCase(),
      name: stated?.['name'] ?? '',
      path: stated?.['path'] ?? '',
      stated: range !== undefined && match.index > range[0] && close < range[1],
    };
  });
};

const CHANGE_METHODS = new Set(['DELETE', 'PATCH', 'POST', 'PUT']);

/**
 * A question (ADR-0037, decision 8, proposed) reads and changes nothing: a `POST` whose whole question is its body, in a
 * `read` group whose every handler is `publicRead`.
 */
const isQuestion = (endpoint: DefinedEndpoint, ingress: string): boolean => {
  const forms = handlerFormsOf(withoutComments(ingress));
  return (
    endpoint.method === 'POST' &&
    endpoint.bodyOnly &&
    declaredAccessOf(ingress) === 'read' &&
    forms.length > 0 &&
    forms.every((form) => form === 'publicRead')
  );
};

const contractViolations = (unit: ChannelUnit, group: string): readonly string[] => {
  const file = `packages/${unit.appId}-contracts/src/${group}.ts`;
  const source = unit.sources.get(file) ?? '';
  const endpoints = definedEndpoints(source);
  const violations: string[] = [];
  if (endpoints.length === 0 || !/\.middleware\(\s*StorefrontChannelBoundary\s*\)/u.test(withoutComments(source))) {
    violations.push(`${file} must define the group's endpoints behind StorefrontChannelBoundary`);
  }
  for (const endpoint of endpoints) {
    const name = endpoint.name === '' ? '(unnamed)' : `'${endpoint.name}'`;
    const label = `${file}: ${endpoint.method} ${name}`;
    if (!/^\/storefront\/v[1-9]\d*\//u.test(endpoint.path)) {
      violations.push(`${label} must have a literal /storefront/v<n>/ path`);
    }
    if (!endpoint.stated) {
      violations.push(
        `${label} must be one of the group's endpoints, stated with .annotateMerge(storefrontEndpoints(<endpoints>, {...}))`,
      );
    }
    const ingress = unit.source(`api/ingress/${group}-ingress.ts`);
    if (
      CHANGE_METHODS.has(endpoint.method) &&
      declaredAccessOf(ingress) !== 'write' &&
      !isQuestion(endpoint, ingress)
    ) {
      violations.push(
        `${label} is a change, so api/ingress/${group}-ingress.ts must declare a write entrypoint; only a POST question with a body and no query is read by publicRead alone`,
      );
    }
  }
  return violations;
};

const compositionViolations = (unit: ChannelUnit, groups: readonly string[]): readonly string[] => {
  const violations: string[] = [];
  const sharedApi = withoutComments(unit.source(SHARED_API));
  const added = [...sharedApi.matchAll(/\.addHttpApi\((?<api>[^()]*)\)/gu)].map(({ groups: match }) =>
    (match?.['api'] ?? '').trim(),
  );
  const additions = EffectArray.sort(
    added.filter((api) => api !== `${toCamelCase(unit.appId)}FoundationApi` && api !== DOCUMENTATION_API),
    Order.String,
  );
  const documented = added.includes(DOCUMENTATION_API);
  const expected = EffectArray.sort(
    groups.map((group) => `${toPascalCase(group)}ChannelApi`),
    Order.String,
  );
  const imported = groups.every((group) =>
    new RegExp(
      String.raw`import \{ ${toPascalCase(group)}ChannelApi \} from '@app/${unit.appId}-contracts/${group}';`,
      'u',
    ).test(sharedApi),
  );
  const documentationImported = new RegExp(
    String.raw`import \{ ${DOCUMENTATION_API} \} from '@app/${unit.appId}-contracts/openapi';`,
    'u',
  ).test(sharedApi);
  if (
    additions.join(',') !== expected.join(',') ||
    !imported ||
    added.filter((api) => api === DOCUMENTATION_API).length > 1 ||
    documented !== documentationImported ||
    occurrences(sharedApi, /HttpApiEndpoint\./gu) !== 1 ||
    !/HttpApiEndpoint\.get\(\s*'readiness'/u.test(sharedApi)
  ) {
    violations.push(
      "shared/api.ts may add only readiness, the channel groups of this unit and its contract package's documentation",
    );
  }
  const runtime = withoutComments(unit.source(RUNTIME_ENTRY));
  const documentationGroups = [...condensed(runtime).matchAll(documentationHandlers)];
  if (
    occurrences(runtime, /HttpApiBuilder\.group\(/gu) !== 1 + documentationGroups.length ||
    documentationGroups.length !== (documented ? 1 : 0) ||
    documentationGroups.some(({ groups: match }) => match?.['api'] !== `${toCamelCase(unit.appId)}Api`) ||
    !groups.every((group) => new RegExp(String.raw`^\s*${toCamelCase(group)}ChannelIngressLive,`, 'mu').test(runtime))
  ) {
    violations.push(
      'api/index.ts must mount exactly readiness, every channel ingress and the documentation its API adds',
    );
  }
  const documentation = [...runtime.matchAll(documentationLive)];
  if (
    documentation.length !== (documented ? 1 : 0) ||
    documentation.some(
      ({ groups: match }) =>
        match?.['api'] !== `${toCamelCase(unit.appId)}Api` ||
        match['contract'] !== `${toCamelCase(unit.appId)}ApiContract`,
    )
  ) {
    violations.push('api/index.ts may document only its own mounted API, once, at its own mount prefix');
  }
  const manifest = withoutComments(unit.source('vertical.manifest.ts'));
  const registration = withoutComments(unit.source('vertical.registration.ts'));
  for (const group of groups) {
    if (
      !new RegExp(String.raw`'?${group}'?: ${toPascalCase(group)}ChannelApi,`, 'u').test(manifest) ||
      !registration.includes(`import('./api/ingress/${group}-ingress.ts')`)
    ) {
      violations.push(`the ${group} channel group must be declared by the manifest and the private registration`);
    }
  }
  return violations;
};

/** Whether the file adds a group or endpoint anywhere but in the readiness foundation and the governed slot. */
const addsRoutes = (file: string, code: string): boolean => {
  if (file === SHARED_API) {
    const composed = code.replace(foundationRoute, '').replaceAll(/\.addHttpApi\(\s*[A-Za-z0-9]+\s*\)/gu, '');
    return routeAddition.test(composed);
  }
  // Effect's own service context is the one unrelated `add` a channel edge needs.
  const effectContext = [...code.matchAll(effectImport)].some(({ groups }) =>
    /\bContext\b/u.test(groups?.['names'] ?? ''),
  );
  return routeAddition.test(effectContext ? code.replaceAll(/\bContext\.add\(/gu, '(') : code);
};

/** `HttpApiBuilder` mounts handlers, so it appears only where one group is mounted, and never under another name. */
const mountsElsewhere = (file: string, code: string, groups: readonly string[]): boolean => {
  const mounting = file === RUNTIME_ENTRY || groups.some((group) => file === `api/ingress/${group}-ingress.ts`);
  // The runtime definition's own `HttpApiBuilder.layer` is the one other use, in the entry only.
  const entry = file === RUNTIME_ENTRY ? code.replace(batchingDisabled, '') : code;
  const governed = mounting
    ? entry
        .replaceAll('HttpApiBuilder.group(', '(')
        .replaceAll(importClause, (clause) => clause.replaceAll(/\bHttpApiBuilder\b(?!\s+as\b)/gu, ''))
    : code;
  return /\bHttpApiBuilder\b/u.test(governed);
};

/** Ways around the governed composition: another route or mount, or the whole Core runtime under one name. */
const bypassViolations = (file: string, code: string, groups: readonly string[]): readonly string[] => [
  ...(addsRoutes(file, code) ? [`${file} adds a group or endpoint outside the governed composition`] : []),
  ...(mountsElsewhere(file, code, groups)
    ? [`${file} uses HttpApiBuilder other than to mount readiness or a channel group`]
    : []),
  ...(/\bhandleAll\b/u.test(code) ? [`${file} must not register handlers with handleAll`] : []),
  ...(wholeCoreImports.some((pattern) => pattern.test(code))
    ? [`${file} takes the whole of @app/core-runtime; import the names it uses`]
    : []),
];

/** A request hook runs before admission, so the only one allowed is the pinned JSON body seam, declared and used once. */
const interceptsOtherwise = (runtime: string): boolean =>
  /\binterceptRequest\b/u.test(runtime) &&
  (occurrences(runtime, /\binterceptRequest\b/gu) !== 1 ||
    !/\binterceptRequest: leaveJsonBodyToHttpApi,/u.test(runtime) ||
    occurrences(runtime, /\bleaveJsonBodyToHttpApi\b/gu) !== 2 ||
    !condensed(runtime).includes(condensed(CHANNEL_JSON_BODY_SEAM)));

/** What runs before route admission: no batch endpoint, and no request body ever reaches the framework. */
const requestSurfaceViolations = (unit: ChannelUnit): readonly string[] => {
  const runtime = withoutComments(unit.source(RUNTIME_ENTRY));
  const batching =
    !batchingDisabled.test(runtime) ||
    /\bassembleEffectBffRuntime\b/u.test(runtime) ||
    occurrences(runtime, /\bdefineEffectBff\(/gu) !== 1 ||
    occurrences(runtime, /\bdataPlatform\b/gu) !== 1 ||
    /\bdataPlatform\b/u.test(withoutComments(unit.source('modern.config.ts')));
  const serverFiles = [...unit.files.keys()].filter((file) => file.startsWith('server/'));
  // The guard reads the published changes from the unit's own composition root.
  const apiRoot = governedApiBinding(unit.source(SHARED_API));
  const guarded =
    apiRoot !== undefined &&
    serverFiles.join(',') === 'server/modern.server.ts' &&
    unit.source('server/modern.server.ts') === renderChannelEdgeServerGuard(unit.appId);
  return [
    ...(batching ? ['api/index.ts must serve no batch endpoint: dataPlatform.batch.enabled stays false'] : []),
    ...(interceptsOtherwise(runtime)
      ? ['api/index.ts may intercept requests only with the pinned JSON body seam']
      : []),
    ...(guarded ? [] : ['server/modern.server.ts must be the only server file: the pinned drop of request bodies']),
  ];
};

/** A channel edge decides no business fact: it holds no data and runs no Core Action or Read. */
const isolationViolations = (unit: ChannelUnit, groups: readonly string[]): readonly string[] => {
  const violations: string[] = [];
  if ([...unit.files.keys()].some((file) => /^(?:drizzle|src\/database|src\/actions)\//u.test(file))) {
    violations.push('a channel edge owns no database schema, migration or Action');
  }
  for (const [file, source] of unit.files) {
    if (!productionFile.test(file)) {
      continue;
    }
    const code = withoutComments(source);
    violations.push(...bypassViolations(file, code, groups));
    if (file !== SHARED_API && /HttpApiEndpoint\.|HttpRouter\./u.test(code)) {
      violations.push(`${file} declares a route outside the unit's HttpApi definition in its contract package`);
    }
    for (const match of code.matchAll(importSpecifier)) {
      const specifier = match.groups?.['specifier'] ?? '';
      const allowedPackage =
        !specifier.startsWith('@app/') ||
        specifier === `@app/${unit.appId}/api` ||
        /^@app\/(?:core-runtime|shared-contracts|gateway-principal-verifier|[a-z0-9-]+-contracts)(?:\/|$)/u.test(
          specifier,
        );
      if (!allowedPackage || forbiddenLibraries.test(specifier) || forbiddenCoreSubpaths.test(specifier)) {
        violations.push(
          `${file} imports ${specifier}; a channel edge uses contract packages, the verifier and the Core gate only`,
        );
      }
    }
    const coreImports = [...code.matchAll(coreImport)].join('\n');
    if (forbiddenCoreNames.test(coreImports)) {
      violations.push(`${file} must not use a Core Action, Read or database runtime`);
    }
  }
  return violations;
};

/** Every way the unit's channel seam is incomplete or bypassed; empty only for a fully governed edge. */
export const channelIngressViolations = (
  sources: ReadonlyMap<string, string>,
  verticalPath: string,
  appId: string,
): readonly string[] => {
  const relay = withoutDemoOwnerRelay(channelUnit(sources, verticalPath, appId));
  const { unit } = relay;
  const groups = groupsOf(unit);
  const moduleId = /@ontos-module-id (?<moduleId>[a-z0-9.-]+)/u.exec(unit.source('vertical.manifest.ts'))?.groups?.[
    'moduleId'
  ];
  if (groups.length === 0 || moduleId === undefined) {
    return ['a channel edge needs a generated module contract and at least one channel group'];
  }
  const adapter = withoutComments(unit.source(GATEWAY_ADAPTER));
  const adapterExports = [
    'customerAction',
    'customerRead',
    'publicAction',
    'publicRead',
    'storefrontChannelBoundaryLive',
  ];
  return [
    ...relay.violations,
    ...(adapterExports.every((name) => new RegExp(String.raw`^export const ${name}\b`, 'mu').test(adapter))
      ? []
      : [`${GATEWAY_ADAPTER} must be the unit's gateway adapter: its handler forms and channel boundary`]),
    ...groups.flatMap((group) => [
      ...handlerViolations(unit.source(`api/ingress/${group}-ingress.ts`), group, moduleId),
      ...contractViolations(unit, group),
    ]),
    ...compositionViolations(unit, groups),
    ...requestSurfaceViolations(unit),
    ...isolationViolations(unit, groups),
  ];
};
