import { traverseFast } from '@babel/types';
import type { CallExpression, Identifier, ImportDeclaration, Node } from '@babel/types';
import type { ModuleGraph, SourceModule } from '@modern-js/code-tools/microvertical-api-boundary';

const publicationIdentity: unique symbol = Symbol('PublishedNativeEffectClientContract');
const httpProvider = 'effect/http';
const httpApiProvider = 'effect/http-api';
const nativeImportNames: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['effect', new Set(['Context', 'Effect', 'Layer', 'Schema'])],
  [httpProvider, new Set(['HttpClient'])],
  [httpApiProvider, new Set(['HttpApiClient', 'HttpApiEndpoint'])],
]);
const absentAuthorityTypes = new Set(['TSUndefinedKeyword', 'TSAnyKeyword', 'TSUnknownKeyword', 'TSNullKeyword']);
const endpointMethods = ['get', 'post', 'put', 'patch', 'del', 'head', 'options'];

/** A successful source proof, not an export-path exemption. */
export interface PublishedNativeEffectClientContract {
  readonly exportKey: string;
  readonly ownerPackageName: string;
  readonly [publicationIdentity]: true;
  readonly target: string;
}

interface NativeClientProofInput {
  readonly exportKey: string;
  readonly graph: ModuleGraph;
  readonly isOwnerContract: (module: SourceModule, expression: Node) => boolean;
  readonly isOwnerImport: (statement: ImportDeclaration) => boolean;
  readonly module: SourceModule;
  readonly ownerPackageName: string;
  readonly target: string;
}

const member = (node: Node | undefined): readonly string[] | undefined => {
  if (node?.type === 'Identifier') {
    return [node.name];
  }
  if (node?.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') {
    return undefined;
  }
  const prefix = member(node.object);
  return prefix === undefined ? undefined : [...prefix, node.property.name];
};

const nativeInModule = (
  graph: ModuleGraph,
  source: SourceModule,
  node: Node,
  specifier: string,
  name: string,
  methods: readonly string[],
): boolean => {
  const values = graph.evaluate(source, node);
  return (
    values.length > 0 &&
    values.every(
      (value) =>
        value.kind === 'external' &&
        value.specifier === specifier &&
        value.name === name &&
        value.members.length === methods.length &&
        value.members.every((part, index) => part === methods[index]),
    )
  );
};

const native = (
  input: NativeClientProofInput,
  node: Node,
  specifier: string,
  name: string,
  methods: readonly string[],
): boolean => nativeInModule(input.graph, input.module, node, specifier, name, methods);

const call = (
  input: NativeClientProofInput,
  node: Node | undefined,
  specifier: string,
  name: string,
  method: string,
): CallExpression | undefined =>
  node?.type === 'CallExpression' && native(input, node.callee, specifier, name, [method]) ? node : undefined;

const effectCall = (
  input: NativeClientProofInput,
  node: Node | undefined,
  method: string,
): CallExpression | undefined => call(input, node, 'effect', 'Effect', method);
const schemaCall = (
  input: NativeClientProofInput,
  node: Node | undefined,
  method: string,
): CallExpression | undefined => call(input, node, 'effect', 'Schema', method);

const instanceCall = (
  node: Node | undefined,
  method: string,
): { readonly arguments: CallExpression['arguments']; readonly receiver: Node } | undefined => {
  if (
    node?.type !== 'CallExpression' ||
    node.callee.type !== 'MemberExpression' ||
    node.callee.computed ||
    node.callee.property.type !== 'Identifier' ||
    node.callee.property.name !== method
  ) {
    return undefined;
  }
  return { arguments: node.arguments, receiver: node.callee.object };
};

const objectProperty = (node: Node | undefined, key: string): Node | undefined => {
  if (node?.type !== 'ObjectExpression') {
    return undefined;
  }
  const property = node.properties.find(
    (candidate) =>
      candidate.type === 'ObjectProperty' &&
      !candidate.computed &&
      ((candidate.key.type === 'Identifier' && candidate.key.name === key) ||
        (candidate.key.type === 'StringLiteral' && candidate.key.value === key)),
  );
  return property?.type === 'ObjectProperty' ? property.value : undefined;
};

const sameIdentifier = (node: Node | undefined, name: string): boolean =>
  node?.type === 'Identifier' && node.name === name;

