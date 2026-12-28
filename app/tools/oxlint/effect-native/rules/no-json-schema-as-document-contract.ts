/**
 * Audit finding: **A7** — "Give topology, composition, and authorization evidence shared Schemas"
 * (`docs/architecture/EFFECT_V4_ANTIPATTERN_AUDIT.md`).
 *
 * A7 records that "authoritative topology and authorization documents are decoded using
 * combinations of `JSON.parse`, `Schema.Json`, optional interfaces, structural walking, exact-key
 * comparisons, and casts", listing `apps/shell-super-app/modern.config.ts:101`,
 * `apps/shell-super-app/module-deployment-allowlist.config.ts:62`,
 * `apps/shell-super-app/api/modules/deployment-allowlist.ts:25`,
 * `apps/shell-super-app/api/verticals/installed-verticals.ts:37` and the
 * `scripts/authorization/*` readers as evidence. The Effect v4 target is a shared
 * composition-contract package holding real Schemas for reference topology, ownership, local
 * overlays, deployment allowlists, Module Federation manifests, authorization rollout contracts and
 * readiness/would-deny evidence, decoded through the *same* Schemas by every runtime, build and
 * script consumer.
 *
 * `Schema.Json` (and `Schema.Record(Schema.String, Schema.Json)`, `Schema.Array(Schema.Json)`) is a
 * *shape-free* codec: it proves the value is JSON and nothing else. Decoding an authoritative
 * document through it does not validate the document — it merely licences the hand-written walk
 * that follows (`Predicate.isObjectKeyword`, `Array.isArray`, `entry['kind'] !== 'vertical'`,
 * `throw new TypeError(...)`), which is precisely the structural walking / exact-key comparison /
 * cast pile A7 targets. The same applies to `Schema.Schema.Type<typeof Schema.Json>` used as the
 * declared *type* of a topology document or build-time global: the alias is the seed from which
 * every hand-rolled `object(value)` helper in these files grows.
 *
 * What is detected
 * - A `Schema` codec entry point (`decode*`, `encode*`, `validate*`, `is`, `asserts`, `standardSchemaV1`;
 *   configurable via `codecMembers`) whose schema argument is `Schema.Json` / `Schema.JsonValue`,
 *   `Schema.Record(<key>, Schema.Json)` or `Schema.Array(Schema.Json)` — either written inline, or
 *   named by a lexically resolved `const` in the same file whose initialiser is one of those. Wrappers
 *   (`Schema.optional`, `Schema.optionalKey`, `Schema.NullOr`, `Schema.UndefinedOr`,
 *   `Schema.NullishOr`, `Schema.mutable`) are unwrapped first.
 * - A module-scope initialiser or static readonly class property value that *is*
 *   one of those shapes and is not a field of a `Schema.Struct` / `Schema.Class` /
 *   `Schema.TaggedError` / `Schema.TaggedRequest` / `Schema.Union` argument.
 * - `typeof Schema.Json` (a `TSTypeQuery`) inside a `type X = …` alias or a `declare const/let/var`
 *   annotation — the `type JsonValue = Schema.Schema.Type<typeof Schema.Json>` /
 *   `declare const ULTRAMODERN_GATEWAY_AUDIENCE_TOPOLOGY: JsonValue` pair that opens every A7 reader.
 * - Aliased imports (`import { Schema as S } from "effect"`), submodule namespace imports
 *   (`import * as Schema from "effect/Schema"`), direct member imports
 *   (`import { Json } from "effect/Schema"`), computed access (`Schema["Json"]`), optional chaining,
 *   point-free/`pipe` usage (`pipe(raw, Schema.decodeUnknownEffect(Schema.Json))`), and `.ts`/`.mts`/
 *   `.cts`/`.tsx` alike across `apps/`, `verticals/`, `packages/` and `scripts/`.
 *
 * What is deliberately allowed
 * - **`Schema.Json` as a Struct/Class/TaggedError/TaggedRequest/Union field** (including under
 *   `Schema.optional*` / `Schema.NullOr` wrappers). The audit's "Existing patterns to preserve"
 *   section explicitly blesses "Outbox payloads already use `Schema.Json`, registered payload
 *   Schemas, and Drizzle JSONB correctly": `Schema.Struct({ payloadJson: Schema.Json })` is an
 *   *opaque payload carried inside* a typed envelope, not a document contract. Never reported.
 * - **Opaque-payload owners** (`allowPaths`, default `packages/core-runtime/src/outbox/**` and the
 *   action collector/events/context modules): the audit evidence envelope and outbox payload are
 *   genuinely shape-free by design, and their `Schema.decodeUnknownEffect(Schema.Json)` calls are
 *   already the correct Effect-native form.
 * - **Opaque JSON key ordering**: a local record partition used only to guard a typed JSON-to-JSON
 *   traversal with array mapping, record entry sorting, and recursive value mapping. Named fields,
 *   literal selectors, filters, mutation, unknown input, and other codec consumers remain reported.
 * - **Test files** (`ignoreTestFiles`, default `true`): fixtures build deliberately malformed JSON
 *   documents to prove rejection (D tier), and the audit blesses "several tests already decode
 *   responses through Schema".
 * - Anything that is not Effect's `Schema` namespace — a local `Schema` shadow, a `Json` from a
 *   non-Effect module, an interface member or function parameter typed `JsonValue` (only the
 *   declaring alias/`declare const` is reported, once, rather than every use), and every other
 *   D-tier shape (`Layer.orDie` at a startup root, `JSON.stringify` in external test fixture APIs,
 *   native array operations, correct Drizzle JSONB / HttpApi serialization).
 *
 * Static limits: opaque ownership is path-scoped; aliases are immutable and depth-bounded.
 * Object fields may be hoisted Struct fields or registered outbox descriptors, so they are not
 * classified as document declarations. Dynamic imports and arbitrary pipe transformations are not followed.
 *
 * Report-only: no fixer, no suggestion.
 */
