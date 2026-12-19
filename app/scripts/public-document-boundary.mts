/**
 * Hand-written HTTP routes of the module MicroVerticals (D27, #1736). A route somebody writes by hand is admitted only
 * when it is declared here, because nothing else in it says whether a caller without a credential reaches it.
 *
 * A public document boundary is the one declaration that admits such a caller. It serves documents under one prefix:
 * only its stated routes, `GET` as the only method that answers with anything, `If-None-Match` as the only request header
 * declared, no query and no request body, handled by its one server file.
 *
 * Every other hand-written contract file is listed with the routes it answers to a `GET`, `HEAD` or `OPTIONS`, so a new
 * contract file and a new reading route fail until they are declared. A generated file is admitted without a declaration
 * only for what the generators write: a `POST` of an Action, Read, report or search under `shared/apis/`.
 *
 * Every source a unit runs is read as a syntax tree with its imports resolved, so that a renamed, computed or re-exported
 * builder does not pass, and nothing but a contract adds a route: a raw router route, a server of its own, a middleware
 * or a request hook outside the reviewed files all fail. What is not read: routes that a shared package registers belong
 * to that package, and a file that copies the generator's header and writes a `POST` of the generator's shape is not told
 * apart from a generated one. Channel edges are not checked here: they publish through their own governed seam.
 */

import nodePath from 'node:path';

import { Predicate } from 'effect';
import type { Node as SyntaxNode } from 'oxc-parser';

import { matchingDelimiter } from './boundary-source-structure.mts';
import {
  accessedMember,
  CODE_FILE,
  forEachNode,
  isInType,
  memberChain,
  moduleBindings,
  moduleSpecifiers,
  unreadableLoads,
} from './module-bindings.mts';
import type { ModuleBinding, ModuleBindings } from './module-bindings.mts';
import { maskNonCode } from './scaffolding/shared.mts';

interface PublicDocumentBoundary {
  readonly contract: string;
  /** The exported HttpApi the contract file defines. */
  readonly definition: string;
  /** The group of that API, whose handlers only the server file may give. */
  readonly group: string;
  readonly prefix: string;
  readonly routes: ReadonlySet<string>;
  readonly server: string;
}

const PUBLIC_DOCUMENT_BOUNDARIES: ReadonlyMap<string, PublicDocumentBoundary> = new Map([
  // The published feeds and sitemaps of Channel Publication (#1736).
  [
    'verticals/channel-publication',
    {
      contract: 'shared/public-documents-api.ts',
      definition: 'PublicDocumentsApi',
      group: 'publicDocument',
      prefix: '/channel-publication/public/',
      routes: new Set([
        '/channel-publication/public/:publicKey',
        '/channel-publication/public/:publicKey/parts/:partName',
      ]),
      server: 'api/public-documents-server.ts',
    },
  ],
]);