const allowedNativeImport = (statement: ImportDeclaration): boolean => {
  const names = nativeImportNames.get(statement.source.value);
  return (
    names !== undefined &&
    statement.specifiers.length > 0 &&
    statement.specifiers.every(
      (specifier) =>
        specifier.type === 'ImportSpecifier' &&
        names.has(specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value),
    )
  );
};

interface ClientOperation {
  readonly binding: Node;
  readonly client: string;
  readonly endpoint: string;
  readonly group: string;
}

const apiOperation = (
  input: NativeClientProofInput,
  argument: Node | undefined,
  client: string,
  initializer: Node,
): ClientOperation | undefined => {
  if (argument?.type !== 'Identifier' && argument?.type !== 'MemberExpression') {
    return undefined;
  }
  const binding = input.graph.resolveReference(input.module, argument);
  if (
    binding?.kind !== 'declaration' ||
    binding.module.boundary !== input.module.boundary ||
    !input.isOwnerContract(binding.module, binding.expression)
  ) {
    return undefined;
  }
  const groups: string[] = [];
  const endpoints: string[] = [];
  let api = false;
  traverseFast(binding.expression, (node) => {
    if (node.type !== 'CallExpression') {
      return;
    }
    if (nativeInModule(input.graph, binding.module, node.callee, httpApiProvider, 'HttpApi', ['make'])) {
      api = true;
    }
    const [identifier] = node.arguments;
    if (identifier?.type !== 'StringLiteral') {
      return;
    }
    if (nativeInModule(input.graph, binding.module, node.callee, httpApiProvider, 'HttpApiGroup', ['make'])) {
      groups.push(identifier.value);
    }
    if (
      endpointMethods.some((method) =>
        nativeInModule(input.graph, binding.module, node.callee, httpApiProvider, 'HttpApiEndpoint', [method]),
      )
    ) {
      endpoints.push(identifier.value);
    }
  });
  const [group] = groups;
  const [endpoint] = endpoints;
  return api && groups.length === 1 && endpoints.length === 1 && group !== undefined && endpoint !== undefined
    ? { binding: initializer, client, endpoint, group }
    : undefined;
};

interface Declarations {
  readonly exported: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, Node>;
}
interface CollectedDeclarations {
  readonly exported: Set<string>;
  readonly values: Map<string, Node>;
}

const collectValue = (declared: CollectedDeclarations, name: string, value: Node, exported: boolean): void => {
  declared.values.set(name, value);
  if (exported) {
    declared.exported.add(name);
  }
};

const collectDeclaration = (
  node: Node | null | undefined,
  declared: CollectedDeclarations,
  exported: boolean,
): boolean => {
  if (node?.type === 'TSTypeAliasDeclaration' || node?.type === 'TSInterfaceDeclaration') {
    return true;
  }
  if (node?.type === 'ClassDeclaration' && node.id !== null && node.id !== undefined) {
    collectValue(declared, node.id.name, node, exported);
    return true;
  }
  if (node?.type !== 'VariableDeclaration' || node.kind !== 'const') {
    return false;
  }
  for (const variable of node.declarations) {
    if (variable.id.type !== 'Identifier' || variable.init === null || variable.init === undefined) {
      return false;
    }
    collectValue(declared, variable.id.name, variable.init, exported);
  }
  return true;
};

const collectStatement = (input: NativeClientProofInput, node: Node, declared: CollectedDeclarations): boolean => {
  if (node.type === 'ImportDeclaration') {
    return allowedNativeImport(node) || input.isOwnerImport(node);
  }
  if (node.type !== 'ExportNamedDeclaration') {
    return collectDeclaration(node, declared, false);
  }
  if ((node.source !== null && node.source !== undefined) || node.specifiers.length > 0) {
    return false;
  }
  return collectDeclaration(node.declaration, declared, true);
};

const declarations = (input: NativeClientProofInput): Declarations | undefined => {
  const declared: CollectedDeclarations = { exported: new Set(), values: new Map() };
  return input.module.file.program.body.every((statement) => collectStatement(input, statement, declared))
    ? declared
    : undefined;
};

