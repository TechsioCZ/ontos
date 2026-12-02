import { Predicate } from 'effect';
import { parseSync, Visitor } from 'oxc-parser';
import type { CallExpression, Expression, Program, Span } from 'oxc-parser';

const apiFactory = 'HttpApi';
const groupFactory = 'HttpApiGroup';
const endpointFactory = 'HttpApiEndpoint';
const nativeFactories = new Set([apiFactory, groupFactory, endpointFactory]);
const nativeConstructorMethods: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [apiFactory, new Set(['make'])],
  [groupFactory, new Set(['make'])],
  [endpointFactory, new Set(['make', 'get', 'query', 'post', 'put', 'patch', 'delete', 'head', 'options'])],
]);
const metadataArity: ReadonlyMap<string, number> = new Map([
  ['annotate', 2],
  ['annotateMerge', 1],
]);

interface TopologyProof {
  readonly allowed: Span[];
  readonly bindings: ReadonlyMap<string, string>;
  readonly metadata: Span[];
}

export interface NativeHttpApiTopology {
  readonly endpoint: CallExpression;
  readonly group: string;
  readonly options: Expression | undefined;
  readonly path: string;
}

const instanceCall = (expression: Expression | undefined, method: string): CallExpression | undefined =>
  expression?.type === 'CallExpression' &&
  !expression.optional &&
  expression.callee.type === 'MemberExpression' &&
  !expression.callee.computed &&
  !expression.callee.optional &&
  expression.callee.property.type === 'Identifier' &&
  expression.callee.property.name === method
    ? expression
    : undefined;

/** Metadata changes native Context only, never the endpoint/group/API identity. */
const metadataReceiver = (proof: TopologyProof, expression: Expression | undefined): Expression | undefined => {
  if (expression?.type !== 'CallExpression' || expression.callee.type !== 'MemberExpression') {
    return expression;
  }
  const { property } = expression.callee;
  if (property.type !== 'Identifier') {
    return expression;
  }
  const arity = metadataArity.get(property.name);
  if (arity === undefined) {
    return expression;
  }
  const annotation = instanceCall(expression, property.name);
  if (
    annotation === undefined ||
    annotation.arguments.length !== arity ||
    annotation.arguments.some((argument) => argument.type === 'SpreadElement')
  ) {
    return undefined;
  }
  proof.metadata.push(...annotation.arguments);
  return metadataReceiver(proof, annotation.callee.type === 'MemberExpression' ? annotation.callee.object : undefined);
};

const stringArgument = (call: CallExpression, index: number): string | undefined => {
  const argument = call.arguments[index];
  return argument?.type === 'Literal' && Predicate.isString(argument.value) ? argument.value : undefined;
};

const constructorCall = (
  proof: TopologyProof,
  expression: Expression | undefined,
  factory: string,
  method: string,
): CallExpression | undefined => {
  const call = instanceCall(metadataReceiver(proof, expression), method);
  if (
    call?.callee.type !== 'MemberExpression' ||
    call.callee.object.type !== 'Identifier' ||
    proof.bindings.get(call.callee.object.name) !== factory
  ) {
    return undefined;
  }
  proof.allowed.push(call.callee);
  return call;
};

const addedMember = (
  proof: TopologyProof,
  expression: Expression | undefined,
  factory: string,
  expectedName?: string,
): { readonly member: Expression; readonly name: string } | undefined => {
  const add = instanceCall(metadataReceiver(proof, expression), 'add');
  if (add?.callee.type !== 'MemberExpression' || add.arguments.length !== 1) {
    return undefined;
  }
  const make = constructorCall(proof, add.callee.object, factory, 'make');
  const name = make === undefined ? undefined : stringArgument(make, 0);
  const [member] = add.arguments;
  return make?.arguments.length === 1 &&
    name !== undefined &&
    (expectedName === undefined || name === expectedName) &&
    member !== undefined &&
    member.type !== 'SpreadElement'
    ? { member, name }
    : undefined;
};

const importedFactories = (program: Program, allowed: Span[]): ReadonlyMap<string, string> => {
  const bindings = new Map<string, string>();
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
      for (const specifier of statement.specifiers) {
        if (
          statement.source.value === 'effect/http-api' &&
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.imported.type === 'Identifier' &&
          nativeFactories.has(specifier.imported.name)
        ) {
          bindings.set(specifier.local.name, specifier.imported.name);
          allowed.push(specifier);
        }
      }
    }
  }
  return bindings;
};

const exportedApi = (program: Program, apiName: string, allowed: Span[]): Expression | undefined => {
  const declarations = program.body.flatMap((statement) =>
    statement.type === 'ExportNamedDeclaration' &&
    statement.declaration?.type === 'VariableDeclaration' &&
    statement.declaration.kind === 'const'
      ? statement.declaration.declarations.filter(
          (entry) => entry.id.type === 'Identifier' && entry.id.name === apiName,
        )
      : [],
  );
  const [declaration] = declarations;
  if (declarations.length !== 1 || declaration?.init === null || declaration === undefined) {
    return undefined;
  }
  allowed.push(declaration.id);
  return declaration.init;
};