/** The hand-written contract files, each with the routes it answers to a reading method. */
const DECLARED_HAND_WRITTEN_CONTRACTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    'verticals/catalog/src/products-admin/erp-offer.ts': [],
    'verticals/commerce-customer-context/shared/enrollment-command-recovery-api.ts': [],
    'verticals/commerce-customer-context/shared/invitation-acceptance/acceptance-api.ts': [],
    'verticals/commerce-customer-context/shared/portal-auth-verification.ts': [],
    'verticals/commerce-customer-context/shared/portal-auth/consent-api.ts': ['/api/portal-auth/customer-consent'],
    'verticals/commerce-customer-context/shared/portal-auth/enrollment-api.ts': [
      '/api/portal-auth/enrollment/:attemptId',
      '/api/portal-auth/enrollment/current',
    ],
    'verticals/commerce-customer-context/shared/portal-auth/mfa-api.ts': [],
    'verticals/commerce-customer-context/shared/portal-auth/password-change-api.ts': [],
    'verticals/commerce-customer-context/shared/portal-auth/profile-api.ts': ['/api/portal-auth/customer-profile'],
    'verticals/commerce-customer-context/shared/portal-auth/recovery-api.ts': [
      '/api/portal-auth/reset-password/:token',
      '/api/portal-auth/verify-email',
    ],
    'verticals/commerce-customer-context/shared/portal-auth/session-api.ts': [
      '/api/portal-auth/customer-account',
      '/api/portal-auth/customer-address-book',
      '/api/portal-auth/get-session',
    ],
    'verticals/commerce-customer-context/shared/portal-auth/step-up-api.ts': [],
    'verticals/communications/shared/provider-webhook-api.ts': [],
    'verticals/crm-activities/shared/apis/records.ts': [],
    'verticals/crm/shared/apis/records.ts': [],
    'verticals/facility-operations/src/ui/finance-reads.ts': [],
    'verticals/facility-operations/src/ui/ops-agenda/sales-source.ts': [],
    'verticals/finance-billing/src/routes/[lang]/finance/use-invoice-issuer.ts': ['/auth/session'],
    'verticals/legal-agreements/shared/apis/records.ts': [],
    'verticals/party-registry/shared/command-api.ts': [],
    'verticals/party-registry/shared/engagement-profile-api.ts': [],
    'verticals/party-registry/src/api/customer-segments-client.ts': [],
    'verticals/payment/shared/payment-gateway-relay.ts': [],
    'verticals/property-leasing/shared/apis/records.ts': [],
    'verticals/sales-pipeline/shared/apis/records.ts': [],
    // Generated, with the one reading route of its owner.
    'verticals/privacy/shared/apis/notice-presentation.ts': ['/notices/:noticeVersionId/presentation'],
  }).map(([file, routes]) => [file, new Set<string>(routes)]),
);

/*
 * The reviewed files that reach a request beside its contract: `middleware` states a router middleware, which then may
 * only add headers to an answer, and `requestHook` states the framework's request hook.
 */
const DECLARED_TRANSPORTS: ReadonlyMap<string, 'middleware' | 'requestHook'> = new Map([
  ['verticals/channel-publication/api/public-documents-server.ts', 'middleware'],
  ['verticals/commerce-search/api/index.ts', 'middleware'],
  ['verticals/communications/api/index.ts', 'requestHook'],
]);

const GENERATED_HEADER = '// @generated by OntOS Codesmith ';
const generatedContract = /^shared\/apis\/[^/]+\.ts$/u;
const GENERATED_ROUTE =
  /^(?:\/[a-z0-9.-]+)*\/(?:actions|reads|reports|search)\/[a-z0-9-]+(?:\/(?:execute-approved|resolve-commit))?$/u;
const declarationFile = /\.d\.[cm]?ts$/u;
/** The unit's own served code; the build configurations beside it load their plugins as the build tools ask. */
const servedSource = /^(?:api|shared|src)\//u;
/** Source that runs only as a test or a tool; it is read when a served source imports it. */
const unserved = /^(?:tests|scripts)\//u;
/** Directories the framework would serve beside the unit's one API. */
const servedBesideTheApi = /^(?:server|api\/lambda)\//u;
/** The packages that build routes and servers; `Cookies` builds neither. */
const httpModule =
  /^(?:effect\/(?:unstable\/)?http(?:-api|api)?|@modern-js\/bff-effect|@bleedingdev\/modern-js-bff-effect)(?:\/|$)/u;