import { defineRule } from '@oxlint/plugins';
import type { Context, ESTree } from '@oxlint/plugins';

import { unwrapNode } from '../shared/ast.ts';
import { isUnshadowedGlobal, lookupVariable, resolvesToImport } from '../shared/bindings.ts';
import { collectEffectBindings } from '../shared/effect-imports.ts';
import { collectSchemaLocals, importedName } from '../shared/imports.ts';
import { booleanOption as boolean, optionRecord, stringArray } from '../shared/options.ts';
import { isTestFile, matchesGlobs, scopePath } from '../shared/paths.ts';
import { constSchemaAlias as constantInitializer, schemaIdentity } from '../shared/schema-identity.ts';

const SCHEMA_NAMESPACE = 'Schema';

/** Shape-free JSON codecs on Effect's `Schema` namespace. */
const DEFAULT_JSON_MEMBERS = ['Json', 'JsonValue'];

/** Codec entry points whose first argument is the schema being used as the document contract. */
const DEFAULT_CODEC_MEMBERS = [
  'asserts',
  'decode',
  'decodeEffect',
  'decodeResult',
  'decodeSync',
  'decodeUnknown',
  'decodeUnknownEffect',
  'decodeUnknownResult',
  'decodeUnknownSync',
  'encode',
  'encodeEffect',
  'encodeResult',
  'encodeSync',
  'encodeUnknown',
  'encodeUnknownEffect',
  'encodeUnknownResult',
  'encodeUnknownSync',
  'is',
  'standardSchemaV1',
  'validate',
  'validateEffect',
  'validateResult',
  'validateSync',
];

/**
 * Modules that legitimately own an opaque JSON payload: the outbox message body and the action
 * audit-evidence envelope. The audit's "Existing patterns to preserve" section blesses both.
 */
const DEFAULT_ALLOW_PATHS = [
  'packages/core-runtime/src/outbox/**',
  'packages/core-runtime/src/actions/collector.ts',
  'packages/core-runtime/src/actions/events.ts',
  'packages/core-runtime/src/actions/context.ts',
];

/** Combinators that wrap a field schema without changing what it validates. */
const TRANSPARENT_WRAPPERS = new Set([
  'mutable',
  'NullishOr',
  'NullOr',
  'optional',
  'optionalKey',
  'OptionFromNullishOr',
  'OptionFromNullOr',
  'readonly',
  'Readonly',
  'UndefinedOr',
]);

