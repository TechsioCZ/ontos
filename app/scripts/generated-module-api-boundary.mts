import { Predicate, Result, Schema } from 'effect';
import { parseSync, Visitor } from 'oxc-parser';
import type {
  ArrowFunctionExpression,
  BindingIdentifier,
  CallExpression,
  Expression,
  Span,
  SpreadElement,
  Statement,
  Program,
  ObjectExpression,
} from 'oxc-parser';

import { LanguageVariant, SyntaxKind, createScanner } from 'tsrs/ast';

import { DelimiterDepth, toCamelCase } from './boundary-source-structure.mts';
import { withoutStrictGroupSuccessParseOptions } from './strict-success-parse-options.mts';

const REGISTRATION_API_SLOT = [
  '// <generated-module-registration-apis>',
  '// </generated-module-registration-apis>',
] as const;
const REGISTRATION_REPORT_SLOT = [
  '// <generated-module-registration-reports>',
  '// </generated-module-registration-reports>',
] as const;
const REGISTRATION_SEARCH_SLOT = [
  '// <generated-module-registration-search>',
  '// </generated-module-registration-search>',
] as const;
const MANIFEST_REPORT_SLOT = [
  '// <generated-module-manifest-reports>',
  '// </generated-module-manifest-reports>',
] as const;
const MANIFEST_SEARCH_SLOT = [
  '// <generated-module-manifest-search>',
  '// </generated-module-manifest-search>',
] as const;
const MANIFEST_SHELL_REPORT_SLOT = [
  '// <generated-module-shell-reports>',
  '// </generated-module-shell-reports>',
] as const;
const MANIFEST_SHELL_SEARCH_SLOT = [
  '// <generated-module-shell-search>',
  '// </generated-module-shell-search>',
] as const;

export { toPascalCase } from './boundary-source-structure.mts';

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

export interface GovernedClientToken {
  readonly kind: SyntaxKind;
  readonly value: string;
}

/** Out-of-range lookahead is a nonmatching token, never an invented identifier. */
const tokenKind = (tokens: readonly GovernedClientToken[], index: number): SyntaxKind | undefined =>
  tokens[index]?.kind;
const tokenValue = (tokens: readonly GovernedClientToken[], index: number): string | undefined => tokens[index]?.value;

const tokenDelimiter = new Map([
  [SyntaxKind.OpenBraceToken, '{'],
  [SyntaxKind.CloseBraceToken, '}'],
  [SyntaxKind.OpenBracketToken, '['],
  [SyntaxKind.CloseBracketToken, ']'],
  [SyntaxKind.OpenParenToken, '('],
  [SyntaxKind.CloseParenToken, ')'],
]);

const tokenBraceDelta = (kind: SyntaxKind | undefined): number => {
  if (kind === SyntaxKind.OpenBraceToken) {
    return 1;
  }
  return kind === SyntaxKind.CloseBraceToken ? -1 : 0;
};

type ExpectedToken = readonly [kind: SyntaxKind, value?: string];

const REGULAR_EXPRESSION_PRECEDERS = new Set([
  SyntaxKind.ColonToken,
  SyntaxKind.CommaToken,
  SyntaxKind.EqualsGreaterThanToken,
  SyntaxKind.EqualsToken,
  SyntaxKind.OpenBracketToken,
  SyntaxKind.OpenParenToken,
  SyntaxKind.ReturnKeyword,
]);

const scanTemplateDelimiter = (
  scanner: ReturnType<typeof createScanner>,
  scannedKind: SyntaxKind,
  templateExpressionBraceDepths: number[],
): SyntaxKind => {
  let kind = scannedKind;
  const templateDepthIndex = templateExpressionBraceDepths.length - 1;
  if (kind === SyntaxKind.TemplateHead) {
    templateExpressionBraceDepths.push(0);
  } else if (kind === SyntaxKind.OpenBraceToken && templateDepthIndex >= 0) {
    templateExpressionBraceDepths[templateDepthIndex] = (templateExpressionBraceDepths[templateDepthIndex] ?? 0) + 1;
  } else if (kind === SyntaxKind.CloseBraceToken && templateDepthIndex >= 0) {
    const braceDepth = templateExpressionBraceDepths[templateDepthIndex] ?? 0;
    if (braceDepth === 0) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateTail) {
        templateExpressionBraceDepths.pop();
      }
    } else {
      templateExpressionBraceDepths[templateDepthIndex] = braceDepth - 1;
    }
  }
  return kind;
};

export const tokenizeGovernedClient = (source: string): readonly GovernedClientToken[] => {
  const scanner = createScanner(true, LanguageVariant.Standard, source);
  const tokens: GovernedClientToken[] = [];
  const templateExpressionBraceDepths: number[] = [];
  let scannedKind = scanner.scan();
  while (scannedKind !== SyntaxKind.EndOfFile) {
    let kind: SyntaxKind = scannedKind;
    if (
      kind === SyntaxKind.SlashToken &&
      (tokens.length === 0 || REGULAR_EXPRESSION_PRECEDERS.has(tokens.at(-1)?.kind ?? SyntaxKind.Unknown))
    ) {
      kind = scanner.reScanSlashToken();
    }
    kind = scanTemplateDelimiter(scanner, kind, templateExpressionBraceDepths);
    tokens.push({ kind, value: scanner.getTokenValue() });
    scannedKind = scanner.scan();
  }
  return tokens;
};

const importStateAfter = (kind: SyntaxKind, inImport: boolean): boolean | undefined => {
  if (kind === SyntaxKind.SingleLineCommentTrivia || kind === SyntaxKind.MultiLineCommentTrivia) {
    return inImport;
  }
  if (kind === SyntaxKind.ImportKeyword) {
    return true;
  }
  return inImport ? kind !== SyntaxKind.SemicolonToken : undefined;
};

// Comments from the leading import section, with undefined marking interruptions.
const leadingSourceComments = function* leadingSourceComments(source: string): Generator<string | undefined> {
  const scanner = createScanner(false, LanguageVariant.Standard, source);
  let inImport = false;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if (kind === SyntaxKind.WhitespaceTrivia || kind === SyntaxKind.NewLineTrivia) {
      continue;
    }
    yield kind === SyntaxKind.SingleLineCommentTrivia ? scanner.getTokenText().trim() : undefined;
    const nextState = importStateAfter(kind, inImport);
    if (nextState === undefined) {
      return;
    }
    inImport = nextState;
  }
};

/** Import sorting may move provenance comments between leading imports. */
export const hasGeneratedSourceHeader = (source: string, header: string): boolean => {
  const expected = header.trim().split(/\r?\n/u);
  let matched = 0;
  for (const comment of leadingSourceComments(source)) {
    if (comment === expected[matched]) {
      matched += 1;
    } else {
      matched = comment === expected[0] ? 1 : 0;
    }
    if (matched === expected.length) {
      return true;
    }
  }
  return false;
};

const matchesToken = (token: GovernedClientToken | undefined, expected: ExpectedToken): boolean =>
  token?.kind === expected[0] && (expected[1] === undefined || token.value === expected[1]);

const matchesSequence = (
  tokens: readonly GovernedClientToken[],
  start: number,
  expected: readonly ExpectedToken[],
): boolean => expected.every((token, offset) => matchesToken(tokens[start + offset], token));

const isOptionalTrailingComma = (tokens: readonly GovernedClientToken[], next: number, close: number): boolean =>
  next === close || (tokenKind(tokens, next) === SyntaxKind.CommaToken && next + 1 === close);

const findSequence = (
  tokens: readonly GovernedClientToken[],
  expected: readonly ExpectedToken[],
  start = 0,
  end = tokens.length,
): number | undefined => {
  for (let index = start; index < end; index += 1) {
    if (matchesSequence(tokens, index, expected)) {
      return index;
    }
  }
  return undefined;
};

const findSequenceAtBraceDepth = (
  tokens: readonly GovernedClientToken[],
  expected: readonly ExpectedToken[],
  start: number,
  end: number,
  expectedDepth: number,
): number | undefined => {
  let braceDepth = 0;
  for (let index = start; index < end; index += 1) {
    if (braceDepth === expectedDepth && matchesSequence(tokens, index, expected)) {
      return index;
    }
    braceDepth += tokenBraceDelta(tokenKind(tokens, index));
  }
  return undefined;
};

const sequenceOccurrencesAtBraceDepth = (
  tokens: readonly GovernedClientToken[],
  expected: readonly ExpectedToken[],
  expectedDepth: number,
): number => {
  let count = 0;
  let braceDepth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    if (braceDepth === expectedDepth && matchesSequence(tokens, index, expected)) {
      count += 1;
    }
    braceDepth += tokenBraceDelta(tokenKind(tokens, index));
  }
  return count;
};

const generatedSlotSource = (source: string, [start, end]: readonly [string, string]): string | undefined => {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end);
  if (
    startIndex === -1 ||
    endIndex === -1 ||
    source.lastIndexOf(start) !== startIndex ||
    source.lastIndexOf(end) !== endIndex ||
    endIndex <= startIndex
  ) {
    return undefined;
  }
  return source.slice(startIndex + start.length, endIndex);
};

const findTopLevelSequence = (
  tokens: readonly GovernedClientToken[],
  expected: readonly ExpectedToken[],
  start: number,
  end: number,
): number | undefined => findSequenceAtBraceDepth(tokens, expected, start, end, 0);

const hasTopLevelSequence = (tokens: readonly GovernedClientToken[], expected: readonly ExpectedToken[]): boolean =>
  findTopLevelSequence(tokens, expected, 0, tokens.length) !== undefined;

const findRootExpressionSequence = (
  tokens: readonly GovernedClientToken[],
  expected: readonly ExpectedToken[],
  start: number,
  end: number,
): number | undefined => {
  const depth = new DelimiterDepth();
  for (let index = start; index < end; index += 1) {
    if (depth.isTopLevel() && matchesSequence(tokens, index, expected)) {
      return index;
    }
    depth.update(tokenDelimiter.get(tokenKind(tokens, index) ?? SyntaxKind.Unknown));
  }
  return undefined;
};

const findClosingBrace = (tokens: readonly GovernedClientToken[], openBraceIndex: number): number | undefined => {
  let depth = 0;
  for (let index = openBraceIndex; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind === SyntaxKind.OpenBraceToken) {
      depth += 1;
    } else if (token?.kind === SyntaxKind.CloseBraceToken) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
};

const findClosingParenthesis = (
  tokens: readonly GovernedClientToken[],
  openParenthesisIndex: number,
  end: number,
): number | undefined => {
  let depth = 0;
  for (let index = openParenthesisIndex; index < end; index += 1) {
    const token = tokens[index];
    if (token?.kind === SyntaxKind.OpenParenToken) {
      depth += 1;
    } else if (token?.kind === SyntaxKind.CloseParenToken) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
};

const isNamedObjectProperty = (tokens: readonly GovernedClientToken[], index: number, property: string): boolean => {
  const token = tokens[index];
  return (
    (token?.kind === SyntaxKind.Identifier || token?.kind === SyntaxKind.StringLiteral) &&
    token.value === property &&
    tokenKind(tokens, index + 1) === SyntaxKind.ColonToken
  );
};

const objectPropertyValuePositions = (
  tokens: readonly GovernedClientToken[],
  openBraceIndex: number,
  closeBraceIndex: number,
  property: string,
): readonly number[] => {
  const positions: number[] = [];
  let depth = 0;
  for (let index = openBraceIndex; index < closeBraceIndex; index += 1) {
    const token = tokens[index];
    if (token?.kind === SyntaxKind.OpenBraceToken) {
      depth += 1;
    } else if (token?.kind === SyntaxKind.CloseBraceToken) {
      depth -= 1;
    } else if (depth === 1 && isNamedObjectProperty(tokens, index, property)) {
      positions.push(index + 2);
    }
  }
  return positions;
};

const findObjectPropertyValue = (
  tokens: readonly GovernedClientToken[],
  openBraceIndex: number,
  closeBraceIndex: number,
  property: string,
): number | undefined => objectPropertyValuePositions(tokens, openBraceIndex, closeBraceIndex, property)[0];

const directObjectPropertyOccurrences = (
  tokens: readonly GovernedClientToken[],
  openBraceIndex: number,
  closeBraceIndex: number,
  property: string,
): number => objectPropertyValuePositions(tokens, openBraceIndex, closeBraceIndex, property).length;

const hasExactObjectPropertyValue = (
  tokens: readonly GovernedClientToken[],
  valueStart: number | undefined,
  expected: readonly ExpectedToken[],
): boolean => {
  if (valueStart === undefined || !matchesSequence(tokens, valueStart, expected)) {
    return false;
  }
  const follower = tokenKind(tokens, valueStart + expected.length);
  return follower === SyntaxKind.CommaToken || follower === SyntaxKind.CloseBraceToken;
};

const directObjectPropertyNames = (
  tokens: readonly GovernedClientToken[],
  openBraceIndex: number,
  closeBraceIndex: number,
): readonly string[] | undefined => {
  const properties: string[] = [];
  let depth = 0;
  for (let index = openBraceIndex; index < closeBraceIndex; index += 1) {
    const kind = tokenKind(tokens, index);
    depth += tokenBraceDelta(kind);
    if (depth !== 1) {
      continue;
    }
    if (kind === SyntaxKind.DotDotDotToken || kind === SyntaxKind.OpenBracketToken) {
      return undefined;
    }
    const value = tokenValue(tokens, index);
    if (value !== undefined && isNamedObjectProperty(tokens, index, value)) {
      properties.push(value);
    }
  }
  return properties;
};

const hasExactProperties = (properties: readonly string[] | undefined, expected: ReadonlySet<string>): boolean =>
  properties !== undefined &&
  properties.length === expected.size &&
  properties.every((property) => expected.has(property));

const directObjectHasNoSpread = (
  tokens: readonly GovernedClientToken[],
  openBraceIndex: number,
  closeBraceIndex: number,
): boolean => {
  let depth = 0;
  for (let index = openBraceIndex; index < closeBraceIndex; index += 1) {
    const token = tokens[index];
    if (token?.kind === SyntaxKind.OpenBraceToken) {
      depth += 1;
    } else if (token?.kind === SyntaxKind.CloseBraceToken) {
      depth -= 1;
    } else if (depth === 1 && token?.kind === SyntaxKind.DotDotDotToken) {
      return false;
    }
  }
  return true;
};

export const MODULE_API_CLIENT_POLICY_MARKER = '// @ontos-module-api-client-policy ';
export const ModuleApiClientPolicyJson = Schema.fromJsonString(
  Schema.Struct({
    authorizationCredential: Schema.optionalKey(Schema.Literals(['redacted', 'string'])),
    requestCache: Schema.optionalKey(Schema.Literal('no-store')),
  }),
);
export type ModuleApiClientPolicy = typeof ModuleApiClientPolicyJson.Type;

/** The generated owner contract is the authority for both scaffolding and release checks. */
export const readModuleApiClientPolicy = (source: string): Result.Result<ModuleApiClientPolicy | null, string> => {
  const lines = source.split(/\r?\n/u);
  const markers = lines.filter((line) => line.startsWith(MODULE_API_CLIENT_POLICY_MARKER.trimEnd()));
  const [marker] = markers;
  if (marker === undefined) {
    return Result.succeed(null);
  }
  if (markers.length !== 1 || lines[1] !== marker || !marker.startsWith(MODULE_API_CLIENT_POLICY_MARKER)) {
    return Result.fail('expected one client policy immediately below the generated header');
  }
  const decoded = Schema.decodeUnknownResult(ModuleApiClientPolicyJson)(
    marker.slice(MODULE_API_CLIENT_POLICY_MARKER.length),
    { onExcessProperty: 'error' },
  );
  return Result.isSuccess(decoded) ? Result.succeed(decoded.success) : Result.fail(decoded.failure.message);
};

interface GovernedClientExpectation {
  readonly authorizedOperation: string;
  readonly clientPolicy?: ModuleApiClientPolicy;
  readonly defaultApiPrefix: string;
  readonly endpointGroup: string;
  readonly generatedHeader: string;
  readonly invocationKind: 'module-api' | 'provider';
  readonly ownerApiValue: string;
  readonly ownerContractImport: string;
  readonly publicOperation: string;
}

const MODULE_API_INVOCATION_KIND = 'module-api';

export const hasUniqueExactNamedImport = (source: string, importedName: string, moduleSpecifier: string): boolean => {
  const tokens = tokenizeGovernedClient(source);
  let matchCount = 0;
  let bindingCount = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    if (matchesSequence(tokens, index, [[SyntaxKind.ImportKeyword], [SyntaxKind.OpenBraceToken]])) {
      const closeBrace = findClosingBrace(tokens, index + 1);
      if (closeBrace !== undefined) {
        bindingCount += tokens
          .slice(index + 2, closeBrace)
          .filter(({ kind, value }) => kind === SyntaxKind.Identifier && value === importedName).length;
      }
    }
    if (
      matchesSequence(tokens, index, [
        [SyntaxKind.ImportKeyword],
        [SyntaxKind.OpenBraceToken],
        [SyntaxKind.Identifier, importedName],
        [SyntaxKind.CloseBraceToken],
        [SyntaxKind.FromKeyword],
        [SyntaxKind.StringLiteral, moduleSpecifier],
        [SyntaxKind.SemicolonToken],
      ])
    ) {
      matchCount += 1;
    }
  }
  return matchCount === 1 && bindingCount === 1;
};

export const hasGeneratedOperationPrincipalContract = (source: string): boolean =>
  hasUniqueExactNamedImport(
    source,
    'makeMicroverticalHttpPrincipalAuthentication',
    '@app/core-runtime/http/principal-authentication',
  ) &&
  hasTopLevelSequence(tokenizeGovernedClient(source), [
    [SyntaxKind.ExportKeyword],
    [SyntaxKind.ConstKeyword],
    [SyntaxKind.Identifier, 'authenticateOperationPrincipal'],
    [SyntaxKind.EqualsToken],
    [SyntaxKind.Identifier, 'makeMicroverticalHttpPrincipalAuthentication'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'verifyOperationPrincipal'],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.SemicolonToken],
  ]);

const hasExclusiveNamedImportFrom = (source: string, importedName: string, moduleSpecifier: string): boolean => {
  const tokens = tokenizeGovernedClient(source);
  let bindingCount = 0;
  let exactBindingCount = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    if (!matchesSequence(tokens, index, [[SyntaxKind.ImportKeyword], [SyntaxKind.OpenBraceToken]])) {
      continue;
    }
    const closeBrace = findClosingBrace(tokens, index + 1);
    if (closeBrace === undefined) {
      return false;
    }
    const importBindingCount = tokens
      .slice(index + 2, closeBrace)
      .filter(({ kind, value }) => kind === SyntaxKind.Identifier && value === importedName).length;
    bindingCount += importBindingCount;
    if (
      importBindingCount === 1 &&
      matchesSequence(tokens, closeBrace + 1, [
        [SyntaxKind.FromKeyword],
        [SyntaxKind.StringLiteral, moduleSpecifier],
        [SyntaxKind.SemicolonToken],
      ])
    ) {
      exactBindingCount += 1;
    }
  }
  return bindingCount === 1 && exactBindingCount === 1;
};

export const hasNamedImportBinding = (source: string, importedName: string): boolean => {
  const tokens = tokenizeGovernedClient(source);
  for (let index = 0; index < tokens.length; index += 1) {
    if (!matchesSequence(tokens, index, [[SyntaxKind.ImportKeyword], [SyntaxKind.OpenBraceToken]])) {
      continue;
    }
    const closeBrace = findClosingBrace(tokens, index + 1);
    if (
      closeBrace !== undefined &&
      tokens
        .slice(index + 2, closeBrace)
        .some(({ kind, value }) => kind === SyntaxKind.Identifier && value === importedName)
    ) {
      return true;
    }
  }
  return false;
};

