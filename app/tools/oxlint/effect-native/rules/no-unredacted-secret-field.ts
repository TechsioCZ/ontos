/**
 * effect-native/no-unredacted-secret-field
 *
 * Audit finding enforced (docs/architecture/EFFECT_V4_ANTIPATTERN_AUDIT.md):
 *   - **A3** "Replace ambient configuration with Config, ConfigProvider, and Redacted" —
 *     "Credentials, private keys, Bearer tokens, and passwords often remain ordinary strings."
 *     The A3 target says verbatim: "Represent key material and credentials using
 *     `Redacted`/`Schema.Redacted`."
 *
 * Concrete evidence this rule exists for (A3 evidence list, verified in this repository):
 *   - `packages/core-runtime/src/db/config.ts` — `readonly connectionString: string`
 *   - `packages/core-runtime/src/permissions/config.ts` — `readonly preSharedKey: string`
 *   - `apps/shell-super-app/api/auth/config.ts` — `readonly secret: string`
 *   - `apps/shell-super-app/shared/api.ts` — `secret: Schema.String.check(...)`,
 *     `password: Schema.String.check(...)` (the credential crosses the HttpApi contract as a
 *     loggable, `JSON.stringify`-able plain string)
 * At the time of writing the repository contains **zero** uses of `Redacted` anywhere, so every
 * credential-shaped value is one `Effect.log`, one error annotation or one `JSON.stringify` away
 * from being written to a log sink.
 *
 * ## What is detected
 *
 * A **name test** (`secretNames`, a case-insensitive regex anchored at the end of the identifier so
 * `apiKeyId` / `secretName` / `passwordPolicy` do not match) combined with a **shape test**:
 *
 *   1. `secretFieldType` — a `TSPropertySignature` (interface member, inline object type, type alias
 *      member) or a class `PropertyDefinition` / `AccessorProperty` whose type is string-shaped.
 *   2. `secretParameter` — a function/method/constructor parameter `Identifier` with a string-shaped
 *      annotation. Defaults (`AssignmentPattern`), rest parameters and TypeScript parameter
 *      properties are unwrapped first. Inline object-type parameters
 *      (`(input: { readonly apiKey: string })`) report through case 1 on the inner signature.
 *   3. `secretSchemaField` — an object property in a Schema field bag (`Schema.Struct`,
 *      `Schema.Class`, `Schema.TaggedClass`, `Schema.TaggedError`, an HttpApi payload, a shared
 *      `fields` object) whose value is a **string schema**: `Schema.String`, `NonEmptyString`,
 *      `Trim`/`Trimmed`, `NonEmptyTrimmedString`, `Base64`/`Base64Url`/`Hex`/`Char`, plus any
 *      `.check(...)` / `.pipe(...)` / `.annotate(...)` chain over one, `pipe(Schema.String, ...)`,
 *      and the absence/collection wrappers `optional`, `optionalKey`, `NullOr`, `NullishOr`,
 *      `UndefinedOr`, `Array`, `NonEmptyArray`, `mutable`, `withDecodingDefault*` around one.
 *   4. `secretConfigKey` — `Config.String("...")` / `Config.NonEmptyString("...")` (and the other
 *      plain string readers) whose literal key matches `secretConfigKeys`
 *      (`SECRET`, `PASSWORD`, `PRIVATE`, `PRESHARED`, `_TOKEN`, `API_KEY`, `CREDENTIAL`,
 *      `DATABASE_*URL`, `_DSN`).
 *
 * String-shaped means: `string`, `readonly string`/parenthesised variants, a union of `string` with
 * only `null`/`undefined` (`string | null`), and the ordered string collections `string[]`,
 * `readonly string[]`, `Array<string>`, `ReadonlyArray<string>` (a list of raw tokens is the same
 * leak, once per element).
 *
 * The `Schema` / `Config` / `pipe` bindings are resolved through the real import graph, so all of
 * these work: `import { Schema } from "effect"`, `import { Schema as S } from "effect"`,
 * `import * as Schema from "effect/Schema"`, `import * as Effect from "effect"` →
 * `Effect.Schema.String` / `Effect.Config.String`, computed access (`Schema["String"]`), optional
 * chaining, and the Modern.js BFF barrels that re-export `effect/Schema` verbatim (`reexportModules`
 * — how every `shared/api.ts` contract in this repository reaches `Schema`). A local shadow of the
 * namespace identifier is never reported. `.ts` and `.tsx` alike.
 *
 * ## What is deliberately allowed
 *
 *   - Anything already redacted: a `Redacted.Redacted<string>` / `Redacted<string>` annotation is not
 *     string-shaped, and structurally resolved Schema.Redacted/RedactedFromSelf constructors are not plain-string
 *     schemas. Annotation text containing the word Redacted does not grant an exemption. So is
 *     `Config.Redacted("AUTH_SECRET")` — only the plain string readers are listed.
 *   - **Non-string shapes**: `credential: 'api_key' | 'session'` (literal union),
 *     `readonly credential: Credential` (type reference), `privateJwk: Ed25519PrivateJwk` (an
 *     already-modelled key type), a `Schema.Literals([...])` vocabulary. The rule only fires when the
 *     value really is an unstructured string. `Set`/`ReadonlySet`/`Map` collections are excluded on
 *     purpose: in this repository a `ReadonlySet<string>` named `apiKeys` is a set of API
 *     *contribution keys* (`packages/core-runtime/src/modules/shell-contribution.ts`), not a bag of
 *     credentials, and every real credential collection is an array or a single value.
 *   - **Public material**: names are matched at the end of the identifier, so `apiKeyId`,
 *     `secretRef`, `keyId`, `searchKey`, `providerKeyId` are untouched; and
 *     `Config.String('ONTOS_GATEWAY_PUBLIC_JWKS')` / `Config.String('ONTOS_GATEWAY_ISSUER')` — public
 *     verification material, not credentials — do not match `secretConfigKeys`.
 *   - **Public operation-binding identities**: a closed readonly binding of an API record key,
 *     operation key and genuine Core Action/Read registration, referenced by the public surface's
 *     readonly operationContracts array beside a genuine HttpApi.Constraint record. This models
 *     declaration/import relationships, not credential-shaped names, interface names or file paths.
 *     Detached, mutable, counterfeit or foreign bindings and neighboring credentials stay checked.
 *   - **Tests** (`ignoreTestFiles: true` by default). The audit's D tier blesses test fixtures that
 *     hand-build credentials and deliberately malformed values; a `readonly connectionString: string`
 *     inside a vertical's `tests/support` directory is fixture plumbing, not a production leak.
 *   - Anything outside `includePaths`, and anything matched by `allowPaths` (empty by default — the
 *     audit wants these reported until each one is either redacted or explicitly ratified).
 *   - Nothing in the audit's "Existing patterns to preserve" list is touched: Drizzle JSONB /
 *     `Schema.Json` outbox payloads, HttpApi-driven bodies, structured `Effect.log*` annotations and
 *     the single outer `Effect.runPromise` seam are all invisible to this rule.
 *
 * Known limitation (accepted, report-only): without type information the rule cannot tell a
 * credential from a same-named non-secret (a `password` field of a *hashing* helper, say). External type aliases and arbitrary schema transforms are not inferred; bounded local const aliases
 * are supported. The name regex options and `allowPaths` are the lexical escape hatches. This rule never fixes and never
 * suggests.
 */