const deepHttpModule = /^effect\/(?:unstable\/)?http(?:-api|api)?\/(?!Cookies$)/u;
const nodeServerModule = /^(?:node:)?(?:http|https|http2|net|tls)$/u;
/** The builders whose every use this rule reads, by the name they are exported under. */
const BUILDERS: ReadonlySet<string> = new Set([
  'HttpApiBuilder',
  'HttpApiEndpoint',
  'HttpEffect',
  'HttpRouter',
  'HttpServer',
  'HttpServerResponse',
]);
/** Builders that serve routes of their own beside a contract; no unit takes any of them. */
const ROUTE_ADDING: ReadonlySet<string> = new Set([
  'HttpApiScalar',
  'HttpApiSwagger',
  'HttpStaticServer',
  'McpServer',
  'RpcServer',
]);
const READING_METHODS: ReadonlySet<string> = new Set(['get', 'head', 'options']);
const CHANGING_METHODS: ReadonlySet<string> = new Set(['delete', 'patch', 'post', 'put']);
const READINESS_ROUTE = /^\/[a-z0-9-]+\/readiness$/u;
const PUBLIC_REQUEST_HEADERS = "{'if-none-match':Schema.optionalKey(Schema.String)}";
const RAW_ROUTE = 'a raw router route bypasses the HTTP contract; declare the route in one';
const CALLED_BY_NAME = 'HttpApiEndpoint must be called by name, so every hand-written route can be read';
const OWN_SERVER = 'a unit serves only its contract: it starts no server and builds no web handler of its own';

interface Endpoint {
  readonly call: SyntaxNode & { readonly type: 'CallExpression' };
  readonly method: string;
  /** Absent when the route is not a literal of this file. */
  readonly route: string | undefined;
}

interface Scanned {
  readonly bindings: ModuleBindings;
  readonly file: string;
  readonly relative: string;
  readonly source: string;
}

const condensed = (source: string): string => source.replaceAll(/\s+/gu, '');

const textOf = (node: SyntaxNode | null | undefined): string | undefined =>
  node?.type === 'Literal' && Predicate.isString(node.value) ? node.value : undefined;

const unwrappedType = (node: SyntaxNode | null | undefined): SyntaxNode | null | undefined =>
  node?.type === 'TSAsExpression' || node?.type === 'TSSatisfiesExpression' ? unwrappedType(node.expression) : node;

/** What a top-level `const` an identifier names holds. */
const constantOf = (bindings: ModuleBindings, identifier: SyntaxNode | null | undefined) => {
  const [binding] = identifier?.type === 'Identifier' ? (bindings.referenceOf.get(identifier)?.bindings ?? []) : [];
  const declarator = binding === undefined ? undefined : bindings.parents.get(binding.identifier);
  const declaration = declarator === undefined ? undefined : bindings.parents.get(declarator);
  return declarator?.type === 'VariableDeclarator' &&
    declaration?.type === 'VariableDeclaration' &&
    declaration.kind === 'const'
    ? unwrappedType(declarator.init)
    : undefined;
};

/** The call a reference takes as `Builder.member(…)`, with how the member was written. */
const memberCall = (bindings: ModuleBindings, identifier: SyntaxNode) => {
  const { members, outer } = memberChain(bindings, identifier);
  const [member] = members;
  const parent = bindings.parents.get(outer);
  const called = parent?.type === 'CallExpression' && parent.callee === outer;
  return members.length === 1 && member !== undefined && called && outer.type === 'MemberExpression'
    ? { call: parent, computed: outer.computed, member: accessedMember(outer) ?? member }
    : undefined;
};

const valueReferences = (bindings: ModuleBindings, binding: ModuleBinding) =>
  bindings.references.filter(
    (reference) => reference.bindings.includes(binding) && !isInType(bindings, reference.identifier),
  );

/** Whether a declaration takes a builder, or a whole module, out of sight: what it takes by name alone does not. */
const hidesBuilders = (node: SyntaxNode): boolean => {
  if (node.type === 'ImportDeclaration') {
    return node.specifiers.some(({ type }) => type !== 'ImportSpecifier');
  }
  return node.type === 'ExportNamedDeclaration'
    ? node.specifiers.some(
        ({ local }) => local.type !== 'Identifier' || BUILDERS.has(local.name) || ROUTE_ADDING.has(local.name),
      )
    : true;
};