const governedRequestType = (expectation: GovernedClientExpectation): string =>
  expectation.invocationKind === MODULE_API_INVOCATION_KIND
    ? `${expectation.ownerApiValue.slice(0, -'Api'.length)}Request`
    : `${expectation.ownerApiValue.replace(/(?:Report|Search)Api$/u, '')}ProviderRequest`;

const hasExactGeneratedImports = (
  tokens: readonly GovernedClientToken[],
  expectation: GovernedClientExpectation,
): boolean => {
  const expected = [
    [
      [SyntaxKind.ImportKeyword],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.Identifier, 'makeGovernedEffectBffClient'],
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.FromKeyword],
      [SyntaxKind.StringLiteral, '@app/shared-contracts/client-runtime'],
      [SyntaxKind.SemicolonToken],
    ],
    [
      [SyntaxKind.ImportKeyword],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.Identifier, 'Effect'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'Redacted'],
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.FromKeyword],
      [SyntaxKind.StringLiteral, 'effect'],
      [SyntaxKind.SemicolonToken],
    ],
    [
      [SyntaxKind.ImportKeyword],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.Identifier, expectation.ownerApiValue],
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.FromKeyword],
      [SyntaxKind.StringLiteral, expectation.ownerContractImport],
      [SyntaxKind.SemicolonToken],
    ],
    [
      [SyntaxKind.ImportKeyword],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.Identifier, 'operationGateway'],
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.FromKeyword],
      [SyntaxKind.StringLiteral, './action-gateway.ts'],
      [SyntaxKind.SemicolonToken],
    ],
  ] satisfies readonly (readonly ExpectedToken[])[];
  let cursor = 0;
  for (const statement of expected) {
    if (!matchesSequence(tokens, cursor, statement)) {
      return false;
    }
    cursor += statement.length;
  }
  return tokens.filter(({ kind }) => kind === SyntaxKind.ImportKeyword).length === expected.length;
};

const identifierOccurrences = (tokens: readonly GovernedClientToken[], identifier: string): number =>
  tokens.filter(({ kind, value }) => kind === SyntaxKind.Identifier && value === identifier).length;

interface ExportedConst {
  readonly end: number;
  readonly name: string;
  readonly start: number;
}

interface GovernedClientHelper {
  readonly declarationStart: number;
  readonly end: number;
  readonly name: string;
  readonly parametersEnd: number;
  readonly parametersStart: number;
  readonly start: number;
}

const exportedConsts = (tokens: readonly GovernedClientToken[]): readonly ExportedConst[] => {
  const declarations: ExportedConst[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (
      matchesSequence(tokens, index, [
        [SyntaxKind.ExportKeyword],
        [SyntaxKind.ConstKeyword],
        [SyntaxKind.Identifier],
        [SyntaxKind.EqualsToken],
      ])
    ) {
      const name = tokenValue(tokens, index + 2);
      if (name !== undefined) {
        const nextExport = findSequence(tokens, [[SyntaxKind.ExportKeyword]], index + 1, tokens.length);
        declarations.push({
          end: nextExport ?? tokens.length,
          name,
          start: index,
        });
      }
    }
  }
  return declarations;
};

const clientHelperAt = (
  tokens: readonly GovernedClientToken[],
  index: number,
  end: number,
): GovernedClientHelper | undefined => {
  if (
    !matchesSequence(tokens, index, [
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.OpenParenToken],
    ])
  ) {
    return undefined;
  }
  const name = tokenValue(tokens, index + 1);
  const parametersClose = findClosingParenthesis(tokens, index + 3, end);
  if (name === undefined || parametersClose === undefined) {
    return undefined;
  }
  const bodyStart = parametersClose + 2;
  const bodyClose = findClosingParenthesis(tokens, bodyStart + 1, end);
  if (bodyClose === undefined || bodyClose + 1 >= end) {
    return undefined;
  }
  return matchesSequence(tokens, parametersClose + 1, [
    [SyntaxKind.EqualsGreaterThanToken],
    [SyntaxKind.Identifier, 'makeGovernedEffectBffClient'],
    [SyntaxKind.OpenParenToken],
  ]) && tokenKind(tokens, bodyClose + 1) === SyntaxKind.SemicolonToken
    ? {
        declarationStart: index,
        end: bodyClose + 2,
        name,
        parametersEnd: parametersClose,
        parametersStart: index + 4,
        start: bodyStart,
      }
    : undefined;
};

const findClientHelper = (
  tokens: readonly GovernedClientToken[],
  authorizedExportStart: number,
): GovernedClientHelper | undefined => {
  for (let index = 0; index < authorizedExportStart; index += 1) {
    const helper = clientHelperAt(tokens, index, authorizedExportStart);
    if (helper !== undefined) {
      return helper;
    }
  }
  return undefined;
};

const findStatementSemicolon = (tokens: readonly GovernedClientToken[], start: number): number | undefined =>
  findRootExpressionSequence(tokens, [[SyntaxKind.SemicolonToken]], start, tokens.length);

const hasOnlyAllowedModuleStatements = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  expectation: GovernedClientExpectation,
): boolean => {
  const allowedOperations = new Set([expectation.authorizedOperation, expectation.publicOperation]);
  const apiStem = expectation.ownerApiValue.replace(/Api$/u, '');
  const operationStem = expectation.authorizedOperation
    .replace(/WithAuthorization$/u, '')
    .replace(/^execute/u, '')
    .replace(/^load/u, '')
    .replace(/Client$/u, '');
  const allowedOptionsInterfaces = new Set([`${apiStem}ClientOptions`, `${operationStem}ClientOptions`]);
  let optionsInterfaceSeen = false;
  const consumeOptionsInterface = (index: number): number | undefined => {
    const name = tokenValue(tokens, index + 2);
    if (name === undefined || optionsInterfaceSeen || !allowedOptionsInterfaces.has(name)) {
      return undefined;
    }
    optionsInterfaceSeen = true;
    const open = findSequence(tokens, [[SyntaxKind.OpenBraceToken]], index + 2);
    if (open === undefined) {
      return undefined;
    }
    const close = findClosingBrace(tokens, open);
    if (close === undefined) {
      return undefined;
    }
    return tokenKind(tokens, close + 1) === SyntaxKind.SemicolonToken ? close + 2 : close + 1;
  };
  const isAllowedOperation = (index: number): boolean =>
    matchesSequence(tokens, index, [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier],
      [SyntaxKind.EqualsToken],
    ]) && allowedOperations.has(tokenValue(tokens, index + 2) ?? '');
  const acceptsFrom = (index: number): boolean => {
    if (index === tokens.length) {
      return true;
    }
    if ([SyntaxKind.ImportKeyword, SyntaxKind.TypeKeyword].includes(tokenKind(tokens, index) ?? SyntaxKind.Unknown)) {
      const end = findStatementSemicolon(tokens, index);
      return end !== undefined && acceptsFrom(end + 1);
    }
    const isExportedInterface = matchesSequence(tokens, index, [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.InterfaceKeyword],
      [SyntaxKind.Identifier],
    ]);
    if (isExportedInterface) {
      const next = consumeOptionsInterface(index);
      return next !== undefined && acceptsFrom(next);
    }
    if (index === helper.declarationStart) {
      return acceptsFrom(helper.end);
    }
    if (isAllowedOperation(index)) {
      const end = findStatementSemicolon(tokens, index);
      return end !== undefined && acceptsFrom(end + 1);
    }
    return false;
  };
  return acceptsFrom(0) && optionsInterfaceSeen;
};

// The imported shared transport owns credential extraction, correlation headers and URL options.
// Validate its entire invocation, not merely a decoy property or helper name.
const hasGovernedTransportInvocation = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  expectation: GovernedClientExpectation,
): boolean => {
  const options: (readonly ExpectedToken[])[] = [];
  if (expectation.clientPolicy?.requestCache === undefined) {
    options.push([[SyntaxKind.Identifier, 'options']]);
  }
  if (
    expectation.invocationKind === MODULE_API_INVOCATION_KIND &&
    expectation.clientPolicy?.requestCache === 'no-store'
  ) {
    for (const trailingComma of [false, true]) {
      options.push([
        [SyntaxKind.OpenBraceToken],
        [SyntaxKind.DotDotDotToken],
        [SyntaxKind.Identifier, 'options'],
        [SyntaxKind.CommaToken],
        [SyntaxKind.Identifier, 'requestCache'],
        [SyntaxKind.ColonToken],
        [SyntaxKind.StringLiteral, 'no-store'],
        ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
        [SyntaxKind.CloseBraceToken],
      ]);
    }
  }
  const expected = (option: readonly ExpectedToken[], objectTrailingComma: boolean, callTrailingComma: boolean) =>
    [
      [SyntaxKind.Identifier, 'makeGovernedEffectBffClient'],
      [SyntaxKind.OpenParenToken],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.Identifier, 'api'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, expectation.ownerApiValue],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'credential'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'defaultApiPrefix'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.StringLiteral, expectation.defaultApiPrefix],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'requestCorrelation'],
      ...(objectTrailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.CommaToken],
      ...option,
      ...(callTrailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseParenToken],
      [SyntaxKind.SemicolonToken],
    ] satisfies readonly ExpectedToken[];
  return options.some((option) =>
    [false, true].some((objectTrailingComma) =>
      [false, true].some((callTrailingComma) => {
        const sequence = expected(option, objectTrailingComma, callTrailingComma);
        return helper.end === helper.start + sequence.length && matchesSequence(tokens, helper.start, sequence);
      }),
    ),
  );
};

const parametersBindIdentifier = (
  tokens: readonly GovernedClientToken[],
  start: number,
  end: number,
  names: ReadonlySet<string>,
): boolean => {
  const bindingFollowers = new Set([
    SyntaxKind.CloseParenToken,
    SyntaxKind.ColonToken,
    SyntaxKind.CommaToken,
    SyntaxKind.EqualsToken,
    SyntaxKind.QuestionToken,
  ]);
  return tokens
    .slice(start, end)
    .some(
      ({ kind, value }, offset) =>
        kind === SyntaxKind.Identifier &&
        names.has(value) &&
        tokenKind(tokens, start + offset - 1) !== SyntaxKind.DotToken &&
        bindingFollowers.has(tokenKind(tokens, start + offset + 1) ?? SyntaxKind.Unknown),
    );
};

const hasTopLevelDeclaration = (
  tokens: readonly GovernedClientToken[],
  start: number,
  end: number,
  names: ReadonlySet<string>,
): boolean => {
  const declarationKinds = new Set([
    SyntaxKind.ClassKeyword,
    SyntaxKind.ConstKeyword,
    SyntaxKind.FunctionKeyword,
    SyntaxKind.LetKeyword,
    SyntaxKind.VarKeyword,
  ]);
  let braceDepth = 0;
  for (let index = start; index < end; index += 1) {
    const token = tokens[index];
    if (
      braceDepth === 0 &&
      declarationKinds.has(token?.kind ?? SyntaxKind.Unknown) &&
      tokenKind(tokens, index + 1) === SyntaxKind.Identifier &&
      names.has(tokenValue(tokens, index + 1) ?? '')
    ) {
      return true;
    }
    braceDepth += tokenBraceDelta(token?.kind);
  }
  return false;
};

const hasExactParameterTokens = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  expected: readonly ExpectedToken[],
): boolean => close === open + expected.length + 1 && matchesSequence(tokens, open + 1, expected);

interface GeneratedClientTypeNames {
  authorizedInvocation: string;
  operationInvocation: string;
  options: readonly string[];
  request: string;
}

const generatedClientTypeNames = (expectation: GovernedClientExpectation): GeneratedClientTypeNames => {
  const operationBase =
    expectation.invocationKind === MODULE_API_INVOCATION_KIND
      ? expectation.ownerApiValue.slice(0, -'Api'.length)
      : expectation.ownerApiValue.replace(/(?:Report|Search)Api$/u, '');
  return {
    authorizedInvocation: `${expectation.ownerApiValue.slice(0, -'Api'.length)}AuthorizedInvocation`,
    operationInvocation: `${expectation.ownerApiValue.slice(0, -'Api'.length)}OperationInvocation`,
    options: [`${operationBase}ClientOptions`, `${expectation.ownerApiValue.slice(0, -'Api'.length)}ClientOptions`],
    request: governedRequestType(expectation),
  };
};

const helperExpected = (optionsType: string, explicitString: boolean, trailingComma: boolean) =>
  [
    [SyntaxKind.Identifier, 'credential'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.Identifier, 'Redacted'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'Redacted'],
    ...(explicitString
      ? ([[SyntaxKind.LessThanToken], [SyntaxKind.StringKeyword], [SyntaxKind.GreaterThanToken]] as const)
      : []),
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'requestCorrelation'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.StringKeyword],
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'options'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.Identifier, optionsType],
    ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
  ] satisfies readonly ExpectedToken[];

const hasExactGeneratedOperationParameters = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  authorized: ExportedConst,
  authorizedArrow: number,
  operation: ExportedConst,
  operationArrow: number,
  expectation: GovernedClientExpectation,
): boolean => {
  const types = generatedClientTypeNames(expectation);
  const helperOpen = helper.parametersStart - 1;
  const authorizedOpen = authorized.start + 4;
  const authorizedClose = findClosingParenthesis(tokens, authorizedOpen, authorizedArrow);
  const operationOpen = operation.start + 4;
  const operationClose = findClosingParenthesis(tokens, operationOpen, operationArrow);
  const authorizedExpected = (trailingComma: boolean) =>
    [
      [SyntaxKind.Identifier, 'payload'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, types.request],
      [SyntaxKind.CommaToken],
      [SyntaxKind.DotDotDotToken],
      [SyntaxKind.OpenBracketToken],
      [SyntaxKind.Identifier, 'credential'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'requestCorrelation'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'options'],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.CloseBraceToken],
      ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseBracketToken],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, types.authorizedInvocation],
    ] satisfies readonly ExpectedToken[];
  const operationExpected = (trailingComma: boolean) =>
    [
      [SyntaxKind.Identifier, 'payload'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, types.request],
      [SyntaxKind.CommaToken],
      [SyntaxKind.DotDotDotToken],
      [SyntaxKind.OpenBracketToken],
      [SyntaxKind.Identifier, 'requestCorrelation'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'options'],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.CloseBraceToken],
      ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseBracketToken],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, types.operationInvocation],
    ] satisfies readonly ExpectedToken[];
  return (
    types.options.some((optionsType) =>
      [false, true].some((explicitString) =>
        [false, true].some((trailingComma) =>
          hasExactParameterTokens(
            tokens,
            helperOpen,
            helper.parametersEnd,
            helperExpected(optionsType, explicitString, trailingComma),
          ),
        ),
      ),
    ) &&
    authorizedClose !== undefined &&
    [false, true].some((trailingComma) =>
      hasExactParameterTokens(tokens, authorizedOpen, authorizedClose, authorizedExpected(trailingComma)),
    ) &&
    operationClose !== undefined &&
    [false, true].some((trailingComma) =>
      hasExactParameterTokens(tokens, operationOpen, operationClose, operationExpected(trailingComma)),
    )
  );
};

const generatedOperationDeclarations = (
  tokens: readonly GovernedClientToken[],
  expectation: GovernedClientExpectation,
): readonly [authorized: ExportedConst, operation: ExportedConst] | undefined => {
  const declarations = exportedConsts(tokens);
  const authorized = declarations.filter(({ name }) => name === expectation.authorizedOperation);
  const operations = declarations.filter(({ name }) => name === expectation.publicOperation);
  const [authorizedDeclaration] = authorized;
  const [operationDeclaration] = operations;
  return declarations.length === 2 &&
    authorized.length === 1 &&
    operations.length === 1 &&
    authorizedDeclaration !== undefined &&
    operationDeclaration !== undefined
    ? [authorizedDeclaration, operationDeclaration]
    : undefined;
};

const matchingSequenceEnd = (
  tokens: readonly GovernedClientToken[],
  start: number,
  alternatives: readonly (readonly ExpectedToken[])[],
): number | undefined => {
  const match = alternatives.find((sequence) => matchesSequence(tokens, start, sequence));
  return match === undefined ? undefined : start + match.length;
};

const hasInvocationClosure = (tokens: readonly GovernedClientToken[], start: number | undefined): boolean =>
  start !== undefined &&
  [false, true].some((trailingComma) =>
    [false, true].some((outerTrailingComma) =>
      matchesSequence(tokens, start, [
        ...(trailingComma ? [[SyntaxKind.CommaToken] as const] : []),
        [SyntaxKind.CloseParenToken],
        ...(outerTrailingComma ? [[SyntaxKind.CommaToken] as const] : []),
        [SyntaxKind.CloseParenToken],
        [SyntaxKind.SemicolonToken],
      ]),
    ),
  );

/** Empty optional header codecs leave authority with the existing governed transport. */
const generatedInvocationPayloads: readonly (readonly ExpectedToken[])[] = ([false, true] as const).flatMap(
  (hasTrailingComma) =>
    [false, true].map(
      (hasEmptyHeaders) =>
        [
          [SyntaxKind.OpenBraceToken],
          ...(hasEmptyHeaders
            ? ([
                [SyntaxKind.Identifier, 'headers'],
                [SyntaxKind.ColonToken],
                [SyntaxKind.OpenBraceToken],
                [SyntaxKind.CloseBraceToken],
                [SyntaxKind.CommaToken],
              ] satisfies readonly ExpectedToken[])
            : []),
          [SyntaxKind.Identifier, 'payload'],
          ...(hasTrailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
          [SyntaxKind.CloseBraceToken],
          [SyntaxKind.CloseParenToken],
        ] satisfies readonly ExpectedToken[],
    ),
);

const clientHelperShadowsImports = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  expectation: GovernedClientExpectation,
): boolean => {
  const requiredHelperImports = new Set([
    'Effect',
    'Redacted',
    'makeGovernedEffectBffClient',
    expectation.ownerApiValue,
  ]);
  return (
    parametersBindIdentifier(tokens, helper.parametersStart, helper.parametersEnd, requiredHelperImports) ||
    hasTopLevelDeclaration(tokens, helper.start, helper.end, requiredHelperImports)
  );
};

const operationParametersShadowBindings = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  expectation: GovernedClientExpectation,
  authorized: ExportedConst,
  authorizedArrow: number,
  operation: ExportedConst,
  operationArrow: number,
): boolean => {
  const authorizedShadowsBindings = parametersBindIdentifier(
    tokens,
    authorized.start,
    authorizedArrow,
    new Set([helper.name, 'Effect', 'Redacted']),
  );
  const operationShadowsBindings = parametersBindIdentifier(
    tokens,
    operation.start,
    operationArrow,
    new Set(['operationGateway', expectation.authorizedOperation]),
  );
  return authorizedShadowsBindings || operationShadowsBindings;
};

const isClientPath = (expression: Expression | null | undefined, names: readonly string[]): boolean => {
  const [head, ...tail] = names;
  if (head === undefined || expression === null || expression === undefined) {
    return false;
  }
  if (tail.length === 0) {
    return expression.type === 'Identifier' && expression.name === head;
  }
  return (
    expression.type === 'MemberExpression' &&
    !expression.computed &&
    expression.property.type === 'Identifier' &&
    expression.property.name === names.at(-1) &&
    isClientPath(expression.object, names.slice(0, -1))
  );
};

interface NativeActionContractExpectation {
  readonly apiValue: string;
  readonly endpoint: string;
  readonly errorsExport?: string;
  readonly group: string;
  readonly invalidProblem: string;
  readonly middleware: string;
  readonly middlewareKey: string;
}

const nativeCall = (expression: Expression | undefined, method: string): CallExpression | undefined =>
  expression?.type === 'CallExpression' &&
  expression.callee.type === 'MemberExpression' &&
  !expression.callee.computed &&
  expression.callee.property.type === 'Identifier' &&
  expression.callee.property.name === method
    ? expression
    : undefined;
const nativeArgument = (argument: Expression | SpreadElement | undefined): Expression | undefined =>
  argument?.type === 'SpreadElement' ? undefined : argument;
const nativeStringArgument = (call: CallExpression, index: number, expected: string): boolean => {
  const value = call.arguments[index];
  return value?.type === 'Literal' && value.value === expected;
};