import { posix } from 'node:path';

import { defineRule } from '@oxlint/plugins';
import type { Context, ESTree } from '@oxlint/plugins';

import { parentOf, unwrapNode } from '../shared/ast.ts';
import { resolveVariable, resolvesToImport as importedReference } from '../shared/bindings.ts';
import { collectEffectBindings } from '../shared/effect-imports.ts';
import { collectRootNamespaces, collectNamedImports, importedName } from '../shared/imports.ts';
import { compile, stringList } from '../shared/options.ts';
import { isTestFile, scopePath, matchesGlobs } from '../shared/paths.ts';

type AnyNode = ESTree.Node;
type IdentifierNode = Extract<AnyNode, { type: 'Identifier' }>;

const DEFAULT_INCLUDE_PATHS: readonly string[] = ['apps/**', 'verticals/**', 'packages/**', 'scripts/**'];
const DEFAULT_ALLOW_PATHS: readonly string[] = [];

/**
 * Barrels that re-export Effect namespaces verbatim (`export * as Schema from "effect/Schema"`), so
 * `Schema` imported from them *is* Effect's `Schema`. The Modern.js BFF client/edge barrels are how
 * every shared BFF contract in this repository reaches Schema.
 */
const DEFAULT_REEXPORT_MODULES: readonly string[] = [
  '@modern-js/bff-effect/effect',
  '@modern-js/bff-effect/effect-client',
  '@modern-js/bff-effect/effect-client-runtime',
  '@modern-js/bff-effect/effect-edge',
  '@modern-js/bff-effect/effect-edge/*',
  '@modern-js/bff-effect/effect-server',
];

/** Credential-shaped identifier names, matched case-insensitively and anchored at the end. */
const DEFAULT_SECRET_NAMES =
  '(^|[_-]|[a-z])(secret|password|passphrase|privateKey|privateJwk|preSharedKey|presharedkey|apiKey|accessToken|refreshToken|bearerToken|authorization|bearer|sessionToken|idToken|authToken|credential|credentials|signingKey|clientSecret|connectionString|databaseUrl)s?$';

