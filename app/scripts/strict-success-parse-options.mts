import { parseSync } from 'oxc-parser';
import type { Argument, Expression, Program } from 'oxc-parser';

const nativeHttpApiImport = (program: Program): boolean =>
  program.body.some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      statement.importKind !== 'type' &&
      statement.source.value === 'effect/http-api' &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.local.name === 'HttpApi' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'HttpApi',
      ),
  );

const successParseOptionsKey = (key: Argument | undefined): boolean =>
  key?.type === 'MemberExpression' &&
  !key.computed &&
  key.object.type === 'Identifier' &&
  key.object.name === 'HttpApi' &&
  key.property.type === 'Identifier' &&
  key.property.name === 'SuccessParseOptions';

const strictSuccessOptions = (options: Argument | undefined): boolean => {
  if (options?.type !== 'ObjectExpression' || options.properties.length !== 1) {
    return false;
  }
  const [property] = options.properties;
  return (
    property?.type === 'Property' &&
    !property.computed &&
    !property.method &&
    property.kind === 'init' &&
    property.key.type === 'Identifier' &&
    property.key.name === 'onExcessProperty' &&
    property.value.type === 'Literal' &&
    property.value.value === 'error'
  );
};

const strictSuccessReceiver = (expression: Expression): Expression | undefined => {
  if (
    expression.type !== 'CallExpression' ||
    expression.arguments.length !== 2 ||
    expression.callee.type !== 'MemberExpression' ||
    expression.callee.computed ||
    expression.callee.property.type !== 'Identifier' ||
    expression.callee.property.name !== 'annotate'
  ) {
    return undefined;
  }
  const [key, options] = expression.arguments;
  return successParseOptionsKey(key) && strictSuccessOptions(options) ? expression.callee.object : undefined;
};

/** Only native strict-success metadata is transparent to the generated group topology proof. */
export const withoutStrictGroupSuccessParseOptions = (source: string, apiName: string): string => {
  const parsed = parseSync('owner-api.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (parsed.errors.length > 0 || !nativeHttpApiImport(parsed.program)) {
    return source;
  }
  for (const statement of parsed.program.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') {
      continue;
    }
    for (const declaration of statement.declaration.declarations) {
      if (
        declaration.id.type !== 'Identifier' ||
        declaration.id.name !== apiName ||
        declaration.init?.type !== 'CallExpression' ||
        declaration.init.callee.type !== 'MemberExpression' ||
        declaration.init.callee.computed ||
        declaration.init.callee.property.type !== 'Identifier' ||
        declaration.init.callee.property.name !== 'add' ||
        declaration.init.arguments.length !== 1
      ) {
        continue;
      }
      const [group] = declaration.init.arguments;
      if (group === undefined || group.type === 'SpreadElement') {
        return source;
      }
      const receiver = strictSuccessReceiver(group);
      if (receiver !== undefined) {
        return source.slice(0, group.start) + source.slice(receiver.start, receiver.end) + source.slice(group.end);
      }
    }
  }
  return source;
};

/** Returns the unannotated expression only for the same closed, native metadata form. */
export const strictSuccessGroupReceiver = (source: string, expression: string): string | undefined => {
  const original = parseSync('owner-api.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (original.errors.length > 0 || !nativeHttpApiImport(original.program)) {
    return undefined;
  }
  const prefix = 'const group = ';
  const parsed = parseSync('owner-group.ts', `${prefix}${expression};`, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  const [statement] = parsed.program.body;
  const [declaration] = statement?.type === 'VariableDeclaration' ? statement.declarations : [];
  if (parsed.errors.length > 0 || declaration?.init === null || declaration?.init === undefined) {
    return undefined;
  }
  const receiver = strictSuccessReceiver(declaration.init);
  return receiver === undefined
    ? undefined
    : expression.slice(receiver.start - prefix.length, receiver.end - prefix.length);
};