/** Follow only immutable declaration operands from the actual exported API to its native endpoint. */
const hasEndpointOptions = (endpoint: CallExpression): boolean => {
  const options = endpoint.arguments.at(2);
  if (
    options?.type !== 'ObjectExpression' ||
    options.properties.some(
      (property) =>
        property.type !== 'Property' ||
        property.computed ||
        property.key.type !== 'Identifier' ||
        !['error', 'headers', 'payload', 'success'].includes(property.key.name),
    )
  ) {
    return false;
  }
  const keys = options.properties.flatMap((property) =>
    property.type === 'Property' && property.key.type === 'Identifier' ? [property.key.name] : [],
  );
  return new Set(keys).size === keys.length && ['error', 'payload', 'success'].every((key) => keys.includes(key));
};

export const hasConnectedGeneratedActionContract = (
  source: string,
  expected: NativeActionContractExpectation,
): boolean => {
  const parsed = parseSync('action-contract.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (parsed.errors.length > 0) {
    return false;
  }
  const declarations = parsed.program.body.map((statement) =>
    statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement,
  );
  const bindings = new Map<
    string,
    { readonly exported: boolean; readonly expression: Expression; readonly id: BindingIdentifier }[]
  >();
  const blocked = new Set<string>();
  const collect = () => {
    for (const statement of parsed.program.body) {
      const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type !== 'VariableDeclaration') {
        continue;
      }
      for (const entry of declaration.declarations) {
        if (entry.id.type === 'Identifier') {
          const { name: bindingName } = entry.id;
          if (declaration.kind !== 'const' || entry.init === null) {
            blocked.add(bindingName);
          } else {
            bindings.set(bindingName, [
              ...(bindings.get(bindingName) ?? []),
              { exported: statement.type === 'ExportNamedDeclaration', expression: entry.init, id: entry.id },
            ]);
          }
        }
      }
    }
  };
  collect();
  const roots = bindings.get(expected.apiValue) ?? [];
  const [root] = roots;
  if (roots.length !== 1 || root === undefined || !root.exported) {
    return false;
  }
  const spans: Span[] = [root.id];
  const protectedBindings = new Set<string>([expected.apiValue]);
  const resolve = (expression: Expression | undefined, visiting = new Set<string>()): Expression | undefined => {
    if (expression?.type !== 'Identifier') {
      return expression;
    }
    const entries = bindings.get(expression.name);
    const binding = entries?.length === 1 ? entries[0] : undefined;
    if (binding === undefined || blocked.has(expression.name) || visiting.has(expression.name)) {
      return undefined;
    }
    protectedBindings.add(expression.name);
    spans.push(expression, binding.id);
    return resolve(binding.expression, new Set([...visiting, expression.name]));
  };
  const apiGroup = (): Expression | undefined => {
    const api = nativeCall(resolve(root.expression, new Set([expected.apiValue])), 'add');
    if (api === undefined || api.arguments.length !== 1 || api.callee.type !== 'MemberExpression') {
      return undefined;
    }
    const makeApi = nativeCall(api.callee.object, 'make');
    if (
      makeApi === undefined ||
      !isClientPath(makeApi.callee, ['HttpApi', 'make']) ||
      makeApi.arguments.length !== 1 ||
      !nativeStringArgument(makeApi, 0, expected.apiValue)
    ) {
      return undefined;
    }
    return resolve(nativeArgument(api.arguments[0]));
  };
  const validMiddlewareOptions = (call: CallExpression): boolean => {
    const [, options] = call.arguments;
    const error =
      options?.type === 'ObjectExpression' && options.properties.length === 1 ? options.properties[0] : undefined;
    return (
      call.arguments.length === 2 &&
      nativeStringArgument(call, 0, expected.middlewareKey) &&
      error?.type === 'Property' &&
      !error.computed &&
      !error.method &&
      error.kind === 'init' &&
      error.key.type === 'Identifier' &&
      error.key.name === 'error' &&
      isClientPath(error.value, [expected.invalidProblem])
    );
  };
  const validMiddlewareClass = (): boolean => {
    const classes = declarations.filter(
      (entry) => entry?.type === 'ClassDeclaration' && entry.id?.name === expected.middleware,
    );
    const [declaration] = classes;
    if (
      classes.length !== 1 ||
      declaration?.type !== 'ClassDeclaration' ||
      declaration.body.body.length !== 0 ||
      declaration.decorators.length !== 0
    ) {
      return false;
    }
    const superCall = declaration.superClass;
    if (superCall?.type !== 'CallExpression' || superCall.callee.type !== 'CallExpression') {
      return false;
    }
    const nativeService = superCall.callee;
    const nativeImport = parsed.program.body.some(
      (entry) =>
        entry.type === 'ImportDeclaration' &&
        entry.importKind !== 'type' &&
        entry.source.value === 'effect/http-api' &&
        entry.specifiers.some(
          (specifier) =>
            specifier.type === 'ImportSpecifier' &&
            specifier.imported.type === 'Identifier' &&
            specifier.imported.name === 'HttpApiMiddleware' &&
            specifier.local.name === 'HttpApiMiddleware' &&
            specifier.importKind !== 'type',
        ),
    );
    if (
      !isClientPath(nativeService.callee, ['HttpApiMiddleware', 'Service']) ||
      nativeService.arguments.length !== 0 ||
      !validMiddlewareOptions(superCall) ||
      !nativeImport
    ) {
      return false;
    }
    protectedBindings.add(expected.middleware);
    if (declaration.id !== null) {
      spans.push(declaration.id);
    }
    return true;
  };
  const nativeGroup = (group: Expression | undefined): Expression | undefined => {
    const middleware = nativeCall(group, 'middleware');
    if (middleware === undefined) {
      return group;
    }
    if (
      middleware.arguments.length !== 1 ||
      !isClientPath(nativeArgument(middleware.arguments[0]), [expected.middleware]) ||
      middleware.callee.type !== 'MemberExpression' ||
      !validMiddlewareClass()
    ) {
      return undefined;
    }
    const middlewareReference = nativeArgument(middleware.arguments[0]);
    if (middlewareReference !== undefined) {
      spans.push(middlewareReference);
    }
    return resolve(middleware.callee.object);
  };
  const hasPublishedEndpointErrors = (endpoint: CallExpression): boolean => {
    const { errorsExport } = expected;
    if (errorsExport === undefined) {
      return true;
    }
    const options = endpoint.arguments.at(2);
    if (options?.type !== 'ObjectExpression') {
      return false;
    }
    const error = options.properties.find(
      (property) => property.type === 'Property' && property.key.type === 'Identifier' && property.key.name === 'error',
    );
    const [binding] = bindings.get(errorsExport) ?? [];
    if (binding?.exported !== true) {
      return false;
    }
    return (
      error?.type === 'Property' && isClientPath(error.value, [errorsExport]) && resolve(error.value) !== undefined
    );
  };
  const hasGroupEndpoint = (group: Expression | undefined): boolean => {
    const addEndpoint = nativeCall(group, 'add');
    if (
      addEndpoint === undefined ||
      addEndpoint.arguments.length !== 1 ||
      addEndpoint.callee.type !== 'MemberExpression'
    ) {
      return false;
    }
    const makeGroup = nativeCall(resolve(addEndpoint.callee.object), 'make');
    const endpoint = nativeCall(resolve(nativeArgument(addEndpoint.arguments[0])), 'post');
    const validGroup =
      makeGroup !== undefined &&
      isClientPath(makeGroup.callee, ['HttpApiGroup', 'make']) &&
      makeGroup.arguments.length === 1 &&
      nativeStringArgument(makeGroup, 0, expected.group);
    const validEndpoint =
      endpoint !== undefined &&
      isClientPath(endpoint.callee, ['HttpApiEndpoint', 'post']) &&
      endpoint.arguments.length === 3 &&
      nativeStringArgument(endpoint, 0, 'execute') &&
      nativeStringArgument(endpoint, 1, expected.endpoint) &&
      hasEndpointOptions(endpoint) &&
      hasPublishedEndpointErrors(endpoint);
    return validGroup && validEndpoint;
  };
  if (!hasGroupEndpoint(nativeGroup(apiGroup()))) {
    return false;
  }
  const typeSpans = declarations.flatMap((declaration) =>
    declaration?.type === 'TSTypeAliasDeclaration' || declaration?.type === 'TSInterfaceDeclaration'
      ? [declaration]
      : [],
  );
  let escaped = false;
  new Visitor({
    Identifier: (identifier) => {
      if (
        protectedBindings.has(identifier.name) &&
        ![...spans, ...typeSpans].some((span) => span.start <= identifier.start && identifier.end <= span.end)
      ) {
        escaped = true;
      }
    },
    TSTypeReference: (reference) => {
      spans.push(reference);
    },
  }).visit(parsed.program);
  return !escaped;
};

const isProjectedClientEnvelope = (envelope: Expression | undefined): boolean => {
  if (envelope?.type !== 'ObjectExpression' || envelope.properties.length !== 1) {
    return false;
  }
  const [property] = envelope.properties;
  if (
    property?.type !== 'Property' ||
    property.computed ||
    property.method ||
    property.kind !== 'init' ||
    property.key.type !== 'Identifier' ||
    property.key.name !== 'payload'
  ) {
    return false;
  }
  const payload = property.value;
  return (
    isClientPath(payload, ['payload']) ||
    (payload.type === 'ObjectExpression' &&
      payload.properties.length > 0 &&
      payload.properties.every(
        (field) =>
          field.type === 'Property' &&
          !field.computed &&
          !field.method &&
          field.kind === 'init' &&
          field.key.type === 'Identifier' &&
          isClientPath(field.value, ['payload', field.key.name]),
      ))
  );
};

const clientDispatchCallback = (operation: Expression | null | undefined): ArrowFunctionExpression | undefined => {
  if (
    operation?.type !== 'ArrowFunctionExpression' ||
    operation.body.type !== 'CallExpression' ||
    operation.body.callee.type !== 'MemberExpression' ||
    operation.body.callee.computed ||
    operation.body.callee.property.type !== 'Identifier' ||
    operation.body.callee.property.name !== 'pipe' ||
    operation.body.arguments.length !== 1
  ) {
    return undefined;
  }
  const [flatMap] = operation.body.arguments;
  if (
    flatMap?.type !== 'CallExpression' ||
    !isClientPath(flatMap.callee, ['Effect', 'flatMap']) ||
    flatMap.arguments.length !== 1
  ) {
    return undefined;
  }
  const [callback] = flatMap.arguments;
  if (
    callback?.type !== 'ArrowFunctionExpression' ||
    callback.params.length !== 1 ||
    callback.params[0]?.type !== 'Identifier' ||
    callback.params[0].name !== 'client'
  ) {
    return undefined;
  }
  return callback;
};

// A literal-key membership test on the payload selects one union member without changing the call.
const isMembershipGuard = (expression: Expression): boolean =>
  expression.type === 'BinaryExpression' &&
  expression.operator === 'in' &&
  expression.left.type === 'Literal' &&
  Predicate.isString(expression.left.value) &&
  isClientPath(expression.right, ['payload']);

/** Only request-discriminator branches which return the same authorized client call are inert dispatch. */
const hasClosedRequestDispatch = (source: string, expectation: GovernedClientExpectation): boolean => {
  const parsed = parseSync('governed-client.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (parsed.errors.length > 0) {
    return false;
  }
  const declarations = parsed.program.body.flatMap((statement) =>
    statement.type === 'ExportNamedDeclaration' && statement.declaration?.type === 'VariableDeclaration'
      ? statement.declaration.declarations
      : [],
  );
  const declaration = declarations.find(
    (entry) => entry.id.type === 'Identifier' && entry.id.name === expectation.authorizedOperation,
  );
  const operation = declaration?.init;
  const callback = clientDispatchCallback(operation);
  if (callback === undefined) {
    return false;
  }
  const isSchemaMemberGuard = (expression: Expression): boolean => {
    if (
      expression.type !== 'CallExpression' ||
      expression.arguments.length !== 1 ||
      !isClientPath(expression.arguments[0]?.type === 'SpreadElement' ? undefined : expression.arguments[0], [
        'payload',
      ]) ||
      expression.callee.type !== 'CallExpression' ||
      !isClientPath(expression.callee.callee, ['Schema', 'is']) ||
      expression.callee.arguments.length !== 1
    ) {
      return false;
    }
    const [member] = expression.callee.arguments;
    return (
      member?.type === 'MemberExpression' &&
      member.computed &&
      member.property.type === 'Literal' &&
      Predicate.isNumber(member.property.value) &&
      Number.isInteger(member.property.value) &&
      member.property.value >= 0 &&
      isClientPath(member.object, [expectation.ownerApiValue.replace(/Api$/u, 'RequestSchema'), 'members'])
    );
  };
  const isGuard = (expression: Expression): boolean => {
    if (isMembershipGuard(expression)) {
      return true;
    }
    if (expression.type === 'BinaryExpression') {
      return (
        expression.operator === '===' &&
        ['operation', 'mode'].some((field) => isClientPath(expression.left, ['payload', field])) &&
        expression.right.type === 'Literal' &&
        Predicate.isString(expression.right.value)
      );
    }
    return isSchemaMemberGuard(expression);
  };
  const sendsPayload = (expression: Expression | null): boolean => {
    if (expression?.type === 'ConditionalExpression') {
      return isGuard(expression.test) && sendsPayload(expression.consequent) && sendsPayload(expression.alternate);
    }
    if (
      expression?.type !== 'CallExpression' ||
      !isClientPath(expression.callee, ['client', expectation.endpointGroup, 'execute']) ||
      expression.arguments.length !== 1
    ) {
      return false;
    }
    const [envelope] = expression.arguments;
    return envelope?.type !== 'SpreadElement' && isProjectedClientEnvelope(envelope);
  };
  const isMatchedPayload = (expression: Expression | undefined, binding: string): boolean => {
    if (
      expression?.type !== 'CallExpression' ||
      !isClientPath(expression.callee, ['client', expectation.endpointGroup, 'execute']) ||
      expression.arguments.length !== 1
    ) {
      return false;
    }
    const [envelope] = expression.arguments;
    const property =
      envelope?.type === 'ObjectExpression' && envelope.properties.length === 1 ? envelope.properties[0] : undefined;
    return (
      property?.type === 'Property' &&
      !property.computed &&
      !property.method &&
      property.kind === 'init' &&
      property.key.type === 'Identifier' &&
      property.key.name === 'payload' &&
      isClientPath(property.value, [binding])
    );
  };
  const matchedPayloadCallback = (expression: Expression | undefined): boolean =>
    expression?.type === 'ArrowFunctionExpression' &&
    !expression.async &&
    expression.params.length === 1 &&
    expression.params[0]?.type === 'Identifier' &&
    expression.body.type !== 'BlockStatement' &&
    isMatchedPayload(expression.body, expression.params[0].name);
  const isSchemaMemberPredicate = (expression: Expression | undefined): boolean => {
    if (
      expression?.type !== 'CallExpression' ||
      !isClientPath(expression.callee, ['Schema', 'is']) ||
      expression.arguments.length !== 1
    ) {
      return false;
    }
    const [member] = expression.arguments;
    return (
      member?.type === 'MemberExpression' &&
      member.computed &&
      member.property.type === 'Literal' &&
      Predicate.isNumber(member.property.value) &&
      Number.isInteger(member.property.value) &&
      member.property.value >= 0 &&
      isClientPath(member.object, [expectation.ownerApiValue.replace(/Api$/u, 'RequestSchema'), 'members'])
    );
  };
  const isClosedMatch = (expression: Expression): boolean => {
    if (
      expression.type !== 'CallExpression' ||
      expression.callee.type !== 'MemberExpression' ||
      expression.callee.computed ||
      expression.callee.property.type !== 'Identifier' ||
      expression.callee.property.name !== 'pipe' ||
      expression.arguments.length < 2
    ) {
      return false;
    }
    const start = expression.callee.object;
    if (
      start.type !== 'CallExpression' ||
      !isClientPath(start.callee, ['Match', 'value']) ||
      start.arguments.length !== 1 ||
      !isClientPath(start.arguments[0]?.type === 'SpreadElement' ? undefined : start.arguments[0], ['payload'])
    ) {
      return false;
    }
    return expression.arguments.every((branch, index) => {
      if (branch.type !== 'CallExpression') {
        return false;
      }
      if (index === expression.arguments.length - 1) {
        return (
          isClientPath(branch.callee, ['Match', 'orElse']) &&
          branch.arguments.length === 1 &&
          matchedPayloadCallback(branch.arguments[0]?.type === 'SpreadElement' ? undefined : branch.arguments[0])
        );
      }
      return (
        isClientPath(branch.callee, ['Match', 'when']) &&
        branch.arguments.length === 2 &&
        isSchemaMemberPredicate(branch.arguments[0]?.type === 'SpreadElement' ? undefined : branch.arguments[0]) &&
        matchedPayloadCallback(branch.arguments[1]?.type === 'SpreadElement' ? undefined : branch.arguments[1])
      );
    });
  };
  // A case body is exactly one dispatched return, optionally wrapped in a single braced block.
  const isSingleDispatchReturn = (statements: readonly Statement[]): boolean => {
    const [only] = statements;
    const inner = only?.type === 'BlockStatement' ? only.body : statements;
    const [statement] = inner;
    return inner.length === 1 && statement?.type === 'ReturnStatement' && sendsPayload(statement.argument);
  };
  const isDispatchStatement = (statement: Statement): boolean => {
    if (statement.type === 'ReturnStatement') {
      return sendsPayload(statement.argument);
    }
    if (statement.type === 'BlockStatement') {
      return statement.body.length > 0 && statement.body.every(isDispatchStatement);
    }
    if (statement.type === 'IfStatement') {
      return (
        isGuard(statement.test) &&
        isDispatchStatement(statement.consequent) &&
        (statement.alternate === null || isDispatchStatement(statement.alternate))
      );
    }
    return (
      statement.type === 'SwitchStatement' &&
      isClientPath(statement.discriminant, ['payload', 'operation']) &&
      statement.cases.length > 0 &&
      statement.cases.every(
        (branch) =>
          branch.test?.type === 'Literal' &&
          Predicate.isString(branch.test.value) &&
          isSingleDispatchReturn(branch.consequent),
      )
    );
  };
  if (callback.body.type === 'ConditionalExpression') {
    return sendsPayload(callback.body);
  }
  if (callback.body.type === 'CallExpression') {
    return isClosedMatch(callback.body);
  }
  if (callback.body.type !== 'BlockStatement') {
    return false;
  }
  const terminal = callback.body.body.at(-1);
  return (
    terminal !== undefined &&
    (terminal.type === 'ReturnStatement' || terminal.type === 'SwitchStatement') &&
    callback.body.body.every(isDispatchStatement)
  );
};

const withoutDispatchSchemaImports = (
  tokens: readonly GovernedClientToken[],
  expectation: GovernedClientExpectation,
): readonly GovernedClientToken[] => {
  const requestSchema = expectation.ownerApiValue.replace(/Api$/u, 'RequestSchema');
  // The formatter wraps long named imports and then adds a trailing comma before the closing brace.
  const isDispatchSchemaImport = (commaIndex: number, name: string, trailingComma: boolean) =>
    matchesSequence(tokens, commaIndex, [
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, name],
      ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseBraceToken],
      [SyntaxKind.FromKeyword],
      [SyntaxKind.StringLiteral, name === 'Schema' ? 'effect' : expectation.ownerContractImport],
      [SyntaxKind.SemicolonToken],
    ]);
  const isDispatchSchemaName = (name: string | undefined): boolean => name === 'Schema' || name === requestSchema;
  return tokens.filter((token, index) => {
    if (
      identifierOccurrences(tokens, 'Match') > 1 &&
      ((token.kind === SyntaxKind.CommaToken &&
        tokenValue(tokens, index + 1) === 'Match' &&
        tokenKind(tokens, index + 2) === SyntaxKind.CommaToken) ||
        (token.kind === SyntaxKind.Identifier &&
          token.value === 'Match' &&
          tokenKind(tokens, index - 1) === SyntaxKind.CommaToken &&
          tokenKind(tokens, index + 1) === SyntaxKind.CommaToken))
    ) {
      return false;
    }

    const optionalName = token.kind === SyntaxKind.Identifier ? token.value : tokenValue(tokens, index + 1);
    if (optionalName !== undefined && isDispatchSchemaName(optionalName)) {
      const nameIndex = token.kind === SyntaxKind.CommaToken ? index + 1 : index;
      if (
        isDispatchSchemaImport(nameIndex - 1, optionalName, false) ||
        isDispatchSchemaImport(nameIndex - 1, optionalName, true)
      ) {
        return false;
      }
    }
    // The trailing comma that followed the removed name must leave with it.
    const previousName = tokenValue(tokens, index - 1);
    return !(
      token.kind === SyntaxKind.CommaToken &&
      tokenKind(tokens, index - 1) === SyntaxKind.Identifier &&
      previousName !== undefined &&
      isDispatchSchemaName(previousName) &&
      isDispatchSchemaImport(index - 2, previousName, true)
    );
  });
};