/** Environment keys that name credential material rather than public configuration. */
const DEFAULT_SECRET_CONFIG_KEYS =
  '(SECRET|PASSWORD|PASSPHRASE|PRIVATE|PRESHARED|_TOKEN|API_KEY|CREDENTIAL|DATABASE_[A-Z_]*URL|_DSN)';

const EFFECT_ROOT_MODULE = 'effect';
const SCHEMA_NAMESPACE = 'Schema';
const CONFIG_NAMESPACE = 'Config';
const PIPE_EXPORT = 'pipe';
const DIRECT_NAMESPACES = new Map([
  ['effect/Schema', SCHEMA_NAMESPACE],
  ['effect/Config', CONFIG_NAMESPACE],
]);

/** Type-reference containers whose single string argument is still a bag of raw strings. */
const STRING_CONTAINERS = new Set(['Array', 'ReadonlyArray']);

/** Schema constructors that decode to an unstructured `string`. */
const STRING_SCHEMAS = new Set([
  'Base64',
  'Base64Url',
  'Char',
  'Hex',
  'Lowercase',
  'NonEmptyString',
  'NonEmptyTrimmedString',
  'String',
  'Trim',
  'Trimmed',
  'Uppercase',
]);

/** Schema combinators that wrap another schema without changing "is the payload a string". */
const SCHEMA_WRAPPERS = new Set([
  'Array',
  'NonEmptyArray',
  'NullOr',
  'NullishOr',
  'UndefinedOr',
  'UniqueArray',
  'mutable',
  'optional',
  'optionalKey',
  'withConstructorDefault',
  'withDecodingDefault',
  'withDecodingDefaultKey',
]);

/** Fluent methods that refine/annotate a schema in place. */
const SCHEMA_CHAIN_METHODS = new Set(['annotate', 'annotateKey', 'brand', 'check', 'pipe']);

/** `Config` readers that hand back a plain, loggable string. */
const PLAIN_CONFIG_READERS = new Set(['NonEmptyString', 'String', 'URL']);

/** Nodes that own `params` and therefore make a nested `Identifier` a parameter. */
const PARAMETER_OWNERS = new Set([
  'ArrowFunctionExpression',
  'FunctionDeclaration',
  'FunctionExpression',
  'TSCallSignatureDeclaration',
  'TSConstructSignatureDeclaration',
  'TSConstructorType',
  'TSDeclareFunction',
  'TSEmptyBodyFunctionExpression',
  'TSFunctionType',
  'TSMethodSignature',
]);

/** Wrappers between a parameter `Identifier` and the function that owns it. */
const PARAMETER_WRAPPERS = new Set(['AssignmentPattern', 'RestElement', 'TSParameterProperty']);

/** Expression wrappers that never change what an expression *is*. */
const UNWRAPPABLE = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);

interface RuleOptions {
  readonly allowPaths: readonly string[];
  readonly ignoreTestFiles: boolean;
  readonly includePaths: readonly string[];
  readonly reexportModules: readonly string[];
  readonly secretConfigKeys: RegExp;
  readonly secretNames: RegExp;
}

function readOptions(raw: unknown): RuleOptions {
  const given = (raw ?? {}) as Record<string, unknown>;
  const includePaths = stringList(given['includePaths'], DEFAULT_INCLUDE_PATHS);
  return {
    allowPaths: stringList(given['allowPaths'], DEFAULT_ALLOW_PATHS),
    ignoreTestFiles: typeof given['ignoreTestFiles'] === 'boolean' ? given['ignoreTestFiles'] : true,
    includePaths: includePaths.length > 0 ? includePaths : DEFAULT_INCLUDE_PATHS,
    reexportModules: stringList(given['reexportModules'], DEFAULT_REEXPORT_MODULES),
    secretConfigKeys: compile(given['secretConfigKeys'], DEFAULT_SECRET_CONFIG_KEYS, 'u'),
    secretNames: compile(given['secretNames'], DEFAULT_SECRET_NAMES, 'iu'),
  };
}

function unwrap(node: AnyNode): AnyNode {
  return unwrapNode(node, { wrappers: UNWRAPPABLE, maxDepth: 16 });
}

/** `.String` or `["String"]` → `"String"`; a dynamic key → `null`. */
function staticString(node: AnyNode): string | null {
  const value = unwrap(node);
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value.type === 'TemplateLiteral' && value.expressions.length === 0) return value.quasis[0]?.value.cooked ?? null;
  return null;
}
function memberName(node: ESTree.MemberExpression): string | null {
  return keyName(node.property as AnyNode, node.computed);
}
/** Literal computed keys and private identifiers have the same credential-name semantics. */
function keyName(key: AnyNode, computed: boolean): string | null {
  if (!computed && (key.type === 'Identifier' || key.type === 'PrivateIdentifier')) return key.name;
  return staticString(key);
}