const schemaValue = (input: NativeClientProofInput, node: Node | undefined): boolean => {
  const schema = schemaCall(input, node, 'toType');
  if (schema === undefined || schema.arguments.length !== 1) {
    return false;
  }
  const [argument] = schema.arguments;
  if (argument?.type !== 'Identifier') {
    return false;
  }
  const binding = input.graph.resolveReference(input.module, argument);
  if (
    binding?.kind !== 'declaration' ||
    binding.module.boundary !== input.module.boundary ||
    binding.expression.type !== 'CallExpression'
  ) {
    return false;
  }
  const constructors = input.graph.evaluate(binding.module, binding.expression.callee);
  return (
    constructors.length > 0 &&
    constructors.every(
      (value) => value.kind === 'external' && value.specifier === 'effect' && value.name === 'Schema',
    ) &&
    input.isOwnerContract(binding.module, binding.expression)
  );
};

const validator = (
  input: NativeClientProofInput,
  node: Node | undefined,
  values: ReadonlyMap<string, Node>,
): boolean => {
  const decode = schemaCall(input, node, 'decodeUnknownEffect');
  if (decode === undefined || decode.arguments.length !== 2) {
    return false;
  }
  const [schema, options] = decode.arguments;
  const excess = objectProperty(options, 'onExcessProperty');
  return (
    schema?.type === 'Identifier' &&
    schemaValue(input, values.get(schema.name)) &&
    options?.type === 'ObjectExpression' &&
    options.properties.length === 1 &&
    excess?.type === 'StringLiteral' &&
    excess.value === 'error'
  );
};

const generatedReceiver = (
  input: NativeClientProofInput,
  callee: Node,
  operations: readonly ClientOperation[],
): boolean => {
  const path = member(callee);
  if (
    path === undefined ||
    path.length !== 3 ||
    callee.type !== 'MemberExpression' ||
    callee.object.type !== 'MemberExpression'
  ) {
    return false;
  }
  const resolved = input.graph.resolveReference(input.module, callee.object.object);
  return (
    resolved?.kind === 'declaration' &&
    resolved.module === input.module &&
    operations.some(
      (operation) =>
        operation.client === path[0] &&
        operation.group === path[1] &&
        operation.endpoint === path[2] &&
        resolved.expression === operation.binding,
    )
  );
};

const invocationEnvelope = (node: Node | undefined, request: string, headers: string): boolean => {
  if (node?.type !== 'ObjectExpression' || node.properties.length !== 2) {
    return false;
  }
  const [payload, authority] = node.properties;
  return (
    payload?.type === 'SpreadElement' &&
    sameIdentifier(payload.argument, request) &&
    authority?.type === 'ObjectProperty' &&
    !authority.computed &&
    authority.key.type === 'Identifier' &&
    authority.key.name === 'headers' &&
    sameIdentifier(authority.value, headers)
  );
};

const generatedInvocation = (
  input: NativeClientProofInput,
  node: Node | undefined,
  operations: readonly ClientOperation[],
  request: string,
  headers: string,
): boolean =>
  node?.type === 'CallExpression' &&
  node.arguments.length === 1 &&
  generatedReceiver(input, node.callee, operations) &&
  invocationEnvelope(node.arguments[0], request, headers);

const requiredAuthorityType = (authority: Identifier): boolean => {
  if (authority.typeAnnotation === null || authority.typeAnnotation === undefined) {
    return false;
  }
  let admitsAbsence = false;
  traverseFast(authority.typeAnnotation, (type) => {
    if (absentAuthorityTypes.has(type.type)) {
      admitsAbsence = true;
    }
  });
  return !admitsAbsence;
};

const operationParameters = (
  node: Node,
): { readonly authority: string; readonly body: Node; readonly request: string } | undefined => {
  if (node.type !== 'ArrowFunctionExpression' || node.async || node.params.length !== 2) {
    return undefined;
  }
  const [request, authority] = node.params;
  if (
    request?.type !== 'Identifier' ||
    request.optional === true ||
    authority?.type !== 'Identifier' ||
    authority.optional === true ||
    !requiredAuthorityType(authority)
  ) {
    return undefined;
  }
  return { authority: authority.name, body: node.body, request: request.name };
};

const validatedAuthority = (
  input: NativeClientProofInput,
  node: Node,
  authority: string,
  values: ReadonlyMap<string, Node>,
): boolean =>
  node.type === 'CallExpression' &&
  node.callee.type === 'Identifier' &&
  node.arguments.length === 1 &&
  sameIdentifier(node.arguments[0], authority) &&
  validator(input, values.get(node.callee.name), values);

const singleParameterArrow = (
  node: Node | undefined,
): { readonly body: Node; readonly parameter: string } | undefined => {
  if (node?.type !== 'ArrowFunctionExpression' || node.async || node.params.length !== 1) {
    return undefined;
  }
  const [parameter] = node.params;
  return parameter?.type === 'Identifier' ? { body: node.body, parameter: parameter.name } : undefined;
};