/** Match the erased credential tuple separately so its runtime flow has the same type as the caller. */
const generatedCredentialType = (
  declaration: string,
  optionsTypes: readonly string[],
): 'redacted' | 'string' | undefined => {
  const tokens = tokenizeGovernedClient(declaration);
  const string = [[SyntaxKind.StringKeyword]] as const;
  const redacted = [
    [SyntaxKind.Identifier, 'Redacted'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'Redacted'],
  ] as const;
  const matchesTuple = (credential: readonly ExpectedToken[]) =>
    optionsTypes.some((optionsType) =>
      [false, true].some((trailingComma) => {
        const tuple = [
          [SyntaxKind.EqualsToken],
          [SyntaxKind.ReadonlyKeyword],
          [SyntaxKind.OpenBracketToken],
          [SyntaxKind.Identifier, 'credential'],
          [SyntaxKind.ColonToken],
          ...credential,
          [SyntaxKind.CommaToken],
          [SyntaxKind.Identifier, 'requestCorrelation'],
          [SyntaxKind.ColonToken],
          [SyntaxKind.StringKeyword],
          [SyntaxKind.CommaToken],
          [SyntaxKind.Identifier, 'options'],
          [SyntaxKind.QuestionToken],
          [SyntaxKind.ColonToken],
          [SyntaxKind.Identifier, optionsType],
          ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
          [SyntaxKind.CloseBracketToken],
        ] satisfies readonly ExpectedToken[];
        const end =
          tokenKind(tokens, tokens.length - 1) === SyntaxKind.SemicolonToken ? tokens.length - 1 : tokens.length;
        return end === tuple.length + 2 && matchesSequence(tokens, 2, tuple);
      }),
    );
  if (matchesTuple(string)) {
    return 'string';
  }
  return matchesTuple(redacted) ||
    matchesTuple([...redacted, [SyntaxKind.LessThanToken], ...string, [SyntaxKind.GreaterThanToken]])
    ? 'redacted'
    : undefined;
};

const exportedOperationsUseClientHelperAndGateway = (
  tokens: readonly GovernedClientToken[],
  helper: GovernedClientHelper,
  expectation: GovernedClientExpectation,
  source: string,
  redactedEntry: boolean,
): boolean => {
  const declarations = generatedOperationDeclarations(tokens, expectation);
  if (declarations === undefined) {
    return false;
  }
  const [authorized, operation] = declarations;
  const authorizedArrow = findSequence(tokens, [[SyntaxKind.EqualsGreaterThanToken]], authorized.start, authorized.end);
  const operationArrow = findSequence(tokens, [[SyntaxKind.EqualsGreaterThanToken]], operation.start, operation.end);
  if (authorizedArrow === undefined || operationArrow === undefined) {
    return false;
  }
  const rawCredential = [[SyntaxKind.Identifier, 'credential']] as const;
  const wrappedCredential = [
    [SyntaxKind.Identifier, 'Redacted'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'make'],
    [SyntaxKind.OpenParenToken],
    ...rawCredential,
    [SyntaxKind.CloseParenToken],
  ] as const;
  const authorizedInvocation = [
    [SyntaxKind.Identifier, helper.name],
    [SyntaxKind.OpenParenToken],
    ...(redactedEntry ? rawCredential : wrappedCredential),
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'requestCorrelation'],
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'options'],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'pipe'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'Effect'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'flatMap'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'client'],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.EqualsGreaterThanToken],
    [SyntaxKind.Identifier, 'client'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, expectation.endpointGroup],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'execute'],
    [SyntaxKind.OpenParenToken],
  ] satisfies readonly ExpectedToken[];
  const authorizedInvocationEnd = authorizedArrow + 1 + authorizedInvocation.length;
  const authorizedInvocationTail = matchingSequenceEnd(tokens, authorizedInvocationEnd, generatedInvocationPayloads);
  const dispatchPrefix = authorizedInvocation.slice(0, -6);
  const authorizedUsesHelper =
    (matchesSequence(tokens, authorizedArrow + 1, authorizedInvocation) &&
      hasInvocationClosure(tokens, authorizedInvocationTail)) ||
    (matchesSequence(tokens, authorizedArrow + 1, dispatchPrefix) && hasClosedRequestDispatch(source, expectation));
  const gatewayInvocation = [
    [SyntaxKind.Identifier, 'operationGateway'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'invoke'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'credential'],
    [SyntaxKind.CommaToken],
    [SyntaxKind.OpenBraceToken],
    [SyntaxKind.Identifier, 'apiBaseUrl'],
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'compositionRevision'],
    [SyntaxKind.CloseBraceToken],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.EqualsGreaterThanToken],
    [SyntaxKind.Identifier, expectation.authorizedOperation],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'payload'],
    [SyntaxKind.CommaToken],
    ...(redactedEntry ? wrappedCredential : rawCredential),
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'requestCorrelation'],
    [SyntaxKind.CommaToken],
  ] satisfies readonly ExpectedToken[];
  const gatewayInvocationEnd = operationArrow + 1 + gatewayInvocation.length;
  const targetOptions = (trailingComma: boolean) =>
    [
      [SyntaxKind.OpenBraceToken],
      [SyntaxKind.DotDotDotToken],
      [SyntaxKind.Identifier, 'options'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'baseUrl'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.Identifier, 'apiBaseUrl'],
      [SyntaxKind.CommaToken],
      [SyntaxKind.Identifier, 'compositionRevision'],
      ...(trailingComma ? ([[SyntaxKind.CommaToken]] as const) : []),
      [SyntaxKind.CloseBraceToken],
    ] satisfies readonly ExpectedToken[];
  const targetOptionsEnd = matchingSequenceEnd(tokens, gatewayInvocationEnd, [
    targetOptions(false),
    targetOptions(true),
  ]);
  const operationUsesGateway =
    matchesSequence(tokens, operationArrow + 1, gatewayInvocation) && hasInvocationClosure(tokens, targetOptionsEnd);
  const helperShadowsImports = clientHelperShadowsImports(tokens, helper, expectation);
  const shadowsBindings = operationParametersShadowBindings(
    tokens,
    helper,
    expectation,
    authorized,
    authorizedArrow,
    operation,
    operationArrow,
  );
  const operationChecks = {
    authorizedUsesHelper,
    helperDoesNotShadowImports: !helperShadowsImports,
    operationUsesGateway,
    parameters: hasExactGeneratedOperationParameters(
      tokens,
      helper,
      authorized,
      authorizedArrow,
      operation,
      operationArrow,
      expectation,
    ),
    parametersDoNotShadowBindings: !shadowsBindings,
  };
  return Object.values(operationChecks).every(Boolean);
};

export const generatedApiGroup = (source: string, ownerApiValue: string): string | undefined => {
  const tokens = tokenizeGovernedClient(withoutStrictGroupSuccessParseOptions(source, ownerApiValue));
  const apiDeclaration = findTopLevelSequence(
    tokens,
    [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, ownerApiValue],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.Identifier, 'HttpApi'],
      [SyntaxKind.DotToken],
      [SyntaxKind.Identifier, 'make'],
    ],
    0,
    tokens.length,
  );
  if (apiDeclaration === undefined) {
    return undefined;
  }
  const declarationEnd = findRootExpressionSequence(
    tokens,
    [[SyntaxKind.SemicolonToken]],
    apiDeclaration + 7,
    tokens.length,
  );
  if (declarationEnd === undefined) {
    return undefined;
  }
  const sequence = [
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'add'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'HttpApiGroup'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'make'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.StringLiteral],
    [SyntaxKind.CloseParenToken],
  ] satisfies readonly ExpectedToken[];
  const end = declarationEnd;
  const isExactGroupArgument = (group: number): boolean => {
    const outerCallClose = findClosingParenthesis(tokens, group + 2, end);
    if (outerCallClose === undefined || outerCallClose + 1 !== declarationEnd) {
      return false;
    }
    const endpointAdd = group + sequence.length;
    if (
      endpointAdd === outerCallClose ||
      (tokenKind(tokens, endpointAdd) === SyntaxKind.CommaToken && endpointAdd + 1 === outerCallClose)
    ) {
      return true;
    }
    if (
      !matchesSequence(tokens, endpointAdd, [
        [SyntaxKind.DotToken],
        [SyntaxKind.Identifier, 'add'],
        [SyntaxKind.OpenParenToken],
      ])
    ) {
      return false;
    }
    const endpointAddClose = findClosingParenthesis(tokens, endpointAdd + 2, outerCallClose + 1);
    return endpointAddClose !== undefined && isOptionalTrailingComma(tokens, endpointAddClose + 1, outerCallClose);
  };
  const makeOpen = apiDeclaration + 7;
  const makeClose =
    tokenKind(tokens, makeOpen) === SyntaxKind.OpenParenToken
      ? findClosingParenthesis(tokens, makeOpen, end)
      : undefined;
  const hasExactApiRoot =
    makeClose !== undefined &&
    matchesSequence(tokens, makeOpen + 1, [[SyntaxKind.StringLiteral, ownerApiValue]]) &&
    isOptionalTrailingComma(tokens, makeOpen + 2, makeClose);
  if (makeClose === undefined) {
    return undefined;
  }
  const group = makeClose + 1;
  return hasExactApiRoot && matchesSequence(tokens, group, sequence) && isExactGroupArgument(group)
    ? tokenValue(tokens, group + 7)
    : undefined;
};

const generatedEndpointContract = (
  source: string,
  ownerApiValue: string,
  groupName: string,
  endpointPath: string,
):
  | { readonly endpointClose: number; readonly endpointOpen: number; readonly tokens: readonly GovernedClientToken[] }
  | undefined => {
  const tokens = tokenizeGovernedClient(withoutStrictGroupSuccessParseOptions(source, ownerApiValue));
  const declaration = findTopLevelSequence(
    tokens,
    [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, ownerApiValue],
      [SyntaxKind.EqualsToken],
    ],
    0,
    tokens.length,
  );
  const declarationEnd = declaration === undefined ? undefined : findStatementSemicolon(tokens, declaration);
  if (declaration === undefined || declarationEnd === undefined) {
    return undefined;
  }
  const groupMake = findSequence(
    tokens,
    [
      [SyntaxKind.Identifier, 'HttpApiGroup'],
      [SyntaxKind.DotToken],
      [SyntaxKind.Identifier, 'make'],
      [SyntaxKind.OpenParenToken],
      [SyntaxKind.StringLiteral, groupName],
      [SyntaxKind.CloseParenToken],
      [SyntaxKind.DotToken],
      [SyntaxKind.Identifier, 'add'],
      [SyntaxKind.OpenParenToken],
    ],
    declaration,
    declarationEnd,
  );
  if (groupMake === undefined) {
    return undefined;
  }
  const groupAddOpen = groupMake + 8;
  const endpoint = groupAddOpen + 1;
  const endpointSequence = [
    [SyntaxKind.Identifier, 'HttpApiEndpoint'],
    [SyntaxKind.DotToken],
    [SyntaxKind.Identifier, 'post'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.StringLiteral, 'execute'],
    [SyntaxKind.CommaToken],
    [SyntaxKind.StringLiteral, endpointPath],
  ] satisfies readonly ExpectedToken[];
  const endpointOpen = endpoint + 3;
  const endpointClose = matchesSequence(tokens, endpoint, endpointSequence)
    ? findClosingParenthesis(tokens, endpointOpen, declarationEnd)
    : undefined;
  const groupAddClose = findClosingParenthesis(tokens, groupAddOpen, declarationEnd);
  return endpointClose !== undefined &&
    groupAddClose !== undefined &&
    isOptionalTrailingComma(tokens, endpointClose + 1, groupAddClose)
    ? { endpointClose, endpointOpen, tokens }
    : undefined;
};

const hasGeneratedEndpointContract = (
  source: string,
  ownerApiValue: string,
  groupName: string,
  endpointPath: string,
): boolean => generatedEndpointContract(source, ownerApiValue, groupName, endpointPath) !== undefined;

/** Read the codec of the actual published endpoint, never a similarly named object elsewhere in the source. */
export const generatedProviderClientHasHeaders = (
  source: string,
  ownerApiValue: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean | undefined => {
  const group = generatedApiGroup(source, ownerApiValue);
  const endpoint =
    group === undefined
      ? undefined
      : generatedEndpointContract(
          source,
          ownerApiValue,
          group,
          `/${moduleId}/${kind === 'report' ? 'reports' : 'search'}/${name}`,
        );
  if (endpoint === undefined) {
    return undefined;
  }
  const { endpointClose, endpointOpen, tokens } = endpoint;
  const open = endpointOpen + 5;
  const close = tokenKind(tokens, open) === SyntaxKind.OpenBraceToken ? findClosingBrace(tokens, open) : undefined;
  if (
    close === undefined ||
    !isOptionalTrailingComma(tokens, close + 1, endpointClose) ||
    !directObjectHasNoSpread(tokens, open, close)
  ) {
    return undefined;
  }
  const declarations = objectPropertyValuePositions(tokens, open, close, 'headers');
  return declarations.length > 1 ? undefined : declarations.length === 1;
};
export const hasGeneratedProviderApiContract = (
  source: string,
  ownerApiValue: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  const groupName = generatedApiGroup(source, ownerApiValue);
  return (
    groupName !== undefined &&
    hasGeneratedEndpointContract(
      source,
      ownerApiValue,
      groupName,
      `/${moduleId}/${kind === 'report' ? 'reports' : 'search'}/${name}`,
    )
  );
};

export const hasGeneratedModuleApiContract = (
  source: string,
  ownerApiValue: string,
  groupName: string,
  stem: string,
): boolean => hasGeneratedEndpointContract(source, ownerApiValue, groupName, `/reads/${stem}`);

const topLevelCallObject = (
  tokens: readonly GovernedClientToken[],
  exportedName: string,
  callee: string,
  requireExport = true,
): readonly [open: number, close: number, declarationEnd: number] | undefined => {
  const declaration = findTopLevelSequence(
    tokens,
    [
      ...(requireExport ? ([[SyntaxKind.ExportKeyword]] as const) : []),
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, exportedName],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.Identifier, callee],
      [SyntaxKind.OpenParenToken],
      [SyntaxKind.OpenBraceToken],
    ],
    0,
    tokens.length,
  );
  if (declaration === undefined) {
    return undefined;
  }
  const declarationEnd = findStatementSemicolon(tokens, declaration);
  if (declarationEnd === undefined) {
    return undefined;
  }
  const open = declaration + (requireExport ? 6 : 5);
  const close = findClosingBrace(tokens, open);
  const callClose = findClosingParenthesis(tokens, open - 1, declarationEnd);
  return close !== undefined && close < declarationEnd && callClose !== undefined && callClose + 1 === declarationEnd
    ? [open, close, declarationEnd]
    : undefined;
};

// This is a source contract, not an executable import from a deployment. Accept only
// the owner-local factory's complete declaration, including its imported constructors.
const engagementLifecycleRegistrationContract = `
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import type { OrganizationEngagementLifecyclePayload, PersonEngagementLifecyclePayload } from '../../shared/domain/engagement-profile.ts';
import { EngagementLifecycleErrorSchema } from './engagement-lifecycle-handler.ts';
type EngagementLifecyclePayload = | OrganizationEngagementLifecyclePayload | PersonEngagementLifecyclePayload;
type EngagementLifecycleActionKey = \`party.registry.\${'archive' | 'unarchive'}-\${'person' | 'organization'}-engagement\`;
export const engagementLifecycleRegistration = <Payload extends EngagementLifecyclePayload>(actionKey: EngagementLifecycleActionKey) => ({
  accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: \`\${actionKey}.access.v1\` },
  accessTarget: (payload: Payload) => ({ moduleKey: 'party.registry', recordKey: payload.profileRef.resourceId }),
  actionKey,
  auditProfile: 'standard',
  domainErrorSchema: EngagementLifecycleErrorSchema,
  domainEvents: {},
  entrypoint: defineTenantModuleEntrypoint({
    access: 'write',
    authorization: { kind: 'protected' },
    entrypointKey: actionKey,
    moduleKey: 'party.registry',
    role: 'action',
  }),
  idempotency: 'required',
  legalEntityScope: 'required',
  owningModuleKey: 'party.registry',
  policies: [],
  schemaVersion: '1',
}) as const;
`;

const withoutTrailingCommas = (tokens: readonly GovernedClientToken[]) =>
  tokens.filter(
    (token, index) =>
      token.kind !== SyntaxKind.CommaToken ||
      tokenKind(tokens, index - 1) === SyntaxKind.OpenBracketToken ||
      tokenKind(tokens, index - 1) === SyntaxKind.CommaToken ||
      ![
        SyntaxKind.CloseBraceToken,
        SyntaxKind.CloseParenToken,
        SyntaxKind.CloseBracketToken,
        SyntaxKind.GreaterThanToken,
      ].includes(tokens[index + 1]?.kind ?? SyntaxKind.Unknown),
  );

const engagementLifecyclePayloadUnionPrefix: readonly ExpectedToken[] = [
  [SyntaxKind.TypeKeyword, 'type'],
  [SyntaxKind.Identifier, 'EngagementLifecyclePayload'],
  [SyntaxKind.EqualsToken],
  [SyntaxKind.BarToken],
];

const withoutLeadingEngagementLifecycleUnionPipe = (
  tokens: readonly GovernedClientToken[],
): readonly GovernedClientToken[] => {
  const prefix = findSequence(tokens, engagementLifecyclePayloadUnionPrefix);
  if (prefix === undefined) {
    return tokens;
  }
  return [...tokens.slice(0, prefix + 3), ...tokens.slice(prefix + 4)];
};

const SOURCE_VALUE_TOKEN_KINDS = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
]);

const sourceTokensMatch = (
  actualTokens: readonly GovernedClientToken[],
  expectedTokens: readonly GovernedClientToken[],
): boolean =>
  actualTokens.length === expectedTokens.length &&
  expectedTokens.every(
    (token, index) =>
      actualTokens[index]?.kind === token.kind &&
      (!SOURCE_VALUE_TOKEN_KINDS.has(token.kind) || actualTokens[index]?.value === token.value),
  );

export const hasExactSourceTokens = (tokens: readonly GovernedClientToken[], expected: string): boolean =>
  sourceTokensMatch(withoutTrailingCommas(tokens), withoutTrailingCommas(tokenizeGovernedClient(expected)));

const hasExactSourceTokensAllowingEngagementLifecycleUnionPipe = (
  tokens: readonly GovernedClientToken[],
  expected: string,
): boolean => {
  const actualTokens = withoutTrailingCommas(tokens);
  const expectedTokens = withoutTrailingCommas(tokenizeGovernedClient(expected));
  return (
    sourceTokensMatch(actualTokens, expectedTokens) ||
    sourceTokensMatch(actualTokens, withoutLeadingEngagementLifecycleUnionPipe(expectedTokens)) ||
    sourceTokensMatch(withoutLeadingEngagementLifecycleUnionPipe(actualTokens), expectedTokens)
  );
};