/** What a source imports, re-exports or loads that would build a route out of this rule's sight. */
const loadViolations = ({ bindings }: Scanned): readonly string[] =>
  moduleSpecifiers(bindings).flatMap(({ node, specifier }) => {
    if (node.type === 'TSImportType') {
      return [];
    }
    const typeOnly =
      (node.type === 'ImportDeclaration' && node.importKind === 'type') ||
      ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.exportKind === 'type');
    if (typeOnly) {
      return [];
    }
    if (nodeServerModule.test(specifier)) {
      return [OWN_SERVER];
    }
    if (!httpModule.test(specifier)) {
      return [];
    }
    return hidesBuilders(node) || deepHttpModule.test(specifier)
      ? [
          `import what is used of ${specifier} by its name: a whole, deep, re-exported or loaded module hides its routes`,
        ]
      : [];
  });

const endpointViolationsOf = (
  bindings: ModuleBindings,
  binding: ModuleBinding,
  endpoints: Endpoint[],
): readonly string[] =>
  valueReferences(bindings, binding).flatMap(({ identifier }) => {
    const used = memberCall(bindings, identifier);
    if (used === undefined || used.computed || used.call.type !== 'CallExpression') {
      return [CALLED_BY_NAME];
    }
    const [, path] = used.call.arguments;
    const route =
      path === undefined || path.type === 'SpreadElement'
        ? undefined
        : (textOf(path) ?? textOf(constantOf(bindings, path)));
    endpoints.push({ call: used.call, method: used.member, route });
    return [];
  });

/** The one group handlers and the layer of a whole API are all a unit takes of the builder. */
const handlerViolations = (
  { bindings, relative }: Scanned,
  binding: ModuleBinding,
  boundary: PublicDocumentBoundary | undefined,
): readonly string[] =>
  valueReferences(bindings, binding).flatMap(({ identifier }) => {
    const used = memberCall(bindings, identifier);
    if (used === undefined || used.computed || used.call.type !== 'CallExpression') {
      return ['HttpApiBuilder must be called by name, so every handled group can be read'];
    }
    if (used.member === 'layer') {
      return [];
    }
    const [api, group] = used.call.arguments;
    const named = textOf(group?.type === 'SpreadElement' ? undefined : group);
    if (used.member !== 'group' || api?.type !== 'Identifier' || named === undefined) {
      return ['HttpApiBuilder.group names its API and its group where it is called'];
    }
    return boundary !== undefined && relative !== boundary.server && named === boundary.group
      ? [`only ${boundary.server} may handle the public documents`]
      : [];
  });

const builderViolations = (
  scanned: Scanned,
  boundary: PublicDocumentBoundary | undefined,
  endpoints: Endpoint[],
): readonly string[] => {
  const { bindings, file } = scanned;
  const transport = DECLARED_TRANSPORTS.get(file);
  return bindings.bindings.flatMap((binding): readonly string[] => {
    const name = binding.imported?.name;
    if (name !== undefined && ROUTE_ADDING.has(name)) {
      return valueReferences(bindings, binding).length === 0 ? [] : [`${name} serves routes beside the contract`];
    }
    if (name === undefined || !BUILDERS.has(name)) {
      return [];
    }
    if (name === 'HttpApiEndpoint') {
      return endpointViolationsOf(bindings, binding, endpoints);
    }
    if (name === 'HttpApiBuilder') {
      return handlerViolations(scanned, binding, boundary);
    }
    return valueReferences(bindings, binding).flatMap(({ identifier }) => {
      const used = memberCall(bindings, identifier);
      const member = used === undefined || used.computed ? undefined : used.member;
      if (name === 'HttpRouter') {
        return member === 'cors' || (member === 'middleware' && transport === 'middleware') ? [] : [RAW_ROUTE];
      }
      if (name === 'HttpServerResponse') {
        return transport !== 'middleware' || member === 'setHeader' || member === 'setHeaders'
          ? []
          : ['a file that states a router middleware builds no answer of its own'];
      }
      // `HttpEffect` and `HttpServer` turn an application into a served one.
      const { members } = memberChain(bindings, identifier);
      return members.some((taken) => taken.startsWith('toWebHandler') || taken.startsWith('serve')) ||
        members.length === 0
        ? [OWN_SERVER]
        : [];
    });
  });
};