/** `Schema.Array(Schema.Json)` and friends: the element schema is the contract. */
const ARRAY_COMBINATORS = new Set(['Array', 'ArrayEnsure', 'NonEmptyArray', 'ReadonlyArray']);

/** Node types that end module scope. */
const SCOPE_BREAKERS = new Set([
  'ArrowFunctionExpression',
  'ClassBody',
  'FunctionDeclaration',
  'FunctionExpression',
  'StaticBlock',
  'TSDeclareFunction',
  'TSEmptyBodyFunctionExpression',
]);

/** Expression wrappers that are transparent for the purpose of recognising a schema expression. */
const EXPRESSION_WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSInstantiationExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
]);

/** Guard against pathological `const a = b; const b = a;` chains while resolving aliases. */
const MAX_RESOLUTION_DEPTH = 8;

interface RuleOptions {
  readonly allowPaths: readonly string[];
  readonly codecMembers: readonly string[];
  readonly ignoreTestFiles: boolean;
  readonly jsonMembers: readonly string[];
}

function readOptions(context: Context): RuleOptions {
  const record = optionRecord(context.options?.[0]);
  return {
    allowPaths: stringArray(record['allowPaths'], DEFAULT_ALLOW_PATHS),
    codecMembers: stringArray(record['codecMembers'], DEFAULT_CODEC_MEMBERS),
    ignoreTestFiles: boolean(record['ignoreTestFiles'], true),
    jsonMembers: stringArray(record['jsonMembers'], DEFAULT_JSON_MEMBERS),
  };
}

function unwrapExpression(node: ESTree.Node): ESTree.Node {
  return unwrapNode(node, {
    wrappers: EXPRESSION_WRAPPERS,
    maxDepth: MAX_RESOLUTION_DEPTH,
  });
}

function recordValue(args: ESTree.CallExpression['arguments']): ESTree.Node | null {
  if (args.length >= 2) {
    const second = args[1];
    return second && second.type !== 'SpreadElement' ? second : null;
  }
  return recordObjectValue(args[0]);
}

function recordObjectValue(first: ESTree.Node | undefined): ESTree.Node | null {
  if (first?.type !== 'ObjectExpression') return null;
  let value: ESTree.Node | null = null;
  for (const property of first.properties) {
    if (property.type !== 'Property' || property.computed) continue;
    if (property.key.type === 'Identifier' && property.key.name === 'value') value = property.value;
  }
  return value;
}