/**
 * Authorization v2 (#1343) lets an Action carry one optional, Core-validated `accessDeclaration`
 * object literal as its first property. It is catalog metadata only, so the exact registration
 * shape is compared without it. Any other extra property still fails the exact match.
 */
const withoutLeadingAccessDeclaration = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
): readonly GovernedClientToken[] => {
  const objectTokens = tokens.slice(open, close + 1);
  const valueOpen = open + 3;
  if (
    tokenKind(tokens, open + 1) !== SyntaxKind.Identifier ||
    tokenValue(tokens, open + 1) !== 'accessDeclaration' ||
    tokenKind(tokens, open + 2) !== SyntaxKind.ColonToken ||
    tokenKind(tokens, valueOpen) !== SyntaxKind.OpenBraceToken
  ) {
    return objectTokens;
  }
  const valueClose = findClosingBrace(tokens, valueOpen);
  if (valueClose === undefined || valueClose >= close || tokenKind(tokens, valueClose + 1) !== SyntaxKind.CommaToken) {
    return objectTokens;
  }
  return [...tokens.slice(open, open + 1), ...tokens.slice(valueClose + 2, close + 1)];
};

export const hasEngagementLifecycleRegistrationContract = (
  source: string,
  registrationSource: string,
  action: string,
): boolean => {
  const identity = /^(?<transition>archive|unarchive)-(?<subject>organization|person)-engagement$/u.exec(
    action,
  )?.groups;
  if (
    identity === undefined ||
    !hasExactSourceTokensAllowingEngagementLifecycleUnionPipe(
      tokenizeGovernedClient(registrationSource),
      engagementLifecycleRegistrationContract,
    )
  ) {
    return false;
  }
  const subject = identity['subject'] === 'organization' ? 'Organization' : 'Person';
  const exportedName = `${toCamelCase(action)}Action`;
  const payload = `${subject}EngagementLifecyclePayload`;
  const result = `${subject}EngagementProfile`;
  const tokens = tokenizeGovernedClient(source);
  const declaration = topLevelCallObject(tokens, exportedName, 'defineAction');
  if (declaration === undefined) {
    return false;
  }
  const [open, close, end] = declaration;
  return (
    end + 1 === tokens.length &&
    hasExactSourceTokens(
      tokens.slice(0, open),
      `
      import { defineAction, OperationContextUnavailable } from '@app/core-runtime';
      import { Effect } from 'effect';
      import { ${payload}Schema, ${result}Schema } from '../../shared/domain/engagement-profile.ts';
      import type { ${payload}, ${result} } from '../../shared/domain/engagement-profile.ts';
      import { transition${subject}EngagementProfile } from '../services/engagement-profile-persistence.service.ts';
      import { handleEngagementLifecycle } from './engagement-lifecycle-handler.ts';
      import { engagementLifecycleRegistration } from './engagement-lifecycle-registration.ts';
      export const ${exportedName} = defineAction(
    `,
    ) &&
    hasExactSourceTokens(
      withoutLeadingAccessDeclaration(tokens, open, close),
      `{
      ...engagementLifecycleRegistration<${payload}>('party.registry.${action}'),
      payloadSchema: ${payload}Schema,
      resultSchema: ${result}Schema,
    }`,
    ) &&
    ['defineAction', 'engagementLifecycleRegistration', `${payload}Schema`, `${result}Schema`].every(
      (binding) => identifierOccurrences(tokens, binding) === 2,
    )
  );
};

const objectHasExactString = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  property: string,
  value: string,
): boolean =>
  directObjectPropertyOccurrences(tokens, open, close, property) === 1 &&
  hasExactObjectPropertyValue(tokens, findObjectPropertyValue(tokens, open, close, property), [
    [SyntaxKind.StringLiteral, value],
  ]);

const objectHasExactStrings = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  expected: Readonly<Record<string, string>>,
): boolean =>
  Object.entries(expected).every(([property, value]) => objectHasExactString(tokens, open, close, property, value));

const directShorthandPropertyPositions = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  property: string,
): readonly number[] => {
  const positions: number[] = [];
  let depth = 0;
  for (let index = open; index < close; index += 1) {
    depth += tokenBraceDelta(tokenKind(tokens, index));
    if (
      depth === 1 &&
      tokenKind(tokens, index) === SyntaxKind.Identifier &&
      tokenValue(tokens, index) === property &&
      [SyntaxKind.OpenBraceToken, SyntaxKind.CommaToken].includes(tokenKind(tokens, index - 1) ?? SyntaxKind.Unknown) &&
      [SyntaxKind.CommaToken, SyntaxKind.CloseBraceToken].includes(tokenKind(tokens, index + 1) ?? SyntaxKind.Unknown)
    ) {
      positions.push(index);
    }
  }
  return positions;
};

const objectHasExactStringsOrConstAliases = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  expected: Readonly<Record<string, string>>,
): boolean =>
  Object.entries(expected).every(([property, value]) => {
    const positions = [
      ...objectPropertyValuePositions(tokens, open, close, property),
      ...directShorthandPropertyPositions(tokens, open, close, property),
    ];
    if (positions.length !== 1) {
      return false;
    }
    const [valueStart] = positions;
    if (hasExactObjectPropertyValue(tokens, valueStart, [[SyntaxKind.StringLiteral, value]])) {
      return true;
    }
    const alias = valueStart === undefined ? undefined : tokenValue(tokens, valueStart);
    return (
      alias !== undefined &&
      valueStart !== undefined &&
      tokenKind(tokens, valueStart) === SyntaxKind.Identifier &&
      hasExactObjectPropertyValue(tokens, valueStart, [[SyntaxKind.Identifier, alias]]) &&
      sequenceOccurrencesAtBraceDepth(
        tokens,
        [
          [SyntaxKind.ConstKeyword],
          [SyntaxKind.Identifier, alias],
          [SyntaxKind.EqualsToken],
          [SyntaxKind.StringLiteral, value],
          [SyntaxKind.SemicolonToken],
        ],
        0,
      ) === 1
    );
  });

const objectReferencesEntrypoint = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  entrypoint: string,
): boolean =>
  directObjectPropertyOccurrences(tokens, open, close, 'entrypoint') === 1 &&
  hasExactObjectPropertyValue(tokens, findObjectPropertyValue(tokens, open, close, 'entrypoint'), [
    [SyntaxKind.Identifier, entrypoint],
  ]);

export interface GeneratedReadAuthorization {
  readonly kind: 'authenticated_principal' | 'protected' | 'public';
}

const objectStringProperty = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  property: string,
): string | undefined => {
  const start = findObjectPropertyValue(tokens, open, close, property);
  return start !== undefined && hasExactObjectPropertyValue(tokens, start, [[SyntaxKind.StringLiteral]])
    ? tokenValue(tokens, start)
    : undefined;
};

const authorizationObject = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
): GeneratedReadAuthorization | undefined => {
  const kind = objectStringProperty(tokens, open, close, 'kind');
  const properties = directObjectPropertyNames(tokens, open, close);
  if (kind !== 'authenticated_principal' && kind !== 'protected' && kind !== 'public') {
    return undefined;
  }
  return hasExactProperties(properties, new Set(['kind'])) ? { kind } : undefined;
};

const nestedObjectRange = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
  property: string,
): readonly [number, number] | undefined => {
  const value = findObjectPropertyValue(tokens, open, close, property);
  if (value === undefined || tokenKind(tokens, value) !== SyntaxKind.OpenBraceToken) {
    return undefined;
  }
  const end = findClosingBrace(tokens, value);
  return end === undefined ? undefined : [value, end];
};

export const readGeneratedReadAuthorization = (
  tokens: readonly GovernedClientToken[],
  open: number,
  close: number,
): GeneratedReadAuthorization | undefined => {
  if (directObjectPropertyOccurrences(tokens, open, close, 'authorization') !== 1) {
    return undefined;
  }
  const range = nestedObjectRange(tokens, open, close, 'authorization');
  return range !== undefined && directObjectHasNoSpread(tokens, ...range)
    ? authorizationObject(tokens, ...range)
    : undefined;
};

const matchesGeneratedReadAuthorization = (
  actual: GeneratedReadAuthorization | undefined,
  expected: GeneratedReadAuthorization | undefined,
): boolean => actual !== undefined && (expected === undefined || actual.kind === expected.kind);

const hasGeneratedReadContract = (
  source: string,
  moduleId: string,
  name: string,
  role: 'api' | 'report' | 'search',
  authorization?: GeneratedReadAuthorization,
): boolean => {
  const tokens = tokenizeGovernedClient(source);
  const camel = toCamelCase(name);
  const entrypointName = `${camel}Entrypoint`;
  const entrypoint = topLevelCallObject(tokens, entrypointName, 'defineTenantModuleEntrypoint', false);
  const read = topLevelCallObject(tokens, `${camel}Read`, 'defineRead');
  if (entrypoint === undefined || read === undefined) {
    return false;
  }
  const [entrypointOpen, entrypointClose, entrypointEnd] = entrypoint;
  const [readOpen, readClose] = read;
  return (
    directObjectHasNoSpread(tokens, entrypointOpen, entrypointClose) &&
    directObjectHasNoSpread(tokens, readOpen, readClose) &&
    matchesGeneratedReadAuthorization(
      readGeneratedReadAuthorization(tokens, entrypointOpen, entrypointClose),
      authorization,
    ) &&
    matchesSequence(tokens, entrypointClose + 1, [[SyntaxKind.CloseParenToken], [SyntaxKind.SemicolonToken]]) &&
    entrypointClose + 2 === entrypointEnd &&
    objectHasExactStrings(tokens, entrypointOpen, entrypointClose, {
      access: 'read',
      entrypointKey: `${moduleId}.${role}.${name}`,
      moduleKey: moduleId,
      role,
    }) &&
    objectReferencesEntrypoint(tokens, readOpen, readClose, entrypointName) &&
    objectHasExactStrings(tokens, readOpen, readClose, {
      owningModuleKey: moduleId,
      readKey: `${moduleId}.${role}.${name}`,
      schemaVersion: '1',
    })
  );
};

export const hasGeneratedProviderReadContract = (
  source: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
  authorization?: GeneratedReadAuthorization,
): boolean =>
  hasGeneratedReadContract(source, moduleId, name, kind, authorization) &&
  (() => {
    const tokens = tokenizeGovernedClient(source);
    const read = topLevelCallObject(tokens, `${toCamelCase(name)}Read`, 'defineRead');
    return (
      read !== undefined &&
      objectHasExactString(tokens, read[0], read[1], 'accessKind', kind) &&
      directObjectPropertyOccurrences(tokens, read[0], read[1], 'legalEntityScope') === 1
    );
  })();

const enclosingBraceRange = (
  tokens: readonly GovernedClientToken[],
  index: number,
): readonly [start: number, end: number] | undefined => {
  const openBraces: number[] = [];
  for (let cursor = 0; cursor <= index; cursor += 1) {
    if (tokenKind(tokens, cursor) === SyntaxKind.OpenBraceToken) {
      openBraces.push(cursor);
    } else if (tokenKind(tokens, cursor) === SyntaxKind.CloseBraceToken) {
      openBraces.pop();
    }
  }
  const start = openBraces.at(-1);
  const end = start === undefined ? undefined : findClosingBrace(tokens, start);
  return start === undefined || end === undefined ? undefined : [start, end];
};

/** The `legalEntityScope` a generated read descriptor declares. */
const generatedReadLegalEntityScope = (source: string, name: string): string | undefined => {
  const tokens = tokenizeGovernedClient(source);
  const read = topLevelCallObject(tokens, `${toCamelCase(name)}Read`, 'defineRead');
  return read === undefined ? undefined : objectStringProperty(tokens, read[0], read[1], 'legalEntityScope');
};

/** The one depth-1 object literal of a generated manifest slot whose own `key` is `key`. */
const generatedSlotEntry = (slot: string, key: string): readonly [number, number] | undefined => {
  const tokens = tokenizeGovernedClient(slot);
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const kind = tokenKind(tokens, index);
    if (kind === SyntaxKind.OpenBraceToken) {
      if (depth === 0) {
        const close = findClosingBrace(tokens, index);
        if (close !== undefined && objectStringProperty(tokens, index, close, 'key') === key) {
          return [index, close];
        }
      }
      depth += 1;
    } else if (kind === SyntaxKind.CloseBraceToken) {
      depth -= 1;
    }
  }
  return undefined;
};

/**
 * O78: a search or report descriptor must name the scope its own provider read is decided in, so the
 * manifest can never drift from the declaration the gate evaluates. `legalEntityScope` is transitional
 * while `accessFiltering` still exists: an absent value is allowed until C03b makes it required, a
 * value that disagrees with the read is always an error.
 */
export const hasMatchingProviderLegalEntityScope = (
  providerSource: string,
  manifest: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  const slot = generatedSlotSource(manifest, kind === 'report' ? MANIFEST_REPORT_SLOT : MANIFEST_SEARCH_SLOT);
  const declared = generatedReadLegalEntityScope(providerSource, name);
  if (slot === undefined || declared === undefined) {
    return false;
  }
  const entry = generatedSlotEntry(slot, `${moduleId}.${name}`);
  if (entry === undefined) {
    return false;
  }
  const descriptorScope = objectStringProperty(tokenizeGovernedClient(slot), entry[0], entry[1], 'legalEntityScope');
  return descriptorScope === undefined || descriptorScope === declared;
};

export const hasMatchingGeneratedProviderAuthorization = (
  providerSource: string,
  manifest: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  const providerTokens = tokenizeGovernedClient(providerSource);
  const entrypoint = topLevelCallObject(
    providerTokens,
    `${toCamelCase(name)}Entrypoint`,
    'defineTenantModuleEntrypoint',
    false,
  );
  const shellSlot = generatedSlotSource(
    manifest,
    kind === 'report' ? MANIFEST_SHELL_REPORT_SLOT : MANIFEST_SHELL_SEARCH_SLOT,
  );
  if (entrypoint === undefined || shellSlot === undefined) {
    return false;
  }
  const shellTokens = tokenizeGovernedClient(shellSlot);
  const identity = findSequenceAtBraceDepth(
    shellTokens,
    [
      [SyntaxKind.Identifier, 'contributionKey'],
      [SyntaxKind.ColonToken],
      [SyntaxKind.StringLiteral, `${moduleId}.${kind}.${name}`],
    ],
    0,
    shellTokens.length,
    1,
  );
  const contribution = identity === undefined ? undefined : enclosingBraceRange(shellTokens, identity);
  const manifestEntrypoint =
    contribution === undefined ? undefined : nestedObjectRange(shellTokens, ...contribution, 'entrypoint');
  if (manifestEntrypoint === undefined) {
    return false;
  }
  const providerAuthorization = readGeneratedReadAuthorization(providerTokens, entrypoint[0], entrypoint[1]);
  const manifestAuthorization = readGeneratedReadAuthorization(shellTokens, ...manifestEntrypoint);
  return matchesGeneratedReadAuthorization(providerAuthorization, manifestAuthorization);
};

const normalizedModuleApiReadContractSource = (source: string, moduleId: string): string => {
  const aliases = [
    ...source.matchAll(
      new RegExp(
        `^const\\s+(?<name>[A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(['"])${escapeRegExp(moduleId)}\\2(?:\\s+as\\s+const)?;\\s*$`,
        'gmu',
      ),
    ),
  ];
  const alias = aliases.length === 1 ? aliases[0]?.groups?.['name'] : undefined;
  if (alias === undefined) {
    return source;
  }
  return source
    .replaceAll(
      new RegExp(`(?<property>\\b(?:moduleKey|owningModuleKey))\\s*:\\s*${escapeRegExp(alias)}(?=\\s*[,}])`, 'gu'),
      `$<property>: '${moduleId}'`,
    )
    .replaceAll(new RegExp(`\\b${escapeRegExp(alias)}(?=\\s*[,}])`, 'gu'), `moduleKey: '${moduleId}'`);
};

const hasGeneratedModuleApiEntrypointContract = (
  tokens: readonly GovernedClientToken[],
  entrypoint: readonly [number, number],
  moduleId: string,
  name: string,
  authorization: GeneratedReadAuthorization | undefined,
): boolean => {
  const access = findObjectPropertyValue(tokens, entrypoint[0], entrypoint[1], 'access');
  return (
    directObjectHasNoSpread(tokens, entrypoint[0], entrypoint[1]) &&
    matchesGeneratedReadAuthorization(
      readGeneratedReadAuthorization(tokens, entrypoint[0], entrypoint[1]),
      authorization,
    ) &&
    ['read', 'historical_read'].some((value) =>
      hasExactObjectPropertyValue(tokens, access, [[SyntaxKind.StringLiteral, value]]),
    ) &&
    objectHasExactStringsOrConstAliases(tokens, entrypoint[0], entrypoint[1], {
      entrypointKey: `${moduleId}.api.${name}`,
      moduleKey: moduleId,
      role: 'api',
    })
  );
};

/**
 * The read's `schemaVersion`: exactly one plain string literal of a positive integer without a leading zero. A generated read
 * is `'1'`; a read whose response a strict decoder of its earlier version would refuse declares the next version on purpose.
 * Versions above 1 are approved (AD-7, docs/pr-2211-d22-audit-decisions.md; first user: `portal-auth-issuance-source`, '2').
 * `hasMatchingPublishedSchemaVersion` holds a version above 1 to the one the published operation reference declares, and
 * `check:module-contracts` holds that reference to the consumers' requirements.
 */
const PLAIN_SCHEMA_VERSION = /^[1-9]\d{0,3}$/u;
const hasPlainSchemaVersion = (tokens: readonly GovernedClientToken[], open: number, close: number): boolean => {
  const positions = [
    ...objectPropertyValuePositions(tokens, open, close, 'schemaVersion'),
    ...directShorthandPropertyPositions(tokens, open, close, 'schemaVersion'),
  ];
  const [valueStart] = positions;
  if (
    positions.length !== 1 ||
    valueStart === undefined ||
    tokenKind(tokens, valueStart) !== SyntaxKind.StringLiteral
  ) {
    return false;
  }
  const version = tokenValue(tokens, valueStart);
  return (
    version !== undefined &&
    PLAIN_SCHEMA_VERSION.test(version) &&
    hasExactObjectPropertyValue(tokens, valueStart, [[SyntaxKind.StringLiteral, version]])
  );
};

const READ_PROVIDER_DECLARATION = /\bprovider:\s*\{(?<body>[^{}]*)\}/gu;
const providerString = (body: string, key: string): string | undefined =>
  new RegExp(`\\b${key}:\\s*'(?<value>[^'\\\\]*)'`, 'u').exec(body)?.groups?.['value'];

/**
 * A read that declares a schema version above 1 must be published at that same version: its generated contract exports a
 * `moduleOperation` whose `provider` names the read's entrypoint and declares the identical `schemaVersion`. A version-1 read
 * is unconstrained here (an operation reference at another version is then the mismatch, and is rejected).
 */
export const hasMatchingPublishedSchemaVersion = (
  readSource: string,
  contractSource: string,
  moduleId: string,
  name: string,
): boolean => {
  const read = topLevelCallObject(tokenizeGovernedClient(readSource), `${toCamelCase(name)}Read`, 'defineRead');
  if (read === undefined) {
    return false;
  }
  const readTokens = tokenizeGovernedClient(readSource);
  const [valueStart] = objectPropertyValuePositions(readTokens, read[0], read[1], 'schemaVersion');
  const readVersion = valueStart === undefined ? undefined : tokenValue(readTokens, valueStart);
  if (readVersion === undefined) {
    return false;
  }
  const entrypointKey = `${moduleId}.api.${name}`;
  const published = [...contractSource.matchAll(READ_PROVIDER_DECLARATION)].flatMap((match) => {
    const body = match.groups?.['body'] ?? '';
    return providerString(body, 'entrypointKey') === entrypointKey ? [providerString(body, 'schemaVersion')] : [];
  });
  return published.length === 0 ? readVersion === '1' : published.length === 1 && published[0] === readVersion;
};