/** A request hook or a hand-built answer where a transport was not reviewed for one. */
const transportViolations = ({ bindings, file }: Scanned): readonly string[] => {
  const transport = DECLARED_TRANSPORTS.get(file);
  const violations: string[] = [];
  forEachNode(bindings.program, (node) => {
    if (node.type === 'Property' && node.key.type === 'Identifier' && node.key.name === 'interceptRequest') {
      if (transport !== 'requestHook') {
        violations.push('a request hook answers beside the HTTP contract; only a reviewed file may state one');
      }
    } else if (
      transport === 'middleware' &&
      node.type === 'NewExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'Response'
    ) {
      violations.push('a file that states a router middleware builds no answer of its own');
    }
  });
  return violations;
};

/** Who may name the public documents' contract: its server, and the unit's API that adds it. */
const definitionViolations = (scanned: Scanned, boundary: PublicDocumentBoundary): readonly string[] => {
  const { bindings, file, relative } = scanned;
  if (relative === boundary.contract) {
    return [];
  }
  const elsewhere = `only ${boundary.server} may handle the public documents`;
  const contract = nodePath.posix.join(file.slice(0, file.length - relative.length), boundary.contract);
  const reexported = moduleSpecifiers(bindings).some(
    ({ node, specifier }) =>
      nodePath.posix.join(nodePath.posix.dirname(file), specifier) === contract &&
      ((node.type !== 'ImportDeclaration' && node.type !== 'TSImportType') ||
        (node.type === 'ImportDeclaration' && node.specifiers.some(({ type }) => type !== 'ImportSpecifier'))),
  );
  const named = bindings.bindings.flatMap((binding) =>
    binding.imported?.name === boundary.definition ? valueReferences(bindings, binding) : [],
  );
  const misused = named.some(({ identifier }) => {
    const parent = bindings.parents.get(identifier);
    if (parent?.type !== 'CallExpression' || parent.arguments[0] !== identifier) {
      return true;
    }
    if (relative === boundary.server) {
      return false;
    }
    return !(
      relative === 'shared/api.ts' &&
      parent.callee.type === 'MemberExpression' &&
      accessedMember(parent.callee) === 'addHttpApi'
    );
  });
  return reexported || misused ? [elsewhere] : [];
};

/** A public endpoint states the shared options of its method and its path parameters, and nothing besides. */
const statesOnlySharedOptions = ({ call, method }: Endpoint): boolean => {
  const options = call.arguments.at(2);
  if (options?.type !== 'ObjectExpression' || options.properties.length !== 2) {
    return false;
  }
  const [shared, params] = options.properties;
  return (
    shared?.type === 'SpreadElement' &&
    shared.argument.type === 'Identifier' &&
    shared.argument.name === (method === 'get' ? 'getOptions' : 'refusedMethod') &&
    params?.type === 'Property' &&
    params.key.type === 'Identifier' &&
    params.key.name === 'params' &&
    params.value.type === 'Identifier'
  );
};

