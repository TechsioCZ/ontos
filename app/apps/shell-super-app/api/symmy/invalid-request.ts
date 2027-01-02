import { Array as EffectArray, Effect, Match, Option, Predicate, Schema, SchemaAST, SchemaIssue } from 'effect';
import { HttpServerRequest } from 'effect/http';
import type { HttpApiEndpoint, HttpApiError } from 'effect/http-api';

import { SymmyClientIdempotencyKeySchema, symmyInvalidProblem } from './contract.ts';

const MAX_REPORTED_FAILURES = 10;
/** A caller chooses the names of unknown properties, so only a name shaped like a field name is repeated. */
const FIELD_NAME = /^[a-z][\w-]{0,63}$/iu;
const isIdempotencyKey = Schema.is(SymmyClientIdempotencyKeySchema);

type Path = readonly PropertyKey[];
interface Failure {
  readonly kind: string;
  readonly path: Path;
}

const pathText = (path: Path): string => {
  let text = '';
  for (const key of path) {
    if (Predicate.isNumber(key)) {
      text += `[${key}]`;
    } else {
      const name = Predicate.isString(key) && FIELD_NAME.test(key) ? key : '(unprintable name)';
      text += text === '' ? name : `.${name}`;
    }
  }
  return text;
};

/** The fixed fields that select this variant in the contract, such as `kind "PERSON"`. */
const variantOf = (ast: SchemaAST.AST): string | undefined => {
  const fixed = SchemaAST.isObjects(ast)
    ? ast.propertySignatures.flatMap(({ name, type }) =>
        SchemaAST.isLiteral(type) ? [`${String(name)} "${String(type.literal)}"`] : [],
      )
    : [];
  return fixed.length === 0 ? undefined : fixed.join(' and ');
};

/** Only what the contract itself states. A rule's own message is computed from the input, so it is never used. */
const ruleText = ({ filter: { annotations } }: SchemaIssue.Filter): string => {
  const stated = annotations?.expected ?? annotations?.description;
  return Predicate.isString(stated) ? `expected ${stated}` : 'breaks a rule of this field';
};

const typeText = (ast: SchemaAST.AST): string => {
  // A new issue carries no input, so its text states the schema only.
  const text = SchemaIssue.defaultLeafHook(new SchemaIssue.InvalidType(ast));
  return text.replace(/^Expected/u, 'expected');
};

const failuresOf = (issue: SchemaIssue.Issue, path: Path): readonly Failure[] =>
  Match.value(issue).pipe(
    Match.tag('Pointer', (pointer) => failuresOf(pointer.issue, [...path, ...pointer.path])),
    Match.tag('Encoding', (encoding) => failuresOf(encoding.issue, path)),
    Match.tag('Filter', (filter): readonly Failure[] =>
      // A rule may point at the field it is about; what it says there is computed from the input.
      failuresOf(filter.issue, path).map((failure) => ({ kind: ruleText(filter), path: failure.path })),
    ),
    Match.tag('Composite', ({ issues }) => issues.flatMap((nested) => failuresOf(nested, path))),
    Match.tag('AnyOf', ({ ast, issues }): readonly Failure[] => {
      if (issues.length > 0) {
        return issues.flatMap((nested) => failuresOf(nested, path));
      }
      const variants = ast.types.flatMap((type) => variantOf(type) ?? []);
      return [{ kind: variants.length === 0 ? typeText(ast) : `expected ${variants.join(' or ')}`, path }];
    }),
    Match.tag('MissingKey', (): readonly Failure[] =>
      // The contract's only required list position is the first one of a list that may not be empty.
      path.at(-1) === 0 ? [{ kind: 'must not be empty', path: path.slice(0, -1) }] : [{ kind: 'is required', path }],
    ),
    Match.tag('UnexpectedKey', ({ ast }): readonly Failure[] => {
      const variant = variantOf(ast);
      return [{ kind: variant === undefined ? 'is not a known field' : `is not allowed for ${variant}`, path }];
    }),
    Match.tag('InvalidType', ({ ast }): readonly Failure[] => [{ kind: typeText(ast), path }]),
    Match.tag('InvalidValue', 'Forbidden', 'OneOf', (): readonly Failure[] => [{ kind: 'is not a valid value', path }]),
    Match.exhaustive,
  );

/** Where a failure outside the body lies. A body path needs no prefix. */
const slotPrefix = (kind: HttpApiError.HttpApiSchemaError['kind']): string =>
  kind === 'Payload' ? '' : `${kind.toLowerCase()} `;

/** The first failing fields with the kind of each failure, and never a value from the request. */
const describeSymmyFailures = ({ cause, kind }: HttpApiError.HttpApiSchemaError): readonly string[] => {
  const texts = failuresOf(cause.issue, []).map((failure) => {
    const path = pathText(failure.path);
    return `${slotPrefix(kind)}${path === '' ? '(whole)' : path}: ${failure.kind}`;
  });
  const distinct = EffectArray.dedupe(texts);
  return distinct.length > MAX_REPORTED_FAILURES
    ? [...distinct.slice(0, MAX_REPORTED_FAILURES), 'more fields fail']
    : distinct;
};

/** The caller's key, unless it is malformed or repeats the API key. */
const loggableIdempotencyKey = ({ headers }: HttpServerRequest.HttpServerRequest): Option.Option<string> => {
  const key = headers['idempotency-key'];
  const credential = headers['x-api-key'];
  return isIdempotencyKey(key) && (credential === undefined || credential === '' || !key.includes(credential))
    ? Option.some(key)
    : Option.none();
};

/** Logs which fields of a refused request fail its contract, and answers the 400 that names the same fields. */
export const refuseInvalidSymmyRequest = Effect.fn('SymmyIngress.refuseInvalidRequest')(function* refuseInvalid(
  schemaFailure: HttpApiError.HttpApiSchemaError,
  { endpoint }: { readonly endpoint: HttpApiEndpoint.Top },
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const failures = describeSymmyFailures(schemaFailure).join('; ');
  yield* Effect.logWarning('Symmy request refused: it does not match its contract').pipe(
    Effect.annotateLogs({
      failures,
      route: `${endpoint.method} ${endpoint.path}`,
      ...Option.match(loggableIdempotencyKey(request), {
        onNone: () => ({}),
        onSome: (idempotencyKey) => ({ idempotencyKey }),
      }),
    }),
  );
  return yield* Effect.fail({
    ...symmyInvalidProblem,
    detail: `${symmyInvalidProblem.detail} Failing fields: ${failures}.`,
  });
});