const hasGeneratedModuleApiReadDefinition = (
  tokens: readonly GovernedClientToken[],
  read: readonly [number, number],
  entrypointName: string,
  moduleId: string,
  name: string,
  connectedShorthand = false,
  /** A v2 `protected` read decides its own record and declares no legacy permission target (O62). */
  v2ProtectedRead = false,
): boolean =>
  directObjectHasNoSpread(tokens, read[0], read[1]) &&
  (objectReferencesEntrypoint(tokens, read[0], read[1], entrypointName) || connectedShorthand) &&
  ['legalEntityScope', 'policies'].every(
    (property) => directObjectPropertyOccurrences(tokens, read[0], read[1], property) === 1,
  ) &&
  (v2ProtectedRead
    ? directObjectPropertyOccurrences(tokens, read[0], read[1], 'permissionTarget') <= 1
    : directObjectPropertyOccurrences(tokens, read[0], read[1], 'permissionTarget') === 1) &&
  objectHasExactStringsOrConstAliases(tokens, read[0], read[1], {
    owningModuleKey: moduleId,
    readKey: `${moduleId}.api.${name}`,
  }) &&
  hasPlainSchemaVersion(tokens, read[0], read[1]);

const hasDirectCoreReadImport = (program: Program, name: string): boolean => {
  const imports = program.body.flatMap((statement) =>
    statement.type === 'ImportDeclaration'
      ? statement.specifiers.flatMap((entry) => (entry.local.name === name ? [{ entry, statement }] : []))
      : [],
  );
  const [binding] = imports;
  return (
    imports.length === 1 &&
    binding?.statement.importKind !== 'type' &&
    binding?.statement.source.value === '@app/core-runtime' &&
    binding.entry.type === 'ImportSpecifier' &&
    binding.entry.importKind !== 'type' &&
    binding.entry.imported.type === 'Identifier' &&
    binding.entry.imported.name === name
  );
};

const directReadBinding = (program: Program, name: string) => {
  const bindings = program.body.flatMap((statement) => {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    return declaration?.type === 'VariableDeclaration'
      ? declaration.declarations.flatMap((entry) =>
          entry.id.type === 'Identifier' && entry.id.name === name
            ? [{ expression: entry.init, id: entry.id, kind: declaration.kind }]
            : [],
        )
      : [];
  });
  const [binding] = bindings;
  return bindings.length === 1 && binding?.kind === 'const' ? binding : undefined;
};

const readDescriptorReference = (
  descriptor: ObjectExpression,
): Extract<ObjectExpression['properties'][number], { readonly type: 'Property' }> | undefined => {
  if (
    descriptor.properties.some(
      (property) => property.type !== 'Property' || property.computed || property.method || property.kind !== 'init',
    )
  ) {
    return undefined;
  }
  const properties = descriptor.properties.filter(
    (property) =>
      property.type === 'Property' &&
      ((property.key.type === 'Identifier' && property.key.name === 'entrypoint') ||
        (property.key.type === 'Literal' && property.key.value === 'entrypoint')),
  );
  const [property] = properties;
  return properties.length === 1 &&
    property?.type === 'Property' &&
    (property.value.type === 'Identifier' || property.value.type === 'CallExpression')
    ? property
    : undefined;
};

const hasOnlyConnectedReadReferences = (program: Program, name: string, permitted: Span[]): boolean => {
  let escaped = false;
  new Visitor({
    Identifier: (identifier) => {
      if (
        identifier.name === name &&
        !permitted.some((span) => span.start <= identifier.start && identifier.end <= span.end)
      ) {
        escaped = true;
      }
    },
    TSTypeAliasDeclaration: (declaration) => {
      permitted.push(declaration);
    },
    TSTypeQuery: (query) => {
      permitted.push(query);
    },
    TSTypeReference: (reference) => {
      permitted.push(reference);
    },
  }).visit(program);
  return !escaped;
};

const isDirectTenantEntrypointInitializer = (expression: Expression | null | undefined): boolean =>
  expression?.type === 'CallExpression' &&
  expression.callee.type === 'Identifier' &&
  expression.callee.name === 'defineTenantModuleEntrypoint' &&
  expression.arguments.length === 1 &&
  expression.arguments[0]?.type === 'ObjectExpression';

/** The descriptor's actual direct immutable Core entrypoint binding, without evaluating values. */
export const generatedModuleApiEntrypointReference = (
  source: string,
  readName: string,
): { readonly initializer?: string; readonly name: string; readonly shorthand: boolean } | undefined => {
  const parsed = parseSync('module-read.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  if (
    parsed.errors.length > 0 ||
    !hasDirectCoreReadImport(parsed.program, 'defineRead') ||
    !hasDirectCoreReadImport(parsed.program, 'defineTenantModuleEntrypoint')
  ) {
    return undefined;
  }
  const read = directReadBinding(parsed.program, readName);
  if (
    read?.expression?.type !== 'CallExpression' ||
    read.expression.callee.type !== 'Identifier' ||
    read.expression.callee.name !== 'defineRead'
  ) {
    return undefined;
  }
  const [descriptor] = read.expression.arguments;
  if (descriptor?.type !== 'ObjectExpression') {
    return undefined;
  }
  const property = readDescriptorReference(descriptor);
  if (property === undefined) {
    return undefined;
  }
  if (isDirectTenantEntrypointInitializer(property.value)) {
    return {
      initializer: source.slice(property.value.start, property.value.end),
      name: `${readName.replace(/Read$/u, '')}Entrypoint`,
      shorthand: false,
    };
  }
  if (property.value.type !== 'Identifier') {
    return undefined;
  }
  const { name } = property.value;
  const binding = directReadBinding(parsed.program, name);
  if (binding === undefined || !isDirectTenantEntrypointInitializer(binding.expression)) {
    return undefined;
  }
  return hasOnlyConnectedReadReferences(parsed.program, name, [binding.id, property.key, property.value])
    ? { name, shorthand: property.shorthand }
    : undefined;
};

export const hasGeneratedModuleApiReadContract = (
  source: string,
  moduleId: string,
  name: string,
  authorization?: GeneratedReadAuthorization,
  entrypointName = `${toCamelCase(name)}Entrypoint`,
): boolean => {
  const connected = generatedModuleApiEntrypointReference(source, `${toCamelCase(name)}Read`);
  if (connected?.name !== entrypointName) {
    return false;
  }
  const tokens = tokenizeGovernedClient(normalizedModuleApiReadContractSource(source, moduleId));
  const camel = toCamelCase(name);
  const entrypointTokens = connected.initializer === undefined ? tokens : tokenizeGovernedClient(connected.initializer);
  const inlineClose = connected.initializer === undefined ? undefined : findClosingBrace(entrypointTokens, 2);
  const entrypoint =
    inlineClose === undefined
      ? topLevelCallObject(tokens, entrypointName, 'defineTenantModuleEntrypoint', false)
      : ([2, inlineClose] as const);
  const read = topLevelCallObject(tokens, `${camel}Read`, 'defineRead');
  if (entrypoint === undefined || read === undefined) {
    return false;
  }
  const entrypointAuthorization = readGeneratedReadAuthorization(entrypointTokens, entrypoint[0], entrypoint[1]);
  return (
    hasGeneratedModuleApiEntrypointContract(
      entrypointTokens,
      [entrypoint[0], entrypoint[1]],
      moduleId,
      name,
      authorization,
    ) &&
    hasGeneratedModuleApiReadDefinition(
      tokens,
      [read[0], read[1]],
      entrypointName,
      moduleId,
      name,
      connected.shorthand || connected.initializer !== undefined,
      entrypointAuthorization?.kind === 'protected',
    )
  );
};

interface ClientTypeSpan {
  readonly end: number;
  readonly start: number;
}

const clientReturnTypeSpans = (statement: Program['body'][number]): readonly ClientTypeSpan[] => {
  const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
  if (declaration?.type !== 'VariableDeclaration') {
    return [];
  }
  const spans: ClientTypeSpan[] = [];
  for (const binding of declaration.declarations) {
    const annotation = binding.init?.type === 'ArrowFunctionExpression' ? binding.init.returnType : undefined;
    if (annotation !== undefined && annotation !== null) {
      spans.push(annotation);
    }
  }
  return spans;
};

interface GovernedClientRuntime {
  readonly redactedEntry: boolean;
  readonly source: string;
}

const matchesExpectedCredentialType = (
  credentialType: ReturnType<typeof generatedCredentialType>,
  { clientPolicy, invocationKind }: GovernedClientExpectation,
): boolean =>
  credentialType !== undefined &&
  (credentialType !== 'redacted' || invocationKind === MODULE_API_INVOCATION_KIND) &&
  credentialType === (clientPolicy?.authorizationCredential ?? 'string');

/** Project only parser-proven erased types; executable imports and expressions remain checked verbatim. */
const governedClientRuntimeSource = (
  source: string,
  expectation: GovernedClientExpectation,
): GovernedClientRuntime | undefined => {
  const parsed = parseSync('governed-client.ts', source);
  if (parsed.errors.length > 0) {
    return undefined;
  }
  const spans: ClientTypeSpan[] = [];
  const allowedTypeModules = new Set(['effect', 'effect/http-api', expectation.ownerContractImport]);
  const types = generatedClientTypeNames(expectation);
  let credentialType: ReturnType<typeof generatedCredentialType>;
  let requestImports = 0;
  for (const statement of parsed.program.body) {
    if (statement.type === 'ImportDeclaration' && statement.importKind === 'type') {
      if (!allowedTypeModules.has(statement.source.value)) {
        return undefined;
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type !== 'ImportSpecifier') {
          return undefined;
        }
        if (
          statement.source.value === expectation.ownerContractImport &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === types.request &&
          specifier.local.name === types.request
        ) {
          requestImports += 1;
        }
      }
      spans.push(statement);
    } else if (statement.type === 'TSTypeAliasDeclaration') {
      if (statement.id.name === types.authorizedInvocation) {
        if (credentialType !== undefined) {
          return undefined;
        }
        credentialType = generatedCredentialType(source.slice(statement.start, statement.end), types.options);
        if (credentialType === undefined) {
          return undefined;
        }
      }
      spans.push(statement);
    }
    spans.push(...clientReturnTypeSpans(statement));
  }
  if (requestImports !== 1 || !matchesExpectedCredentialType(credentialType, expectation)) {
    return undefined;
  }
  // Spans follow source order and never overlap; erase right-to-left without moving offsets.
  return {
    redactedEntry: credentialType === 'redacted',
    source: spans.reduceRight(
      (runtime, span) =>
        runtime.slice(0, span.start) +
        runtime.slice(span.start, span.end).replaceAll(/[^\r\n]/gu, ' ') +
        runtime.slice(span.end),
      source,
    ),
  };
};

export const hasGeneratedGovernedClientContract = (source: string, expectation: GovernedClientExpectation): boolean => {
  if (!hasGeneratedSourceHeader(source, expectation.generatedHeader)) {
    return false;
  }
  const runtime = governedClientRuntimeSource(source, expectation);
  if (runtime === undefined) {
    return false;
  }
  const tokens = tokenizeGovernedClient(runtime.source);
  const declarations = exportedConsts(tokens);
  const authorized = declarations.find(({ name }) => name.endsWith('WithAuthorization'));
  if (authorized === undefined) {
    return false;
  }
  const helper = findClientHelper(tokens, authorized.start);
  const checks = {
    forbidden: !tokens.some(({ value }) => value === 'makeEffectHttpApiClient' || value === 'HttpClientRequest'),
    helper: helper !== undefined,
    imports:
      hasExactGeneratedImports(tokens, expectation) ||
      (hasClosedRequestDispatch(source, expectation) &&
        hasExactGeneratedImports(withoutDispatchSchemaImports(tokens, expectation), expectation)),
    occurrences:
      helper !== undefined &&
      ['makeGovernedEffectBffClient', 'operationGateway', expectation.ownerApiValue, 'Effect', helper.name].every(
        (name) => identifierOccurrences(tokens, name) === 2,
      ),
    operations:
      helper !== undefined &&
      exportedOperationsUseClientHelperAndGateway(tokens, helper, expectation, source, runtime.redactedEntry),
    statements: helper !== undefined && hasOnlyAllowedModuleStatements(tokens, helper, expectation),
    transport: helper !== undefined && hasGovernedTransportInvocation(tokens, helper, expectation),
  };
  return Object.values(checks).every(Boolean);
};

const slotHasDirectPropertyKey = (source: string | undefined, key: string): boolean => {
  if (source === undefined) {
    return false;
  }
  const tokens = tokenizeGovernedClient(source);
  return [SyntaxKind.StringLiteral, SyntaxKind.Identifier].some(
    (keyKind) =>
      findSequenceAtBraceDepth(tokens, [[keyKind, key], [SyntaxKind.ColonToken]], 0, tokens.length, 0) !== undefined,
  );
};

const directPropertyKeyOccurrences = (source: string, key: string): number => {
  const tokens = tokenizeGovernedClient(source);
  let count = 0;
  for (const keyKind of [SyntaxKind.StringLiteral, SyntaxKind.Identifier]) {
    count += sequenceOccurrencesAtBraceDepth(tokens, [[keyKind, key], [SyntaxKind.ColonToken]], 0);
  }
  return count;
};

const topLevelCommaSeparatedRanges = (
  tokens: readonly GovernedClientToken[],
): readonly (readonly [start: number, end: number])[] | undefined => {
  const ranges: (readonly [number, number])[] = [];
  const depth = new DelimiterDepth();
  let start = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const kind = tokenKind(tokens, index);
    depth.update(tokenDelimiter.get(kind ?? SyntaxKind.Unknown));
    if (depth.hasUnmatchedClose()) {
      return undefined;
    }
    if (kind === SyntaxKind.CommaToken && depth.isTopLevel()) {
      if (start < index) {
        ranges.push([start, index]);
      }
      start = index + 1;
    }
  }
  if (!depth.isTopLevel()) {
    return undefined;
  }
  if (start < tokens.length) {
    ranges.push([start, tokens.length]);
  }
  return ranges;
};

const directSlotPropertyNames = (source: string | undefined): readonly string[] | undefined => {
  if (source === undefined) {
    return undefined;
  }
  const tokens = tokenizeGovernedClient(source);
  const ranges = topLevelCommaSeparatedRanges(tokens);
  if (ranges === undefined) {
    return undefined;
  }
  const names: string[] = [];
  for (const [start] of ranges) {
    const key = tokens[start];
    if (
      (key?.kind !== SyntaxKind.Identifier && key?.kind !== SyntaxKind.StringLiteral) ||
      tokenKind(tokens, start + 1) !== SyntaxKind.ColonToken
    ) {
      return undefined;
    }
    names.push(key.value);
  }
  return names;
};

const hasRelatedSequenceInObject = (
  tokens: readonly GovernedClientToken[],
  anchor: readonly ExpectedToken[],
  related: readonly ExpectedToken[],
): boolean => {
  const anchorIndex = findSequenceAtBraceDepth(tokens, anchor, 0, tokens.length, 1);
  const range = anchorIndex === undefined ? undefined : enclosingBraceRange(tokens, anchorIndex);
  return range !== undefined && findSequenceAtBraceDepth(tokens, related, range[0], range[1], 1) !== undefined;
};

const registrationIdentityIsExclusiveToSlot = (
  registration: string,
  name: string,
  intendedSlot: readonly [string, string],
): boolean =>
  [REGISTRATION_API_SLOT, REGISTRATION_REPORT_SLOT, REGISTRATION_SEARCH_SLOT].every((slot) => {
    const source = generatedSlotSource(registration, slot);
    return slot === intendedSlot ? source !== undefined : !slotHasDirectPropertyKey(source, name);
  });

export const hasGeneratedProviderRegistration = (
  registration: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  const slot = generatedSlotSource(
    registration,
    kind === 'report' ? REGISTRATION_REPORT_SLOT : REGISTRATION_SEARCH_SLOT,
  );
  if (slot === undefined) {
    return false;
  }
  const intendedSlot = kind === 'report' ? REGISTRATION_REPORT_SLOT : REGISTRATION_SEARCH_SLOT;
  if (!registrationIdentityIsExclusiveToSlot(registration, name, intendedSlot)) {
    return false;
  }
  const tokens = tokenizeGovernedClient(slot);
  const clientSuffix = kind === 'report' ? 'report-client' : 'search-client';
  const registrationTail = [
    [SyntaxKind.ColonToken],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.EqualsGreaterThanToken],
    [SyntaxKind.ImportKeyword],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.StringLiteral, `./src/api/${name}-${clientSuffix}.ts`],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.CommaToken],
  ] satisfies readonly ExpectedToken[];
  return (
    directPropertyKeyOccurrences(slot, name) === 1 &&
    [SyntaxKind.StringLiteral, SyntaxKind.Identifier].some((keyKind) => {
      const key: ExpectedToken = [keyKind, name];
      return findSequenceAtBraceDepth(tokens, [key, ...registrationTail], 0, tokens.length, 0) !== undefined;
    })
  );
};

const hasProviderShellEntrypoint = (
  tokens: readonly GovernedClientToken[],
  contribution: readonly [number, number],
  identity: Readonly<Record<string, string>>,
): boolean => {
  const range = nestedObjectRange(tokens, ...contribution, 'entrypoint');
  return (
    range !== undefined &&
    directObjectHasNoSpread(tokens, ...range) &&
    objectHasExactStrings(tokens, ...range, identity)
  );
};

const slotOmitsIdentity = (source: string | undefined, identity: readonly ExpectedToken[]): boolean =>
  source === undefined || sequenceOccurrencesAtBraceDepth(tokenizeGovernedClient(source), identity, 1) === 0;

const hasOwnedProviderDescriptor = (
  tokens: readonly GovernedClientToken[],
  identity: readonly ExpectedToken[],
  moduleId: string,
): boolean =>
  sequenceOccurrencesAtBraceDepth(tokens, identity, 1) === 1 &&
  hasRelatedSequenceInObject(tokens, identity, [
    [SyntaxKind.Identifier, 'owningModuleId'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.StringLiteral, moduleId],
  ]);

const hasOwnedProviderShellContribution = (
  shellTokens: readonly GovernedClientToken[],
  shellIdentity: readonly ExpectedToken[],
  shellContribution: readonly [number, number] | undefined,
  shellContributionKey: string,
  moduleId: string,
  kind: 'report' | 'search',
  descriptorKey: string,
): boolean =>
  sequenceOccurrencesAtBraceDepth(shellTokens, shellIdentity, 1) === 1 &&
  shellContribution !== undefined &&
  hasProviderShellEntrypoint(shellTokens, shellContribution, {
    access: 'read',
    entrypointKey: shellContributionKey,
    moduleKey: moduleId,
    role: kind,
    scope: 'tenant',
  }) &&
  hasRelatedSequenceInObject(shellTokens, shellIdentity, [
    [SyntaxKind.Identifier, kind === 'report' ? 'reportKey' : 'searchKey'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.StringLiteral, descriptorKey],
  ]);