/** Last segment of a type name: `Redacted.Redacted` → `"Redacted"`. */
function typeNameOf(node: AnyNode): string | null {
  if (node.type === 'Identifier') return (node as { name: string }).name;
  if (node.type === 'TSQualifiedName') {
    const right = (node as { right?: AnyNode }).right;
    return right !== undefined && right.type === 'Identifier' ? (right as { name: string }).name : null;
  }
  return null;
}

function unwrapType(node: AnyNode): AnyNode {
  let current = node;
  for (let guard = 0; guard < 8; guard += 1) {
    if (current.type === 'TSParenthesizedType') {
      current = (current as { typeAnnotation: AnyNode }).typeAnnotation;
      continue;
    }
    if (current.type === 'TSTypeOperator' && (current as { operator?: string }).operator === 'readonly') {
      current = (current as { typeAnnotation: AnyNode }).typeAnnotation;
      continue;
    }
    return current;
  }
  return current;
}

/** Nullable and literal alternatives do not themselves establish a raw string payload. */
function isNeutralStringAlternative(type: AnyNode): boolean {
  if (type.type === 'TSNullKeyword' || type.type === 'TSUndefinedKeyword') return true;
  return type.type === 'TSLiteralType' && type.literal.type === 'Literal' && typeof type.literal.value === 'string';
}

function isStringUnion(types: readonly AnyNode[], depth: number): boolean {
  let sawString = false;
  for (const member of types) {
    const inner = unwrapType(member);
    if (isNeutralStringAlternative(inner)) continue;
    if (!isStringShaped(inner, depth + 1)) return false;
    sawString = true;
  }
  return sawString;
}

function isStringContainer(type: ESTree.TSTypeReference, depth: number): boolean {
  const name = typeNameOf(type.typeName);
  if (name === null || !STRING_CONTAINERS.has(name)) return false;
  const args = type.typeArguments?.params ?? [];
  return args.length === 1 && args[0] !== undefined && isStringShaped(args[0], depth + 1);
}

/** Raw strings, nullable alternatives and ordered collections, never redacted types. */
function isStringShaped(node: AnyNode, depth: number): boolean {
  if (depth > 6) return false;
  const type = unwrapType(node);
  switch (type.type) {
    case 'TSStringKeyword':
      return true;
    case 'TSLiteralType':
      return type.literal.type === 'TemplateLiteral' && type.literal.expressions.length > 0;
    case 'TSTemplateLiteralType':
    case 'TSIntersectionType':
      return type.types.some((member) => isStringShaped(member, depth + 1));
    case 'TSArrayType':
      return isStringShaped(type.elementType, depth + 1);
    case 'TSUnionType':
      return isStringUnion(type.types, depth);
    case 'TSTypeReference':
      return isStringContainer(type, depth);
    default:
      return false;
  }
}

const readonlyInterfaceFields = (declaration: ESTree.TSInterfaceDeclaration) => {
  if (declaration.extends.length !== 0 || declaration.typeParameters) return null;
  const fields = new Map<string, ESTree.TSPropertySignature>();
  for (const member of declaration.body.body) {
    if (
      member.type !== 'TSPropertySignature' ||
      !member.readonly ||
      member.computed ||
      member.key.type !== 'Identifier'
    )
      return null;
    fields.set(member.key.name, member);
  }
  return fields.size === declaration.body.body.length ? fields : null;
};

const singleImport = (context: Context, identifier: IdentifierNode) => {
  const variable = resolveVariable(context, identifier.name, identifier);
  const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
  return definition?.type === 'ImportBinding' &&
    definition.node.type === 'ImportSpecifier' &&
    definition.parent?.type === 'ImportDeclaration'
    ? { name: importedName(definition.node), source: definition.parent.source.value }
    : undefined;
};

const registrationContract = (context: Context, node: AnyNode): string | null => {
  if (node.type !== 'TSTypeReference' || node.typeName.type !== 'Identifier' || node.typeArguments) return null;
  const definition = singleImport(context, node.typeName);
  if (!definition) return null;
  const name = definition.name;
  if (name !== 'AnyActionRegistration' && name !== 'AnyReadRegistration') return null;
  const source = definition.source;
  if (source === '@app/core-runtime') return name;
  const target = name === 'AnyActionRegistration' ? 'actions' : 'reads';
  return source.startsWith('.') &&
    posix.normalize(posix.join(posix.dirname(scopePath(context.filename)), source)) ===
      `packages/core-runtime/src/${target}/definition.ts`
    ? name
    : null;
};