const validationCallback = (
  input: NativeClientProofInput,
  body: Node,
  authority: string,
  values: ReadonlyMap<string, Node>,
): ReturnType<typeof singleParameterArrow> => {
  const pipeline = instanceCall(body, 'pipe');
  if (
    pipeline === undefined ||
    pipeline.arguments.length !== 1 ||
    !validatedAuthority(input, pipeline.receiver, authority, values)
  ) {
    return undefined;
  }
  const transform = effectCall(input, pipeline.arguments[0], 'flatMap');
  return transform?.arguments.length === 1 ? singleParameterArrow(transform.arguments[0]) : undefined;
};

const operationWrapper = (
  input: NativeClientProofInput,
  node: Node,
  operations: readonly ClientOperation[],
  values: ReadonlyMap<string, Node>,
): boolean => {
  const parameters = operationParameters(node);
  if (parameters === undefined) {
    return false;
  }
  const callback = validationCallback(input, parameters.body, parameters.authority, values);
  return (
    callback !== undefined &&
    callback.parameter !== parameters.request &&
    callback.parameter !== parameters.authority &&
    generatedInvocation(input, callback.body, operations, parameters.request, callback.parameter)
  );
};

const constBinding = (node: Node | undefined): { readonly name: string; readonly value: Node } | undefined => {
  if (node?.type !== 'VariableDeclaration' || node.kind !== 'const' || node.declarations.length !== 1) {
    return undefined;
  }
  const [variable] = node.declarations;
  if (variable?.id.type !== 'Identifier' || variable.init === null || variable.init === undefined) {
    return undefined;
  }
  return { name: variable.id.name, value: variable.init };
};

const delegatedYield = (node: Node): Node | undefined =>
  node.type === 'YieldExpression' && node.delegate && node.argument !== null && node.argument !== undefined
    ? node.argument
    : undefined;

const nativeClientBinding = (input: NativeClientProofInput, statement: Node | undefined): string | undefined => {
  const binding = constBinding(statement);
  const service = binding === undefined ? undefined : delegatedYield(binding.value);
  return binding !== undefined &&
    service !== undefined &&
    native(input, service, httpProvider, 'HttpClient', ['HttpClient'])
    ? binding.name
    : undefined;
};

const scopedClientBinding = (
  input: NativeClientProofInput,
  statement: Node | undefined,
  nativeClient: string,
): string | undefined => {
  const binding = constBinding(statement);
  const pipeline = binding === undefined ? undefined : instanceCall(binding.value, 'pipe');
  const [operator] = pipeline?.arguments ?? [];
  return binding !== undefined &&
    pipeline !== undefined &&
    sameIdentifier(pipeline.receiver, nativeClient) &&
    pipeline.arguments.length === 1 &&
    operator !== undefined &&
    native(input, operator, httpProvider, 'HttpClient', ['withScope'])
    ? binding.name
    : undefined;
};

const clientOperationBinding = (
  input: NativeClientProofInput,
  statement: Node,
  scopedClient: string,
): ClientOperation | undefined => {
  const binding = constBinding(statement);
  const yielded = binding === undefined ? undefined : delegatedYield(binding.value);
  const constructorCall = call(input, yielded, httpApiProvider, 'HttpApiClient', 'makeWith');
  if (binding === undefined || constructorCall === undefined || constructorCall.arguments.length !== 2) {
    return undefined;
  }
  const [api, options] = constructorCall.arguments;
  if (
    options?.type !== 'ObjectExpression' ||
    options.properties.length !== 1 ||
    !sameIdentifier(objectProperty(options, 'httpClient'), scopedClient)
  ) {
    return undefined;
  }
  return apiOperation(input, api, binding.name, binding.value);
};

const factoryStatements = (input: NativeClientProofInput, node: Node | undefined) => {
  const generation = effectCall(input, node, 'gen');
  const [generator] = generation?.arguments ?? [];
  return generation?.arguments.length === 1 &&
    generator?.type === 'FunctionExpression' &&
    generator.generator &&
    !generator.async &&
    generator.params.length === 0
    ? generator.body.body
    : undefined;
};