export const hasGeneratedProviderManifest = (
  manifest: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  const [descriptorMarkers, shellMarkers, otherDescriptorMarkers, otherShellMarkers] =
    kind === 'report'
      ? [MANIFEST_REPORT_SLOT, MANIFEST_SHELL_REPORT_SLOT, MANIFEST_SEARCH_SLOT, MANIFEST_SHELL_SEARCH_SLOT]
      : [MANIFEST_SEARCH_SLOT, MANIFEST_SHELL_SEARCH_SLOT, MANIFEST_REPORT_SLOT, MANIFEST_SHELL_REPORT_SLOT];
  const descriptorSlot = generatedSlotSource(manifest, descriptorMarkers);
  const shellSlot = generatedSlotSource(manifest, shellMarkers);
  if (descriptorSlot === undefined || shellSlot === undefined) {
    return false;
  }
  const descriptorTokens = tokenizeGovernedClient(descriptorSlot);
  const shellTokens = tokenizeGovernedClient(shellSlot);
  const descriptorKey = `${moduleId}.${name}`;
  const shellContributionKey = `${moduleId}.${kind}.${name}`;
  const descriptorIdentity = [
    [SyntaxKind.Identifier, 'key'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.StringLiteral, descriptorKey],
  ] satisfies readonly ExpectedToken[];
  const shellIdentity = [
    [SyntaxKind.Identifier, 'contributionKey'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.StringLiteral, shellContributionKey],
  ] satisfies readonly ExpectedToken[];
  const otherDescriptorSlot = generatedSlotSource(manifest, otherDescriptorMarkers);
  const otherShellSlot = generatedSlotSource(manifest, otherShellMarkers);
  const shellIdentityIndex = findSequenceAtBraceDepth(shellTokens, shellIdentity, 0, shellTokens.length, 1);
  const shellContribution =
    shellIdentityIndex === undefined ? undefined : enclosingBraceRange(shellTokens, shellIdentityIndex);
  return (
    hasOwnedProviderDescriptor(descriptorTokens, descriptorIdentity, moduleId) &&
    hasOwnedProviderShellContribution(
      shellTokens,
      shellIdentity,
      shellContribution,
      shellContributionKey,
      moduleId,
      kind,
      descriptorKey,
    ) &&
    slotOmitsIdentity(otherDescriptorSlot, descriptorIdentity) &&
    slotOmitsIdentity(otherShellSlot, shellIdentity)
  );
};

export interface GeneratedProviderIdentity {
  readonly kind: 'report' | 'search';
  readonly name: string;
}

const slotProviderNames = (
  source: string | undefined,
  moduleId: string,
  kind: GeneratedProviderIdentity['kind'],
  identityProperty: 'contributionKey' | 'key',
  depth: number,
): readonly string[] => {
  if (source === undefined || moduleId.length === 0) {
    return [];
  }
  const prefix = identityProperty === 'contributionKey' ? `${moduleId}.${kind}.` : `${moduleId}.`;
  const tokens = tokenizeGovernedClient(source);
  const names: string[] = [];
  let braceDepth = 0;
  for (let index = 0; index < tokens.length - 2; index += 1) {
    if (
      braceDepth === depth &&
      matchesSequence(tokens, index, [
        [SyntaxKind.Identifier, identityProperty],
        [SyntaxKind.ColonToken],
        [SyntaxKind.StringLiteral],
      ])
    ) {
      const value = tokenValue(tokens, index + 2) ?? '';
      const name = value.startsWith(prefix) ? value.slice(prefix.length) : '';
      if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) {
        names.push(name);
      }
    }
    braceDepth += tokenBraceDelta(tokenKind(tokens, index));
  }
  return names;
};

const registrationProviderNames = (source: string | undefined): readonly string[] =>
  (directSlotPropertyNames(source) ?? []).filter((name) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name));

const providerIdentitySlotIsExact = (
  source: string | undefined,
  names: readonly string[],
  identityProperty: 'contributionKey' | 'key',
  depth: number,
): boolean =>
  source !== undefined &&
  sequenceOccurrencesAtBraceDepth(
    tokenizeGovernedClient(source),
    [[SyntaxKind.Identifier, identityProperty], [SyntaxKind.ColonToken], [SyntaxKind.StringLiteral]],
    depth,
  ) === names.length;

const sameUniqueNames = (...collections: readonly (readonly string[])[]): boolean => {
  const [first, ...remaining] = collections;
  if (first === undefined || new Set(first).size !== first.length) {
    return false;
  }
  const expected = new Set(first);
  return remaining.every(
    (names) =>
      names.length === expected.size &&
      new Set(names).size === names.length &&
      names.every((name) => expected.has(name)),
  );
};

export const hasExactGeneratedProviderIdentityTopology = (
  manifest: string,
  registration: string,
  moduleId: string,
): boolean => {
  const slotsPresent =
    [MANIFEST_REPORT_SLOT, MANIFEST_SEARCH_SLOT, MANIFEST_SHELL_REPORT_SLOT, MANIFEST_SHELL_SEARCH_SLOT].some(
      (slot) => generatedSlotSource(manifest, slot) !== undefined,
    ) ||
    [REGISTRATION_REPORT_SLOT, REGISTRATION_SEARCH_SLOT].some(
      (slot) => generatedSlotSource(registration, slot) !== undefined,
    );
  if (!slotsPresent) {
    return true;
  }
  return (['report', 'search'] as const).every((kind) => {
    const descriptorSlot = generatedSlotSource(
      manifest,
      kind === 'report' ? MANIFEST_REPORT_SLOT : MANIFEST_SEARCH_SLOT,
    );
    const shellSlot = generatedSlotSource(
      manifest,
      kind === 'report' ? MANIFEST_SHELL_REPORT_SLOT : MANIFEST_SHELL_SEARCH_SLOT,
    );
    const registrationSlot = generatedSlotSource(
      registration,
      kind === 'report' ? REGISTRATION_REPORT_SLOT : REGISTRATION_SEARCH_SLOT,
    );
    const descriptorNames = slotProviderNames(descriptorSlot, moduleId, kind, 'key', 1);
    const shellNames = slotProviderNames(shellSlot, moduleId, kind, 'contributionKey', 1);
    const directRegistrationNames = directSlotPropertyNames(registrationSlot);
    const registrationNames = registrationProviderNames(registrationSlot);
    return (
      directRegistrationNames !== undefined &&
      directRegistrationNames.length === registrationNames.length &&
      providerIdentitySlotIsExact(descriptorSlot, descriptorNames, 'key', 1) &&
      providerIdentitySlotIsExact(shellSlot, shellNames, 'contributionKey', 1) &&
      sameUniqueNames(descriptorNames, shellNames, registrationNames)
    );
  });
};

export const generatedProviderIdentities = (
  manifest: string,
  registration: string,
  moduleId: string,
): readonly GeneratedProviderIdentity[] => {
  const identities = new Map<string, GeneratedProviderIdentity>();
  for (const kind of ['report', 'search'] as const) {
    const descriptorSlot = generatedSlotSource(
      manifest,
      kind === 'report' ? MANIFEST_REPORT_SLOT : MANIFEST_SEARCH_SLOT,
    );
    const shellSlot = generatedSlotSource(
      manifest,
      kind === 'report' ? MANIFEST_SHELL_REPORT_SLOT : MANIFEST_SHELL_SEARCH_SLOT,
    );
    const registrationSlot = generatedSlotSource(
      registration,
      kind === 'report' ? REGISTRATION_REPORT_SLOT : REGISTRATION_SEARCH_SLOT,
    );
    const names = [
      ...slotProviderNames(descriptorSlot, moduleId, kind, 'key', 1),
      ...slotProviderNames(shellSlot, moduleId, kind, 'contributionKey', 1),
      ...registrationProviderNames(registrationSlot),
    ];
    for (const name of names) {
      identities.set(`${kind}:${name}`, { kind, name });
    }
  }
  return [...identities.values()];
};

const hasExactGeneratedGatewayFactory = (
  tokens: readonly GovernedClientToken[],
  start: number,
  end: number,
): boolean => {
  const expected = [
    [SyntaxKind.ExportKeyword],
    [SyntaxKind.ConstKeyword],
    [SyntaxKind.Identifier, 'makeOperationGateway'],
    [SyntaxKind.EqualsToken],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'acquire'],
    [SyntaxKind.ColonToken],
    [SyntaxKind.Identifier, 'OperationGatewayIssuer'],
    [SyntaxKind.EqualsToken],
    [SyntaxKind.Identifier, 'issueGatewayContext'],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.EqualsGreaterThanToken],
    [SyntaxKind.Identifier, 'makeSharedOperationGateway'],
    [SyntaxKind.OpenParenToken],
    [SyntaxKind.Identifier, 'ACTION_GATEWAY_AUDIENCE'],
    [SyntaxKind.CommaToken],
    [SyntaxKind.Identifier, 'acquire'],
    [SyntaxKind.CloseParenToken],
    [SyntaxKind.SemicolonToken],
  ] satisfies readonly ExpectedToken[];
  return start + expected.length === end + 1 && matchesSequence(tokens, start, expected);
};

const hasGatewayBindingMutation = (tokens: readonly GovernedClientToken[]): boolean => {
  const protectedBindings = new Set(['makeOperationGateway', 'operationGateway']);
  for (let index = 0; index < tokens.length; index += 1) {
    const binding = tokens[index];
    if (binding?.kind !== SyntaxKind.Identifier || !protectedBindings.has(binding.value)) {
      continue;
    }
    if (
      (tokenKind(tokens, index + 1) === SyntaxKind.EqualsToken &&
        tokenKind(tokens, index - 1) !== SyntaxKind.ConstKeyword) ||
      ['assign', 'defineProperties', 'defineProperty'].some((operation) =>
        matchesSequence(tokens, index - 4, [
          [SyntaxKind.Identifier, 'Object'],
          [SyntaxKind.DotToken],
          [SyntaxKind.Identifier, operation],
          [SyntaxKind.OpenParenToken],
          [SyntaxKind.Identifier, binding.value],
        ]),
      ) ||
      matchesSequence(tokens, index - 4, [
        [SyntaxKind.Identifier, 'Reflect'],
        [SyntaxKind.DotToken],
        [SyntaxKind.Identifier, 'set'],
        [SyntaxKind.OpenParenToken],
        [SyntaxKind.Identifier, binding.value],
      ]) ||
      (tokenKind(tokens, index + 1) === SyntaxKind.DotToken &&
        findSequence(
          tokens,
          [[SyntaxKind.EqualsToken]],
          index + 2,
          findStatementSemicolon(tokens, index) ?? tokens.length,
        ) !== undefined)
    ) {
      return true;
    }
  }
  return false;
};

export const hasGeneratedOperationGatewayContract = (source: string, deploymentAppId: string): boolean => {
  const header = `// @generated by OntOS Codesmith MicroVertical Action Boundary v1\n// @ontos-action-boundary-owner ${deploymentAppId}\n`;
  if (!source.replaceAll('\r\n', '\n').startsWith(header)) {
    return false;
  }
  const tokens = tokenizeGovernedClient(source);
  const audience = findTopLevelSequence(
    tokens,
    [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, 'ACTION_GATEWAY_AUDIENCE'],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.StringLiteral, deploymentAppId],
      [SyntaxKind.AsKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.SemicolonToken],
    ],
    0,
    tokens.length,
  );
  const factory = findTopLevelSequence(
    tokens,
    [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, 'makeOperationGateway'],
      [SyntaxKind.EqualsToken],
    ],
    0,
    tokens.length,
  );
  const factoryEnd = factory === undefined ? undefined : findStatementSemicolon(tokens, factory);
  const invokesFreshIssuer =
    factory !== undefined &&
    factoryEnd !== undefined &&
    hasExactGeneratedGatewayFactory(tokens, factory, factoryEnd) &&
    ['issueGatewayContext', 'makeSharedOperationGateway'].every((name) =>
      hasExclusiveNamedImportFrom(source, name, '@app/shared-contracts'),
    ) &&
    findSequence(
      tokens,
      [
        [SyntaxKind.Identifier, 'makeOperationGateway'],
        [SyntaxKind.AsKeyword],
        [SyntaxKind.Identifier, 'makeSharedOperationGateway'],
      ],
      0,
      tokens.length,
    ) !== undefined;
  return (
    audience !== undefined &&
    invokesFreshIssuer &&
    !hasGatewayBindingMutation(tokens) &&
    hasTopLevelSequence(tokens, [
      [SyntaxKind.ExportKeyword],
      [SyntaxKind.ConstKeyword],
      [SyntaxKind.Identifier, 'operationGateway'],
      [SyntaxKind.EqualsToken],
      [SyntaxKind.Identifier, 'makeOperationGateway'],
      [SyntaxKind.OpenParenToken],
      [SyntaxKind.CloseParenToken],
      [SyntaxKind.SemicolonToken],
    ])
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Demo-only exception 4 (owner-declared Shell Search presentation). The product owner keeps Search presentation owner-declared in each owner's runtime declaration; main's provider proofs read only inline manifest literals. This is the trunk's native provider-manifest and provider-read proof, renamed so main's own proofs stay unchanged.
// ---------------------------------------------------------------------------------------------------------------
/** The virtual filename for parsing an owner manifest; one label keeps every manifest parse the same identity. */
const PROVIDER_MANIFEST_FILE = 'provider-manifest.ts';

const scanGovernedClient = (source: string): readonly GovernedClientToken[] => {
  const scanner = createScanner(true, LanguageVariant.Standard, source);
  const tokens: GovernedClientToken[] = [];
  const templateExpressionBraceDepths: number[] = [];
  let scannedKind = scanner.scan();
  while (scannedKind !== SyntaxKind.EndOfFile) {
    let kind: SyntaxKind = scannedKind;
    if (
      kind === SyntaxKind.SlashToken &&
      (tokens.length === 0 || REGULAR_EXPRESSION_PRECEDERS.has(tokens.at(-1)?.kind ?? SyntaxKind.Unknown))
    ) {
      kind = scanner.reScanSlashToken();
    }
    kind = scanTemplateDelimiter(scanner, kind, templateExpressionBraceDepths);
    tokens.push(Object.freeze({ kind, value: scanner.getTokenValue() }));
    scannedKind = scanner.scan();
  }
  return Object.freeze(tokens);
};

// Tokens are a pure, frozen function of the source, and boundary proofs tokenize the
// same owner sources many times per run. Keep the most recently used results, bounded
// so a process that validates many disposable trees does not retain all of them.
const scannedGovernedClients = new Map<string, readonly GovernedClientToken[]>();

const MAX_SCANNED_GOVERNED_CLIENTS = 256;

export const tokenizeGovernedClientOwnerDeclared = (source: string): readonly GovernedClientToken[] => {
  const cached = scannedGovernedClients.get(source);
  if (cached !== undefined) {
    scannedGovernedClients.delete(source);
    scannedGovernedClients.set(source, cached);
    return cached;
  }
  const tokens = scanGovernedClient(source);
  if (scannedGovernedClients.size >= MAX_SCANNED_GOVERNED_CLIENTS) {
    const [oldest] = scannedGovernedClients.keys();
    if (oldest !== undefined) {
      scannedGovernedClients.delete(oldest);
    }
  }
  scannedGovernedClients.set(source, tokens);
  return tokens;
};

const nativeProviderProperty = (
  object: ObjectExpression,
  key: string,
  allowOwnerSpread = false,
): Expression | undefined => {
  if (
    object.properties.some((property) =>
      property.type === 'SpreadElement'
        ? !allowOwnerSpread
        : property.computed || property.method || property.kind !== 'init',
    )
  ) {
    return undefined;
  }
  const properties = object.properties.filter(
    (property) =>
      property.type === 'Property' &&
      ((property.key.type === 'Identifier' && property.key.name === key) ||
        (property.key.type === 'Literal' && property.key.value === key)),
  );
  const [property] = properties;
  return properties.length === 1 && property?.type === 'Property' ? property.value : undefined;
};

/** A module-scope value declaration that would shadow an imported Core binding at its top-level call sites. */
const moduleScopeShadowsBinding = (program: Program, name: string): boolean =>
  program.body.some((statement) => {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'VariableDeclaration') {
      return declaration.declarations.some((binding) => binding.id.type === 'Identifier' && binding.id.name === name);
    }
    if (
      declaration?.type === 'FunctionDeclaration' ||
      declaration?.type === 'ClassDeclaration' ||
      declaration?.type === 'TSEnumDeclaration'
    ) {
      return declaration.id?.name === name;
    }
    return false;
  });

const hasDirectCoreReadImportOwnerDeclared = (program: Program, name: string): boolean => {
  const imports = program.body.flatMap((statement) =>
    statement.type === 'ImportDeclaration'
      ? statement.specifiers.flatMap((entry) => (entry.local.name === name ? [{ entry, statement }] : []))
      : [],
  );
  const [binding] = imports;
  return (
    imports.length === 1 &&
    binding?.statement.importKind !== 'type' &&
    binding?.statement.source.value === '@app/core-runtime' &&
    binding.entry.type === 'ImportSpecifier' &&
    binding.entry.importKind !== 'type' &&
    binding.entry.imported.type === 'Identifier' &&
    binding.entry.imported.name === name &&
    !moduleScopeShadowsBinding(program, name)
  );
};

interface NativeProviderBindings {
  readonly program: Program;
  readonly runtimeModule?: { readonly localName: string; readonly moduleId: string };
}

const isNativeProviderMember = (expression: Expression, object: string, property: string): boolean =>
  expression.type === 'MemberExpression' &&
  !expression.computed &&
  expression.object.type === 'Identifier' &&
  expression.object.name === object &&
  expression.property.type === 'Identifier' &&
  expression.property.name === property;

const nativeProviderValue = (expression: Expression | null | undefined): Expression | undefined => {
  if (expression === undefined || expression === null) {
    return undefined;
  }
  if (
    expression.type === 'TSAsExpression' ||
    expression.type === 'TSSatisfiesExpression' ||
    expression.type === 'ParenthesizedExpression' ||
    expression.type === 'TSNonNullExpression' ||
    expression.type === 'TSTypeAssertion'
  ) {
    return nativeProviderValue(expression.expression);
  }
  return expression;
};

const nativeProviderInitializerIsStringLiteral = (initializer: Expression | null | undefined): boolean => {
  const expression = nativeProviderValue(initializer);
  return expression?.type === 'Literal' && Predicate.isString(expression.value);
};

const nativeProviderAliasInitializer = (program: Program, name: string): Expression | null | undefined => {
  const binding = directReadBinding(program, name);
  if (binding === undefined) {
    return undefined;
  }
  const permitted: Span[] = [binding.id];
  // A string constant cannot be mutated through a container, so listing it as an array element (for example
  // `requiresModules: [moduleKey]`) is a plain read. Object aliases such as shared authorization objects stay
  // confined to property and operand reads, because an array element could carry them to a mutating site.
  const immutablePrimitive = nativeProviderInitializerIsStringLiteral(binding.expression);
  new Visitor({
    ArrayExpression: (expression) => {
      if (!immutablePrimitive) {
        return;
      }
      for (const element of expression.elements) {
        if (element?.type === 'Identifier' && element.name === name) {
          permitted.push(element);
        }
      }
    },
    BinaryExpression: (expression) => {
      for (const operand of [expression.left, expression.right]) {
        if (operand.type === 'Identifier' && operand.name === name) {
          permitted.push(operand);
        }
      }
    },
    MemberExpression: (expression) => {
      if (!expression.computed && expression.property.type === 'Identifier' && expression.property.name === name) {
        permitted.push(expression.property);
      }
    },
    Property: (property) => {
      if (!property.computed && !property.method && property.kind === 'init') {
        if (property.key.type === 'Identifier' && property.key.name === name) {
          permitted.push(property.key);
        }
        if (property.value.type === 'Identifier' && property.value.name === name) {
          permitted.push(property.value);
        }
      }
    },
    TemplateLiteral: (template) => {
      for (const expression of template.expressions) {
        if (expression.type === 'Identifier' && expression.name === name) {
          permitted.push(expression);
        }
      }
    },
  }).visit(program);
  return hasOnlyConnectedReadReferences(program, name, permitted) ? binding.expression : undefined;
};

/** Resolve immutable identity values without evaluating owner code. */
const nativeProviderInitializerString = (
  initializer: Expression | null | undefined,
  bindings: NativeProviderBindings | undefined,
): string | undefined => {
  const expression = nativeProviderValue(initializer);
  if (expression?.type === 'Literal' && Predicate.isString(expression.value)) {
    return expression.value;
  }
  const runtime = bindings?.runtimeModule;
  return runtime !== undefined &&
    expression?.type === 'MemberExpression' &&
    !expression.computed &&
    expression.property.type === 'Identifier' &&
    expression.property.name === 'id' &&
    isNativeProviderMember(expression.object, runtime.localName, 'module')
    ? runtime.moduleId
    : undefined;
};