const genuineRegistrationUnion = (context: Context, node: AnyNode | undefined): boolean => {
  if (node?.type !== 'TSUnionType' || node.types.length !== 2) return false;
  const names = new Set(node.types.map((member) => registrationContract(context, member)));
  return names.size === 2 && names.has('AnyActionRegistration') && names.has('AnyReadRegistration');
};

const genuineHttpApiConstraint = (context: Context, node: AnyNode): boolean => {
  if (
    node.type !== 'TSTypeReference' ||
    node.typeArguments ||
    node.typeName.type !== 'TSQualifiedName' ||
    node.typeName.left.type !== 'Identifier' ||
    node.typeName.right.name !== 'Constraint'
  )
    return false;
  const definition = singleImport(context, node.typeName.left);
  return definition?.name === 'HttpApi' && definition.source === 'effect/http-api';
};

const builtinTypeArguments = (context: Context, node: AnyNode | undefined, name: string) => {
  if (node?.type !== 'TSTypeReference' || node.typeName.type !== 'Identifier' || node.typeName.name !== name)
    return null;
  const variable = resolveVariable(context, name, node.typeName);
  return variable && variable.defs.length !== 0 ? null : (node.typeArguments?.params ?? null);
};

const publicApiRecord = (context: Context, field: ESTree.TSPropertySignature | undefined): boolean => {
  if (!field || field.optional) return false;
  const readonly = builtinTypeArguments(context, field.typeAnnotation?.typeAnnotation, 'Readonly');
  const record = readonly?.length === 1 ? builtinTypeArguments(context, readonly[0], 'Record') : null;
  return (
    record?.length === 2 &&
    record[0]?.type === 'TSStringKeyword' &&
    record[1] !== undefined &&
    genuineHttpApiConstraint(context, record[1])
  );
};

const referencesOperationBinding = (
  context: Context,
  field: ESTree.TSPropertySignature | undefined,
  declaration: ESTree.TSInterfaceDeclaration,
): boolean => {
  const annotation = field?.typeAnnotation?.typeAnnotation;
  if (annotation?.type !== 'TSTypeOperator' || annotation.operator !== 'readonly') return false;
  const array = annotation.typeAnnotation;
  if (array.type !== 'TSArrayType' || array.elementType.type !== 'TSTypeReference') return false;
  const reference = array.elementType;
  if (reference.typeName.type !== 'Identifier' || reference.typeArguments) return false;
  const variable = resolveVariable(context, reference.typeName.name, reference.typeName);
  return variable?.defs.length === 1 && variable.defs.some((definition) => definition.node === declaration);
};

const optionalWorkloadDataField = (field: ESTree.TSPropertySignature | undefined): boolean => {
  const annotation = field?.typeAnnotation?.typeAnnotation;
  return (
    field?.optional === true &&
    annotation?.type === 'TSTypeOperator' &&
    annotation.operator === 'readonly' &&
    annotation.typeAnnotation.type === 'TSArrayType' &&
    annotation.typeAnnotation.elementType.type === 'TSStringKeyword'
  );
};

/** A public API record identity is not credential material. Its declaration relationship is closed. */
const publicOperationIdentityFields = (context: Context, program: ESTree.Program): ReadonlySet<AnyNode> => {
  const declarations = program.body.flatMap((statement) => {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    return declaration?.type === 'TSInterfaceDeclaration' ? [declaration] : [];
  });
  const identities = new Set<AnyNode>();
  for (const declaration of declarations) {
    const fields = readonlyInterfaceFields(declaration);
    const apiKey = fields?.get('apiKey');
    if (
      (fields?.size !== 3 && !(fields?.size === 4 && optionalWorkloadDataField(fields.get('integrationWorkloads')))) ||
      !apiKey ||
      apiKey.optional ||
      apiKey.typeAnnotation?.typeAnnotation.type !== 'TSStringKeyword' ||
      fields.get('operationKey')?.optional ||
      fields.get('operationKey')?.typeAnnotation?.typeAnnotation.type !== 'TSStringKeyword' ||
      fields.get('registration')?.optional ||
      !genuineRegistrationUnion(context, fields.get('registration')?.typeAnnotation?.typeAnnotation)
    )
      continue;
    if (
      declarations.some((surface) => {
        const surfaceFields = readonlyInterfaceFields(surface);
        return (
          publicApiRecord(context, surfaceFields?.get('api')) &&
          referencesOperationBinding(context, surfaceFields?.get('operationContracts'), declaration)
        );
      })
    )
      identities.add(apiKey);
  }
  return identities;
};