const publicContractViolations = (
  source: string,
  endpoints: readonly Endpoint[],
  { prefix, routes }: PublicDocumentBoundary,
): readonly string[] => {
  const code = condensed(maskNonCode(source, true));
  const violations = endpoints.flatMap((endpoint) => {
    const { method, route } = endpoint;
    if (route === undefined || !route.startsWith(prefix) || !routes.has(route)) {
      return [`a public document boundary declares only its stated routes under ${prefix}`];
    }
    if (statesOnlySharedOptions(endpoint)) {
      return [];
    }
    return [
      method === 'get'
        ? 'a public GET states getOptions and its params, and nothing besides'
        : 'only GET may answer with anything on a public route; every other method is a fixed refusal',
    ];
  });
  const refusal = /constrefusedMethod=\{(?<body>[^;]*)\}asconst;/u.exec(code)?.groups?.['body'];
  if (refusal === undefined || refusal.includes('success') || refusal.includes('...')) {
    violations.push('a public document boundary must state refusedMethod as an error only');
  }
  const otherHeaders = [...code.matchAll(/(?<![\w-])headers:/gu)].some(
    ({ index }) => !code.startsWith(`headers:${PUBLIC_REQUEST_HEADERS}`, index),
  );
  if (otherHeaders) {
    violations.push('If-None-Match is the only request header a public route may declare');
  }
  // The shared GET options are one literal of this file: a spread inside them would bring options nobody reads here.
  const structure = maskNonCode(source);
  const start = /\bconst getOptions\s*=\s*\{/u.exec(structure);
  const opening = start === null ? undefined : start.index + start[0].length - 1;
  const end = opening === undefined ? undefined : matchingDelimiter(structure, opening, '{', '}');
  if (opening === undefined || end === undefined || structure.slice(opening, end).includes('...')) {
    violations.push('a public document boundary states getOptions as one literal object');
  }
  if (/(?<![\w-])(?:payload|query|urlParams):|\.middleware\(|\.prefix\(/u.test(code)) {
    violations.push('a public route takes no request body or query and is mounted exactly where it is declared');
  }
  return violations;
};

const reviewedContractViolations = (endpoints: readonly Endpoint[], declared: ReadonlySet<string>): readonly string[] =>
  endpoints.flatMap(({ method, route }) => {
    if (route === undefined || !(READING_METHODS.has(method) || CHANGING_METHODS.has(method))) {
      return ['a hand-written route names a known method and a literal path'];
    }
    return READING_METHODS.has(method) && !declared.has(route)
      ? [`the reading route ${route} is not declared in scripts/public-document-boundary.mts`]
      : [];
  });

const contractViolations = (
  { file, relative, source }: Scanned,
  found: readonly Endpoint[],
  boundary: PublicDocumentBoundary | undefined,
): readonly string[] => {
  // The infrastructure readiness every unit answers is checked by its own rule.
  const generated = source.startsWith(GENERATED_HEADER) && generatedContract.test(relative);
  const endpoints = found.filter(
    ({ method, route }) =>
      !(method === 'get' && route !== undefined && READINESS_ROUTE.test(route)) &&
      !(generated && method === 'post' && route !== undefined && GENERATED_ROUTE.test(route)),
  );
  if (boundary !== undefined && relative === boundary.contract) {
    return publicContractViolations(source, endpoints, boundary);
  }
  const declared = DECLARED_HAND_WRITTEN_CONTRACTS.get(file);
  if (endpoints.length === 0) {
    return [];
  }
  return declared === undefined
    ? [
        'hand-written HTTP routes must be generated, or declared in scripts/public-document-boundary.mts as a public document boundary or a reviewed contract',
      ]
    : reviewedContractViolations(endpoints, declared);
};

const fileViolations = (scanned: Scanned, boundary: PublicDocumentBoundary | undefined): readonly string[] => {
  const endpoints: Endpoint[] = [];
  const violations = [
    ...(servedBesideTheApi.test(scanned.relative)
      ? ['a unit serves only its API: the framework would serve this directory beside it']
      : []),
    ...loadViolations(scanned),
    ...(servedSource.test(scanned.relative) && unreadableLoads(scanned.bindings).length > 0
      ? ['a served source loads only modules a literal names, so every route it can build is read']
      : []),
    ...builderViolations(scanned, boundary, endpoints),
    ...transportViolations(scanned),
    ...(boundary === undefined ? [] : definitionViolations(scanned, boundary)),
  ];
  return [...new Set([...violations, ...contractViolations(scanned, endpoints, boundary)])];
};

/** The violations of one unit, each prefixed with its file. */
export const handWrittenRouteViolations = (
  sources: ReadonlyMap<string, string>,
  verticalPath: string,
): readonly string[] => {
  const boundary = PUBLIC_DOCUMENT_BOUNDARIES.get(verticalPath);
  const unitPrefix = `${verticalPath}/`;
  // A test or tool source that a served source imports is served too, and so is what it imports: a set visits what is
  // added while it is read.
  const read = new Set(
    [...sources.keys()].filter(
      (file) =>
        file.startsWith(unitPrefix) &&
        CODE_FILE.test(file) &&
        !declarationFile.test(file) &&
        !unserved.test(file.slice(unitPrefix.length)),
    ),
  );
  const violations: string[] = [];
  for (const file of read) {
    const source = sources.get(file) ?? '';
    const bindings = moduleBindings(file, source);
    if (bindings === undefined) {
      violations.push(`${file}: does not parse, so its routes cannot be read`);
      continue;
    }
    for (const { specifier } of moduleSpecifiers(bindings)) {
      const target = nodePath.posix.join(nodePath.posix.dirname(file), specifier);
      const imported = [target, `${target}.ts`, `${target}/index.ts`].find((path) => sources.has(path));
      if (specifier.startsWith('.') && imported?.startsWith(unitPrefix) === true && CODE_FILE.test(imported)) {
        read.add(imported);
      }
    }
    const scanned = { bindings, file, relative: file.slice(unitPrefix.length), source };
    violations.push(...fileViolations(scanned, boundary).map((message) => `${file}: ${message}`));
  }
  return violations;
};

/*
 * The public media boundary (D27, #1722, #1730): the one route of the Shell host that serves bytes to a caller without
 * a credential. The Shell is not a module MicroVertical, so the rule above does not read it; this one states the whole
 * exception: one `GET` by opaque public id, no request header, body, query or middleware, one server file, and the
 * anonymous Core Media openers reachable from nowhere else.
 */
const PUBLIC_MEDIA_BOUNDARY = {
  contract: 'apps/shell-super-app/shared/public-media-api.ts',
  endpoint: "HttpApiEndpoint.get('publicMedia','/core/media/public/:publicId',{",
  mount: 'apps/shell-super-app/shared/api.ts',
  server: 'apps/shell-super-app/api/public-media-server.ts',
  serverImports: new Set([
    '@app/core-runtime/media/edge',
    '../shared/api.ts',
    '../shared/public-media-api.ts',
    'effect',
    'effect/http',
    'effect/http-api',
  ]),
} as const;
/** The served sources of the deployable applications; Core Media itself owns the openers. */
const deployableSource = /^(?:apps|verticals)\/[^/]+\/(?:api|shared|src)\//u;

export const publicMediaViolations = (sources: ReadonlyMap<string, string>): readonly string[] => {
  const { contract, endpoint, mount, server, serverImports } = PUBLIC_MEDIA_BOUNDARY;
  const violations: string[] = [];
  for (const [file, source] of sources) {
    if (!(deployableSource.test(file) && CODE_FILE.test(file))) {
      continue;
    }
    const code = condensed(maskNonCode(source, true));
    if (file !== server && /\b(?:check|open)PublicMedia\b/u.test(code)) {
      violations.push(`${file}: only ${server} may open published media without a credential`);
    }
    if (file !== contract && file !== server && code.includes("'corePublicMedia'")) {
      violations.push(`${file}: only ${server} may handle the public media route`);
    }
    const named = code.replace('import{PublicMediaGroup}', '').replaceAll('.add(PublicMediaGroup)', '');
    if (file !== contract && /\bPublicMediaGroup\b/u.test(file === mount ? named : code)) {
      violations.push(`${file}: the public media route is mounted by ${mount} alone`);
    }
    if (
      file === contract &&
      (code.split('HttpApiEndpoint.').length !== 2 ||
        !code.includes(endpoint) ||
        /(?<![\w-])(?:headers|payload|query|urlParams):|\.middleware\(|\.prefix\(/u.test(code))
    ) {
      violations.push(
        `${file}: the public media boundary declares one GET by public id, with no header, body, query or middleware`,
      );
    }
    if (file === server) {
      const bindings = moduleBindings(file, source);
      if (bindings === undefined || moduleSpecifiers(bindings).some(({ specifier }) => !serverImports.has(specifier))) {
        violations.push(`${file}: the public media server imports only its contract and the public media openers`);
      }
    }
  }
  return violations;
};