const contains = (span: Span, node: Span): boolean => span.start <= node.start && node.end <= span.end;

const memberRoot = (expression: Expression): Expression =>
  expression.type === 'MemberExpression' ? memberRoot(expression.object) : expression;

/** Native declarations inside metadata are values, not reachable topology edges. */
const nativeMetadataConstruction = (proof: TopologyProof, call: CallExpression): boolean => {
  const { callee } = call;
  if (
    call.optional ||
    callee.type !== 'MemberExpression' ||
    callee.computed ||
    callee.optional ||
    callee.object.type !== 'Identifier' ||
    callee.property.type !== 'Identifier' ||
    !proof.metadata.some((span) => contains(span, call))
  ) {
    return false;
  }
  const factory = proof.bindings.get(callee.object.name);
  return factory !== undefined && nativeConstructorMethods.get(factory)?.has(callee.property.name) === true;
};

/** Native namespaces cannot escape, be shadowed, or be mutated through a method alias. */
const immutableNativeBindings = (program: Program, proof: TopologyProof, apiName: string): boolean => {
  const reads: Span[] = [];
  const forbidden: Span[] = [];
  const references: { readonly end: number; readonly name: string; readonly start: number }[] = [];
  new Visitor({
    AssignmentExpression: (assignment) => {
      forbidden.push(assignment.left);
    },
    CallExpression: (call) => {
      if (nativeMetadataConstruction(proof, call)) {
        proof.allowed.push(call.callee);
      }
      const root = memberRoot(call.callee);
      if (
        root.type === 'Identifier' &&
        proof.bindings.has(root.name) &&
        !proof.allowed.some((span) => span.start === call.callee.start && span.end === call.callee.end)
      ) {
        forbidden.push(call.callee);
      }
    },
    Identifier: (identifier) => {
      if (identifier.name === apiName || proof.bindings.has(identifier.name)) {
        references.push(identifier);
      }
    },
    MemberExpression: (member) => {
      if (!member.computed && member.property.type === 'Identifier') {
        proof.allowed.push(member.property);
      }
      const factory = member.object.type === 'Identifier' ? proof.bindings.get(member.object.name) : undefined;
      const methods = factory === undefined ? undefined : nativeConstructorMethods.get(factory);
      if (
        member.object.type === 'Identifier' &&
        factory !== undefined &&
        !member.computed &&
        member.property.type === 'Identifier' &&
        methods?.has(member.property.name) !== true &&
        proof.metadata.some((span) => contains(span, member))
      ) {
        reads.push(member.object);
      }
    },
    Property: (property) => {
      if (!property.computed && !property.shorthand) {
        proof.allowed.push(property.key);
      }
    },
    UnaryExpression: (unary) => {
      if (unary.operator === 'delete') {
        forbidden.push(unary.argument);
      }
    },
    UpdateExpression: (update) => {
      forbidden.push(update.argument);
    },
  }).visit(program);
  return references.every(
    (reference) =>
      proof.allowed.some((span) => contains(span, reference)) ||
      (reference.name !== apiName &&
        reads.some((span) => contains(span, reference)) &&
        !forbidden.some((span) => contains(span, reference))),
  );
};

/** Closed native topology grammar: one immutable exported API, group, and execute endpoint. */
export const nativeHttpApiTopology = (source: string, apiName: string): NativeHttpApiTopology | undefined => {
  const parsed = parseSync('owner-http-api.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (parsed.errors.length > 0) {
    return undefined;
  }
  const allowed: Span[] = [];
  const proof: TopologyProof = { allowed, bindings: importedFactories(parsed.program, allowed), metadata: [] };
  const api = addedMember(proof, exportedApi(parsed.program, apiName, allowed), apiFactory, apiName);
  const group = addedMember(proof, api?.member, groupFactory);
  const endpoint = constructorCall(proof, group?.member, endpointFactory, 'post');
  const path = endpoint === undefined ? undefined : stringArgument(endpoint, 1);
  if (
    group === undefined ||
    endpoint === undefined ||
    path === undefined ||
    stringArgument(endpoint, 0) !== 'execute' ||
    endpoint.arguments.length < 2 ||
    endpoint.arguments.length > 3 ||
    endpoint.arguments.some((argument) => argument.type === 'SpreadElement') ||
    !immutableNativeBindings(parsed.program, proof, apiName)
  ) {
    return undefined;
  }
  const options = endpoint.arguments.at(2);
  return { endpoint, group: group.name, options: options?.type === 'SpreadElement' ? undefined : options, path };
};