export const rule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Audit A3: credential-shaped fields, parameters, Schema fields and Config keys declared as plain strings can leak through logs and serialization. Use Redacted, Schema.Redacted and Config.Redacted. Syntax-only: credential names are heuristics; bounded local aliases and structural redaction are recognized, not arbitrary external types or schema transforms.',
      url: 'docs/architecture/EFFECT_V4_ANTIPATTERN_AUDIT.md#a3-replace-ambient-configuration-with-config-configprovider-and-redacted',
    },
    messages: {
      secretConfigKey:
        "Audit A3: `Config.{{member}}('{{name}}')` reads credential material as a plain string, so the value can be logged, annotated or serialized anywhere it flows. Use `Config.Redacted('{{name}}')` — it yields `Redacted<string>`, prints as `<redacted>`, and only `Redacted.value` at the single use site can unwrap it.",
      secretField:
        'Audit A3: the credential-shaped field `{{name}}` stores a plain string that can leak when read into logs, error payloads or JSON. Store it as `Redacted.Redacted<string>` (construct with `Redacted.make`, unwrap only at the boundary that needs it with `Redacted.value`). Private field visibility alone does not redact the value.',
      secretParameter:
        'Audit A3: the credential-shaped parameter `{{name}}` is a plain string, so every span attribute, log annotation and error message built from it can leak the credential. Take `Redacted.Redacted<string>` instead and call `Redacted.value` only at the single boundary that must see the raw value.',
      secretSchemaField:
        'Audit A3: the credential-shaped Schema field `{{name}}` decodes to a plain string, so the decoded contract value is loggable and `JSON.stringify`-able. Use `Schema.Redacted(Schema.String)` — the wire encoding stays a string while the decoded value becomes `Redacted<string>` that cannot be printed by accident.',
    },
    schema: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          allowPaths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Globs allowed to keep plain-string credentials (default: none — the audit wants every site reported until it is redacted or ratified).',
          },
          ignoreTestFiles: {
            type: 'boolean',
            description:
              "Skip test files (default: true — the audit's D tier blesses hand-built credentials in fixtures).",
          },
          includePaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Globs the rule applies to (default: apps/**, verticals/**, packages/**, scripts/**).',
          },
          reexportModules: {
            type: 'array',
            items: { type: 'string' },
            description: 'Modules that re-export Effect namespaces verbatim (Modern.js BFF barrels).',
          },
          secretConfigKeys: {
            type: 'string',
            description: "Regex (case-sensitive) matched against `Config.String('KEY')` literals.",
          },
          secretNames: {
            type: 'string',
            description: 'Regex (case-insensitive) matched against field/parameter/Schema-field names.',
          },
        },
      },
    ],
    defaultOptions: [
      {
        allowPaths: [...DEFAULT_ALLOW_PATHS],
        ignoreTestFiles: true,
        includePaths: [...DEFAULT_INCLUDE_PATHS],
        reexportModules: [...DEFAULT_REEXPORT_MODULES],
        secretConfigKeys: DEFAULT_SECRET_CONFIG_KEYS,
        secretNames: DEFAULT_SECRET_NAMES,
      },
    ],
  },
  create(context) {
    const options = readOptions(context.options[0]);
    const path = scopePath(context.filename);
    if (!matchesGlobs(path, options.includePaths)) return {};
    if (matchesGlobs(path, options.allowPaths)) return {};
    if (options.ignoreTestFiles && isTestFile(`/${path}`)) return {};

    /** local identifier → Effect namespace it stands for (`Schema`, `Config`, `pipe`, …). */
    let namespaces = new Map<string, string>();
    /** locals bound to the whole `effect` barrel (`import * as Effect from "effect"`). */
    let barrels = new Set<string>();
    let publicApiIdentities: ReadonlySet<AnyNode> = new Set();

    const isSecretName = (name: string): boolean => options.secretNames.test(name);

    const lookupVariable = (identifier: AnyNode, name: string) => resolveVariable(context, name, identifier);

    const resolvesToImport = (node: AnyNode): boolean => importedReference(context, node);

    const singleDefinition = (node: IdentifierNode) => {
      const variable = lookupVariable(node, node.name);
      return variable?.defs.length === 1 ? variable.defs[0] : undefined;
    };

    const constantInitializer = (node: IdentifierNode): AnyNode | null => {
      const definition = singleDefinition(node);
      if (definition?.type !== 'Variable') return null;
      const declaration = definition.node as ESTree.VariableDeclarator;
      if (declaration.id.type !== 'Identifier' || !declaration.init) return null;
      return (parentOf(declaration) as ESTree.VariableDeclaration)?.kind === 'const'
        ? (declaration.init as AnyNode)
        : null;
    };

    const valueImport = (node: IdentifierNode) => {
      const definition = singleDefinition(node);
      if (definition?.type !== 'ImportBinding') return null;
      const specifier = definition.node as ESTree.ImportSpecifier;
      const declaration = parentOf(specifier) as ESTree.ImportDeclaration;
      if (
        declaration?.type !== 'ImportDeclaration' ||
        declaration.importKind === 'type' ||
        specifier.importKind === 'type'
      )
        return null;
      return { specifier, declaration };
    };

    const directMember = (node: IdentifierNode, depth: number): { namespace: string; member: string } | null => {
      const initializer = constantInitializer(node);
      if (initializer) return resolveMember(initializer, depth + 1);
      const binding = valueImport(node);
      if (!binding || binding.specifier.type !== 'ImportSpecifier') return null;
      const namespace = DIRECT_NAMESPACES.get(binding.declaration.source.value);
      return namespace ? { namespace, member: importedName(binding.specifier) } : null;
    };

    const namespaceMember = (object: IdentifierNode, member: string) => {
      if (!valueImport(object)) return null;
      const namespace = namespaces.get(object.name);
      return namespace === 'Schema' || namespace === 'Config' ? { namespace, member } : null;
    };

    const barrelMember = (object: ESTree.MemberExpression, member: string) => {
      const namespace = memberName(object);
      const root = unwrap(object.object as AnyNode);
      if (!namespace || root.type !== 'Identifier' || !barrels.has(root.name) || !resolvesToImport(root)) return null;
      return { namespace, member };
    };

    /** Exact imports and bounded const aliases, without broadening namespace alias support. */
    const resolveMember = (input: AnyNode, depth = 0): { namespace: string; member: string } | null => {
      if (depth > 12) return null;
      const node = unwrap(input);
      if (node.type === 'Identifier') return directMember(node, depth);
      if (node.type !== 'MemberExpression') return null;
      const member = memberName(node);
      if (!member) return null;
      const object = unwrap(node.object as AnyNode);
      if (object.type === 'Identifier') return namespaceMember(object, member);
      return object.type === 'MemberExpression' ? barrelMember(object, member) : null;
    };

    const configKey = (node: AnyNode, depth = 0): string | null => {
      if (depth > 12) return null;
      const value = unwrap(node);
      const literal = staticString(value);
      if (literal !== null) return literal;
      if (value.type !== 'Identifier') return null;
      const initializer = constantInitializer(value);
      return initializer ? configKey(initializer, depth + 1) : null;
    };
    const isRedaction = (node: AnyNode): boolean => {
      const expression = unwrap(node);
      const member = resolveMember(expression.type === 'CallExpression' ? (expression.callee as AnyNode) : expression);
      return (
        member?.namespace === 'Schema' &&
        (member.member === 'Redacted' || member.member === 'RedactedFromSelf' || member.member === 'RedactedFromValue')
      );
    };

    const isPipeIdentifier = (node: AnyNode): boolean => {
      if (node.type !== 'Identifier') return false;
      const name = (node as { name: string }).name;
      return namespaces.get(name) === PIPE_EXPORT && resolvesToImport(node);
    };

    const isSchemaMember = (node: AnyNode, members: ReadonlySet<string>): boolean => {
      const resolved = resolveMember(node);
      return resolved !== null && resolved.namespace === SCHEMA_NAMESPACE && members.has(resolved.member);
    };

    const stringSchemaArgument = (call: ESTree.CallExpression, depth: number): boolean => {
      const argument = call.arguments[0];
      return argument !== undefined && argument.type !== 'SpreadElement' && isStringSchema(argument, depth + 1);
    };

    const isStringSchemaChain = (
      call: ESTree.CallExpression,
      callee: ESTree.MemberExpression,
      depth: number,
    ): boolean | null => {
      const method = memberName(callee);
      if (method === null || !SCHEMA_CHAIN_METHODS.has(method)) return null;
      if (method === 'pipe' && call.arguments.some((argument) => isRedaction(argument as AnyNode))) return false;
      return isStringSchema(callee.object as AnyNode, depth + 1);
    };

    /** String constructors, absence wrappers and non-redacting fluent chains. */
    const isStringSchema = (node: AnyNode, depth: number): boolean => {
      if (depth > 8) return false;
      const expression = unwrap(node);
      if (isSchemaMember(expression, STRING_SCHEMAS)) return true;
      if (expression.type !== 'CallExpression') return false;
      const callee = unwrap(expression.callee as AnyNode);
      if (isSchemaMember(callee, SCHEMA_WRAPPERS)) return stringSchemaArgument(expression, depth);
      if (callee.type === 'MemberExpression') {
        const chain = isStringSchemaChain(expression, callee, depth);
        if (chain !== null) return chain;
      }
      return (
        isPipeIdentifier(callee) &&
        !expression.arguments.slice(1).some((argument) => isRedaction(argument as AnyNode)) &&
        stringSchemaArgument(expression, depth)
      );
    };

    const report = (node: AnyNode, messageId: string, data: Record<string, string>): void => {
      context.report({ data, messageId, node });
    };

    /** The function this identifier is a parameter of, or `null`. */
    const parameterOwner = (identifier: AnyNode): AnyNode | null => {
      let current: AnyNode = identifier;
      for (let guard = 0; guard < 4; guard += 1) {
        const parent = parentOf(current);
        if (parent === null) return null;
        if (PARAMETER_WRAPPERS.has(parent.type)) {
          current = parent;
          continue;
        }
        if (!PARAMETER_OWNERS.has(parent.type)) return null;
        const params = (parent as { params?: readonly AnyNode[] }).params ?? [];
        return params.includes(current) ? parent : null;
      }
      return null;
    };

    const accessor = (node: AnyNode, kind: 'get' | 'set') => {
      const method = node.type === 'TSMethodSignature' ? node : parentOf(node);
      if (!method) return null;
      if (
        method.type !== 'TSMethodSignature' &&
        method.type !== 'MethodDefinition' &&
        method.type !== 'TSAbstractMethodDefinition'
      )
        return null;
      return method.kind === kind ? method : null;
    };

    const reportField = (field: { key: AnyNode; computed: boolean }): void => {
      const name = keyName(field.key, field.computed);
      if (name === null || !isSecretName(name)) return;
      report(field.key, 'secretField', { name });
    };

    const reportParameter = (identifier: IdentifierNode): void => {
      const owner = parameterOwner(identifier);
      if (owner === null) return;
      const setter = accessor(owner, 'set');
      const setterName = setter ? keyName(setter.key, setter.computed) : null;
      const name = setterName && isSecretName(setterName) ? setterName : identifier.name;
      if (isSecretName(name)) report(identifier, 'secretParameter', { name });
    };

    return {
      Program(node) {
        publicApiIdentities = publicOperationIdentityFields(context, node);
        namespaces = new Map(collectEffectBindings(node).namespaces);
        const isReexport = (source: string) => matchesGlobs(source, options.reexportModules);
        barrels = collectRootNamespaces(node, (source) => source === EFFECT_ROOT_MODULE || isReexport(source), {
          valueOnly: true,
        });
        for (const [local, imported] of collectNamedImports(node, isReexport, undefined, {
          valueOnly: true,
        })) {
          namespaces.set(local, imported);
        }
      },

      // Cases 1 + 2: a string-shaped type annotation on a credential-shaped name.
      TSTypeAnnotation(node) {
        const annotated = parentOf(node);
        if (annotated === null || !isStringShaped(node.typeAnnotation, 0)) return;
        if (
          [
            'TSPropertySignature',
            'PropertyDefinition',
            'AccessorProperty',
            'TSAbstractPropertyDefinition',
            'TSAbstractAccessorProperty',
          ].includes(annotated.type)
        ) {
          if (publicApiIdentities.has(annotated)) return;
          reportField(annotated as unknown as { key: AnyNode; computed: boolean });
          return;
        }
        const getter = accessor(annotated, 'get');
        if (getter) {
          const name = keyName(getter.key, getter.computed);
          if (name && isSecretName(name)) report(getter.key, 'secretField', { name });
          return;
        }
        if (annotated.type === 'Identifier') reportParameter(annotated);
      },

      // Case 3: a credential-shaped field in a Schema field bag.
      Property(node) {
        const property = node as unknown as {
          computed: boolean;
          key: AnyNode;
          value: AnyNode;
          shorthand: boolean;
        };
        const name = keyName(property.key, property.computed);
        if (name === null || !isSecretName(name)) return;
        if (!isStringSchema(property.value, 0)) return;
        report(property.key, 'secretSchemaField', { name });
      },

      // Case 4: `Config.String("AUTH_SECRET")`.
      CallExpression(node) {
        const called = resolveMember(unwrap(node.callee as AnyNode));
        if (called === null || called.namespace !== CONFIG_NAMESPACE) return;
        if (!PLAIN_CONFIG_READERS.has(called.member)) return;
        const argument = node.arguments[0] as AnyNode | undefined;
        if (argument === undefined) return;
        const key = configKey(argument);
        if (typeof key !== 'string' || !options.secretConfigKeys.test(key)) return;
        report(node as unknown as AnyNode, 'secretConfigKey', {
          member: called.member,
          name: key,
        });
      },
    };
  },
});