export const rule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Audit A7: disallow `Schema.Json` (and `Schema.Record(Schema.String, Schema.Json)` / ' +
        '`Schema.Array(Schema.Json)` / `Schema.Schema.Type<typeof Schema.Json>`) as the contract for an ' +
        'authoritative document. Topology, ownership, local overlays, deployment allowlists, Module ' +
        'Federation manifests, authorization rollout contracts and readiness evidence must be decoded ' +
        'through the shared composition-contract Schemas, not through a shape-free JSON codec followed by ' +
        'a hand-written structural walk. `Schema.Json` as a `Schema.Struct` field (outbox payloads, audit ' +
        'evidence) stays allowed.',
    },
    messages: {
      jsonCodecArgument:
        '`{{shape}}` is the schema handed to `{{namespace}}.{{codec}}`, so this decodes the document as ' +
        'shape-free JSON and leaves every field to a hand-written walk (`Predicate.isObjectKeyword`, ' +
        '`Array.isArray`, exact-key comparisons, `throw new TypeError`) — audit A7: "authoritative topology ' +
        'and authorization documents are decoded using combinations of `JSON.parse`, `Schema.Json`, optional ' +
        'interfaces, structural walking, exact-key comparisons, and casts". Decode topology, ownership, ' +
        'overlays, deployment allowlists, Module Federation manifests and authorization rollout contracts ' +
        'through the shared composition-contract `Schema.Struct`/`Schema.Class` definitions so the same ' +
        'Schema serves runtime, build and script consumers. `Schema.Json` remains correct as a ' +
        '`Schema.Struct` field for genuinely opaque payloads (outbox, audit evidence).',
      jsonDocumentSchema:
        '`{{shape}}` is declared here as a document schema, which validates "this is JSON" and nothing ' +
        'else — audit A7: topology/composition/authorization evidence needs shared Schemas, not a shape-free ' +
        'codec plus structural walking and casts. Replace it with the shared composition-contract ' +
        '`Schema.Struct`/`Schema.Class` for this document (reference topology, ownership, local overlay, ' +
        'deployment allowlist, Module Federation manifest, rollout contract, readiness evidence). ' +
        '`Schema.Json` inside a `Schema.Struct` field stays allowed for opaque payloads.',
      jsonDocumentType:
        '`typeof {{reference}}` types this declaration as shape-free JSON, which is the seed of the ' +
        'hand-rolled `object(value)` / exact-key walk A7 targets ("optional interfaces, structural walking, ' +
        'exact-key comparisons, and casts"). Derive the type from the shared composition-contract Schema ' +
        'for this document (`Schema.Schema.Type<typeof ReferenceTopology>`) and decode the value through ' +
        'that Schema instead of walking it by hand.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allowPaths: { type: 'array', items: { type: 'string' } },
          codecMembers: { type: 'array', items: { type: 'string' } },
          ignoreTestFiles: { type: 'boolean' },
          jsonMembers: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [
      {
        allowPaths: DEFAULT_ALLOW_PATHS,
        codecMembers: DEFAULT_CODEC_MEMBERS,
        ignoreTestFiles: true,
        jsonMembers: DEFAULT_JSON_MEMBERS,
      },
    ],
  },
  create(context) {
    const options = readOptions(context);
    const path = scopePath(context.filename);
    if (matchesGlobs(path, options.allowPaths)) return {};
    if (options.ignoreTestFiles && isTestFile(path)) return {};

    const jsonMembers = new Set(options.jsonMembers);
    const codecMembers = new Set(options.codecMembers);
    if (jsonMembers.size === 0) return {};

    const program = context.sourceCode.ast;
    const bindings = collectEffectBindings(program);
    const locals = collectSchemaLocals(program, bindings);

    /**
     * The `Schema` export a node names: `Schema.Record` / `S["Record"]` / `Schema?.Record` on a
     * namespace binding, or a bare identifier bound by `import { Record as SchemaRecord } from
     * "effect/Schema"`. `null` for anything that is not Effect's `Schema`.
     */
    const schemaReference = (node: ESTree.Node): string | null =>
      schemaIdentity(context, node, [], 0, {
        templates: true,
        unwrap: {
          wrappers: EXPRESSION_WRAPPERS,
          maxDepth: MAX_RESOLUTION_DEPTH,
        },
      });

    /** `Schema.Json` / `S.Json` / `Schema["Json"]` / a bare `Json` imported from `effect/Schema`. */
    const isBareJson = (node: ESTree.Node): boolean => {
      const member = schemaReference(node);
      return member !== null && jsonMembers.has(member);
    };

    /**
     * Describe `node` when it is a shape-free JSON *document* schema, resolving module-scope
     * aliases and unwrapping transparent combinators. Returns the shape to quote in the message.
     */
    const jsonDocumentShape = (node: ESTree.Node, depth: number, seen: Set<string>): string | null => {
      if (depth > MAX_RESOLUTION_DEPTH) return null;
      const current = unwrapExpression(node);

      if (isBareJson(current)) return `${SCHEMA_NAMESPACE}.Json`;

      if (current.type === 'Identifier') return aliasDocumentShape(current, depth, seen);

      if (current.type !== 'CallExpression') return null;
      return combinatorDocumentShape(current, depth, seen);
    };

    const combinatorDocumentShape = (
      current: ESTree.CallExpression,
      depth: number,
      seen: Set<string>,
    ): string | null => {
      const combinator = schemaReference(unwrapExpression(current.callee));
      if (combinator === null) return null;
      const args = current.arguments;

      if (TRANSPARENT_WRAPPERS.has(combinator)) return argumentDocumentShape(args[0], depth, seen);
      if (ARRAY_COMBINATORS.has(combinator)) {
        return argumentDocumentShape(args[0], depth, seen) === null
          ? null
          : `${SCHEMA_NAMESPACE}.${combinator}(${SCHEMA_NAMESPACE}.Json)`;
      }

      if (combinator === 'Record') {
        const value = recordValue(args);
        if (value === null) return null;
        return jsonDocumentShape(value, depth + 1, seen) === null
          ? null
          : `${SCHEMA_NAMESPACE}.Record(…, ${SCHEMA_NAMESPACE}.Json)`;
      }

      return null;
    };

    const argumentDocumentShape = (
      argument: ESTree.Node | undefined,
      depth: number,
      seen: Set<string>,
    ): string | null => {
      if (argument === undefined || argument.type === 'SpreadElement') return null;
      return jsonDocumentShape(argument, depth + 1, seen);
    };

    const aliasDocumentShape = (
      current: Extract<ESTree.Node, { type: 'Identifier' }>,
      depth: number,
      seen: Set<string>,
    ): string | null => {
      if (seen.has(current.name)) return null;
      const definition = lookupVariable(context, current)?.defs.find(
        (def) => def.type === 'Variable' && def.node.type === 'VariableDeclarator',
      );
      const declarator = definition && constantInitializer(definition);
      if (!declarator?.init) return null;
      seen.add(current.name);
      return jsonDocumentShape(declarator.init, depth + 1, seen);
    };

    const describe = (node: ESTree.Node): string | null => jsonDocumentShape(node, 0, new Set<string>());

    /**
     * The `Schema` member a call ultimately targets, unwrapping the curried forms
     * `Schema.TaggedError<Self>()("Tag", {...})` and `Schema.Class<Self>("X")({...})`.
     */
    const calledSchemaMember = (call: ESTree.CallExpression): string | null => {
      let callee: ESTree.Node = unwrapExpression(call.callee);
      for (let step = 0; step < MAX_RESOLUTION_DEPTH; step += 1) {
        const member = schemaReference(callee);
        if (member !== null) return member;
        if (callee.type !== 'CallExpression') return null;
        callee = unwrapExpression(callee.callee);
      }
      return null;
    };

    /**
     * `true` when the node sits inside a `Schema` combinator call — a `Schema.Struct` /
     * `Schema.Class` / `Schema.TaggedError` fields object above all, which is the blessed
     * opaque-payload shape the audit preserves, but also any other combinator whose own
     * declarator or codec-argument report already covers the site (so it is never double-reported).
     */
    const insideSchemaCall = (node: ESTree.Node): boolean => {
      let current: ESTree.Node | null = node.parent ?? null;
      for (let step = 0; step < 64 && current !== null; step += 1) {
        if (current.type === 'Program') return false;
        if (current.type === 'CallExpression' && calledSchemaMember(current) !== null) return true;
        current = current.parent ?? null;
      }
      return false;
    };

    const atModuleScope = (node: ESTree.Node): boolean => {
      let current: ESTree.Node | null = node.parent ?? null;
      for (let step = 0; step < 64 && current !== null; step += 1) {
        if (SCOPE_BREAKERS.has(current.type)) return false;
        if (current.type === 'Program') return true;
        current = current.parent ?? null;
      }
      return false;
    };

    /** `type X = …` alias or `declare const x: …` — where an opaque JSON *type* becomes a contract. */
    const inTypeContract = (node: ESTree.Node): boolean => {
      let current: ESTree.Node | null = node.parent ?? null;
      for (let step = 0; step < 64 && current !== null; step += 1) {
        if (current.type === 'TSTypeAliasDeclaration') return true;
        if (current.type === 'VariableDeclaration') return current.declare === true;
        if (current.type === 'Program') return false;
        current = current.parent ?? null;
      }
      return false;
    };

    const isEffectPipe = (input: ESTree.Node): boolean => {
      const node = unwrapExpression(input);
      if (node.type !== 'Identifier') return false;
      return (
        lookupVariable(context, node)?.defs.some(
          (def) =>
            def.type === 'ImportBinding' &&
            def.node.type === 'ImportSpecifier' &&
            importedName(def.node) === 'pipe' &&
            def.node.importKind !== 'type' &&
            def.parent?.type === 'ImportDeclaration' &&
            def.parent.importKind !== 'type' &&
            ['effect', 'effect/Function'].includes(def.parent.source.value),
        ) ?? false
      );
    };

    const reportPipedCodec = (node: ESTree.CallExpression): void => {
      // Only actual Effect pipe, with the codec immediately following the schema.
      if (node.arguments.length < 2 || !isEffectPipe(node.callee)) return;
      const [subject, next] = node.arguments;
      if (subject === undefined || next === undefined) return;
      if (subject.type === 'SpreadElement' || next.type === 'SpreadElement') return;
      const codec = schemaReference(next);
      const shape = describe(subject);
      if (codec && codecMembers.has(codec) && shape)
        context.report({
          node: subject,
          messageId: 'jsonCodecArgument',
          data: { codec, namespace: 'Schema', shape },
        });
    };

    const typeQueryReference = (expression: ESTree.TSTypeQuery['exprName']): string | null => {
      if (expression.type === 'TSQualifiedName') {
        const left = expression.left;
        if (left.type !== 'Identifier') return null;
        if (!locals.schema.has(left.name) || !resolvesToImport(context, left)) return null;
        return jsonMembers.has(expression.right.name) ? `${left.name}.${expression.right.name}` : null;
      }
      if (expression.type !== 'Identifier') return null;
      const imported = locals.direct.get(expression.name);
      if (imported === undefined || !jsonMembers.has(imported)) return null;
      return resolvesToImport(context, expression) ? expression.name : null;
    };

    /** A generic JSON-to-JSON key ordering pass is not an authoritative document reader.
     * Keep this proof lexical and closed: no named fields, literal selectors, filtering,
     * arbitrary calls, mutation, or untyped input. A nearby document walk still reports.
     */

    const isJsonAnnotation = (annotation: ESTree.Node | null | undefined): boolean => {
      if (annotation?.type !== 'TSTypeAnnotation') return false;
      const type = annotation.typeAnnotation;
      return (
        type.type === 'TSTypeReference' &&
        type.typeName.type === 'TSQualifiedName' &&
        schemaReference(type.typeName.left) === '@schema' &&
        jsonMembers.has(type.typeName.right.name)
      );
    };

    const sameBinding = (left: ESTree.Node | null | undefined, right: ESTree.Node): boolean =>
      left?.type === 'Identifier' &&
      right.type === 'Identifier' &&
      lookupVariable(context, left) !== null &&
      lookupVariable(context, left) === lookupVariable(context, right);

    const constantValue = (node: ESTree.Node | undefined): ESTree.Node | null => {
      if (node?.type !== 'Identifier') return null;
      const definition = lookupVariable(context, node)?.defs.find((entry) => entry.type === 'Variable');
      return definition ? (constantInitializer(definition)?.init ?? null) : null;
    };

    const methodCall = (node: ESTree.Node | null | undefined, name: string): ESTree.CallExpression | null =>
      node?.type === 'CallExpression' &&
      !node.optional &&
      node.callee.type === 'MemberExpression' &&
      !node.callee.computed &&
      !node.callee.optional &&
      node.callee.property.type === 'Identifier' &&
      node.callee.property.name === name
        ? node
        : null;

    const receiver = (call: ESTree.CallExpression | null): ESTree.Node | null =>
      call?.callee.type === 'MemberExpression' ? call.callee.object : null;

    const nativeCall = (
      node: ESTree.Node | null | undefined,
      host: string,
      name: string,
    ): ESTree.CallExpression | null => {
      const call = methodCall(node, name);
      const object = receiver(call);
      return object && isUnshadowedGlobal(context, object, host) ? call : null;
    };

    const returnedValue = (node: ESTree.Node | null | undefined): ESTree.Node | null => {
      if (node?.type === 'ReturnStatement') return node.argument;
      if (node?.type !== 'BlockStatement' || node.body.length !== 1 || node.body[0]?.type !== 'ReturnStatement')
        return null;
      return node.body[0].argument;
    };

    const comparesKeys = (node: ESTree.Node, operator: '<' | '>', left: ESTree.Node, right: ESTree.Node): boolean =>
      node.type === 'BinaryExpression' &&
      node.operator === operator &&
      sameBinding(node.left, left) &&
      sameBinding(node.right, right);

    const numericResult = (node: ESTree.Node | null | undefined, value: number): boolean =>
      node?.type === 'Literal'
        ? node.value === value
        : value === -1 &&
          node?.type === 'UnaryExpression' &&
          node.operator === '-' &&
          node.argument.type === 'Literal' &&
          node.argument.value === 1;

    // Prove the comparator itself. An imported callable or a local function with any
    // other statement could inspect/mutate record values and must remain a finding.
    const isKeyComparator = (node: ESTree.Node | undefined): boolean => {
      const fn = constantValue(node);
      if (fn?.type !== 'ArrowFunctionExpression' || fn.async || fn.params.length !== 2) return false;
      const [leftTuple, rightTuple] = fn.params;
      if (
        leftTuple?.type !== 'ArrayPattern' ||
        rightTuple?.type !== 'ArrayPattern' ||
        leftTuple.elements.length !== 1 ||
        rightTuple.elements.length !== 1
      )
        return false;
      const [left] = leftTuple.elements;
      const [right] = rightTuple.elements;
      if (left?.type !== 'Identifier' || right?.type !== 'Identifier') return false;
      let tail: ESTree.Node | null = fn.body;
      if (fn.body.type === 'BlockStatement') {
        if (fn.body.body.length !== 2) return false;
        const [first, last] = fn.body.body;
        if (
          first?.type !== 'IfStatement' ||
          first.alternate !== null ||
          !comparesKeys(first.test, '<', left, right) ||
          !numericResult(returnedValue(first.consequent), -1)
        )
          return false;
        tail = returnedValue(last);
      } else {
        if (
          fn.body.type !== 'ConditionalExpression' ||
          !comparesKeys(fn.body.test, '<', left, right) ||
          !numericResult(fn.body.consequent, -1)
        )
          return false;
        tail = fn.body.alternate;
      }
      return (
        tail?.type === 'ConditionalExpression' &&
        comparesKeys(tail.test, '>', left, right) &&
        numericResult(tail.consequent, 1) &&
        numericResult(tail.alternate, 0)
      );
    };

    const preservesEntry = (node: ESTree.Node | undefined, self: ESTree.Node): boolean => {
      if (
        node?.type !== 'ArrowFunctionExpression' ||
        node.async ||
        node.params.length !== 1 ||
        node.body.type !== 'ArrayExpression' ||
        node.body.elements.length !== 2
      )
        return false;
      const [tuple] = node.params;
      if (tuple?.type !== 'ArrayPattern' || tuple.elements.length !== 2) return false;
      const [keyBinding, valueBinding] = tuple.elements;
      if (keyBinding?.type !== 'Identifier' || valueBinding?.type !== 'Identifier') return false;
      const [key, nested] = node.body.elements;
      return (
        sameBinding(key, keyBinding) &&
        nested?.type === 'CallExpression' &&
        !nested.optional &&
        sameBinding(nested.callee, self) &&
        nested.arguments.length === 1 &&
        sameBinding(nested.arguments[0], valueBinding)
      );
    };

    const preservesRecord = (node: ESTree.Node | null, value: ESTree.Node, self: ESTree.Node): boolean => {
      const fromEntries = nativeCall(node, 'Object', 'fromEntries');
      if (!fromEntries || fromEntries.arguments.length !== 1) return false;
      const map = methodCall(fromEntries.arguments[0], 'map');
      if (!map || map.arguments.length !== 1 || !preservesEntry(map.arguments[0], self)) return false;
      const sort = methodCall(receiver(map), 'toSorted');
      if (!sort || sort.arguments.length !== 1 || !isKeyComparator(sort.arguments[0])) return false;
      const entries = nativeCall(receiver(sort), 'Object', 'entries');
      return entries !== null && entries.arguments.length === 1 && sameBinding(entries.arguments[0], value);
    };

    const isOpaqueOrderingGuard = (codec: ESTree.Node | null | undefined): boolean => {
      if (codec?.type !== 'CallExpression' || schemaReference(codec.callee) !== 'is' || codec.arguments.length !== 1)
        return false;
      const record = constantValue(codec.arguments[0]) ?? codec.arguments[0];
      if (
        record?.type !== 'CallExpression' ||
        schemaReference(record.callee) !== 'Record' ||
        record.arguments.length !== 2 ||
        record.arguments[0] === undefined ||
        record.arguments[1] === undefined ||
        schemaReference(record.arguments[0]) !== 'String' ||
        !isBareJson(record.arguments[1])
      )
        return false;
      const invocation = codec.parent;
      if (
        invocation?.type !== 'CallExpression' ||
        invocation.callee !== codec ||
        invocation.optional ||
        invocation.arguments.length !== 1
      )
        return false;
      const [value] = invocation.arguments;
      if (value?.type !== 'Identifier') return false;
      const fn = lookupVariable(context, value)?.defs.find((definition) => definition.type === 'Parameter')?.node;
      if (
        fn?.type !== 'ArrowFunctionExpression' ||
        fn.async ||
        fn.params.length !== 1 ||
        fn.params[0]?.type !== 'Identifier' ||
        !isJsonAnnotation(fn.params[0].typeAnnotation) ||
        !isJsonAnnotation(fn.returnType) ||
        fn.body.type !== 'BlockStatement' ||
        fn.body.body.length !== 3
      )
        return false;
      const declaration = fn.parent;
      if (
        declaration?.type !== 'VariableDeclarator' ||
        declaration.id.type !== 'Identifier' ||
        constantValue(declaration.id) !== fn
      )
        return false;
      const self = declaration.id;
      const [arrayBranch, recordBranch, scalarBranch] = fn.body.body;
      if (
        arrayBranch?.type !== 'IfStatement' ||
        arrayBranch.alternate !== null ||
        recordBranch?.type !== 'IfStatement' ||
        recordBranch.alternate !== null ||
        recordBranch.test !== invocation ||
        !sameBinding(returnedValue(scalarBranch), value)
      )
        return false;
      const arrayTest = nativeCall(arrayBranch.test, 'Array', 'isArray');
      const arrayMap = methodCall(returnedValue(arrayBranch.consequent), 'map');
      return (
        arrayTest !== null &&
        arrayTest.arguments.length === 1 &&
        sameBinding(arrayTest.arguments[0], value) &&
        arrayMap !== null &&
        sameBinding(receiver(arrayMap), value) &&
        arrayMap.arguments.length === 1 &&
        sameBinding(arrayMap.arguments[0], self) &&
        preservesRecord(returnedValue(recordBranch.consequent), value, self)
      );
    };

    const isOrderingPartition = (node: ESTree.VariableDeclarator): boolean => {
      if (node.id.type !== 'Identifier' || node.parent?.parent?.type === 'ExportNamedDeclaration') return false;
      const reads = lookupVariable(context, node.id)?.references.filter((reference) => reference.isRead()) ?? [];
      return reads.length > 0 && reads.every((reference) => isOpaqueOrderingGuard(reference.identifier.parent));
    };

    return {
      CallExpression(node) {
        const codec = schemaReference(unwrapExpression(node.callee));
        if (codec === null) reportPipedCodec(node);
        if (codec === null || !codecMembers.has(codec)) return;
        const first = node.arguments[0];
        if (first === undefined || first.type === 'SpreadElement') return;
        const shape = describe(first);
        if (shape === null || isOpaqueOrderingGuard(node)) return;
        const callee = unwrapExpression(node.callee);
        const namespace =
          callee.type === 'MemberExpression' && callee.object.type === 'Identifier'
            ? callee.object.name
            : SCHEMA_NAMESPACE;
        context.report({
          node: first,
          messageId: 'jsonCodecArgument',
          data: { codec, namespace, shape },
        });
      },

      VariableDeclarator(node) {
        if (node.init === null) return;
        if (!atModuleScope(node)) return;
        if (insideSchemaCall(node) || isOrderingPartition(node)) return;
        const shape = describe(node.init);
        if (shape === null) return;
        context.report({
          node: node.init,
          messageId: 'jsonDocumentSchema',
          data: { shape },
        });
      },

      PropertyDefinition(node) {
        if (!node.static || !node.readonly || node.value === null || insideSchemaCall(node)) return;
        const shape = describe(node.value);
        if (shape !== null)
          context.report({
            node: node.value,
            messageId: 'jsonDocumentSchema',
            data: { shape },
          });
      },

      TSTypeQuery(node) {
        const reference = typeQueryReference(node.exprName);
        if (reference === null) return;
        if (!inTypeContract(node)) return;
        context.report({
          node,
          messageId: 'jsonDocumentType',
          data: { reference },
        });
      },
    };
  },
});