const nativeProviderString = (
  expression: Expression | undefined,
  bindings?: NativeProviderBindings,
): string | undefined => {
  if (expression?.type === 'Literal' && Predicate.isString(expression.value)) {
    return expression.value;
  }
  if (expression?.type !== 'Identifier' || bindings === undefined) {
    return undefined;
  }
  return nativeProviderInitializerString(nativeProviderAliasInitializer(bindings.program, expression.name), bindings);
};

/**
 * The same immutable-alias proof at the token level: a property value is either the exact string literal or a
 * single immutable alias bound to that literal. Anything else (a computed expression, a second binding) proves
 * nothing, so a generated identity can never be forged by text that merely resembles a constant.
 */
const nativeProviderTokenString = (
  tokens: readonly GovernedClientToken[],
  start: number | undefined,
  bindings: NativeProviderBindings | undefined,
): string | undefined => {
  if (start === undefined) {
    return undefined;
  }
  if (hasExactObjectPropertyValue(tokens, start, [[SyntaxKind.StringLiteral]])) {
    return tokenValue(tokens, start);
  }
  const alias = tokenValue(tokens, start);
  if (
    bindings === undefined ||
    alias === undefined ||
    tokenKind(tokens, start) !== SyntaxKind.Identifier ||
    !hasExactObjectPropertyValue(tokens, start, [[SyntaxKind.Identifier, alias]])
  ) {
    return undefined;
  }
  return nativeProviderInitializerString(nativeProviderAliasInitializer(bindings.program, alias), bindings);
};

const nativeProviderObjectHasStrings = (
  object: ObjectExpression,
  bindings: NativeProviderBindings | undefined,
  expected: Readonly<Record<string, string>>,
): boolean =>
  Object.entries(expected).every(
    ([property, value]) => nativeProviderString(nativeProviderProperty(object, property), bindings) === value,
  );

const hasGeneratedReadContractOwnerDeclared = (
  source: string,
  moduleId: string,
  name: string,
  role: 'report' | 'search',
  authorization?: GeneratedReadAuthorization,
): boolean => {
  const readName = `${toCamelCase(name)}Read`;
  const connected = generatedModuleApiEntrypointReference(source, readName);
  if (connected === undefined) {
    return false;
  }
  const parsed = parseSync('provider-read.ts', source, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  const readCall = directReadBinding(parsed.program, readName)?.expression;
  const read = readCall?.type === 'CallExpression' ? readCall.arguments[0] : undefined;
  if (read?.type !== 'ObjectExpression') {
    return false;
  }
  const reference = nativeProviderProperty(read, 'entrypoint');
  const entrypointCall =
    reference?.type === 'Identifier' ? directReadBinding(parsed.program, reference.name)?.expression : reference;
  const entrypoint = entrypointCall?.type === 'CallExpression' ? entrypointCall.arguments[0] : undefined;
  if (entrypoint?.type !== 'ObjectExpression') {
    return false;
  }
  const tokens = tokenizeGovernedClientOwnerDeclared(source);
  const entrypointTokens = tokenizeGovernedClientOwnerDeclared(source.slice(entrypoint.start, entrypoint.end));
  const bindings = { program: parsed.program };
  return (
    topLevelCallObject(tokens, readName, 'defineRead') !== undefined &&
    matchesGeneratedReadAuthorization(
      readGeneratedReadAuthorization(entrypointTokens, 0, entrypointTokens.length - 1),
      authorization,
    ) &&
    nativeProviderObjectHasStrings(entrypoint, bindings, {
      access: 'read',
      entrypointKey: `${moduleId}.${role}.${name}`,
      moduleKey: moduleId,
      role,
    }) &&
    nativeProviderObjectHasStrings(read, bindings, {
      owningModuleKey: moduleId,
      readKey: `${moduleId}.${role}.${name}`,
      schemaVersion: '1',
    })
  );
};

export const hasGeneratedProviderReadContractOwnerDeclared = (
  source: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
  authorization?: GeneratedReadAuthorization,
): boolean =>
  hasGeneratedReadContractOwnerDeclared(source, moduleId, name, kind, authorization) &&
  (() => {
    const tokens = tokenizeGovernedClientOwnerDeclared(source);
    const read = topLevelCallObject(tokens, `${toCamelCase(name)}Read`, 'defineRead');
    return (
      read !== undefined &&
      objectHasExactString(tokens, read[0], read[1], 'accessKind', kind) &&
      directObjectPropertyOccurrences(tokens, read[0], read[1], 'legalEntityScope') === 1
    );
  })();

/** `property: value` at `index`, where the value is the exact literal or one immutable alias proven to it. */
const identityPropertyMatches = (
  tokens: readonly GovernedClientToken[],
  index: number,
  property: string,
  value: string,
  bindings: NativeProviderBindings | undefined,
): boolean =>
  isNamedObjectProperty(tokens, index, property) && nativeProviderTokenString(tokens, index + 2, bindings) === value;

const identityPropertyOccurrencesAtBraceDepth = (
  tokens: readonly GovernedClientToken[],
  property: string,
  value: string,
  expectedDepth: number,
  bindings: NativeProviderBindings | undefined,
): number => {
  let count = 0;
  let braceDepth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    if (braceDepth === expectedDepth && identityPropertyMatches(tokens, index, property, value, bindings)) {
      count += 1;
    }
    braceDepth += tokenBraceDelta(tokenKind(tokens, index));
  }
  return count;
};

const findIdentityPropertyAtBraceDepth = (
  tokens: readonly GovernedClientToken[],
  property: string,
  value: string,
  start: number,
  end: number,
  expectedDepth: number,
  bindings: NativeProviderBindings | undefined,
): number | undefined => {
  let braceDepth = 0;
  for (let index = start; index < end; index += 1) {
    if (braceDepth === expectedDepth && identityPropertyMatches(tokens, index, property, value, bindings)) {
      return index;
    }
    braceDepth += tokenBraceDelta(tokenKind(tokens, index));
  }
  return undefined;
};

const hasRelatedIdentityInObject = (
  tokens: readonly GovernedClientToken[],
  anchor: readonly [property: string, value: string],
  related: readonly [property: string, value: string],
  bindings: NativeProviderBindings | undefined,
): boolean => {
  const anchorIndex = findIdentityPropertyAtBraceDepth(tokens, anchor[0], anchor[1], 0, tokens.length, 1, bindings);
  const range = anchorIndex === undefined ? undefined : enclosingBraceRange(tokens, anchorIndex);
  return (
    range !== undefined &&
    findIdentityPropertyAtBraceDepth(tokens, related[0], related[1], range[0], range[1], 1, bindings) !== undefined
  );
};

const nativeProviderSlotObject = (
  slot: string,
  identityProperty: string,
  identity: string,
  bindings?: NativeProviderBindings,
): ObjectExpression | undefined => {
  const parsed = parseSync('provider-slot.ts', `const entries = [${slot}];`, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  const entries = directReadBinding(parsed.program, 'entries')?.expression;
  if (parsed.errors.length > 0 || entries?.type !== 'ArrayExpression') {
    return undefined;
  }
  const objects = entries.elements.flatMap((entry) => {
    const object = entry?.type === 'CallExpression' && entry.arguments.length === 1 ? entry.arguments[0] : entry;
    return object?.type === 'ObjectExpression' &&
      nativeProviderString(nativeProviderProperty(object, identityProperty), bindings) === identity
      ? [object]
      : [];
  });
  return objects.length === 1 ? objects[0] : undefined;
};

export interface GeneratedProviderManifestSources {
  readonly manifestSource: string;
  readonly runtimeDeclarationSource: string;
}

const nativeProviderManifestRoot = (program: Program): ObjectExpression | undefined => {
  if (!hasDirectCoreReadImportOwnerDeclared(program, 'defineOntosModuleManifest')) {
    return undefined;
  }
  const roots = program.body.flatMap((statement) => {
    if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') {
      return [];
    }
    return statement.declaration.kind === 'const'
      ? statement.declaration.declarations.flatMap(({ init }) =>
          init?.type === 'CallExpression' &&
          init.callee.type === 'Identifier' &&
          init.callee.name === 'defineOntosModuleManifest' &&
          init.arguments.length === 1 &&
          init.arguments[0]?.type === 'ObjectExpression'
            ? [init.arguments[0]]
            : [],
        )
      : [];
  });
  return roots.length === 1 ? roots[0] : undefined;
};

const nativeProviderRuntimeImport = (program: Program, localName: string): string | undefined => {
  const imports = program.body.flatMap((statement) =>
    statement.type === 'ImportDeclaration' &&
    statement.importKind !== 'type' &&
    statement.source.value === './vertical.runtime-declaration.ts'
      ? statement.specifiers.flatMap((specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.local.name === localName &&
          specifier.imported.type === 'Identifier'
            ? [specifier.imported.name]
            : [],
        )
      : [],
  );
  return imports.length === 1 ? imports[0] : undefined;
};

interface NativeProviderManifestObjects {
  readonly localName: string;
  readonly runtime: ObjectExpression;
  readonly surface: ObjectExpression;
}

const nativeProviderManifestObjects = (
  manifest: Program,
  declaration: Program,
): NativeProviderManifestObjects | undefined => {
  const root = nativeProviderManifestRoot(manifest);
  const spreads = root?.properties.filter((property) => property.type === 'SpreadElement');
  const spread = spreads?.length === 1 ? spreads[0] : undefined;
  if (root === undefined || spread?.type !== 'SpreadElement' || spread.argument.type !== 'Identifier') {
    return undefined;
  }
  const localName = spread.argument.name;
  const imported = nativeProviderRuntimeImport(manifest, localName);
  const runtime = imported === undefined ? undefined : directReadBinding(declaration, imported)?.expression;
  const surface = nativeProviderProperty(root, 'publicSurface', true);
  return runtime?.type === 'ObjectExpression' && surface?.type === 'ObjectExpression'
    ? { localName, runtime, surface }
    : undefined;
};

interface NativeProviderManifestBindings {
  readonly descriptor: NativeProviderBindings;
  readonly shell: NativeProviderBindings;
}

/** Bind projected slots back to the actual same-owner module objects before following their aliases. */
const nativeProviderManifestBindings = (
  projected: string,
  sources: GeneratedProviderManifestSources,
  moduleId: string,
  descriptorMarkers: readonly (readonly [string, string])[],
  shellMarkers: readonly (readonly [string, string])[],
): NativeProviderManifestBindings | undefined => {
  const manifest = parseSync(PROVIDER_MANIFEST_FILE, sources.manifestSource, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  const declaration = parseSync('provider-runtime.ts', sources.runtimeDeclarationSource, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  if (manifest.errors.length > 0 || declaration.errors.length > 0) {
    return undefined;
  }
  const objects = nativeProviderManifestObjects(manifest.program, declaration.program);
  if (objects === undefined) {
    return undefined;
  }
  const { localName, runtime, surface } = objects;
  const runtimeModule = nativeProviderProperty(runtime, 'module');
  const runtimeSurface = nativeProviderProperty(runtime, 'publicSurface');
  const shell =
    runtimeSurface?.type === 'ObjectExpression'
      ? nativeProviderProperty(runtimeSurface, 'shellContributions')
      : undefined;
  const surfaceSpreads = surface.properties.filter((property) => property.type === 'SpreadElement');
  const surfaceSpread = surfaceSpreads.length === 1 ? surfaceSpreads[0] : undefined;
  const shellBindings = { program: declaration.program };
  if (
    runtimeModule?.type !== 'ObjectExpression' ||
    shell?.type !== 'ObjectExpression' ||
    nativeProviderString(nativeProviderProperty(runtimeModule, 'id'), shellBindings) !== moduleId ||
    surfaceSpread?.type !== 'SpreadElement' ||
    !isNativeProviderMember(surfaceSpread.argument, localName, 'publicSurface') ||
    descriptorMarkers.some(
      (markers) =>
        generatedSlotSource(sources.manifestSource.slice(surface.start, surface.end), markers) !==
        generatedSlotSource(projected, markers),
    ) ||
    shellMarkers.some(
      (markers) =>
        generatedSlotSource(sources.runtimeDeclarationSource.slice(shell.start, shell.end), markers) !==
        generatedSlotSource(projected, markers),
    )
  ) {
    return undefined;
  }
  return {
    descriptor: { program: manifest.program, runtimeModule: { localName, moduleId } },
    shell: shellBindings,
  };
};

const hasProviderShellEntrypointOwnerDeclared = (
  contribution: ObjectExpression | undefined,
  bindings: NativeProviderBindings | undefined,
  identity: Readonly<Record<string, string>>,
): boolean => {
  const entrypoint = contribution === undefined ? undefined : nativeProviderProperty(contribution, 'entrypoint');
  return entrypoint?.type === 'ObjectExpression' && nativeProviderObjectHasStrings(entrypoint, bindings, identity);
};

const slotOmitsIdentityOwnerDeclared = (
  source: string | undefined,
  property: string,
  value: string,
  bindings: NativeProviderBindings | undefined,
): boolean =>
  source === undefined ||
  identityPropertyOccurrencesAtBraceDepth(tokenizeGovernedClientOwnerDeclared(source), property, value, 1, bindings) ===
    0;

const hasOwnedProviderDescriptorOwnerDeclared = (
  tokens: readonly GovernedClientToken[],
  descriptorKey: string,
  descriptor: ObjectExpression | undefined,
  bindings: NativeProviderBindings | undefined,
  moduleId: string,
): boolean =>
  identityPropertyOccurrencesAtBraceDepth(tokens, 'key', descriptorKey, 1, bindings) === 1 &&
  descriptor !== undefined &&
  nativeProviderObjectHasStrings(descriptor, bindings, { owningModuleId: moduleId });

const hasOwnedProviderShellContributionOwnerDeclared = (
  shellTokens: readonly GovernedClientToken[],
  shellContribution: ObjectExpression | undefined,
  bindings: NativeProviderBindings | undefined,
  shellContributionKey: string,
  moduleId: string,
  kind: 'report' | 'search',
  descriptorKey: string,
): boolean =>
  identityPropertyOccurrencesAtBraceDepth(shellTokens, 'contributionKey', shellContributionKey, 1, bindings) === 1 &&
  shellContribution !== undefined &&
  hasProviderShellEntrypointOwnerDeclared(shellContribution, bindings, {
    access: 'read',
    entrypointKey: shellContributionKey,
    moduleKey: moduleId,
    role: kind,
    scope: 'tenant',
  }) &&
  hasRelatedIdentityInObject(
    shellTokens,
    ['contributionKey', shellContributionKey],
    [kind === 'report' ? 'reportKey' : 'searchKey', descriptorKey],
    bindings,
  );

export const hasGeneratedProviderManifestOwnerDeclared = (
  manifest: string,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
  sources?: GeneratedProviderManifestSources,
): boolean => {
  const [descriptorMarkers, shellMarkers, otherDescriptorMarkers, otherShellMarkers] =
    kind === 'report'
      ? [MANIFEST_REPORT_SLOT, MANIFEST_SHELL_REPORT_SLOT, MANIFEST_SEARCH_SLOT, MANIFEST_SHELL_SEARCH_SLOT]
      : [MANIFEST_SEARCH_SLOT, MANIFEST_SHELL_SEARCH_SLOT, MANIFEST_REPORT_SLOT, MANIFEST_SHELL_REPORT_SLOT];
  const descriptorSlot = generatedSlotSource(manifest, descriptorMarkers);
  const shellSlot = generatedSlotSource(manifest, shellMarkers);
  if (descriptorSlot === undefined || shellSlot === undefined) {
    return false;
  }
  const descriptorTokens = tokenizeGovernedClientOwnerDeclared(descriptorSlot);
  const shellTokens = tokenizeGovernedClientOwnerDeclared(shellSlot);
  const descriptorKey = `${moduleId}.${name}`;
  const shellContributionKey = `${moduleId}.${kind}.${name}`;
  const otherDescriptorSlot = generatedSlotSource(manifest, otherDescriptorMarkers);
  const otherShellSlot = generatedSlotSource(manifest, otherShellMarkers);
  const bindings =
    sources === undefined
      ? undefined
      : nativeProviderManifestBindings(manifest, sources, moduleId, [descriptorMarkers], [shellMarkers]);
  if (sources !== undefined && bindings === undefined) {
    return false;
  }
  const local = parseSync(PROVIDER_MANIFEST_FILE, manifest, { astType: 'ts', lang: 'ts', sourceType: 'module' });
  const localBindings = local.errors.length === 0 ? { program: local.program } : undefined;
  const descriptorBindings = bindings?.descriptor ?? localBindings;
  const shellBindings = bindings?.shell ?? localBindings;
  const descriptor = nativeProviderSlotObject(descriptorSlot, 'key', descriptorKey, descriptorBindings);
  const shellContribution = nativeProviderSlotObject(shellSlot, 'contributionKey', shellContributionKey, shellBindings);
  return (
    hasOwnedProviderDescriptorOwnerDeclared(
      descriptorTokens,
      descriptorKey,
      descriptor,
      descriptorBindings,
      moduleId,
    ) &&
    hasOwnedProviderShellContributionOwnerDeclared(
      shellTokens,
      shellContribution,
      shellBindings,
      shellContributionKey,
      moduleId,
      kind,
      descriptorKey,
    ) &&
    slotOmitsIdentityOwnerDeclared(otherDescriptorSlot, 'key', descriptorKey, descriptorBindings) &&
    slotOmitsIdentityOwnerDeclared(otherShellSlot, 'contributionKey', shellContributionKey, shellBindings)
  );
};

// ---------------------------------------------------------------------------------------------------------------
// Demo-only exception 4 (continued): projection of an owner-declared manifest from its runtime declaration.
// ---------------------------------------------------------------------------------------------------------------
/** The virtual filename for parsing an owner manifest; one label keeps every manifest parse the same identity. */
const PROVIDER_MANIFEST_FILE_OWNER_DECLARED = 'provider-manifest.ts';

/**
 * Project a split owner's provider proof surface from its original owning objects: the manifest root's own
 * `publicSurface` and the imported runtime manifest's `shellContributions`. Displaced or unused marker pairs
 * are never consulted, and the projection is bound back to these same programs before any alias is followed.
 */
export const generatedProviderOwnerProjectionOwnerDeclared = (
  sources: GeneratedProviderManifestSources,
): string | undefined => {
  const manifest = parseSync(PROVIDER_MANIFEST_FILE_OWNER_DECLARED, sources.manifestSource, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  const declaration = parseSync('provider-runtime.ts', sources.runtimeDeclarationSource, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  });
  const objects =
    manifest.errors.length > 0 || declaration.errors.length > 0
      ? undefined
      : nativeProviderManifestObjects(manifest.program, declaration.program);
  const runtimeSurface = objects === undefined ? undefined : nativeProviderProperty(objects.runtime, 'publicSurface');
  const shell =
    runtimeSurface?.type === 'ObjectExpression'
      ? nativeProviderProperty(runtimeSurface, 'shellContributions')
      : undefined;
  return objects === undefined || shell?.type !== 'ObjectExpression'
    ? undefined
    : `${sources.manifestSource.slice(objects.surface.start, objects.surface.end)}\n${sources.runtimeDeclarationSource.slice(shell.start, shell.end)}`;
};

/** Demo-only exception 4: the owner-declared provider proofs over the manifest projected from its runtime declaration. */
export const hasOwnerDeclaredProviderManifest = (
  manifestSource: string,
  runtimeDeclarationSource: string | undefined,
  moduleId: string,
  name: string,
  kind: 'report' | 'search',
): boolean => {
  if (runtimeDeclarationSource === undefined) {
    return false;
  }
  const sources = { manifestSource, runtimeDeclarationSource };
  const projected = generatedProviderOwnerProjectionOwnerDeclared(sources);
  return projected !== undefined && hasGeneratedProviderManifestOwnerDeclared(projected, moduleId, name, kind, sources);
};

export const hasOwnerDeclaredProviderReadContract = hasGeneratedProviderReadContractOwnerDeclared;