const returnedOperations = (
  input: NativeClientProofInput,
  statement: Node | undefined,
  operations: readonly ClientOperation[],
  values: ReadonlyMap<string, Node>,
): boolean => {
  if (statement?.type !== 'ReturnStatement' || statement.argument?.type !== 'ObjectExpression') {
    return false;
  }
  const object = statement.argument;
  return (
    object.properties.length > 0 &&
    object.properties.length === operations.length &&
    object.properties.every(
      (property) =>
        property.type === 'ObjectProperty' &&
        !property.computed &&
        operationWrapper(input, property.value, operations, values),
    )
  );
};

const factory = (input: NativeClientProofInput, node: Node | undefined, values: ReadonlyMap<string, Node>): boolean => {
  const statements = factoryStatements(input, node);
  if (statements === undefined) {
    return false;
  }
  const nativeClient = nativeClientBinding(input, statements[0]);
  if (nativeClient === undefined) {
    return false;
  }
  const scopedClient = scopedClientBinding(input, statements[1], nativeClient);
  if (scopedClient === undefined) {
    return false;
  }
  const operations: ClientOperation[] = [];
  for (const statement of statements.slice(2, -1)) {
    const operation = clientOperationBinding(input, statement, scopedClient);
    if (operation === undefined) {
      return false;
    }
    operations.push(operation);
  }
  return returnedOperations(input, statements.at(-1), operations, values);
};

const serviceClass = (input: NativeClientProofInput, node: Node): boolean => {
  if (node.type !== 'ClassDeclaration' || node.body.body.length !== 0 || node.superClass?.type !== 'CallExpression') {
    return false;
  }
  const serviceConstructor = node.superClass;
  const serviceFactory = call(input, serviceConstructor.callee, 'effect', 'Context', 'Service');
  const [key] = serviceConstructor.arguments;
  return (
    serviceConstructor.arguments.length === 1 &&
    key?.type === 'StringLiteral' &&
    key.value === `${input.ownerPackageName}/${input.target.slice('./src/'.length, -'.ts'.length)}/${node.id?.name}` &&
    serviceFactory?.arguments.length === 0
  );
};

const layerBinding = (
  input: NativeClientProofInput,
  node: Node,
): { readonly build: string; readonly tag: string } | undefined => {
  const layer = call(input, node, 'effect', 'Layer', 'effect');
  if (layer === undefined || layer.arguments.length !== 2) {
    return undefined;
  }
  const [tag, effect] = layer.arguments;
  return tag?.type === 'Identifier' && effect?.type === 'Identifier'
    ? { build: effect.name, tag: tag.name }
    : undefined;
};

const publishedServiceAndLayer = (
  input: NativeClientProofInput,
  declared: Declarations,
): { readonly build: string; readonly service: string } | undefined => {
  let service: string | undefined;
  let layer: ReturnType<typeof layerBinding>;
  for (const name of declared.exported) {
    const value = declared.values.get(name);
    if (value === undefined) {
      return undefined;
    }
    if (serviceClass(input, value)) {
      if (service !== undefined) {
        return undefined;
      }
      service = name;
    } else {
      const candidate = layerBinding(input, value);
      if (candidate !== undefined) {
        if (layer !== undefined) {
          return undefined;
        }
        layer = candidate;
      } else if (!schemaValue(input, value)) {
        return undefined;
      }
    }
  }
  return service !== undefined && layer?.tag === service ? { build: layer.build, service } : undefined;
};

/** Recognizes native client authority boundaries, not arbitrary modules that happen to call makeWith. */
export const provePublishedNativeEffectClient = (
  input: NativeClientProofInput,
): PublishedNativeEffectClientContract | undefined => {
  const slug = /^\.\/apis\/(?<slug>[a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/client$/u.exec(input.exportKey)?.groups?.['slug'];
  if (slug === undefined || input.target !== `./src/api/${slug}-client.ts` || input.module.mutations.length > 0) {
    return undefined;
  }
  const declared = declarations(input);
  if (declared === undefined) {
    return undefined;
  }
  const published = publishedServiceAndLayer(input, declared);
  if (published === undefined || !factory(input, declared.values.get(published.build), declared.values)) {
    return undefined;
  }
  const closed = [...declared.values].every(
    ([name, value]) =>
      name === published.service ||
      name === published.build ||
      declared.exported.has(name) ||
      validator(input, value, declared.values),
  );
  return closed
    ? {
        exportKey: input.exportKey,
        ownerPackageName: input.ownerPackageName,
        [publicationIdentity]: true,
        target: input.target,
      }
    : undefined;
};
