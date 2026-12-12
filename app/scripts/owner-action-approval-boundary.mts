// Demo-only: the owner-action approval publication proof. Main has no agent-proposal approval concept; every demo
// vertical mounts Core's original OwnerActionApprovalApi, its handlers and provider. Main's governed-boundary checker
// (generated-governed-http-boundary.mts) admits that mount only through this proof, and the owner-approval publication
// generator (scaffolding/microvertical-action-boundary/owner-approval-publication.mts) writes and checks it.

import path from 'node:path';
import { SyntaxKind } from 'tsrs/ast';
import {
  DelimiterDepth,
  matchingDelimiter,
  separatedSource,
  topLevelSeparators,
  firstTopLevelSeparator,
} from './boundary-source-structure.mts';
import { hasExactSourceTokens, tokenizeGovernedClient } from './generated-module-api-boundary.mts';
import {
  GOVERNED_HTTP_API_CLOSING_ANNOTATION,
  isCodePosition,
  maskNonCode,
  codePositions,
} from './scaffolding/shared.mts';

const GOVERNED_API_SLOT_END = '// </generated-governed-http-api-additions>';

const GOVERNED_API_SLOT_START = '// <generated-governed-http-api-additions>';

const GOVERNED_HANDLER_IMPORT_SLOT_START = '// <generated-governed-http-handler-imports>';

const GOVERNED_HANDLER_IMPORT_SLOT_END = '// </generated-governed-http-handler-imports>';

const EFFECT_EDGE_MODULE = '@modern-js/bff-effect/effect-edge';

const BFF_ASSEMBLY_MODULE = '@modern-js/bff-effect/assembly';

const EFFECT_CLIENT_MODULE = '@modern-js/bff-effect/effect-client';

const CORE_RUNTIME_MODULE = '@app/core-runtime';

const PG_CLIENT_MODULE = '@effect/sql-pg';

const MANIFEST_API_SLOT_START = '// <generated-module-manifest-apis>';

const MANIFEST_API_SLOT_END = '// </generated-module-manifest-apis>';

const GOVERNED_HANDLER_LAYER_SLOT_START = '// <generated-governed-http-handler-layers>';

const GOVERNED_HANDLER_LAYER_SLOT_END = '// </generated-governed-http-handler-layers>';

const HTTP_API_CONTRACT_MODULE = 'effect/http-api';

const GOVERNED_HTTP_API_IDENTITY_ALIAS = 'governedHttpApiIdentity';

const escapeRegExp = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const matches = (source: string | undefined, expression: RegExp): boolean =>
  source !== undefined && expression.test(source);

const hasExactlyOne = (source: string | undefined, expression: RegExp): boolean =>
  source !== undefined && [...source.matchAll(expression)].length === 1;

const matchingDelimiterEnd = (source: string, start: number, opening: string, closing: string): number | undefined =>
  matchingDelimiter(maskNonCode(source), start, opening, closing);

interface SourceDepthAnalysis {
  readonly code: string;
  readonly codePositions: Map<number, boolean>;
  readonly comments: string;
  readonly prefixDepths: Int32Array;
}

const sourceDepthAnalyses = new Map<string, SourceDepthAnalysis>();

const MAX_SOURCE_DEPTH_ANALYSES = 32;

const sourceDepthAnalysis = (source: string): SourceDepthAnalysis => {
  const cached = sourceDepthAnalyses.get(source);
  if (cached !== undefined) {
    return cached;
  }
  const code = maskNonCode(source);
  const prefixDepths = new Int32Array(code.length + 1);
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const character = code.charAt(index);
    if ('{(['.includes(character)) {
      depth += 1;
    } else if ('})]'.includes(character)) {
      depth -= 1;
    }
    prefixDepths[index + 1] = depth;
  }
  if (sourceDepthAnalyses.size >= MAX_SOURCE_DEPTH_ANALYSES) {
    const oldest = sourceDepthAnalyses.keys().next().value;
    if (oldest !== undefined) {
      sourceDepthAnalyses.delete(oldest);
    }
  }
  const analysis: SourceDepthAnalysis = {
    code,
    codePositions: new Map(),
    comments: maskNonCode(source, true),
    prefixDepths,
  };
  sourceDepthAnalyses.set(source, analysis);
  return analysis;
};

const maskComments = (source: string): string => sourceDepthAnalysis(source).comments;

const callArgument = (source: string | undefined, declaration: RegExp, argumentIndex = 0): string | undefined => {
  if (source === undefined) {
    return undefined;
  }
  const code = maskComments(source);
  const match = declaration.exec(code);
  if (match === null) {
    return undefined;
  }
  const callStart = code.indexOf('(', match.index);
  if (callStart === -1) {
    return undefined;
  }
  const structure = maskNonCode(source);
  const callEnd = matchingDelimiter(structure, callStart, '(', ')');
  if (callEnd === undefined) {
    return undefined;
  }
  return separatedSource(code, topLevelSeparators(structure, ',', callStart + 1, callEnd), callStart + 1, callEnd)[
    argumentIndex
  ];
};

const objectArgument = (source: string | undefined, declaration: RegExp, argumentIndex = 0): string | undefined => {
  const argument = callArgument(source, declaration, argumentIndex);
  if (argument === undefined) {
    return undefined;
  }
  if (!argument.startsWith('{')) {
    return undefined;
  }
  const end = matchingDelimiterEnd(argument, 0, '{', '}');
  return end === argument.length - 1 ? argument : undefined;
};

const topLevelObjectEntries = (source: string): readonly string[] | undefined => {
  if (!source.startsWith('{') || matchingDelimiterEnd(source, 0, '{', '}') !== source.length - 1) {
    return undefined;
  }
  const separators = topLevelSeparators(maskNonCode(source), ',', 1, source.length - 1);
  return separatedSource(source, separators, 1, source.length - 1).filter((entry) => entry !== '');
};

const objectProperty = (source: string, property: string): string | undefined => {
  const entries = topLevelObjectEntries(source);
  const prefix = new RegExp(`^${escapeRegExp(property)}:\\s*`, 'u');
  const candidates = entries?.filter((entry) => prefix.test(entry)) ?? [];
  return candidates.length === 1 ? candidates[0]?.replace(prefix, '').trim() : undefined;
};

const objectPropertyValue = (source: string, property: string): string | undefined => {
  const explicit = objectProperty(source, property);
  if (explicit !== undefined) {
    return explicit;
  }
  const shorthand = topLevelObjectEntries(source)?.filter((entry) => entry === property) ?? [];
  return shorthand.length === 1 ? property : undefined;
};

const isWholeCallExpression = (source: string, declaration: RegExp): boolean => {
  const match = declaration.exec(source);
  if (match?.index === undefined) {
    return false;
  }
  const opening = source.indexOf('(', match.index);
  const closing = matchingDelimiterEnd(source, opening, '(', ')');
  return opening !== -1 && closing === source.length - 1;
};

const wholeCallArguments = (
  source: string,
  declaration: RegExp,
  rejectArgumentHoles = false,
): readonly string[] | undefined => {
  const match = declaration.exec(source);
  if (match?.index === undefined || !isWholeCallExpression(source, declaration)) {
    return undefined;
  }
  const opening = source.indexOf('(', match.index);
  const closing = matchingDelimiterEnd(source, opening, '(', ')');
  if (opening === -1 || closing === undefined) {
    return undefined;
  }
  const argumentsList = separatedSource(
    source,
    topLevelSeparators(maskNonCode(source), ',', opening + 1, closing),
    opening + 1,
    closing,
  );
  const explicitArguments = argumentsList.at(-1) === '' ? argumentsList.slice(0, -1) : argumentsList;
  if (rejectArgumentHoles && explicitArguments.some((argument) => argument === '')) {
    return undefined;
  }
  return argumentsList.filter((argument) => argument !== '');
};

const codeDepthBeforePosition = (source: string, target: number): number =>
  sourceDepthAnalysis(source).prefixDepths[target] ?? 0;

const codeDepthAtPosition = (source: string, target: number): number | undefined => {
  const analysis = sourceDepthAnalysis(source);
  let codePosition = analysis.codePositions.get(target);
  if (codePosition === undefined) {
    codePosition = isCodePosition(source, target);
    analysis.codePositions.set(target, codePosition);
  }
  return codePosition ? codeDepthBeforePosition(source, target) : undefined;
};

const isTopLevelCodePosition = (source: string, target: number): boolean => codeDepthAtPosition(source, target) === 0;

interface SourceRange {
  readonly end: number;
  readonly start: number;
  readonly value: string;
}

const assignedExpressionRange = (source: string, declaration: RegExp): SourceRange | undefined => {
  const code = maskComments(source);
  const structure = sourceDepthAnalysis(source).code;
  const flags = declaration.flags.includes('g') ? declaration.flags : `${declaration.flags}g`;
  const declarations = [...structure.matchAll(new RegExp(declaration.source, flags))].filter(
    (candidate) => candidate.index !== undefined && isTopLevelCodePosition(source, candidate.index),
  );
  if (declarations.length !== 1) {
    return undefined;
  }
  const [match] = declarations;
  if (match?.index === undefined) {
    return undefined;
  }
  const start = match.index + match[0].length;
  const [index] = topLevelSeparators(structure, ';', start);
  if (index === undefined) {
    return undefined;
  }
  const value = code.slice(start, index);
  const valueStart = start + value.length - value.trimStart().length;
  const valueEnd = start + value.trimEnd().length;
  return {
    end: valueEnd,
    start: valueStart,
    value: code.slice(valueStart, valueEnd),
  };
};

const assignedExpression = (source: string, declaration: RegExp): string | undefined =>
  assignedExpressionRange(source, declaration)?.value;

const constInitializerRange = (source: string, name: string): SourceRange | undefined => {
  const structure = maskNonCode(source);
  const declaration = new RegExp(`(?:export\\s+)?const\\s+${escapeRegExp(name)}\\b`, 'gu');
  const declarationMatches = [...structure.matchAll(declaration)].filter(
    (candidate) => candidate.index !== undefined && isTopLevelCodePosition(source, candidate.index),
  );
  const match = declarationMatches.length === 1 ? declarationMatches[0] : undefined;
  if (match?.index === undefined) {
    return undefined;
  }
  const searchStart = match.index + match[0].length;
  const equals = [...structure.slice(searchStart).matchAll(/(?:=)(?![=>])/gu)]
    .map((candidate) => searchStart + (candidate.index ?? -1))
    .find((index) => index >= searchStart && isTopLevelCodePosition(source, index));
  if (equals === undefined) {
    return undefined;
  }
  const [end] = topLevelSeparators(structure, ';', equals + 1);
  if (end === undefined) {
    return undefined;
  }
  const value = source.slice(equals + 1, end);
  const start = equals + 1 + value.length - value.trimStart().length;
  const finish = equals + 1 + value.trimEnd().length;
  return { end: finish, start, value: source.slice(start, finish) };
};

const constInitializer = (source: string, name: string): string | undefined =>
  constInitializerRange(source, name)?.value;

const callbackReturnedExpression = (handlerSource: string): string | undefined => {
  const structure = maskNonCode(handlerSource);
  const arrow = structure.indexOf('=>');
  if (arrow === -1) {
    return undefined;
  }
  const body = handlerSource.slice(arrow + 2).trim();
  if (!body.startsWith('{')) {
    return body;
  }
  const bodyStructure = maskNonCode(body);
  const returns = [...bodyStructure.matchAll(/\breturn\s+/gu)].filter(
    (match) => match.index !== undefined && codeDepthBeforePosition(body, match.index) === 1,
  );
  const finalReturn = returns.at(-1);
  if (finalReturn?.index === undefined) {
    return undefined;
  }
  const returned = body.slice(finalReturn.index + finalReturn[0].length);
  const statementEnd = returned.indexOf(';');
  return (statementEnd === -1 ? returned : returned.slice(0, statementEnd)).trim();
};

interface GeneratedSlotRange {
  readonly bodyEnd: number;
  readonly bodyStart: number;
  readonly depth: number;
  readonly markerEnd: number;
  readonly markerStart: number;
}

const generatedSlotRange = (source: string, startMarker: string, endMarker: string): GeneratedSlotRange | undefined => {
  const markerStart = source.indexOf(startMarker);
  const markerEnd = source.indexOf(endMarker);
  const depth = markerStart === -1 ? undefined : codeDepthBeforePosition(source, markerStart);
  if (
    markerStart === -1 ||
    markerEnd <= markerStart ||
    depth === undefined ||
    !isCodePosition(source, markerStart) ||
    !isCodePosition(source, markerEnd) ||
    codeDepthBeforePosition(source, markerEnd) !== depth ||
    source.includes(startMarker, markerStart + startMarker.length) ||
    source.includes(endMarker, markerEnd + endMarker.length)
  ) {
    return undefined;
  }
  return {
    bodyEnd: markerEnd,
    bodyStart: markerStart + startMarker.length,
    depth,
    markerEnd,
    markerStart,
  };
};

const defaultExportExpression = (source: string): string | undefined =>
  assignedExpression(source, /^[ \t]*export default\s+/mu);

const returnedEffectBffDefinition = (source: string): string | undefined => {
  const returned = callbackReturnedExpression(source);
  const declaration = /^(?:defineEffectBff|assembleEffectBffRuntime)\(/u;
  if (returned === undefined || !isWholeCallExpression(returned, declaration)) {
    return undefined;
  }
  const structure = maskNonCode(source);
  const arrow = structure.indexOf('=>');
  const body = arrow === -1 ? undefined : source.slice(arrow + 2).trim();
  const returnedCalls = [...structure.matchAll(/\breturn\s+(?:defineEffectBff|assembleEffectBffRuntime)\(/gu)];
  if (body?.startsWith('{') === true && (returnedCalls.length !== 1 || returnedCalls[0]?.index === undefined)) {
    return undefined;
  }
  return objectArgument(returned, declaration);
};

interface RuntimeFactoryRange extends SourceRange {
  readonly declarationType: string | undefined;
}

const exportedRuntimeFactory = (source: string): RuntimeFactoryRange | undefined => {
  const exported = defaultExportExpression(source);
  if (exported === undefined || !/^[A-Za-z][A-Za-z0-9]*$/u.test(exported)) {
    return undefined;
  }
  const runtimeInitializer = constInitializer(source, exported);
  const factory = /^(?<factory>make[A-Za-z][A-Za-z0-9]*ApiRuntime)\(/u.exec(runtimeInitializer ?? '')?.groups?.[
    'factory'
  ];
  if (
    factory === undefined ||
    runtimeInitializer === undefined ||
    !isWholeCallExpression(runtimeInitializer, new RegExp(`^${escapeRegExp(factory)}\\(`, 'u'))
  ) {
    return undefined;
  }
  const declaration = [
    ...maskNonCode(source).matchAll(new RegExp(`\\bexport\\s+const\\s+${escapeRegExp(factory)}\\b`, 'gu')),
  ].filter((match) => match.index !== undefined && isTopLevelCodePosition(source, match.index));
  const exportedFactory = declaration.length === 1 ? declaration[0] : undefined;
  const factoryExpression = constInitializerRange(source, factory);
  if (factoryExpression === undefined || exportedFactory?.index === undefined) {
    return undefined;
  }
  const prefix = maskComments(
    source.slice(exportedFactory.index + exportedFactory[0].length, factoryExpression.start),
  ).trim();
  if (prefix !== '=' && !(prefix.startsWith(':') && prefix.endsWith('='))) {
    return undefined;
  }
  return {
    ...factoryExpression,
    declarationType: prefix === '=' ? undefined : prefix.slice(1, -1).trim(),
    value: maskComments(factoryExpression.value),
  };
};

const effectBffDefinition = (source: string): string | undefined => {
  const exported = defaultExportExpression(source);
  if (exported === undefined) {
    return undefined;
  }
  if (/^(?:defineEffectBff|assembleEffectBffRuntime)\(/u.test(exported)) {
    return isWholeCallExpression(exported, /^(?:defineEffectBff|assembleEffectBffRuntime)\(/u)
      ? objectArgument(exported, /^(?:defineEffectBff|assembleEffectBffRuntime)\(/u)
      : undefined;
  }
  if (!/^[A-Za-z][A-Za-z0-9]*$/u.test(exported)) {
    return undefined;
  }
  const factory = exportedRuntimeFactory(source);
  return factory === undefined ? undefined : returnedEffectBffDefinition(factory.value);
};

const hasExactValueImport = (
  source: string,
  value: string,
  modulePath: string,
  allowAdditionalImports = false,
): boolean => {
  const code = maskComments(source);
  const imports = [
    ...source.matchAll(
      new RegExp(
        `^\\s*import\\s*\\{(?<values>[^}]*)\\}\\s*from\\s*(?<quote>['"])${escapeRegExp(modulePath)}\\k<quote>;`,
        'gmu',
      ),
    ),
  ].filter((candidate) => candidate.index !== undefined && isTopLevelCodePosition(source, candidate.index));
  const importedValues = imports.flatMap((candidate) =>
    (candidate.groups?.['values'] ?? '').split(',').map((entry) => entry.trim()),
  );
  const importedBinding = /\bas\s+(?<binding>[A-Za-z_$][A-Za-z0-9_$]*)\s*$/u.exec(value)?.groups?.['binding'] ?? value;
  return (
    (allowAdditionalImports || imports.length === 1) &&
    importedValues.filter((candidate) => candidate === value).length === 1 &&
    !matches(code, new RegExp(`\\b(?:class|const|function|let|var)\\s+${escapeRegExp(importedBinding)}\\b`, 'u'))
  );
};

interface OutputPipeExpression {
  readonly base: string;
  readonly transforms: readonly string[];
}

const outputPipeExpression = (source: string): OutputPipeExpression | undefined => {
  const structure = maskNonCode(source);
  let match: RegExpExecArray | undefined;
  for (const candidate of structure.matchAll(/\.pipe\s*\(/gu)) {
    if (candidate.index !== undefined && codeDepthBeforePosition(source, candidate.index) === 0) {
      match = candidate;
    }
  }
  if (match?.index === undefined) {
    return undefined;
  }
  const opening = structure.indexOf('(', match.index);
  const closing = matchingDelimiterEnd(source, opening, '(', ')');
  if (opening === -1 || closing !== source.length - 1) {
    return undefined;
  }
  return {
    base: source.slice(0, match.index).trim(),
    transforms: separatedSource(
      source,
      topLevelSeparators(structure, ',', opening + 1, closing),
      opening + 1,
      closing,
    ).filter((transform) => transform !== ''),
  };
};

const isOutputSafeLayerTransform = (source: string): boolean =>
  /^(?:GovernedReadLayer|Layer)\.orDie$/u.test(source) ||
  isWholeCallExpression(source, /^(?:GovernedReadLayer|Layer)\.provide(?:Merge)?\(/u);

const MAX_OUTPUT_COMPOSITION_DEPTH = 64;

const MAX_OUTPUT_COMPOSITION_IDENTIFIERS = 32;

const outputCompositionIncludes = (
  source: string,
  expression: string,
  expectedLayer: string,
  seen: Set<string> = new Set<string>(),
  depth = 0,
): boolean => {
  if (depth >= MAX_OUTPUT_COMPOSITION_DEPTH) {
    return false;
  }
  const candidate = expression.trim();
  if (candidate === expectedLayer) {
    return true;
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(candidate)) {
    if (seen.has(candidate) || seen.size >= MAX_OUTPUT_COMPOSITION_IDENTIFIERS) {
      return false;
    }
    seen.add(candidate);
    const initializer = constInitializer(source, candidate);
    return initializer !== undefined && outputCompositionIncludes(source, initializer, expectedLayer, seen, depth + 1);
  }
  const piped = outputPipeExpression(candidate);
  if (piped !== undefined) {
    return (
      piped.transforms.length > 0 &&
      piped.transforms.every(isOutputSafeLayerTransform) &&
      outputCompositionIncludes(source, piped.base, expectedLayer, seen, depth + 1)
    );
  }
  const merged = wholeCallArguments(candidate, /^(?:GovernedReadLayer|Layer)\.mergeAll\(/u);
  return (
    merged !== undefined &&
    merged.some((operand) => outputCompositionIncludes(source, operand, expectedLayer, seen, depth + 1))
  );
};

const slotIsMountedByAssembler = (
  source: string,
  runtimeSource: string,
  layerName: string,
  expectedApi: string,
): boolean => {
  const definition = effectBffDefinition(source);
  if (
    definition === undefined ||
    definition.includes('...') ||
    objectPropertyValue(definition, 'api') !== expectedApi ||
    !hasExactlyOne(maskNonCode(source), /\bassembleEffectBffRuntime\(/gu) ||
    !hasExactValueImport(source, 'assembleEffectBffRuntime', BFF_ASSEMBLY_MODULE)
  ) {
    return false;
  }
  const handlers = objectPropertyValue(definition, 'handlers');
  return handlers !== undefined && outputCompositionIncludes(runtimeSource, handlers, layerName);
};

const definesExpectedRuntime = (definition: string | undefined, expectedApi: string, runtimeName: string): boolean =>
  definition !== undefined &&
  !definition.includes('...') &&
  objectPropertyValue(definition, 'api') === expectedApi &&
  hasExactlyOne(
    definition,
    runtimeName === 'layer'
      ? /[{,]\s*layer(?:\s*:\s*layer)?\s*[,}]/gu
      : new RegExp(`(?:\\{|,)\\s*layer\\s*:\\s*${escapeRegExp(runtimeName)}\\s*(?:,|\\})`, 'gu'),
  );

const legacyRuntimeMount = (
  source: string,
  code: string,
  runtimeSource: string,
  closing: number,
  layerName: string,
  expectedApi: string,
): boolean => {
  const runtimeDeclaration = /const\s+(?<name>[A-Za-z][A-Za-z0-9]*)\s*=\s*HttpApiBuilder\.layer\(/u.exec(runtimeSource);
  const runtimeName = runtimeDeclaration?.groups?.['name'];
  if (runtimeDeclaration === null || runtimeName === undefined) {
    return false;
  }
  const runtimeStart = closing + 1 + runtimeDeclaration.index;
  const runtimeEnd = code.indexOf('satisfies EffectRuntimeLayer', runtimeStart);
  if (runtimeEnd <= runtimeStart) {
    return false;
  }
  const runtimeSlice = code.slice(runtimeStart, runtimeEnd);
  const definition = effectBffDefinition(source);
  return (
    callArgument(runtimeSlice, /HttpApiBuilder\.layer\(/u) === expectedApi &&
    matches(
      runtimeSlice,
      new RegExp(`(?:GovernedReadLayer|Layer)\\.provide\\(\\s*${escapeRegExp(layerName)}(?:\\s*\\)|\\.pipe\\()`, 'u'),
    ) &&
    hasExactlyOne(code, /\bdefineEffectBff\(/gu) &&
    definesExpectedRuntime(definition, expectedApi, runtimeName)
  );
};

const slotIsInsideMountedLayer = (
  source: string,
  startMarker: string,
  endMarker: string,
  expectedApi: string,
): boolean => {
  const code = maskComments(source);
  const slot = generatedSlotRange(source, startMarker, endMarker);
  if (slot === undefined) {
    return false;
  }
  const declarations = [
    ...code
      .slice(0, slot.markerStart)
      .matchAll(/(?:export\s+)?const\s+(?<name>[A-Za-z][A-Za-z0-9]*)\s*=\s*(?:GovernedReadLayer|Layer)\.mergeAll\(/gu),
  ];
  let declaration: RegExpExecArray | undefined;
  for (const candidate of declarations) {
    if (codeDepthAtPosition(source, candidate.index) === slot.depth - 1) {
      declaration = candidate;
    }
  }
  const layerName = declaration?.groups?.['name'];
  if (declaration === undefined || layerName === undefined) {
    return false;
  }
  const layerStart = declaration.index;
  const opening = code.indexOf('(', layerStart);
  const closing = matchingDelimiterEnd(code, opening, '(', ')');
  if (closing === undefined || closing <= slot.markerEnd) {
    return false;
  }
  const runtimeSource = code.slice(closing + 1);
  if (slotIsMountedByAssembler(source, runtimeSource, layerName, expectedApi)) {
    return true;
  }
  return legacyRuntimeMount(source, code, runtimeSource, closing, layerName, expectedApi);
};

const apiStatementEnd = (source: string, start: number): number | undefined => {
  const [semicolon] = topLevelSeparators(maskNonCode(source), ';', start);
  const nextExport = [...maskComments(source).matchAll(/\bexport\s/gu)].find(
    (match) => match.index > start && isTopLevelCodePosition(source, match.index),
  )?.index;
  if (semicolon === undefined) {
    return nextExport;
  }
  return nextExport === undefined ? semicolon : Math.min(semicolon, nextExport);
};

const governedApiDeclarationPrefix = (binding: string): string =>
  `export const ${binding}(?:\\s*:\\s*[A-Za-z][A-Za-z0-9]*(?:\\.[A-Za-z][A-Za-z0-9]*)*)?\\s*=\\s*`;

/** Resolve the actual exported root containing the generated slot, never an alias or decoy. */
const governedApiBinding = (source: string): string | undefined => {
  const slot = generatedSlotRange(source, GOVERNED_API_SLOT_START, GOVERNED_API_SLOT_END);
  if (slot === undefined) {
    return undefined;
  }
  const candidates = [
    ...maskComments(source).matchAll(
      new RegExp(`${governedApiDeclarationPrefix('(?<name>[A-Za-z][A-Za-z0-9]*)')}HttpApi\\.make\\(`, 'gu'),
    ),
  ].flatMap((match) => {
    const name = match.groups?.['name'];
    if (name === undefined || !isTopLevelCodePosition(source, match.index)) {
      return [];
    }
    const root = assignedExpressionRange(source, new RegExp(governedApiDeclarationPrefix(escapeRegExp(name)), 'u'));
    const statementEnd = root === undefined ? undefined : apiStatementEnd(source, root.start);
    return root !== undefined &&
      statementEnd !== undefined &&
      slot.markerStart > root.start &&
      slot.markerEnd < statementEnd
      ? [name]
      : [];
  });
  return candidates.length === 1 ? candidates[0] : undefined;
};

const hasClosedHeaderParseTail = (source: string, tail: string, closing: string): boolean =>
  [EFFECT_CLIENT_MODULE, HTTP_API_CONTRACT_MODULE].some((module) =>
    hasExactValueImport(source, 'HttpApi', module, true),
  ) &&
  ['identity', GOVERNED_HTTP_API_IDENTITY_ALIAS].some(
    (identity) =>
      tail === `${closing} .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' }) .pipe(${identity})` &&
      hasExactValueImport(source, identity === 'identity' ? identity : `identity as ${identity}`, 'effect', true),
  );

const hasGovernedApiPrefixAnnotations = (prefix: string): boolean => {
  const annotations = [...maskNonCode(prefix).matchAll(/\.annotate\s*\(/gu)];
  if (annotations.length === 0) {
    return true;
  }
  const annotation = annotations.length === 1 ? annotations[0] : undefined;
  return (
    annotation?.index !== undefined &&
    maskComments(prefix.slice(annotation.index)).replaceAll(/\s+/gu, ' ').trim() ===
      ".annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' })"
  );
};

const governedSharedApiRoot = (source: string): SourceRange | undefined => {
  const binding = governedApiBinding(source);
  const apiRoot =
    binding === undefined
      ? undefined
      : assignedExpressionRange(source, new RegExp(governedApiDeclarationPrefix(escapeRegExp(binding)), 'u'));
  const slot = generatedSlotRange(source, GOVERNED_API_SLOT_START, GOVERNED_API_SLOT_END);
  if (apiRoot === undefined || slot === undefined) {
    return undefined;
  }
  const statementEnd = apiStatementEnd(source, apiRoot.start);
  if (statementEnd === undefined) {
    return undefined;
  }
  const additions = maskNonCode(source.slice(slot.bodyStart, slot.bodyEnd), true).trim();
  const trailing = maskComments(
    source.slice(slot.markerEnd + GOVERNED_API_SLOT_END.length, statementEnd).replace(/^;(?=\r?\n)/u, ''),
  ).trim();
  // The composed API is closed exactly once, after every generated addition.
  const closedTail = trailing.replaceAll(/\s+/gu, ' ');
  const closing = GOVERNED_HTTP_API_CLOSING_ANNOTATION;
  const hasStableIdentityTail = ['identity', GOVERNED_HTTP_API_IDENTITY_ALIAS].some(
    (identity) =>
      closedTail === `${closing} .pipe(${identity})` &&
      hasExactValueImport(source, identity === 'identity' ? identity : `identity as ${identity}`, 'effect', true),
  );
  const hasNativeHttpApi = [EFFECT_CLIENT_MODULE, HTTP_API_CONTRACT_MODULE].some((module) =>
    hasExactValueImport(source, 'HttpApi', module, true),
  );
  return hasNativeHttpApi &&
    hasGovernedApiPrefixAnnotations(source.slice(apiRoot.start, slot.markerStart)) &&
    /^(?:\.addHttpApi\([A-Za-z][A-Za-z0-9]*\)\s*)*$/u.test(additions) &&
    (hasStableIdentityTail || hasClosedHeaderParseTail(source, closedTail, closing))
    ? apiRoot
    : undefined;
};

const runtimeRestTupleType = (factory: RuntimeFactoryRange, args: string): string | undefined => {
  const inline = new RegExp(
    `^\\(\\s*\\.\\.\\.${escapeRegExp(args)}:\\s*(?<type>[A-Za-z][A-Za-z0-9]*)\\s*\\)`,
    'u',
  ).exec(maskNonCode(factory.value));
  if (inline?.groups?.['type'] !== undefined) {
    return inline.groups['type'];
  }
  const inferred = new RegExp(`^\\(\\s*\\.\\.\\.${escapeRegExp(args)}\\s*\\)\\s*=>`, 'u').test(
    maskNonCode(factory.value),
  );
  const declared =
    /^\(\s*\.\.\.[A-Za-z][A-Za-z0-9]*:\s*(?<type>[A-Za-z][A-Za-z0-9]*)\s*\)\s*=>\s*[A-Za-z][A-Za-z0-9]*$/u.exec(
      maskComments(factory.declarationType ?? ''),
    );
  return inferred ? declared?.groups?.['type'] : undefined;
};

interface NamedSourceImport {
  readonly imported: string;
  readonly modulePath: string;
  readonly typeOnly: boolean;
}

const topLevelBindingDeclarations = (source: string, binding: string): readonly RegExpMatchArray[] =>
  [
    ...maskNonCode(source).matchAll(
      new RegExp(
        `\\b(?:class|const|enum|function|interface|let|namespace|type|var)\\s+${escapeRegExp(binding)}\\b`,
        'gu',
      ),
    ),
  ].filter((match) => match.index !== undefined && isTopLevelCodePosition(source, match.index));

const IMPORT_KEYWORD = String.raw`^[ \t]*import\s+(?:(?<typeOnly>type)\s+)?`;

const DEFAULT_IMPORT_BINDING = String.raw`(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?`;

const NAMED_IMPORT_BINDINGS = String.raw`\{(?<values>[^}]*)\}`;

const IMPORT_MODULE_SOURCE = String.raw`\s*from\s*(?<quote>['"])(?<modulePath>[^'"]+)\k<quote>;?`;

const NAMED_IMPORT_DECLARATION = new RegExp(
  `${IMPORT_KEYWORD}${DEFAULT_IMPORT_BINDING}${NAMED_IMPORT_BINDINGS}${IMPORT_MODULE_SOURCE}`,
  'gmu',
);

const namedSourceImport = (source: string, binding: string, allowTypeOnly = false): NamedSourceImport | undefined => {
  const imports = [...maskComments(source).matchAll(NAMED_IMPORT_DECLARATION)].filter(
    (match) => match.index !== undefined && isTopLevelCodePosition(source, match.index),
  );
  const candidates = imports.flatMap((match) =>
    (match.groups?.['values'] ?? '').split(',').flatMap((entry) => {
      const imported =
        /^(?:(?<typeOnly>type)\s+)?(?<imported>[A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+(?<local>[A-Za-z_$][A-Za-z0-9_$]*))?$/u.exec(
          entry.trim(),
        );
      const name = imported?.groups?.['imported'];
      const local = imported?.groups?.['local'] ?? name;
      const modulePath = match.groups?.['modulePath'];
      return name === undefined || local !== binding || modulePath === undefined
        ? []
        : [
            {
              imported: name,
              modulePath,
              typeOnly: match.groups?.['typeOnly'] !== undefined || imported?.groups?.['typeOnly'] !== undefined,
            },
          ];
    }),
  );
  const candidate = candidates.length === 1 ? candidates[0] : undefined;
  return candidate === undefined ||
    (!allowTypeOnly && candidate.typeOnly) ||
    topLevelBindingDeclarations(source, binding).length > 0
    ? undefined
    : candidate;
};

const cryptoReadSignature = (
  factorySource: string,
  declarationType: string | undefined,
): { readonly args: string; readonly signature: RegExpExecArray; readonly tupleType: string } | undefined => {
  const inline = /^\(\s*\.\.\.(?<args>[A-Za-z][A-Za-z0-9]*):\s*(?<type>[A-Za-z][A-Za-z0-9]*)\s*\)/u.exec(factorySource);
  if (inline !== null) {
    const { args, type } = inline.groups ?? {};
    return args === undefined || type === undefined ? undefined : { args, signature: inline, tupleType: type };
  }
  const inferred =
    declarationType === undefined
      ? null
      : /^\(\s*\.\.\.(?<args>[A-Za-z][A-Za-z0-9]*)\s*\)\s*(?==>)/u.exec(factorySource);
  const declared =
    /^\(\s*\.\.\.[A-Za-z][A-Za-z0-9]*:\s*(?<type>[A-Za-z][A-Za-z0-9]*)\s*\)\s*=>\s*[A-Za-z][A-Za-z0-9]*$/u.exec(
      maskComments(declarationType ?? ''),
    )?.groups?.['type'];
  const args = inferred?.groups?.['args'];
  return inferred === null || args === undefined || declared === undefined
    ? undefined
    : { args, signature: inferred, tupleType: declared };
};

const cryptoReadTuple = (source: string, factory: SourceRange & { readonly declarationType?: string | undefined }) => {
  const factorySource = source.slice(factory.start, factory.end);
  const resolved = cryptoReadSignature(factorySource, factory.declarationType);
  if (resolved === undefined) {
    return null;
  }
  const { args, signature, tupleType } = resolved;
  const code = maskNonCode(source);
  const tuplePattern = new RegExp(`type ${escapeRegExp(tupleType)}\\s*=\\s*readonly\\s*\\[`, 'gu');
  const tuples = [...code.matchAll(tuplePattern)];
  const tuple = tuples.length === 1 ? tuples[0] : undefined;
  const opening = tuple?.index === undefined ? undefined : code.indexOf('[', tuple.index);
  const closing = opening === undefined ? undefined : matchingDelimiter(code, opening, '[', ']');
  if (
    tuple?.index === undefined ||
    opening === undefined ||
    closing === undefined ||
    !isTopLevelCodePosition(source, tuple.index)
  ) {
    return null;
  }
  const tupleBody = code.slice(opening + 1, closing);
  const elements = separatedSource(
    tupleBody,
    topLevelSeparators(tupleBody, ',', 0, tupleBody.length, true),
    0,
    tupleBody.length,
  ).filter(Boolean);
  if (!/^readRuntime:\s*Layer\.Layer<\s*ReadRuntime\s*[,>]/u.test(elements[0] ?? '')) {
    return null;
  }
  return { args, closing, elements, factorySource, signature, tupleIndex: tuple.index, tupleType };
};

const hasCryptoReadDominance = (
  factorySource: string,
  injection: number,
  merge: number,
  slot: GeneratedSlotRange,
  returned: number,
): boolean =>
  codeDepthBeforePosition(factorySource, injection) === 1 &&
  codeDepthBeforePosition(factorySource, merge) === 1 &&
  injection < merge &&
  merge < slot.markerStart &&
  slot.depth === 2 &&
  codeDepthBeforePosition(factorySource, returned) === 1 &&
  returned > slot.markerEnd;

const cryptoReadBinding = (factorySource: string, args: string) => {
  const factoryCode = maskNonCode(factorySource);
  const destructures = [
    ...factoryCode.matchAll(/const\s*\[(?<bindings>[A-Za-z0-9_,\s]+)\]\s*=\s*(?<args>[A-Za-z][A-Za-z0-9]*)\s*;/gu),
  ];
  const injection = destructures.length === 1 ? destructures[0] : undefined;
  const local = injection?.groups?.['bindings']?.split(',')[0]?.trim();
  const mergePattern = new RegExp(
    `const governedReadRuntimeLive\\s*=\\s*Layer\\.merge\\(nodeCryptoLayer,\\s*${escapeRegExp(local ?? '')}\\s*\\)\\s*;`,
    'gu',
  );
  const merges = [...factoryCode.matchAll(mergePattern)];
  const merge = merges.length === 1 ? merges[0] : undefined;
  const slot = generatedSlotRange(factorySource, GOVERNED_HANDLER_LAYER_SLOT_START, GOVERNED_HANDLER_LAYER_SLOT_END);
  const returns = [...factoryCode.matchAll(/\breturn\b/gu)];
  const returned = returns.length === 1 ? returns[0] : undefined;
  if (
    local === undefined ||
    injection?.index === undefined ||
    merge?.index === undefined ||
    slot === undefined ||
    returned?.index === undefined
  ) {
    return null;
  }
  if (
    injection.groups?.['args'] !== args ||
    !hasCryptoReadDominance(factorySource, injection.index, merge.index, slot, returned.index)
  ) {
    return null;
  }
  return { injection: injection[0], local, merge: merge[0] };
};

const cryptoReadProtectedNames = (
  args: string,
  local: string,
  tupleType: string,
  maker: string,
  exported: string,
  importedArguments: ReadonlySet<string>,
) => {
  const protectedNames = new Set([
    args,
    local,
    'governedReadRuntimeLive',
    'Layer',
    'GovernedReadLayer',
    'nodeCryptoLayer',
    'ReadRuntime',
    tupleType,
    maker,
    exported,
  ]);
  if (protectedNames.size !== 10) {
    return null;
  }
  for (const argument of importedArguments) {
    if (protectedNames.has(argument)) {
      return null;
    }
    protectedNames.add(argument);
  }
  if (importedArguments.size > 0) {
    protectedNames.add('GatewayAssertionRedemptionService');
  }
  return protectedNames;
};

type ReadFactoryToken = ReturnType<typeof tokenizeGovernedClient>[number];

const isCryptoReadLayerReference = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  token: ReadFactoryToken,
  member: string | undefined,
  call: boolean,
): boolean => {
  const typeMember =
    token.value === 'Layer' &&
    (member === 'Layer' || member === 'Error') &&
    tokens[index + 3]?.kind === SyntaxKind.LessThanToken;
  const immutableCall =
    tokens[index + 1]?.kind === SyntaxKind.DotToken &&
    call &&
    (token.value === 'Layer'
      ? ['merge', 'mergeAll', 'provide', 'provideMerge', 'succeed'].includes(member ?? '')
      : member === 'provide');
  const pipeTransform =
    member === 'orDie' &&
    tokens[index + 1]?.kind === SyntaxKind.DotToken &&
    tokens[index - 1]?.kind === SyntaxKind.CommaToken &&
    tokens[index + 3]?.kind === SyntaxKind.CommaToken;
  return typeMember || immutableCall || pipeTransform;
};

const isCryptoReadLayerConsumer = (tokens: readonly ReadFactoryToken[], parent: number | undefined): boolean => {
  if (parent === undefined) {
    return false;
  }
  return (
    ['Layer', 'GovernedReadLayer'].includes(tokens[parent - 3]?.value ?? '') &&
    tokens[parent - 2]?.kind === SyntaxKind.DotToken &&
    ['merge', 'mergeAll', 'provide', 'provideMerge'].includes(tokens[parent - 1]?.value ?? '')
  );
};

const isCryptoReadLayerArgument = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  parent: number | undefined,
): boolean => {
  const end = index + 1;
  return (
    isCryptoReadLayerConsumer(tokens, parent) &&
    [SyntaxKind.OpenParenToken, SyntaxKind.CommaToken].includes(tokens[index - 1]?.kind ?? SyntaxKind.Unknown) &&
    [SyntaxKind.CommaToken, SyntaxKind.CloseParenToken].includes(tokens[end]?.kind ?? SyntaxKind.Unknown)
  );
};

const hasCanonicalGeneratedReadAuthority = (source: string): boolean => {
  if (source.includes('const governedActiveApplicationCompositionLive =')) {
    const config = namedSourceImport(source, 'GovernedApplicationCompositionConfigLive');
    const nativeSource = namedSourceImport(source, 'GovernedApplicationCompositionSourceLive');
    const authority = assignedExpression(source, /const governedActiveApplicationCompositionLive\s*=\s*/u);
    if (
      config?.imported !== 'ActiveApplicationCompositionConfigLive' ||
      config.modulePath !== '@app/core-runtime/modules/active-application-composition' ||
      nativeSource?.imported !== 'ActiveApplicationCompositionSourceLive' ||
      nativeSource.modulePath !== '@app/core-runtime/modules/active-application-composition-source' ||
      authority === undefined ||
      !/^GovernedApplicationCompositionConfigLive\.pipe\(\s*GovernedReadLayer\.provide\(governedApplicationCompositionSourceLive\),?\s*\)$/u.test(
        authority,
      )
    ) {
      return false;
    }
  }

  return true;
};

const hasConstructorOwnerPair = (
  source: string,
  argumentsSource: string,
  factory: string,
  importedFactory: NamedSourceImport,
  backendRegistration?: string,
): boolean => {
  const pair = /^(?<deployment>[A-Za-z][A-Za-z0-9]*),\s*(?<registration>[A-Za-z][A-Za-z0-9]*),?$/u.exec(
    argumentsSource,
  )?.groups;
  if (pair === undefined) {
    return false;
  }
  const deployment = namedSourceImport(source, pair['deployment'] ?? '');
  const registration = namedSourceImport(source, pair['registration'] ?? '');
  if (
    deployment?.modulePath !== '../shared/ultramodern-build.ts' ||
    deployment.imported !== 'ultramodernDeliveryUnit' ||
    !(
      // A backend-only registration comes only from the owner's runtime declaration, never its registration module.
      (registration?.modulePath === '../vertical.registration.ts' &&
        /^[a-z][A-Za-z0-9]*(?<!Backend)Registration$/u.test(registration.imported)) ||
      (backendRegistration !== undefined &&
        registration?.modulePath === '../vertical.runtime-declaration.ts' &&
        registration.imported === backendRegistration)
    )
  ) {
    return false;
  }
  for (const [local, imported] of [
    [factory, importedFactory],
    [pair['deployment'], deployment],
    [pair['registration'], registration],
  ] as const) {
    if (
      local === undefined ||
      imported === undefined ||
      !hasExactValueImport(
        source,
        imported.imported === local ? local : `${imported.imported} as ${local}`,
        imported.modulePath,
        true,
      )
    ) {
      return false;
    }
  }
  return true;
};

const hasBoundOwnerRuntimeConstructor = (
  source: string,
  runtimeCall: RegExpMatchArray,
  backendRegistration?: string,
): boolean => {
  const factory = runtimeCall.groups?.['factory'];
  if (factory === undefined || runtimeCall.index === undefined || source[runtimeCall.index - 1] === '.') {
    return false;
  }
  const opening = runtimeCall.index + runtimeCall[0].lastIndexOf('(');
  const closing = matchingDelimiterEnd(source, opening, '(', ')');
  if (closing === undefined) {
    return false;
  }
  const argumentsSource = source.slice(opening + 1, closing).trim();
  const importedFactory = namedSourceImport(source, factory);
  const isRead = factory === 'makeReadRuntimeLive' || factory === 'GovernedMakeReadRuntimeLive';
  if (
    importedFactory?.modulePath !== CORE_RUNTIME_MODULE ||
    importedFactory.imported !== (isRead ? 'makeReadRuntimeLive' : 'makeActionRuntimeLive')
  ) {
    return false;
  }
  // Existing Core Action construction remains supported; new owner-bound calls are closed pairs.
  if (!isRead && /^[A-Za-z][A-Za-z0-9]*$/u.test(argumentsSource)) {
    return true;
  }
  return hasConstructorOwnerPair(source, argumentsSource, factory, importedFactory, backendRegistration);
};

const hasBoundOwnerRuntimeConstructors = (source: string, backendRegistration?: string): boolean => {
  if (!hasCanonicalGeneratedReadAuthority(source)) {
    return false;
  }
  const runtimeCalls = [
    ...maskNonCode(source).matchAll(
      /\b(?<factory>makeReadRuntimeLive|GovernedMakeReadRuntimeLive|makeActionRuntimeLive|GovernedMakeActionRuntimeLive)\s*\(/gu,
    ),
  ];
  return runtimeCalls.every((runtimeCall) => hasBoundOwnerRuntimeConstructor(source, runtimeCall, backendRegistration));
};

const GOVERNED_READ_DEPENDENCY_PROVISION = 'GovernedReadLayer.provide(governedReadRuntimeDependenciesLive)';

const hasOwnerBoundReadPipe = (expression: string | undefined, provider: string): boolean => {
  const pipeline = expression === undefined ? undefined : outputPipeExpression(expression);
  if (
    pipeline === undefined ||
    !/^(?:makeReadRuntimeLive|GovernedMakeReadRuntimeLive)\(\s*[A-Za-z][A-Za-z0-9]*,\s*[A-Za-z][A-Za-z0-9]*,?\s*\)$/u.test(
      pipeline.base,
    )
  ) {
    return false;
  }
  const generatedOwner =
    /^GovernedMakeReadRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)$/u.test(
      pipeline.base,
    );
  return (
    pipeline.transforms[0] === provider &&
    (!generatedOwner ||
      pipeline.transforms[1] === 'GovernedReadLayer.provide(governedActiveApplicationCompositionLive)')
  );
};

const DATABASE_IDENTITY_ENROLLMENT_BINDING = 'databaseIdentitiesLive';

const DATABASE_IDENTITY_ENROLLMENT_CALL =
  /^makeDatabaseIdentityEnrollmentLive\(\s*defineDatabaseIdentityEnrollment\(\s*\[(?<descriptors>[^[\]]*)\]\s*(?:,\s*)?\)\s*(?:,\s*)?\)$/u;

const isOwnerLocalIdentityDescriptor = (source: string, descriptor: string): boolean => {
  const imported = /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(descriptor) ? namedSourceImport(source, descriptor) : undefined;
  return (
    imported !== undefined &&
    /^\.\.?\//u.test(imported.modulePath) &&
    !path.posix.normalize(path.posix.join('api', imported.modulePath)).startsWith('../')
  );
};

const READ_FACTORY_MEMBER_SELECTORS = new Set([SyntaxKind.DotToken, SyntaxKind.QuestionDotToken]);

const readFactoryTokenClose = (
  tokens: readonly ReadFactoryToken[],
  opening: number,
  openKind: SyntaxKind,
  closeKind: SyntaxKind,
): number | undefined => {
  let depth = 0;
  for (let index = opening; index < tokens.length; index += 1) {
    if (tokens[index]?.kind === openKind) {
      depth += 1;
    }
    if (tokens[index]?.kind === closeKind) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
};

const READ_FACTORY_PARAMETER_OPENINGS = new Set([
  SyntaxKind.OpenParenToken,
  SyntaxKind.OpenBraceToken,
  SyntaxKind.OpenBracketToken,
  SyntaxKind.LessThanToken,
]);

const READ_FACTORY_PARAMETER_CLOSINGS = new Set([
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBraceToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.GreaterThanToken,
]);

const readFactoryDestructuredBinding = (
  tokens: readonly ReadFactoryToken[],
  opening: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const closeKind =
    tokens[opening]?.kind === SyntaxKind.OpenBraceToken ? SyntaxKind.CloseBraceToken : SyntaxKind.CloseBracketToken;
  const closing = readFactoryTokenClose(tokens, opening, tokens[opening]?.kind ?? SyntaxKind.Unknown, closeKind);
  return (
    closing === undefined ||
    tokens
      .slice(opening + 1, closing)
      .some(
        (token, offset) =>
          token.kind === SyntaxKind.Identifier &&
          bindings.has(token.value) &&
          tokens[opening + offset + 2]?.kind !== SyntaxKind.ColonToken,
      )
  );
};

const readFactoryParametersShadow = (
  tokens: readonly ReadFactoryToken[],
  opening: number,
  closing: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  let parameterStart = true;
  let depth = 0;
  for (let index = opening + 1; index < closing; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      return true;
    }
    if (parameterStart && token.kind !== SyntaxKind.DotDotDotToken) {
      if (token.kind === SyntaxKind.Identifier && bindings.has(token.value)) {
        return true;
      }
      if (
        (token.kind === SyntaxKind.OpenBraceToken || token.kind === SyntaxKind.OpenBracketToken) &&
        readFactoryDestructuredBinding(tokens, index, bindings)
      ) {
        return true;
      }
      parameterStart = false;
    }
    if (READ_FACTORY_PARAMETER_OPENINGS.has(token.kind)) {
      depth += 1;
    }
    if (READ_FACTORY_PARAMETER_CLOSINGS.has(token.kind)) {
      depth -= 1;
    }
    if (depth === 0 && token.kind === SyntaxKind.CommaToken) {
      parameterStart = true;
    }
  }
  return false;
};

const READ_FACTORY_TYPE_DELIMITERS = new Map([
  [SyntaxKind.OpenParenToken, '('],
  [SyntaxKind.CloseParenToken, ')'],
  [SyntaxKind.OpenBraceToken, '{'],
  [SyntaxKind.CloseBraceToken, '}'],
  [SyntaxKind.OpenBracketToken, '['],
  [SyntaxKind.CloseBracketToken, ']'],
  [SyntaxKind.LessThanToken, '<'],
  [SyntaxKind.GreaterThanToken, '>'],
  [SyntaxKind.GreaterThanGreaterThanToken, '>>'],
  [SyntaxKind.GreaterThanGreaterThanGreaterThanToken, '>>>'],
]);

const hasReadFactoryReturnArrow = (tokens: readonly ReadFactoryToken[], annotation: number): boolean => {
  const depth = new DelimiterDepth();
  for (const token of tokens.slice(annotation + 1)) {
    if (depth.isTopLevel() && token.kind === SyntaxKind.EqualsGreaterThanToken) {
      return true;
    }
    if (depth.isTopLevel() && token.kind === SyntaxKind.SemicolonToken) {
      return false;
    }
    for (const delimiter of READ_FACTORY_TYPE_DELIMITERS.get(token.kind) ?? '') {
      depth.update(delimiter, undefined, true);
    }
    if (depth.hasUnmatchedClose()) {
      return false;
    }
  }
  return false;
};

const isReadFactoryFunctionParameters = (
  tokens: readonly ReadFactoryToken[],
  opening: number,
  closing: number,
): boolean => {
  const previous = tokens[opening - 1]?.kind;
  const beforePrevious = tokens[opening - 2]?.kind;
  const functionPrefix =
    previous === SyntaxKind.FunctionKeyword ||
    (previous === SyntaxKind.AsteriskToken && beforePrevious === SyntaxKind.FunctionKeyword) ||
    (previous === SyntaxKind.Identifier &&
      (beforePrevious === SyntaxKind.FunctionKeyword ||
        (beforePrevious === SyntaxKind.AsteriskToken && tokens[opening - 3]?.kind === SyntaxKind.FunctionKeyword)));
  if (functionPrefix) {
    return true;
  }
  const after = tokens[closing + 1]?.kind;
  return (
    after === SyntaxKind.EqualsGreaterThanToken ||
    (after === SyntaxKind.ColonToken && hasReadFactoryReturnArrow(tokens, closing + 1))
  );
};

const readFactoryDeclarationAssignment = (tokens: readonly ReadFactoryToken[], start: number): number | undefined => {
  const depth = new DelimiterDepth();
  for (let assignment = start; assignment < tokens.length; assignment += 1) {
    const token = tokens[assignment];
    if (depth.isTopLevel() && token?.kind === SyntaxKind.EqualsToken) {
      return assignment;
    }
    if (depth.isTopLevel() && token?.kind === SyntaxKind.SemicolonToken) {
      return undefined;
    }
    for (const delimiter of READ_FACTORY_TYPE_DELIMITERS.get(token?.kind ?? SyntaxKind.Unknown) ?? '') {
      depth.update(delimiter, undefined, true);
    }
  }
  return undefined;
};

interface ReadFactoryParameterRange {
  readonly closing: number;
  readonly opening: number;
}

const readFactoryMakerParameterRange = (
  tokens: readonly ReadFactoryToken[],
  maker: string,
): ReadFactoryParameterRange | undefined => {
  const declaration = tokens.findIndex(
    (token, index) =>
      token.kind === SyntaxKind.Identifier &&
      token.value === maker &&
      tokens[index - 1]?.kind === SyntaxKind.ConstKeyword,
  );
  const assignment = declaration === -1 ? undefined : readFactoryDeclarationAssignment(tokens, declaration + 1);
  const opening = assignment === undefined ? undefined : assignment + 1;
  if (opening === undefined || tokens[opening]?.kind !== SyntaxKind.OpenParenToken) {
    return undefined;
  }
  const closing = readFactoryTokenClose(tokens, opening, SyntaxKind.OpenParenToken, SyntaxKind.CloseParenToken);
  return closing === undefined ? undefined : { closing, opening };
};

const READ_FACTORY_ALIAS_ENDINGS = new Set([
  SyntaxKind.SemicolonToken,
  SyntaxKind.CommaToken,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBraceToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.AsKeyword,
  SyntaxKind.SatisfiesKeyword,
]);

const isReadFactoryVerifiedDefaultAlias = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  parameters: ReadFactoryParameterRange | undefined,
): boolean =>
  parameters !== undefined &&
  index > parameters.opening &&
  index < parameters.closing &&
  tokens[index - 1]?.kind === SyntaxKind.EqualsToken &&
  tokens[index - 3]?.kind === SyntaxKind.TypeOfKeyword &&
  tokens[index - 2]?.value === tokens[index]?.value;

const readFactoryDirectAliasReference = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  parameters: ReadFactoryParameterRange | undefined,
): boolean => {
  let before = index - 1;
  while (tokens[before]?.kind === SyntaxKind.OpenParenToken) {
    before -= 1;
  }
  const ending = tokens[index + 1]?.kind;
  return (
    tokens[before]?.kind === SyntaxKind.EqualsToken &&
    (ending === undefined || READ_FACTORY_ALIAS_ENDINGS.has(ending)) &&
    !isReadFactoryVerifiedDefaultAlias(tokens, index, parameters)
  );
};

const readFactoryProtectedValueAlias = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const declaration = tokens[index]?.kind;
  if (
    declaration !== SyntaxKind.ConstKeyword &&
    declaration !== SyntaxKind.LetKeyword &&
    declaration !== SyntaxKind.VarKeyword
  ) {
    return false;
  }
  const bound = tokens[index + 1];
  if (bound?.kind !== SyntaxKind.Identifier || bindings.has(bound.value)) {
    return false;
  }
  const assignment = readFactoryDeclarationAssignment(tokens, index + 2);
  if (assignment === undefined) {
    return false;
  }
  let value = assignment + 1;
  while (tokens[value]?.kind === SyntaxKind.OpenParenToken) {
    value += 1;
  }
  const reference = tokens[value];
  const next = tokens[value + 1]?.kind;
  return (
    reference?.kind === SyntaxKind.Identifier &&
    bindings.has(reference.value) &&
    !READ_FACTORY_MEMBER_SELECTORS.has(next ?? SyntaxKind.Unknown) &&
    next !== SyntaxKind.OpenBracketToken &&
    next !== SyntaxKind.OpenParenToken
  );
};

const READ_FACTORY_ASSIGNMENTS = new Set([
  SyntaxKind.EqualsToken,
  SyntaxKind.PlusEqualsToken,
  SyntaxKind.MinusEqualsToken,
  SyntaxKind.AsteriskEqualsToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
  SyntaxKind.AmpersandEqualsToken,
  SyntaxKind.BarEqualsToken,
  SyntaxKind.CaretEqualsToken,
  SyntaxKind.LessThanLessThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
]);

const READ_FACTORY_PREFIX_MUTATIONS = new Set([
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
  SyntaxKind.DeleteKeyword,
]);

const READ_FACTORY_MUTATORS = new Map([
  ['Object', new Set(['assign', 'defineProperties', 'defineProperty', 'setPrototypeOf'])],
  ['Reflect', new Set(['defineProperty', 'deleteProperty', 'set', 'setPrototypeOf'])],
]);

const readFactoryReflectiveMutation = (tokens: readonly ReadFactoryToken[], index: number): boolean => {
  const call = tokens[index - 1];
  const method = tokens[index - 2];
  const selector = tokens[index - 3];
  const owner = tokens[index - 4];
  if (
    call === undefined ||
    method === undefined ||
    selector === undefined ||
    owner === undefined ||
    call.kind !== SyntaxKind.OpenParenToken
  ) {
    return false;
  }
  if (READ_FACTORY_MEMBER_SELECTORS.has(selector.kind)) {
    return READ_FACTORY_MUTATORS.get(owner.value)?.has(method.value) === true;
  }
  return (
    method.kind === SyntaxKind.CloseBracketToken &&
    selector.kind === SyntaxKind.StringLiteral &&
    owner.kind === SyntaxKind.OpenBracketToken &&
    READ_FACTORY_MUTATORS.get(tokens[index - 5]?.value ?? '')?.has(selector.value) === true
  );
};

const readFactoryBindingMutated = (tokens: readonly ReadFactoryToken[], index: number): boolean => {
  if (tokens[index - 1]?.kind === SyntaxKind.TypeOfKeyword) {
    return false;
  }
  let next = index + 1;
  while (tokens[next]?.kind === SyntaxKind.DotToken || tokens[next]?.kind === SyntaxKind.OpenBracketToken) {
    if (tokens[next]?.kind === SyntaxKind.DotToken && tokens[next + 1]?.kind === SyntaxKind.Identifier) {
      next += 2;
    } else if (tokens[next]?.kind === SyntaxKind.OpenBracketToken) {
      const closing = readFactoryTokenClose(tokens, next, SyntaxKind.OpenBracketToken, SyntaxKind.CloseBracketToken);
      if (closing === undefined) {
        return true;
      }
      next = closing + 1;
    } else {
      break;
    }
  }
  const previous = tokens[index - 1]?.kind;
  return (
    READ_FACTORY_ASSIGNMENTS.has(tokens[next]?.kind ?? SyntaxKind.Unknown) ||
    READ_FACTORY_PREFIX_MUTATIONS.has(previous ?? SyntaxKind.Unknown) ||
    readFactoryReflectiveMutation(tokens, index)
  );
};

const READ_FACTORY_DECLARATIONS = new Set([
  SyntaxKind.ClassKeyword,
  SyntaxKind.ConstKeyword,
  SyntaxKind.EnumKeyword,
  SyntaxKind.FunctionKeyword,
  SyntaxKind.InterfaceKeyword,
  SyntaxKind.LetKeyword,
  SyntaxKind.ModuleKeyword,
  SyntaxKind.NamespaceKeyword,
  SyntaxKind.TypeKeyword,
  SyntaxKind.VarKeyword,
]);

const readFactoryDeclaredBinding = (tokens: readonly ReadFactoryToken[], index: number): boolean => {
  const previous = tokens[index - 1]?.kind;
  const specifierType =
    previous === SyntaxKind.TypeKeyword &&
    (tokens[index - 2]?.kind === SyntaxKind.OpenBraceToken || tokens[index - 2]?.kind === SyntaxKind.CommaToken);
  return !specifierType && READ_FACTORY_DECLARATIONS.has(previous ?? SyntaxKind.Unknown);
};

const readFactoryDestructuredDeclaration = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const declaration = tokens[index]?.kind;
  const opening = tokens[index + 1]?.kind;
  return (
    (declaration === SyntaxKind.ConstKeyword ||
      declaration === SyntaxKind.LetKeyword ||
      declaration === SyntaxKind.VarKeyword) &&
    (opening === SyntaxKind.OpenBraceToken || opening === SyntaxKind.OpenBracketToken) &&
    readFactoryDestructuredBinding(tokens, index + 1, bindings)
  );
};

const hasStableReadFactoryBindings = (
  source: string,
  expectedDeclarations: ReadonlyMap<string, number>,
  maker: string,
): boolean => {
  const tokens = tokenizeGovernedClient(source);
  const declarations = new Map<string, number>();
  const parameters = readFactoryMakerParameterRange(tokens, maker);
  for (const [index, token] of tokens.entries()) {
    if (
      readFactoryDestructuredDeclaration(tokens, index, expectedDeclarations) ||
      readFactoryProtectedValueAlias(tokens, index, expectedDeclarations)
    ) {
      return false;
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      expectedDeclarations.has(token.value) &&
      !READ_FACTORY_MEMBER_SELECTORS.has(tokens[index - 1]?.kind ?? SyntaxKind.Unknown)
    ) {
      if (readFactoryDeclaredBinding(tokens, index)) {
        declarations.set(token.value, (declarations.get(token.value) ?? 0) + 1);
      } else if (
        readFactoryBindingMutated(tokens, index) ||
        readFactoryDirectAliasReference(tokens, index, parameters) ||
        tokens[index + 1]?.kind === SyntaxKind.EqualsGreaterThanToken
      ) {
        return false;
      }
    }
    if (token.kind === SyntaxKind.OpenParenToken) {
      const closing = readFactoryTokenClose(tokens, index, SyntaxKind.OpenParenToken, SyntaxKind.CloseParenToken);
      if (
        closing === undefined ||
        (isReadFactoryFunctionParameters(tokens, index, closing) &&
          readFactoryParametersShadow(tokens, index, closing, expectedDeclarations))
      ) {
        return false;
      }
    }
  }
  return [...expectedDeclarations].every(([binding, count]) => (declarations.get(binding) ?? 0) === count);
};

export const hasRuntimeNamedSourceImport = (
  source: string,
  binding: string,
  imported: string,
  modulePath: string,
): boolean => {
  const origin = namedSourceImport(source, binding);
  return origin?.imported === imported && origin.modulePath === modulePath;
};

const hasPinnedDatabaseIdentityEnrollment = (source: string): boolean => {
  if (!new RegExp(`\\b${DATABASE_IDENTITY_ENROLLMENT_BINDING}\\b`, 'u').test(maskNonCode(source))) {
    return true;
  }
  const initializer = constInitializer(source, DATABASE_IDENTITY_ENROLLMENT_BINDING);
  const descriptors = DATABASE_IDENTITY_ENROLLMENT_CALL.exec(
    initializer === undefined ? '' : maskNonCode(initializer).trim(),
  )?.groups?.['descriptors']?.split(',');
  // Only one trailing comma may leave an empty slot; an array hole is not a descriptor.
  const descriptorNames = (descriptors ?? []).map((descriptor) => descriptor.trim());
  if (descriptorNames.at(-1) === '') {
    descriptorNames.pop();
  }
  const factories = ['makeDatabaseIdentityEnrollmentLive', 'defineDatabaseIdentityEnrollment'];
  return (
    initializer !== undefined &&
    descriptors !== undefined &&
    descriptorNames.every((descriptor) => isOwnerLocalIdentityDescriptor(source, descriptor)) &&
    new Set(descriptorNames).size === descriptorNames.length &&
    factories.every((name) => hasRuntimeNamedSourceImport(source, name, name, CORE_RUNTIME_MODULE)) &&
    hasExactSourceTokens(
      tokenizeGovernedClient(initializer),
      `makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([${descriptorNames.join(', ')}]))`,
    ) &&
    hasStableReadFactoryBindings(
      source,
      new Map([
        [DATABASE_IDENTITY_ENROLLMENT_BINDING, 1],
        ...[...factories, ...descriptorNames].map((name): [string, number] => [name, 0]),
      ]),
      '',
    )
  );
};

const ACTION_PRINCIPAL_MODULE = './auth/action-principal.ts';

const OWNER_SHARED_API_MODULE = '../shared/api.ts';

const REGISTRATION_API_SLOT_START = '// <generated-module-registration-apis>';

const REGISTRATION_API_SLOT_END = '// </generated-module-registration-apis>';

const NODE_CRYPTO_MODULE = '@effect/platform-node/NodeCrypto';

const ACTIVE_COMPOSITION_MODULE = '@app/core-runtime/modules/active-application-composition';

export const OWNER_ACTION_APPROVAL_PUBLICATION = {
  api: 'OwnerActionApprovalApi',
  apiModule: '@app/core-runtime/access/approvals/owner-api',
  approveHandler: 'makeOwnerActionApproveHandler',
  group: 'ownerActionApprovals',
  handlerModule: '@app/core-runtime/access/approvals/owner-http',
  inspectHandler: 'makeOwnerActionInspectHandler',
  key: 'owner-action-approvals',
  provider: 'makeOwnerActionApprovalsLive',
  providerModule: '@app/core-runtime/access/approvals/owner-runtime',
} as const;

interface NativeReadLayerInjection {
  readonly bindings: readonly string[];
  readonly factorySource: string;
  readonly injection: RegExpExecArray;
  readonly provider: string;
  readonly readProvider: string;
  readonly tuple: NonNullable<ReturnType<typeof cryptoReadTuple>>;
}

const nativeReadTupleBinding = (
  tuple: NonNullable<ReturnType<typeof cryptoReadTuple>>,
  service: string,
  binding: string,
): Pick<NativeReadLayerInjection, 'bindings' | 'injection' | 'provider'> | undefined => {
  const injections = [
    ...maskNonCode(tuple.factorySource).matchAll(
      /const\s*\[(?<bindings>[A-Za-z0-9_,\s]+)\]\s*=\s*(?<args>[A-Za-z][A-Za-z0-9]*)\s*;/gu,
    ),
  ];
  const injection = injections.length === 1 ? injections[0] : undefined;
  const bindings = injection?.groups?.['bindings']
    ?.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const index = bindings?.indexOf(binding) ?? -1;
  const element = tuple.elements[index];
  const contract = new RegExp(
    `^[A-Za-z][A-Za-z0-9]*:\\s*Layer\\.Layer<\\s*${escapeRegExp(service)},\\s*Layer\\.Error<typeof (?<provider>[A-Za-z][A-Za-z0-9]*)>\\s*>$`,
    'u',
  ).exec(element ?? '');
  const provider = contract?.groups?.['provider'];
  return injection !== undefined &&
    injection.groups?.['args'] === tuple.args &&
    codeDepthBeforePosition(tuple.factorySource, injection.index) === 1 &&
    bindings !== undefined &&
    bindings.length === tuple.elements.length &&
    new Set(bindings).size === bindings.length &&
    index > 0 &&
    provider !== undefined
    ? { bindings, injection, provider }
    : undefined;
};

const constInitializerStaged = (source: string, name: string): string | undefined => {
  const structure = maskNonCode(source);
  const declaration = new RegExp(`(?:export\\s+)?const\\s+${escapeRegExp(name)}\\b`, 'gu');
  const declarationMatches = [...structure.matchAll(declaration)].filter(
    (candidate) => candidate.index !== undefined && isTopLevelCodePosition(source, candidate.index),
  );
  const match = declarationMatches.length === 1 ? declarationMatches[0] : undefined;
  if (match?.index === undefined) {
    return undefined;
  }
  const searchStart = match.index + match[0].length;
  const equals = [...structure.slice(searchStart).matchAll(/(?:=)(?![=>])/gu)]
    .map((candidate) => searchStart + (candidate.index ?? -1))
    .find((index) => index >= searchStart && isTopLevelCodePosition(source, index));
  if (equals === undefined) {
    return undefined;
  }
  const end = firstTopLevelSeparator(structure, ';', equals + 1);
  return end === undefined ? undefined : source.slice(equals + 1, end).trim();
};

const isReadFactoryFunctionParametersStaged = (
  tokens: readonly ReadFactoryToken[],
  opening: number,
  closing: number,
): boolean => {
  const previous = tokens[opening - 1]?.kind;
  const beforePrevious = tokens[opening - 2]?.kind;
  const functionPrefix =
    previous === SyntaxKind.FunctionKeyword ||
    (previous === SyntaxKind.AsteriskToken && beforePrevious === SyntaxKind.FunctionKeyword) ||
    (previous === SyntaxKind.Identifier &&
      (beforePrevious === SyntaxKind.FunctionKeyword ||
        (beforePrevious === SyntaxKind.AsteriskToken && tokens[opening - 3]?.kind === SyntaxKind.FunctionKeyword)));
  if (functionPrefix) {
    return true;
  }
  const after = tokens[closing + 1]?.kind;
  return (
    after === SyntaxKind.EqualsGreaterThanToken ||
    (after === SyntaxKind.ColonToken &&
      previous !== SyntaxKind.Identifier &&
      hasReadFactoryReturnArrow(tokens, closing + 1))
  );
};

const readFactoryShadowsParameters = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const closing = readFactoryTokenClose(tokens, index, SyntaxKind.OpenParenToken, SyntaxKind.CloseParenToken);
  const catchParameter =
    tokens[index - 1]?.kind === SyntaxKind.CatchKeyword &&
    !READ_FACTORY_MEMBER_SELECTORS.has(tokens[index - 2]?.kind ?? SyntaxKind.Unknown);
  return (
    closing === undefined ||
    ((isReadFactoryFunctionParametersStaged(tokens, index, closing) || catchParameter) &&
      readFactoryParametersShadow(tokens, index, closing, bindings))
  );
};

const readFactoryMemberEnd = (tokens: readonly ReadFactoryToken[], index: number): number | undefined => {
  let next = index + 1;
  while (tokens[next]?.kind === SyntaxKind.DotToken || tokens[next]?.kind === SyntaxKind.OpenBracketToken) {
    if (tokens[next]?.kind === SyntaxKind.DotToken && tokens[next + 1]?.kind === SyntaxKind.Identifier) {
      next += 2;
    } else if (tokens[next]?.kind === SyntaxKind.OpenBracketToken) {
      const closing = readFactoryTokenClose(tokens, next, SyntaxKind.OpenBracketToken, SyntaxKind.CloseBracketToken);
      if (closing === undefined) {
        return undefined;
      }
      next = closing + 1;
    } else {
      break;
    }
  }
  return next;
};

const isReadFactoryServiceTypeAnnotation = (tokens: readonly ReadFactoryToken[], index: number): boolean =>
  tokens[index - 3]?.kind === SyntaxKind.ConstKeyword &&
  tokens[index - 2]?.kind === SyntaxKind.Identifier &&
  tokens[index - 1]?.kind === SyntaxKind.ColonToken &&
  tokens[index + 1]?.kind === SyntaxKind.OpenBracketToken &&
  tokens[index + 2]?.kind === SyntaxKind.StringLiteral &&
  tokens[index + 2]?.value === 'Service' &&
  tokens[index + 3]?.kind === SyntaxKind.CloseBracketToken &&
  tokens[index + 4]?.kind === SyntaxKind.EqualsToken;

const hasFreshResultMutationTarget = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  freshResults: ReadonlySet<string>,
): boolean => {
  const binding = tokens[index];
  const end =
    tokens[index + 1]?.kind === SyntaxKind.OpenParenToken
      ? readFactoryTokenClose(tokens, index + 1, SyntaxKind.OpenParenToken, SyntaxKind.CloseParenToken)
      : undefined;
  return (
    binding !== undefined &&
    freshResults.has(binding.value) &&
    end !== undefined &&
    (tokens[end + 1]?.kind === SyntaxKind.CommaToken || tokens[end + 1]?.kind === SyntaxKind.CloseParenToken)
  );
};

const readFactoryBindingMutatedStaged = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  freshResults: ReadonlySet<string>,
): boolean => {
  if (tokens[index - 1]?.kind === SyntaxKind.TypeOfKeyword || isReadFactoryServiceTypeAnnotation(tokens, index)) {
    return false;
  }
  const next = readFactoryMemberEnd(tokens, index);
  if (next === undefined) {
    return true;
  }
  const previous = tokens[index - 1]?.kind;
  const loopTarget =
    (tokens[next]?.kind === SyntaxKind.OfKeyword || tokens[next]?.kind === SyntaxKind.InKeyword) &&
    previous === SyntaxKind.OpenParenToken &&
    tokens[index - 2]?.kind === SyntaxKind.ForKeyword;
  return (
    loopTarget ||
    READ_FACTORY_ASSIGNMENTS.has(tokens[next]?.kind ?? SyntaxKind.Unknown) ||
    READ_FACTORY_PREFIX_MUTATIONS.has(previous ?? SyntaxKind.Unknown) ||
    (readFactoryReflectiveMutation(tokens, index) && !hasFreshResultMutationTarget(tokens, index, freshResults))
  );
};

const readFactoryIllegalProtectedReference = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  parameters: ReturnType<typeof readFactoryMakerParameterRange>,
  freshResults: ReadonlySet<string>,
): boolean =>
  readFactoryBindingMutatedStaged(tokens, index, freshResults) ||
  readFactoryDirectAliasReference(tokens, index, parameters) ||
  (tokens[index + 1]?.kind === SyntaxKind.EqualsGreaterThanToken &&
    !(tokens[index - 1]?.kind === SyntaxKind.ColonToken && tokens[index - 2]?.kind === SyntaxKind.CloseParenToken));

const readFactoryProtectedValueAliasStaged = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const declaration = tokens[index]?.kind;
  if (
    declaration !== SyntaxKind.ConstKeyword &&
    declaration !== SyntaxKind.LetKeyword &&
    declaration !== SyntaxKind.VarKeyword
  ) {
    return false;
  }
  const bound = tokens[index + 1];
  if (bound?.kind !== SyntaxKind.Identifier || bindings.has(bound.value)) {
    return false;
  }
  const assignment = readFactoryDeclarationAssignment(tokens, index + 2);
  if (assignment === undefined) {
    return false;
  }
  let value = assignment + 1;
  while (tokens[value]?.kind === SyntaxKind.OpenParenToken) {
    value += 1;
  }
  const reference = tokens[value];
  const next = tokens[value + 1]?.kind;
  return (
    reference?.kind === SyntaxKind.Identifier &&
    bindings.has(reference.value) &&
    !READ_FACTORY_MEMBER_SELECTORS.has(next ?? SyntaxKind.Unknown) &&
    next !== SyntaxKind.OpenBracketToken &&
    next !== SyntaxKind.OpenParenToken &&
    // A protected value used as a conditional's own condition is only tested, never copied into the
    // local binding; every other shape still reads as an alias of the protected value.
    next !== SyntaxKind.QuestionToken
  );
};

const readFactoryDestructuredAssignment = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  bindings: ReadonlyMap<string, number>,
): boolean => {
  const opening = tokens[index]?.kind;
  if (opening !== SyntaxKind.OpenBraceToken && opening !== SyntaxKind.OpenBracketToken) {
    return false;
  }
  const closing = readFactoryTokenClose(
    tokens,
    index,
    opening,
    opening === SyntaxKind.OpenBraceToken ? SyntaxKind.CloseBraceToken : SyntaxKind.CloseBracketToken,
  );
  return (
    closing !== undefined &&
    tokens[closing + 1]?.kind === SyntaxKind.EqualsToken &&
    readFactoryDestructuredBinding(tokens, index, bindings)
  );
};

const hasStableReadFactoryBindingsStaged = (
  source: string,
  expectedDeclarations: ReadonlyMap<string, number>,
  maker: string,
  freshResults: ReadonlySet<string> = new Set(),
): boolean => {
  const tokens = tokenizeGovernedClient(source);
  const declarations = new Map<string, number>();
  const parameters = readFactoryMakerParameterRange(tokens, maker);
  for (const [index, token] of tokens.entries()) {
    if (
      readFactoryDestructuredDeclaration(tokens, index, expectedDeclarations) ||
      readFactoryDestructuredAssignment(tokens, index, expectedDeclarations) ||
      readFactoryProtectedValueAliasStaged(tokens, index, expectedDeclarations)
    ) {
      return false;
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      expectedDeclarations.has(token.value) &&
      !READ_FACTORY_MEMBER_SELECTORS.has(tokens[index - 1]?.kind ?? SyntaxKind.Unknown)
    ) {
      if (readFactoryDeclaredBinding(tokens, index)) {
        declarations.set(token.value, (declarations.get(token.value) ?? 0) + 1);
      } else if (readFactoryIllegalProtectedReference(tokens, index, parameters, freshResults)) {
        return false;
      }
    }
    if (token.kind === SyntaxKind.OpenParenToken && readFactoryShadowsParameters(tokens, index, expectedDeclarations)) {
      return false;
    }
  }
  return [...expectedDeclarations].every(([binding, count]) => (declarations.get(binding) ?? 0) === count);
};

const isNativeRuntimeTupleArgument = (source: string, element: string, argument: string): boolean =>
  /^[A-Za-z][A-Za-z0-9]*$/u.test(argument) ||
  (argument === 'Layer.empty' &&
    /^[A-Za-z][A-Za-z0-9]*:\s*Layer\.Layer<never>$/u.test(element) &&
    hasRuntimeNamedSourceImport(source, 'Layer', 'Layer', EFFECT_EDGE_MODULE) &&
    hasStableReadFactoryBindingsStaged(source, new Map([['Layer', 0]]), ''));

const cryptoReadInvocationStaged = (source: string, elements: readonly string[]) => {
  const exported = defaultExportExpression(source);
  const invocation = exported === undefined ? undefined : constInitializerStaged(source, exported);
  const maker = /^(?<name>make[A-Za-z][A-Za-z0-9]*ApiRuntime)\(/u.exec(invocation ?? '')?.groups?.['name'];
  const actualArguments =
    maker === undefined || invocation === undefined
      ? undefined
      : wholeCallArguments(invocation, new RegExp(`^${escapeRegExp(maker)}\\(`, 'u'));
  if (
    exported === undefined ||
    maker === undefined ||
    actualArguments === undefined ||
    actualArguments.length !== elements.length ||
    actualArguments.some((argument, index) => !isNativeRuntimeTupleArgument(source, elements[index] ?? '', argument)) ||
    constInitializerStaged(source, actualArguments[0] ?? '') === undefined
  ) {
    return null;
  }
  return { actualArguments, exported, invocation, maker };
};

const nativeReadLayerInjection = (
  source: string,
  factory: SourceRange,
  service: string,
  binding: string,
): NativeReadLayerInjection | undefined => {
  const tuple = cryptoReadTuple(source, factory);
  if (tuple === null) {
    return undefined;
  }
  const invocation = cryptoReadInvocationStaged(source, tuple.elements);
  const position = nativeReadTupleBinding(tuple, service, binding);
  const readProvider = invocation?.actualArguments[0];
  return position !== undefined &&
    invocation !== null &&
    readProvider !== undefined &&
    invocation.actualArguments[position.bindings.indexOf(binding)] === position.provider
    ? { ...position, factorySource: tuple.factorySource, readProvider, tuple }
    : undefined;
};

const originalPlatformImportBinding = (source: string, exported: string, modulePath: string): string | undefined => {
  const declarations = [
    ...maskComments(source).matchAll(
      new RegExp(`\\bimport\\s*\\{(?<names>[^}]+)\\}\\s*from\\s*['"]${escapeRegExp(modulePath)}['"]`, 'gu'),
    ),
  ].filter((entry) => isTopLevelCodePosition(source, entry.index));
  const candidates = declarations.flatMap((entry) =>
    (entry.groups?.['names'] ?? '').split(',').flatMap((name) => {
      const alias = new RegExp(
        `^${escapeRegExp(exported)}(?:\\s+as\\s+(?<binding>[A-Za-z_$][A-Za-z0-9_$]*))?$`,
        'u',
      ).exec(name.trim());
      return alias === null ? [] : [alias.groups?.['binding'] ?? exported];
    }),
  );
  const bindings = candidates.filter((binding) => hasRuntimeNamedSourceImport(source, binding, exported, modulePath));
  return bindings.length === 1 ? bindings[0] : undefined;
};

const nativeLayerNamespace = (source: string, expression: string): string | undefined => {
  const binding = /^(?<binding>[A-Za-z_$][A-Za-z0-9_$]*)\./u.exec(maskComments(expression).trim())?.groups?.['binding'];
  return binding !== undefined &&
    ['effect', EFFECT_EDGE_MODULE].some((modulePath) =>
      hasRuntimeNamedSourceImport(source, binding, 'Layer', modulePath),
    ) &&
    hasStableReadFactoryBindingsStaged(source, new Map([[binding, 0]]), '')
    ? binding
    : undefined;
};

export interface OwnerApprovalSourceContext {
  readonly ownerPath: string;
  readonly rootFile: string;
  readonly sources: ReadonlyMap<string, string>;
}

const hasStableApprovalValueBinding = (source: string, binding: string, declarations: number): boolean => {
  const protectedBindings = new Map([[binding, declarations]]);
  let remainder = source;
  for (const name of protectedBindings.keys()) {
    const pattern = new RegExp(
      `\\b(?:export\\s+)?const\\s+(?<alias>[A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*${escapeRegExp(name)}\\s*;`,
      'gu',
    );
    for (const match of source.matchAll(pattern)) {
      const alias = match.groups?.['alias'];
      if (alias === undefined || protectedBindings.has(alias) || !isCodePosition(source, match.index)) {
        return false;
      }
      protectedBindings.set(alias, 1);
      remainder = remainder.replace(
        match[0],
        match[0].replace(new RegExp(`=\\s*${escapeRegExp(name)}\\s*;`, 'u'), '= undefined;'),
      );
    }
  }
  return hasStableReadFactoryBindingsStaged(remainder, protectedBindings, '');
};

interface OriginalApprovalBinding {
  readonly binding: string;
  readonly context: OwnerApprovalSourceContext;
  readonly initializer: string;
  readonly source: string;
}

const originalApprovalReexport = (source: string, binding: string, context: OwnerApprovalSourceContext) => {
  const exports = [
    ...maskComments(source).matchAll(/\bexport\s*\{(?<names>[^}]+)\}\s*from\s*['"](?<file>\.\.?\/[^'"]+\.ts)['"]/gu),
  ].flatMap((entry) =>
    (entry.groups?.['names'] ?? '').split(',').flatMap((name) => {
      const parts = name
        .trim()
        .split(/\sas\s/u)
        .map((part) => part.trim());
      return parts.at(-1) === binding ? [{ file: entry.groups?.['file'] ?? '', name: parts[0] ?? '' }] : [];
    }),
  );
  const exported = exports.length === 1 ? exports[0] : undefined;
  const file =
    exported === undefined
      ? undefined
      : path.posix.normalize(path.posix.join(path.posix.dirname(context.rootFile), exported.file));
  const target = file?.startsWith(`${context.ownerPath}/`) === true ? context.sources.get(file) : undefined;
  return target === undefined || file === undefined || exported === undefined
    ? undefined
    : { binding: exported.name, context: { ...context, rootFile: file }, source: target };
};

const originalApprovalExport = (
  source: string,
  binding: string,
  context: OwnerApprovalSourceContext,
  depth = 0,
): OriginalApprovalBinding | undefined => {
  if (depth > 8) {
    return undefined;
  }
  const initializer = constInitializerStaged(source, binding);
  if (initializer !== undefined) {
    return new RegExp(`\\bexport const ${escapeRegExp(binding)}\\b`, 'u').test(maskComments(source)) &&
      hasStableApprovalValueBinding(source, binding, 1)
      ? { binding, context, initializer, source }
      : undefined;
  }
  const reexported = originalApprovalReexport(source, binding, context);
  return reexported === undefined
    ? undefined
    : originalApprovalExport(reexported.source, reexported.binding, reexported.context, depth + 1);
};

const originalApprovalProvisionInput = (source: string, provision: string): string | undefined => {
  const layer = nativeLayerNamespace(source, provision);
  const args =
    layer === undefined ? undefined : wholeCallArguments(provision, new RegExp(`^${layer}\\.provide\\(`, 'u'), true);
  return args?.length === 1 ? args[0] : undefined;
};

const originalApprovalServiceKey = (source: string, reference: string, before: number): string | undefined => {
  const tokens = tokenizeGovernedClient(reference);
  if (tokens.length === 1 && tokens[0]?.kind === SyntaxKind.StringLiteral) {
    return tokens[0].value;
  }
  if (
    tokens.length !== 1 ||
    tokens[0]?.kind !== SyntaxKind.Identifier ||
    !hasStableReadFactoryBindingsStaged(source, new Map([[reference, 1]]), '')
  ) {
    return undefined;
  }
  const declaration = new RegExp(`\\bconst\\s+${escapeRegExp(reference)}\\b`, 'u').exec(maskNonCode(source));
  if (declaration === null || declaration.index >= before) {
    return undefined;
  }
  const initializer = constInitializerStaged(source, reference);
  const literal = initializer === undefined ? [] : tokenizeGovernedClient(initializer);
  return literal.length === 1 && literal[0]?.kind === SyntaxKind.StringLiteral ? literal[0].value : undefined;
};

const hasDisjointOwnerServiceDeclaration = (
  target: string,
  name: string,
  context: OwnerApprovalSourceContext,
  exported: boolean,
  depth = 0,
): boolean => {
  if (depth > 8) {
    return false;
  }
  const modifier = exported ? String.raw`export\s+` : String.raw`(?:export\s+)?`;
  const declaration = new RegExp(
    `\\b${modifier}class\\s+${escapeRegExp(name)}\\s+extends\\s+Context\\.Service<`,
    'u',
  ).exec(maskComments(target));
  if (declaration === null) {
    const reexported = originalApprovalReexport(target, name, context);
    return (
      reexported !== undefined &&
      hasDisjointOwnerServiceDeclaration(reexported.source, reexported.binding, reexported.context, true, depth + 1)
    );
  }
  const identifier = />\s*\(\)\s*\(\s*(?<key>['"][^'"]+['"]|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,\s*)?\)\s*\{\s*\}/u.exec(
    target.slice(declaration.index),
  )?.groups?.['key'];
  const key = identifier === undefined ? undefined : originalApprovalServiceKey(target, identifier, declaration.index);
  return (
    key?.startsWith(`@app/${path.posix.basename(context.ownerPath)}/`) === true &&
    hasRuntimeNamedSourceImport(target, 'Context', 'Context', 'effect') &&
    hasStableReadFactoryBindingsStaged(
      target,
      new Map([
        [name, 1],
        ['Context', 0],
      ]),
      '',
    )
  );
};

const hasDisjointOwnerServiceTag = (source: string, tag: string, context: OwnerApprovalSourceContext): boolean => {
  const imported = namedSourceImport(source, tag);
  if (imported !== undefined && !imported.modulePath.startsWith('.')) {
    return false;
  }
  const file =
    imported?.modulePath.startsWith('.') === true
      ? path.posix.normalize(path.posix.join(path.posix.dirname(context.rootFile), imported.modulePath))
      : context.rootFile;
  if (!file.startsWith(`${context.ownerPath}/`)) {
    return false;
  }
  const target = imported === undefined ? source : context.sources.get(file);
  const name = imported?.imported ?? tag;
  if (
    target === undefined ||
    !hasStableReadFactoryBindingsStaged(source, new Map([[tag, imported === undefined ? 1 : 0]]), '')
  ) {
    return false;
  }
  return hasDisjointOwnerServiceDeclaration(target, name, { ...context, rootFile: file }, imported !== undefined);
};

export const callbackReturnedExpressionStaged = (handlerSource: string): string | undefined => {
  const structure = maskNonCode(handlerSource);
  const arrow = firstTopLevelSeparator(structure, '=', 0, structure.length, true);
  if (arrow === undefined || handlerSource.slice(arrow, arrow + 2) !== '=>') {
    return undefined;
  }
  const body = handlerSource.slice(arrow + 2).trim();
  if (!body.startsWith('{')) {
    return body;
  }
  const bodyStructure = maskNonCode(body);
  const returns = [...bodyStructure.matchAll(/\breturn\s+/gu)].filter(
    (match) => match.index !== undefined && codeDepthBeforePosition(body, match.index) === 1,
  );
  const finalReturn = returns.at(-1);
  if (finalReturn?.index === undefined) {
    return undefined;
  }
  const returned = body.slice(finalReturn.index + finalReturn[0].length);
  const statementEnd = firstTopLevelSeparator(maskNonCode(returned), ';');
  return (statementEnd === undefined ? returned : returned.slice(0, statementEnd)).trim();
};

const STRING_LIKE_LITERALS: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
]);

const approvalGroupLiteralCount = (source: string): number =>
  tokenizeGovernedClient(source).filter(
    (token) => STRING_LIKE_LITERALS.has(token.kind) && token.value === OWNER_ACTION_APPROVAL_PUBLICATION.group,
  ).length;

export const nativeApprovalHandlerRange = (source: string): SourceRange | undefined => {
  if (approvalGroupLiteralCount(source) !== 1) {
    return undefined;
  }
  const groups = [
    ...maskComments(source).matchAll(
      new RegExp(
        `\\bHttpApiBuilder\\.group\\s*\\(\\s*[A-Za-z_$][A-Za-z0-9_$]*\\s*,\\s*['"]${OWNER_ACTION_APPROVAL_PUBLICATION.group}['"]`,
        'gu',
      ),
    ),
  ];
  const call = groups.length === 1 ? groups[0] : undefined;
  const opening = call === undefined ? undefined : source.indexOf('(', call.index);
  const closing = opening === undefined ? undefined : matchingDelimiterEnd(source, opening, '(', ')');
  const pipe = closing === undefined ? undefined : /^\s*\.pipe\s*\(/u.exec(source.slice(closing + 1));
  const pipeOpening =
    closing === undefined || pipe === null || pipe === undefined ? undefined : closing + 1 + pipe[0].length - 1;
  const pipeClosing = pipeOpening === undefined ? undefined : matchingDelimiterEnd(source, pipeOpening, '(', ')');
  return call === undefined || pipeClosing === undefined
    ? undefined
    : {
        end: pipeClosing + 1,
        start: call.index,
        value: source.slice(call.index, pipeClosing + 1),
      };
};

const hasMountedApprovalSibling = (sharedApi: string, source: string, range: SourceRange): boolean => {
  const expectedApi = governedApiBinding(sharedApi);
  const slot = generatedSlotRange(source, GOVERNED_HANDLER_LAYER_SLOT_START, GOVERNED_HANDLER_LAYER_SLOT_END);
  if (
    expectedApi === undefined ||
    slot === undefined ||
    !slotIsInsideMountedLayer(source, GOVERNED_HANDLER_LAYER_SLOT_START, GOVERNED_HANDLER_LAYER_SLOT_END, expectedApi)
  ) {
    return false;
  }
  const merges = [
    ...maskComments(source)
      .slice(0, slot.markerStart)
      .matchAll(/(?:export\s+)?const\s+[A-Za-z][A-Za-z0-9]*\s*=\s*(?:GovernedReadLayer|Layer)\.mergeAll\(/gu),
  ].filter((match) => codeDepthAtPosition(source, match.index) === slot.depth - 1);
  const merge = merges.at(-1);
  const opening = merge === undefined ? undefined : source.indexOf('(', merge.index);
  const closing = opening === undefined ? undefined : matchingDelimiterEnd(source, opening, '(', ')');
  return (
    opening !== undefined &&
    closing !== undefined &&
    range.start > opening &&
    range.end < closing &&
    codeDepthAtPosition(source, range.start) === slot.depth &&
    (range.end < slot.markerStart || range.start > slot.markerEnd + GOVERNED_HANDLER_LAYER_SLOT_END.length)
  );
};

const hasOriginalApprovalMiddleware = (source: string, provision: string): boolean => {
  const input = originalApprovalProvisionInput(source, provision);
  return (
    input !== undefined &&
    hasRuntimeNamedSourceImport(
      source,
      input,
      'OwnerActionApprovalSchemaErrorLive',
      OWNER_ACTION_APPROVAL_PUBLICATION.handlerModule,
    ) &&
    hasStableReadFactoryBindingsStaged(source, new Map([[input, 0]]), '')
  );
};

const originalApprovalHandlerProvider = (source: string, transforms: readonly string[]): string | undefined =>
  transforms.length === 2 && hasOriginalApprovalMiddleware(source, transforms[0] ?? '')
    ? originalApprovalProvisionInput(source, transforms[1] ?? '')
    : undefined;

interface OwnerApprovalHandlerBindings {
  readonly approve: string;
  readonly inspect: string;
}

const callsApprovalHandlersOnlyInGroup = (
  source: string,
  handlers: OwnerApprovalHandlerBindings,
  range: SourceRange,
): boolean =>
  [handlers.approve, handlers.inspect].every((binding) => {
    const calls = [...maskComments(source).matchAll(new RegExp(`\\b${escapeRegExp(binding)}\\s*\\(`, 'gu'))];
    return calls.length === 1 && (calls[0]?.index ?? -1) > range.start && (calls[0]?.index ?? -1) < range.end;
  });

interface OwnerApprovalGroupMount {
  readonly auth: string;
  readonly receivingApi: string;
}

const ownerApprovalGroupMount = (
  source: string,
  handlers: OwnerApprovalHandlerBindings,
  base: string,
  api: string,
): OwnerApprovalGroupMount | undefined => {
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const args = wholeCallArguments(base, /^HttpApiBuilder\.group\(/u, true);
  const [receivingApi, group, build] = args?.length === 3 ? args : [];
  const auth =
    /\.handle\(\s*['"]approve['"]\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*\(\s*(?<auth>[A-Za-z_$][A-Za-z0-9_$]*)\s*\)/u.exec(
      build ?? '',
    )?.groups?.['auth'];
  if (receivingApi === undefined || group === undefined || build === undefined || auth === undefined) {
    return undefined;
  }
  const authImport = namedSourceImport(source, auth);
  return hasExactSourceTokens(tokenizeGovernedClient(group), `'${contract.group}'`) &&
    hasExactSourceTokens(
      tokenizeGovernedClient(build),
      `(handlers) => handlers.handle('approve', ${handlers.approve}(${auth})).handle('inspect', ${handlers.inspect}(${auth}))`,
    ) &&
    hasRuntimeNamedSourceImport(source, 'HttpApiBuilder', 'HttpApiBuilder', EFFECT_EDGE_MODULE) &&
    hasRuntimeNamedSourceImport(source, receivingApi, api, OWNER_SHARED_API_MODULE) &&
    authImport?.imported === 'authenticateOperationPrincipal' &&
    authImport.modulePath === ACTION_PRINCIPAL_MODULE
    ? { auth, receivingApi }
    : undefined;
};

const hasOriginalApprovalHandler = (
  source: string,
  handlers: OwnerApprovalHandlerBindings,
  range: SourceRange,
  api: string,
): boolean => {
  const pipeline = outputPipeExpression(range.value);
  const mount = pipeline === undefined ? undefined : ownerApprovalGroupMount(source, handlers, pipeline.base, api);
  const provider = pipeline === undefined ? undefined : originalApprovalHandlerProvider(source, pipeline.transforms);
  return (
    mount !== undefined &&
    callsApprovalHandlersOnlyInGroup(source, handlers, range) &&
    // The group runs on the owner's Action runtime, the one every generated Action is mounted with; the type of the
    // assembled runtime proves it provides the approvals the handlers require.
    provider === 'governedActionRuntimeLive' &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [handlers.approve, 0],
        [handlers.inspect, 0],
        ['HttpApiBuilder', 0],
        [mount.auth, 0],
        [mount.receivingApi, 0],
      ]),
      '',
    )
  );
};

export type OwnerActionApprovalMount =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'mounted' };

interface SourceDepthAnalysisStaged {
  readonly code: string;
  codePositions: Uint8Array | null;
  readonly comments: string;
  readonly prefixDepths: Int32Array;
}

const sourceDepthAnalysesStaged = new Map<string, SourceDepthAnalysisStaged>();

const sourceDepthAnalysisStaged = (source: string): SourceDepthAnalysisStaged => {
  const cached = sourceDepthAnalysesStaged.get(source);
  if (cached !== undefined) {
    return cached;
  }
  const code = maskNonCode(source);
  const prefixDepths = new Int32Array(code.length + 1);
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const character = code.charAt(index);
    if ('{(['.includes(character)) {
      depth += 1;
    } else if ('})]'.includes(character)) {
      depth -= 1;
    }
    prefixDepths[index + 1] = depth;
  }
  if (sourceDepthAnalyses.size >= MAX_SOURCE_DEPTH_ANALYSES) {
    const oldest = sourceDepthAnalyses.keys().next().value;
    if (oldest !== undefined) {
      sourceDepthAnalyses.delete(oldest);
    }
  }
  const analysis: SourceDepthAnalysisStaged = {
    code,
    codePositions: null,
    comments: maskNonCode(source, true),
    prefixDepths,
  };
  sourceDepthAnalysesStaged.set(source, analysis);
  return analysis;
};

const isAnalyzedCodePosition = (source: string, target: number): boolean => {
  if (!Number.isInteger(target) || target < 0) {
    return isCodePosition(source, target);
  }
  const analysis = sourceDepthAnalysisStaged(source);
  analysis.codePositions ??= codePositions(source);
  return analysis.codePositions[Math.min(target, source.length)] === 1;
};

const generatedSlotRangeStaged = (
  source: string,
  startMarker: string,
  endMarker: string,
): GeneratedSlotRange | undefined => {
  const markerStart = source.indexOf(startMarker);
  const markerEnd = source.indexOf(endMarker);
  const depth = markerStart === -1 ? undefined : codeDepthBeforePosition(source, markerStart);
  if (
    markerStart === -1 ||
    markerEnd <= markerStart ||
    depth === undefined ||
    !isAnalyzedCodePosition(source, markerStart) ||
    !isAnalyzedCodePosition(source, markerEnd) ||
    codeDepthBeforePosition(source, markerEnd) !== depth ||
    source.includes(startMarker, markerStart + startMarker.length) ||
    source.includes(endMarker, markerEnd + endMarker.length)
  ) {
    return undefined;
  }
  return {
    bodyEnd: markerEnd,
    bodyStart: markerStart + startMarker.length,
    depth,
    markerEnd,
    markerStart,
  };
};

const assignedExpressionRangeStaged = (source: string, declaration: RegExp): SourceRange | undefined => {
  const code = maskComments(source);
  const structure = sourceDepthAnalysisStaged(source).code;
  const flags = declaration.flags.includes('g') ? declaration.flags : `${declaration.flags}g`;
  const declarations = [...structure.matchAll(new RegExp(declaration.source, flags))].filter(
    (candidate) => candidate.index !== undefined && isTopLevelCodePosition(source, candidate.index),
  );
  if (declarations.length !== 1) {
    return undefined;
  }
  const [match] = declarations;
  if (match?.index === undefined) {
    return undefined;
  }
  const start = match.index + match[0].length;
  const index = firstTopLevelSeparator(structure, ';', start);
  if (index === undefined) {
    return undefined;
  }
  const value = code.slice(start, index);
  const valueStart = start + value.length - value.trimStart().length;
  const valueEnd = start + value.trimEnd().length;
  return {
    end: valueEnd,
    start: valueStart,
    value: code.slice(valueStart, valueEnd),
  };
};

const apiStatementEndStaged = (source: string, start: number): number | undefined => {
  const semicolon = firstTopLevelSeparator(maskNonCode(source), ';', start);
  const nextExport = [...maskComments(source).matchAll(/\bexport\s/gu)].find(
    (match) => match.index > start && isTopLevelCodePosition(source, match.index),
  )?.index;
  if (semicolon === undefined) {
    return nextExport;
  }
  return nextExport === undefined ? semicolon : Math.min(semicolon, nextExport);
};

const governedSharedApiRootStaged = (source: string): SourceRange | undefined => {
  const binding = governedApiBinding(source);
  const apiRoot =
    binding === undefined
      ? undefined
      : assignedExpressionRangeStaged(source, new RegExp(governedApiDeclarationPrefix(escapeRegExp(binding)), 'u'));
  const slot = generatedSlotRangeStaged(source, GOVERNED_API_SLOT_START, GOVERNED_API_SLOT_END);
  if (apiRoot === undefined || slot === undefined) {
    return undefined;
  }
  const statementEnd = apiStatementEndStaged(source, apiRoot.start);
  if (statementEnd === undefined) {
    return undefined;
  }
  const additions = maskNonCode(source.slice(slot.bodyStart, slot.bodyEnd), true).trim();
  const trailing = maskComments(
    source.slice(slot.markerEnd + GOVERNED_API_SLOT_END.length, statementEnd).replace(/^;(?=\r?\n)/u, ''),
  ).trim();
  // The composed API is closed exactly once, after every generated addition.
  const closedTail = trailing.replaceAll(/\s+/gu, ' ');
  const closing = GOVERNED_HTTP_API_CLOSING_ANNOTATION;
  const hasStableIdentityTail =
    closedTail === `${closing} .pipe(${GOVERNED_HTTP_API_IDENTITY_ALIAS})` &&
    hasExactValueImport(source, `identity as ${GOVERNED_HTTP_API_IDENTITY_ALIAS}`, 'effect', true);
  return /^(?:\.addHttpApi\([A-Za-z][A-Za-z0-9]*\)\s*)*$/u.test(additions) &&
    (closedTail === `${closing} .pipe(identity)` ||
      hasStableIdentityTail ||
      hasClosedHeaderParseTail(source, closedTail, closing))
    ? apiRoot
    : undefined;
};

const hasNativeReadLayerProvider = (source: string, provider: string, native: string, modulePath: string): boolean => {
  const initializer = constInitializerStaged(source, provider);
  const pipeline = initializer === undefined ? undefined : outputPipeExpression(initializer);
  return (
    pipeline?.base === native &&
    pipeline.transforms.length > 0 &&
    pipeline.transforms.every(isOutputSafeLayerTransform) &&
    hasRuntimeNamedSourceImport(source, native, native, modulePath) &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [native, 0],
        [provider, 1],
      ]),
      '',
    )
  );
};

const hasNativeReadRuntimeProvider = (source: string, binding: string): boolean => {
  const initializer = constInitializerStaged(source, binding);
  const pipeline = initializer === undefined ? undefined : outputPipeExpression(initializer);
  const native = /^(?<binding>makeReadRuntimeLive|GovernedMakeReadRuntimeLive)\(/u.exec(pipeline?.base ?? '')?.groups?.[
    'binding'
  ];
  return (
    native !== undefined &&
    pipeline !== undefined &&
    isWholeCallExpression(pipeline.base, new RegExp(`^${escapeRegExp(native)}\\(`, 'u')) &&
    hasRuntimeNamedSourceImport(source, native, 'makeReadRuntimeLive', CORE_RUNTIME_MODULE) &&
    pipeline.transforms.every(isOutputSafeLayerTransform) &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [native, 0],
        [binding, 1],
      ]),
      '',
    )
  );
};

const nativeReadGateMerge = (
  source: string,
  factory: SourceRange,
):
  | {
      readonly body: string;
      readonly gate: string;
      readonly injected: NativeReadLayerInjection;
      readonly runtime: string;
    }
  | undefined => {
  const factorySource = source.slice(factory.start, factory.end);
  const merge =
    /const governedReadRuntimeLive\s*=\s*Layer\.mergeAll\((?<runtime>[A-Za-z][A-Za-z0-9]*),\s*(?<gate>[A-Za-z][A-Za-z0-9]*)\)\s*;/u.exec(
      maskNonCode(factorySource),
    );
  const runtime = merge?.groups?.['runtime'];
  const gate = merge?.groups?.['gate'];
  const injected =
    gate === undefined ? undefined : nativeReadLayerInjection(source, factory, 'AccessDecisionGate', gate);
  const slot = generatedSlotRange(factorySource, GOVERNED_HANDLER_LAYER_SLOT_START, GOVERNED_HANDLER_LAYER_SLOT_END);
  const returns = [...maskNonCode(factorySource).matchAll(/\breturn\b/gu)];
  const returned = returns.length === 1 ? returns[0] : undefined;
  if (
    runtime === undefined ||
    gate === undefined ||
    injected === undefined ||
    merge === null ||
    merge.index === undefined ||
    slot === undefined ||
    returned?.index === undefined ||
    injected.bindings[0] !== runtime ||
    !hasCryptoReadDominance(factorySource, injected.injection.index, merge.index, slot, returned.index)
  ) {
    return undefined;
  }
  const body = factorySource.slice(injected.tuple.signature[0].length).replace(injected.injection[0], '');
  return { body, gate, injected, runtime };
};

const hasGateMergedReadInjection = (source: string, factory: SourceRange): boolean => {
  const merge = nativeReadGateMerge(source, factory);
  if (merge === undefined) {
    return false;
  }
  const { body, gate, injected, runtime } = merge;
  const gateType = namedSourceImport(source, 'AccessDecisionGate', true);
  return (
    hasRuntimeNamedSourceImport(source, 'Layer', 'Layer', EFFECT_EDGE_MODULE) &&
    hasRuntimeNamedSourceImport(source, 'GovernedReadLayer', 'Layer', 'effect') &&
    gateType?.imported === 'AccessDecisionGate' &&
    gateType.modulePath === `${CORE_RUNTIME_MODULE}/access/enforcement` &&
    hasNativeReadRuntimeProvider(source, injected.readProvider) &&
    hasNativeReadLayerProvider(
      source,
      injected.provider,
      'AccessDecisionLive',
      `${CORE_RUNTIME_MODULE}/actions/runtime-wiring`,
    ) &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        ['Layer', 0],
        ['GovernedReadLayer', 0],
        ['AccessDecisionGate', 0],
      ]),
      '',
    ) &&
    hasStableReadFactoryBindingsStaged(
      body,
      new Map([
        [runtime, 0],
        [gate, 0],
        ['governedReadRuntimeLive', 1],
        [injected.tuple.args, 0],
      ]),
      '',
    )
  );
};

const hasBalancedArrowCallbackStaged = (source: string): boolean => {
  let candidate = maskComments(source)
    .replace(/^async\s+/u, '')
    .trim();
  if (candidate.startsWith('<')) {
    const closing = matchingDelimiterEnd(candidate, 0, '<', '>');
    if (closing === undefined) {
      return false;
    }
    candidate = candidate.slice(closing + 1).trim();
  }
  if (!candidate.startsWith('(')) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*\s*=>/u.test(candidate);
  }
  const closing = matchingDelimiterEnd(candidate, 0, '(', ')');
  if (closing === undefined) {
    return false;
  }
  const suffix = candidate.slice(closing + 1).trim();
  if (suffix.startsWith('=>')) {
    return true;
  }
  const arrow = firstTopLevelSeparator(maskNonCode(suffix), '=', 0, suffix.length, true);
  return suffix.startsWith(':') && arrow !== undefined && suffix.slice(arrow, arrow + 2) === '=>';
};

const TYPED_RUNTIME_FACTORY_DECLARATION_STAGED = String.raw`\s*:\s*(?<type>\(\s*\.\.\.[A-Za-z][A-Za-z0-9]*:\s*[A-Za-z][A-Za-z0-9]*\s*\)\s*=>\s*[A-Za-z][A-Za-z0-9]*)\s*=\s*`;

const runtimeFactoryDeclarationStaged = (source: string, factory: string): RuntimeFactoryRange | undefined => {
  const untypedDeclaration = new RegExp(`export const ${escapeRegExp(factory)}\\s*=\\s*`, 'u');
  const typedDeclaration = new RegExp(
    `export const ${escapeRegExp(factory)}${TYPED_RUNTIME_FACTORY_DECLARATION_STAGED}`,
    'u',
  );
  const untyped = assignedExpressionRangeStaged(source, untypedDeclaration);
  const typed = assignedExpressionRangeStaged(source, typedDeclaration);
  const declarationType =
    typed === undefined ? undefined : typedDeclaration.exec(sourceDepthAnalysisStaged(source).code)?.groups?.['type'];
  const range = typed ?? untyped;
  return range === undefined || (typed !== undefined && (untyped !== undefined || declarationType === undefined))
    ? undefined
    : { ...range, declarationType };
};

const exportedRuntimeFactoryStaged = (source: string): RuntimeFactoryRange | undefined => {
  const exported = defaultExportExpression(source);
  if (exported === undefined || !/^[A-Za-z][A-Za-z0-9]*$/u.test(exported)) {
    return undefined;
  }
  const runtimeInitializer = constInitializerStaged(source, exported);
  const factory = /^(?<factory>[A-Za-z_$][A-Za-z0-9_$]*)\s*\(/u.exec(runtimeInitializer ?? '')?.groups?.['factory'];
  const factoryExpression = factory === undefined ? undefined : runtimeFactoryDeclarationStaged(source, factory);
  if (factoryExpression === undefined || runtimeInitializer === undefined || factory === undefined) {
    return undefined;
  }
  const argumentsList = wholeCallArguments(
    runtimeInitializer,
    new RegExp(`^${escapeRegExp(factory)}\\s*\\(`, 'u'),
    true,
  );
  if (argumentsList === undefined) {
    return undefined;
  }
  // A zero-argument root must execute a genuine local zero-argument expression factory. A matching
  // unused factory, a default export of the factory itself, or an unbound call proves no mounted runtime.
  const factoryCode = maskNonCode(factoryExpression.value);
  const parametersEnd = factoryCode.startsWith('(') ? matchingDelimiterEnd(factoryCode, 0, '(', ')') : undefined;
  const zeroArgumentFactory =
    parametersEnd !== undefined &&
    factoryCode.slice(1, parametersEnd).trim() === '' &&
    hasBalancedArrowCallbackStaged(factoryExpression.value);
  if ((argumentsList.length === 0) !== zeroArgumentFactory) {
    return undefined;
  }
  return factoryExpression;
};

const codeDepthAtPositionStaged = (source: string, target: number): number | undefined =>
  isAnalyzedCodePosition(source, target) ? codeDepthBeforePosition(source, target) : undefined;

const hasInjectedGovernedReadRuntimeStaged = (source: string): boolean => {
  const factory = exportedRuntimeFactoryStaged(source);
  if (factory === undefined) {
    return false;
  }
  const code = maskNonCode(factory.value);
  // The generated binding may be the first explicitly typed injection in an owner runtime
  // factory. Its caller and mounted layers are checked separately, and TS checks the layer type.
  const injection = /const\s+\[\s*governedReadRuntimeLive,[\w,\s]+\]\s*=\s*(?<args>[A-Za-z][A-Za-z0-9]*)\s*;/u.exec(
    code,
  );
  const args = injection?.groups?.['args'];
  if (
    args === undefined ||
    injection?.index === undefined ||
    codeDepthAtPositionStaged(factory.value, injection.index) !== 1
  ) {
    return false;
  }
  // A typed declaration carries the rest tuple type; its inferred `(...args) =>` parameters must bind the same rest.
  const type =
    factory.declarationType === undefined
      ? new RegExp(`\\.\\.\\.${escapeRegExp(args)}:\\s*(?<type>[A-Za-z][A-Za-z0-9]*)`, 'u').exec(code)?.groups?.['type']
      : runtimeRestTupleType(factory, args);
  return (
    type !== undefined &&
    new RegExp(
      `type ${escapeRegExp(type)}\\s*=\\s*readonly\\s*\\[\\s*readRuntime:\\s*Layer\\.Layer<\\s*ReadRuntime\\s*[,>]`,
      'u',
    ).test(maskNonCode(source)) &&
    effectBffDefinition(source) !== undefined
  );
};

const GATEWAY_REDEMPTION_MODULE = './auth/gateway-assertion-redemption.ts';

const nativeCryptoGatewayOutput = (source: string, provider: string): string | undefined => {
  const initializer = constInitializerStaged(source, provider);
  const pipeline = initializer === undefined ? undefined : outputPipeExpression(initializer);
  const native = pipeline?.base;
  const imported = native === undefined ? undefined : namedSourceImport(source, native);
  return pipeline !== undefined &&
    native !== undefined &&
    imported?.modulePath === GATEWAY_REDEMPTION_MODULE &&
    imported.imported === 'GatewayAssertionRedemptionLive' &&
    pipeline.transforms.every((transform) => isWholeCallExpression(transform, /^Layer\.provide\(/u)) &&
    hasRuntimeNamedSourceImport(source, 'Layer', 'Layer', EFFECT_EDGE_MODULE) &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [native, 0],
        [provider, 1],
        ['Layer', 0],
      ]),
      '',
    )
    ? native
    : undefined;
};

const cryptoReadImportedArgument = (
  source: string,
  element: string,
  argument: string,
  index: number,
): string | false | undefined => {
  if (index === 0) {
    return undefined;
  }
  if (constInitializerStaged(source, argument) !== undefined) {
    return /^[A-Za-z][A-Za-z0-9]*:\s*Layer\.Layer<\s*GatewayAssertionRedemptionService\s*[,>]/u.test(element)
      ? (nativeCryptoGatewayOutput(source, argument) ?? false)
      : undefined;
  }
  const imported = namedSourceImport(source, argument);
  return /^[A-Za-z][A-Za-z0-9]*:\s*Layer\.Layer<\s*GatewayAssertionRedemptionService\s*>$/u.test(element) &&
    imported?.imported === 'GatewayAssertionRedemptionLive' &&
    imported.modulePath === GATEWAY_REDEMPTION_MODULE
    ? argument
    : false;
};

const cryptoReadImportedArgumentsStaged = (
  source: string,
  elements: readonly string[],
  actualArguments: readonly string[],
) => {
  const importedArguments = new Set<string>();
  for (const [index, argument] of actualArguments.entries()) {
    const native = cryptoReadImportedArgument(source, elements[index] ?? '', argument, index);
    if (native === false) {
      return null;
    }
    if (native !== undefined) {
      importedArguments.add(native);
    }
  }
  return importedArguments;
};

const hasCryptoReadImportsStaged = (source: string, importedArguments: ReadonlySet<string>): boolean => {
  // Local binding -> [module, exported name].
  const expectedImports = new Map([
    ['Layer', [EFFECT_EDGE_MODULE, 'Layer']],
    ['GovernedReadLayer', ['effect', 'Layer']],
    ['nodeCryptoLayer', [NODE_CRYPTO_MODULE, 'layer']],
    ['ReadRuntime', [CORE_RUNTIME_MODULE, 'ReadRuntime']],
  ]);
  if (importedArguments.size > 0) {
    expectedImports.set('GatewayAssertionRedemptionService', [
      CORE_RUNTIME_MODULE,
      'GatewayAssertionRedemptionService',
    ]);
  }
  for (const [binding, [modulePath, original]] of expectedImports) {
    const typeOnly = binding === 'ReadRuntime' || binding === 'GatewayAssertionRedemptionService';
    const imported = namedSourceImport(source, binding, typeOnly);
    if (
      imported === undefined ||
      imported.modulePath !== modulePath ||
      imported.imported !== original ||
      (typeOnly && !imported.typeOnly)
    ) {
      return false;
    }
  }
  return true;
};

const withoutNativeGatewayOutputInitializers = (
  source: string,
  remaining: string,
  importedArguments: ReadonlySet<string>,
): string => {
  let result = remaining;
  for (const candidate of maskNonCode(source).matchAll(/\bconst\s+(?<provider>[A-Za-z][A-Za-z0-9]*)\s*=/gu)) {
    const provider = candidate.groups?.['provider'];
    const native = provider === undefined ? undefined : nativeCryptoGatewayOutput(source, provider);
    const initializer = provider === undefined ? undefined : constInitializerStaged(source, provider);
    if (native !== undefined && importedArguments.has(native) && initializer !== undefined) {
      result = result.replace(initializer, 'ignoredNativeGatewayProvider');
    }
  }
  return result;
};

const cryptoReadRemainingSourceStaged = (
  source: string,
  factorySource: string,
  signature: string,
  injection: string,
  merge: string,
  tupleIndex: number,
  closing: number,
  importedArguments: ReadonlySet<string>,
  maker: string,
  invocation: string | undefined,
  exported: string,
) => {
  // Remove only the declarations and imports whose identities and exact roles were proved.
  let remaining = source.replace(
    factorySource,
    factorySource.replace(signature, '()').replace(injection, '').replace(merge, ''),
  );
  remaining = remaining.slice(0, tupleIndex) + ' '.repeat(closing + 1 - tupleIndex) + remaining.slice(closing + 1);
  let invalidImport = false;
  remaining = remaining.replaceAll(
    /^[ \t]*import\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"][^'"]+['"];?/gmu,
    (declaration) => {
      const values = declaration.slice(declaration.indexOf('{') + 1, declaration.indexOf('}'));
      for (const entry of values.split(',').map((value) => value.trim())) {
        if (
          /^GatewayAssertionRedemptionLive\b/u.test(entry) &&
          ![...importedArguments].some(
            (argument) =>
              entry ===
              (argument === 'GatewayAssertionRedemptionLive'
                ? argument
                : `GatewayAssertionRedemptionLive as ${argument}`),
          )
        ) {
          invalidImport = true;
        }
        if (
          /^(?:type\s+)?(?:Layer|layer|ReadRuntime)\b/u.test(entry) &&
          !/^(?:Layer|Layer as GovernedReadLayer|layer as nodeCryptoLayer|(?:type )?ReadRuntime)$/u.test(entry)
        ) {
          invalidImport = true;
        }
      }
      return ' '.repeat(declaration.length);
    },
  );
  if (invalidImport) {
    return null;
  }
  // Only proved native gateway default initializers lose their original roles in this view.
  remaining = withoutNativeGatewayOutputInitializers(source, remaining, importedArguments);
  remaining = remaining.replace(
    new RegExp(`export const ${escapeRegExp(maker)}\\s*=`, 'u'),
    'export const ignoredFactory =',
  );
  remaining = remaining.replace(invocation ?? '', 'ignoredFactory()');
  remaining = remaining.replace(new RegExp(`const ${escapeRegExp(exported)}\\s*=`, 'u'), 'const ignoredRuntime =');
  remaining = remaining.replace(new RegExp(`export default ${escapeRegExp(exported)}\\s*;`, 'u'), '');
  return remaining;
};

const isCryptoReadProtectedReferenceStaged = (
  tokens: readonly ReadFactoryToken[],
  index: number,
  parent: number | undefined,
): boolean => {
  const token = tokens[index];
  if (token === undefined) {
    return false;
  }
  if (
    tokens[index - 1]?.kind === SyntaxKind.DotToken ||
    tokens[index - 1]?.kind === SyntaxKind.QuestionDotToken ||
    tokens[index - 1]?.kind === SyntaxKind.NewKeyword
  ) {
    return false;
  }
  const member = tokens[index + 2]?.value;
  const call = tokens[index + 3]?.kind === SyntaxKind.OpenParenToken;
  if (token.value === 'Layer' || token.value === 'GovernedReadLayer') {
    return isCryptoReadLayerReference(tokens, index, token, member, call);
  }
  if (token.value === 'nodeCryptoLayer' || token.value === 'governedReadRuntimeLive') {
    return isCryptoReadLayerArgument(tokens, index, parent);
  }
  return false;
};

const hasClosedCryptoReadReferencesStaged = (remaining: string, protectedNames: ReadonlySet<string>): boolean => {
  const tokens = tokenizeGovernedClient(remaining);
  const stack: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind === SyntaxKind.CloseParenToken) {
      stack.pop();
    }
    if (
      token.kind === SyntaxKind.Identifier &&
      protectedNames.has(token.value) &&
      !isCryptoReadProtectedReferenceStaged(tokens, index, stack.at(-1))
    ) {
      return false;
    }
    if (token.kind === SyntaxKind.OpenParenToken) {
      stack.push(index);
    }
  }
  return true;
};

const hasCryptoMergedReadInjectionStaged = (source: string, factory: SourceRange): boolean => {
  const tuple = cryptoReadTuple(source, factory);
  if (tuple === null) {
    return false;
  }
  const binding = cryptoReadBinding(tuple.factorySource, tuple.args);
  if (binding === null) {
    return false;
  }
  const invocation = cryptoReadInvocationStaged(source, tuple.elements);
  if (invocation === null) {
    return false;
  }
  const importedArguments = cryptoReadImportedArgumentsStaged(source, tuple.elements, invocation.actualArguments);
  if (importedArguments === null) {
    return false;
  }
  const protectedNames = cryptoReadProtectedNames(
    tuple.args,
    binding.local,
    tuple.tupleType,
    invocation.maker,
    invocation.exported,
    importedArguments,
  );
  if (protectedNames === null || !hasCryptoReadImportsStaged(source, importedArguments)) {
    return false;
  }
  const remaining = cryptoReadRemainingSourceStaged(
    source,
    tuple.factorySource,
    tuple.signature[0],
    binding.injection,
    binding.merge,
    tuple.tupleIndex,
    tuple.closing,
    importedArguments,
    invocation.maker,
    invocation.invocation,
    invocation.exported,
  );
  return remaining !== null && hasClosedCryptoReadReferencesStaged(remaining, protectedNames);
};

const executesExportedRuntimeFactoryStaged = (source: string): boolean => {
  const exported = defaultExportExpression(source);
  if (exported === undefined || !/^[A-Za-z][A-Za-z0-9]*$/u.test(exported)) {
    return false;
  }
  return /^[A-Za-z_$][A-Za-z0-9_$]*\s*\(/u.test(constInitializerStaged(source, exported) ?? '');
};

const hasGovernedHandlerRootStaged = (source: string, backendRegistration?: string): boolean => {
  if (!hasBoundOwnerRuntimeConstructors(source, backendRegistration)) {
    return false;
  }
  const factory = exportedRuntimeFactoryStaged(source);
  // A root whose default export executes a factory call must prove that exact zero-argument factory.
  // When that proof fails (unbound arguments or parameters), it cannot borrow the legacy module-root path below.
  if (factory === undefined && executesExportedRuntimeFactoryStaged(source)) {
    return false;
  }
  const factoryCode = factory === undefined ? '' : maskNonCode(factory.value);
  // Main's typed declaration (`export const f: (...args: T) => R = (...args) => …`) is a typed rest factory too.
  const typedRest =
    factory?.declarationType !== undefined ||
    /^\(\s*\.\.\.[A-Za-z][A-Za-z0-9]*:\s*[A-Za-z][A-Za-z0-9]*\s*\)/u.test(factoryCode);
  const localMergeBinding = /\b(?:const|let|var)\s+governedReadRuntimeLive\s*=/u.test(factoryCode);
  if (factory !== undefined && (typedRest || localMergeBinding)) {
    const tuples = [...factoryCode.matchAll(/\b(?:const|let|var)\s*\[/gu)];
    const direct = /const\s*\[\s*governedReadRuntimeLive\s*,/u.test(factoryCode);
    if (tuples.length !== 1 || !direct || localMergeBinding) {
      return hasCryptoMergedReadInjectionStaged(source, factory) || hasGateMergedReadInjection(source, factory);
    }
    // This is a typed executed factory: failed direct injection cannot borrow a legacy module root.
    return hasInjectedGovernedReadRuntimeStaged(source);
  }
  if (hasInjectedGovernedReadRuntimeStaged(source)) {
    return true;
  }
  const runtime = assignedExpression(source, /const governedReadRuntimeLive\s*=\s*/u);
  if (
    runtime === undefined ||
    (!/^readRuntimeLive$/u.test(runtime) && !hasOwnerBoundReadPipe(runtime, GOVERNED_READ_DEPENDENCY_PROVISION))
  ) {
    return false;
  }
  if (runtime === 'readRuntimeLive') {
    const ownerRuntime = assignedExpression(source, /const readRuntimeLive\s*=\s*/u);
    if (!hasOwnerBoundReadPipe(ownerRuntime, 'Layer.provide(readRuntimeDependenciesLive)')) {
      return false;
    }
  }
  return effectBffDefinition(source) !== undefined;
};

const hasGovernedSupportSlotsStaged = (handlerRoot: string): boolean => {
  const supportImportStart = '// <generated-governed-http-handler-support-imports>';
  const supportLayerStart = '// <generated-governed-http-handler-support-layers>';
  const supportImports = handlerRoot.includes(supportImportStart)
    ? generatedSlotRangeStaged(handlerRoot, supportImportStart, '// </generated-governed-http-handler-support-imports>')
    : null;
  const supportLayers = handlerRoot.includes(supportLayerStart)
    ? generatedSlotRangeStaged(handlerRoot, supportLayerStart, '// </generated-governed-http-handler-support-layers>')
    : null;
  const generatedHandlers = assignedExpressionRangeStaged(
    handlerRoot,
    /export const governedReadApiHandlersLive\s*=\s*/u,
  );
  return (
    (supportImports === null || supportImports?.depth === 0) &&
    (supportLayers === null ||
      (generatedHandlers !== undefined &&
        supportLayers !== undefined &&
        supportLayers.markerStart > generatedHandlers.start &&
        supportLayers.markerEnd < generatedHandlers.end))
  );
};

export const hasValidGovernedHttpCompositionRootStaged = (
  sharedApi: string,
  handlerRoot: string,
  backendRegistration?: string,
): boolean => {
  const sharedRoot = governedSharedApiRootStaged(sharedApi);
  const expectedApi = governedApiBinding(sharedApi);
  const sharedImports = generatedSlotRangeStaged(
    sharedApi,
    '// <generated-governed-http-api-imports>',
    '// </generated-governed-http-api-imports>',
  );
  const handlerImports = generatedSlotRangeStaged(
    handlerRoot,
    GOVERNED_HANDLER_IMPORT_SLOT_START,
    GOVERNED_HANDLER_IMPORT_SLOT_END,
  );
  const mounted =
    expectedApi !== undefined &&
    slotIsInsideMountedLayer(
      handlerRoot,
      GOVERNED_HANDLER_LAYER_SLOT_START,
      GOVERNED_HANDLER_LAYER_SLOT_END,
      expectedApi,
    );
  return (
    sharedRoot !== undefined &&
    hasGovernedHandlerRootStaged(handlerRoot, backendRegistration) &&
    hasPinnedDatabaseIdentityEnrollment(handlerRoot) &&
    sharedImports?.depth === 0 &&
    handlerImports?.depth === 0 &&
    hasGovernedSupportSlotsStaged(handlerRoot) &&
    mounted
  );
};

export const inspectOwnerActionApprovalMount = (sharedApi: string, source: string): OwnerActionApprovalMount => {
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const approve = originalPlatformImportBinding(source, contract.approveHandler, contract.handlerModule);
  const inspect = originalPlatformImportBinding(source, contract.inspectHandler, contract.handlerModule);
  if (approve === undefined || inspect === undefined) {
    return [contract.handlerModule, contract.approveHandler, contract.inspectHandler].some((claim) =>
      source.includes(claim),
    )
      ? { kind: 'invalid', reason: 'approval handler imports are not the original runtime Core exports' }
      : { kind: 'absent' };
  }
  const range = nativeApprovalHandlerRange(source);
  const api = governedApiBinding(sharedApi);
  return range !== undefined &&
    api !== undefined &&
    hasMountedApprovalSibling(sharedApi, source, range) &&
    hasOriginalApprovalHandler(source, { approve, inspect }, range, api)
    ? { kind: 'mounted' }
    : {
        kind: 'invalid',
        reason: 'approval handler/provider is not immutably bound to the executed original owner root',
      };
};

const hasApprovalApiObject = (source: string, start: string, end: string, entry: string): boolean => {
  const slot = generatedSlotRange(source, start, end);
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const entries =
    slot === undefined
      ? []
      : (topLevelObjectEntries(`{${maskComments(source.slice(slot.bodyStart, slot.bodyEnd))}}`) ?? []);
  const matching = entries.filter((candidate) => tokenizeGovernedClient(candidate)[0]?.value === contract.key);
  return (
    matching.length === 1 &&
    tokenizeGovernedClient(source).filter(
      (token) => token.kind === SyntaxKind.StringLiteral && token.value === contract.key,
    ).length === 1 &&
    hasExactSourceTokens(tokenizeGovernedClient(matching[0] ?? ''), entry.replace(/,$/u, '')) &&
    hasRuntimeNamedSourceImport(source, contract.api, contract.api, contract.apiModule) &&
    hasStableReadFactoryBindingsStaged(source, new Map([[contract.api, 0]]), '')
  );
};

const sourceHasOneApprovalLoader = (source: string): boolean => {
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const entry = new RegExp(
    `['"]${contract.key}['"]\\s*:\\s*\\(\\)\\s*=>\\s*import\\(['"]${escapeRegExp(contract.apiModule)}['"]\\),`,
    'gu',
  );
  return (
    hasExactlyOne(source, entry) &&
    [...tokenizeGovernedClient(source)].filter(
      (token) => token.kind === SyntaxKind.StringLiteral && token.value === contract.key,
    ).length === 1
  );
};

export type OwnerApprovalApiType =
  | { readonly kind: 'inferred' }
  | { readonly kind: 'invalid' }
  | { readonly end: number; readonly kind: 'explicit'; readonly members: readonly string[] };

const uniqueOwnerApiTypeAlias = (source: string, name: string): boolean =>
  [...maskComments(source).matchAll(new RegExp(`\\btype\\s+${escapeRegExp(name)}\\b`, 'gu'))].filter((entry) =>
    isTopLevelCodePosition(source, entry.index),
  ).length === 1;

const originalOwnerApiGroupExtractor = (source: string, name: string): boolean =>
  uniqueOwnerApiTypeAlias(source, name) &&
  new RegExp(
    `\\btype\\s+${escapeRegExp(name)}\\s*<\\s*(?<api>[A-Za-z_$][A-Za-z0-9_$]*)\\s*>\\s*=\\s*\\k<api>\\s+extends\\s+HttpApi\\.HttpApi<\\s*string\\s*,\\s*infer\\s+(?<groups>[A-Za-z_$][A-Za-z0-9_$]*)\\s*>\\s*\\?\\s*\\k<groups>\\s*:\\s*never\\s*;`,
    'u',
  ).test(maskComments(source));

const explicitOwnerApiGroupUnion = (source: string, name: string): OwnerApprovalApiType => {
  const match = new RegExp(
    `\\btype\\s+${escapeRegExp(name)}\\s*=\\s*(?<extractor>[A-Za-z_$][A-Za-z0-9_$]*)\\s*<(?<members>\\s*\\|?\\s*typeof\\s+[A-Za-z_$][A-Za-z0-9_$]*(?:\\s*\\|\\s*typeof\\s+[A-Za-z_$][A-Za-z0-9_$]*)*\\s*)>\\s*;`,
    'u',
  ).exec(maskComments(source));
  const extractor = match?.groups?.['extractor'];
  const union = match?.groups?.['members'];
  if (
    match === null ||
    extractor === undefined ||
    union === undefined ||
    !uniqueOwnerApiTypeAlias(source, name) ||
    !originalOwnerApiGroupExtractor(source, extractor)
  ) {
    return { kind: 'invalid' };
  }
  const members = [...union.matchAll(/\btypeof\s+(?<name>[A-Za-z_$][A-Za-z0-9_$]*)/gu)].map(
    (member) => member.groups?.['name'] ?? '',
  );
  return new Set(members).size === members.length
    ? { end: match.index + match[0].lastIndexOf('>'), kind: 'explicit', members }
    : { kind: 'invalid' };
};

const hasOriginalOwnerApiTypeImport = (source: string): boolean =>
  [HTTP_API_CONTRACT_MODULE, EFFECT_CLIENT_MODULE].some((modulePath) =>
    hasRuntimeNamedSourceImport(source, 'HttpApi', 'HttpApi', modulePath),
  ) && hasStableReadFactoryBindingsStaged(source, new Map([['HttpApi', 0]]), '');

export const inspectOwnerApprovalApiType = (source: string): OwnerApprovalApiType => {
  const binding = governedApiBinding(source);
  const declaration =
    binding === undefined
      ? null
      : new RegExp(
          `\\bexport\\s+const\\s+${escapeRegExp(binding)}(?:\\s*:\\s*(?<type>[A-Za-z_$][A-Za-z0-9_$]*))?\\s*=\\s*HttpApi\\.make\\(\\s*['"](?<id>[^'"]+)['"]`,
          'u',
        ).exec(maskComments(source));
  if (declaration === null) {
    return { kind: 'invalid' };
  }
  const alias = declaration.groups?.['type'];
  if (alias === undefined) {
    return { kind: 'inferred' };
  }
  const native = new RegExp(
    `\\btype\\s+${escapeRegExp(alias)}\\s*=\\s*HttpApi\\.HttpApi<\\s*['"]${escapeRegExp(declaration.groups?.['id'] ?? '')}['"]\\s*,\\s*(?<groups>[A-Za-z_$][A-Za-z0-9_$]*)\\s*>\\s*;`,
    'u',
  ).exec(maskComments(source));
  const groups = native?.groups?.['groups'];
  return groups !== undefined && uniqueOwnerApiTypeAlias(source, alias) && hasOriginalOwnerApiTypeImport(source)
    ? explicitOwnerApiGroupUnion(source, groups)
    : { kind: 'invalid' };
};

const hasOriginalApprovalSharedApi = (sharedApi: string): boolean => {
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const rootRange = governedSharedApiRoot(sharedApi);
  const slot = generatedSlotRange(sharedApi, GOVERNED_API_SLOT_START, GOVERNED_API_SLOT_END);
  const apiAdded =
    rootRange !== undefined &&
    slot !== undefined &&
    sharedApi.slice(rootRange.start, slot.markerStart).includes(`.addHttpApi(${contract.api})`) &&
    hasExactlyOne(maskNonCode(sharedApi), new RegExp(`\\.addHttpApi\\(${contract.api}\\)`, 'gu'));
  const apiImport =
    hasRuntimeNamedSourceImport(sharedApi, contract.api, contract.api, contract.apiModule) &&
    hasStableReadFactoryBindingsStaged(sharedApi, new Map([[contract.api, 0]]), '');
  const apiType = inspectOwnerApprovalApiType(sharedApi);
  const typePublished =
    apiType.kind === 'inferred' || (apiType.kind === 'explicit' && apiType.members.includes(contract.api));
  return apiAdded && apiImport && typePublished;
};

export const hasOwnerActionApprovalPublication = (
  sources: ReadonlyMap<string, string>,
  sharedApiFile: string,
  diagnostics?: string[],
): boolean => {
  const ownerPath = sharedApiFile.slice(0, -'/shared/api.ts'.length);
  const sharedApi = sources.get(sharedApiFile) ?? '';
  const root = sources.get(`${ownerPath}/api/index.ts`) ?? '';
  const manifest =
    sources.get(`${ownerPath}/vertical.runtime-declaration.ts`) ??
    sources.get(`${ownerPath}/vertical.manifest.ts`) ??
    '';
  const registration = sources.get(`${ownerPath}/vertical.registration.ts`) ?? '';
  const contract = OWNER_ACTION_APPROVAL_PUBLICATION;
  const mount = inspectOwnerActionApprovalMount(sharedApi, root);
  if (mount.kind === 'absent') {
    const clean = ![sharedApi, manifest, registration].some(
      (source) => source.includes(contract.apiModule) || source.includes(`'${contract.key}'`),
    );
    if (!clean) {
      diagnostics?.push('owner-action-approvals: publication has no executed owner handler');
    }
    return clean;
  }
  if (mount.kind === 'invalid') {
    diagnostics?.push(`owner-action-approvals: ${mount.reason}`);
    return false;
  }
  const apiAdded = hasOriginalApprovalSharedApi(sharedApi);
  const manifestAdded = hasApprovalApiObject(
    manifest,
    MANIFEST_API_SLOT_START,
    MANIFEST_API_SLOT_END,
    `'${contract.key}': ${contract.api},`,
  );
  const loaderSlot = generatedSlotRange(registration, REGISTRATION_API_SLOT_START, REGISTRATION_API_SLOT_END);
  const loader =
    loaderSlot !== undefined &&
    sourceHasOneApprovalLoader(registration.slice(loaderSlot.bodyStart, loaderSlot.bodyEnd)) &&
    sourceHasOneApprovalLoader(registration);
  const valid = apiAdded && manifestAdded && loader;
  if (!valid) {
    diagnostics?.push(
      'owner-action-approvals: original Core API/shared root/manifest/loader publication is incomplete',
    );
  }
  return valid;
};

const hasNativePrincipalRegistryOutput = (source: string, expression: string): boolean => {
  const staff = originalPlatformImportBinding(
    source,
    'staffAuthenticationNamespaceRegistryLayer',
    '@app/core-runtime/auth/staff-authentication-namespace',
  );
  if (
    staff !== undefined &&
    hasExactSourceTokens(tokenizeGovernedClient(expression), `${staff}([ACTION_GATEWAY_AUDIENCE])`)
  ) {
    return hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [staff, 0],
        ['ACTION_GATEWAY_AUDIENCE', 1],
      ]),
      '',
    );
  }
  const initializer = constInitializerStaged(source, expression);
  const registry = originalPlatformImportBinding(
    source,
    'authenticationNamespaceRegistryLayer',
    '@app/core-runtime/auth/external-identity-admission',
  );
  const args =
    initializer === undefined || registry === undefined
      ? undefined
      : wholeCallArguments(initializer, new RegExp(`^${escapeRegExp(registry)}\\(`, 'u'), true);
  return (
    args?.length === 1 &&
    registry !== undefined &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        [registry, 0],
        [expression, 1],
      ]),
      '',
    )
  );
};

export const hasNativeActionPrincipalComposition = (source: string): boolean => {
  const initializer = constInitializerStaged(source, 'ActionPrincipalVerifierLive');
  const layer = initializer === undefined ? undefined : nativeLayerNamespace(source, initializer);
  const args =
    initializer === undefined || layer === undefined
      ? undefined
      : wholeCallArguments(initializer, new RegExp(`^${layer}\\.merge(?:All)?\\(`, 'u'), true);
  const gateway = originalPlatformImportBinding(
    source,
    'GatewayPrincipalVerifierLive',
    '@app/gateway-principal-verifier/server',
  );
  const composition = originalPlatformImportBinding(
    source,
    'ActiveApplicationCompositionConfigLive',
    ACTIVE_COMPOSITION_MODULE,
  );
  if (
    args === undefined ||
    gateway === undefined ||
    composition === undefined ||
    args.filter((argument) => argument === gateway).length !== 1 ||
    args.filter((argument) => argument === composition).length !== 1
  ) {
    return false;
  }
  const extras = args.filter((argument) => argument !== gateway && argument !== composition);
  return (
    extras.length <= 1 &&
    extras.every((argument) => hasNativePrincipalRegistryOutput(source, argument)) &&
    hasStableReadFactoryBindingsStaged(
      source,
      new Map([
        ['ActionPrincipalVerifierLive', 1],
        [gateway, 0],
        [composition, 0],
      ]),
      '',
    )
  );
};

const hasNativeRedemptionGenerator = (source: string, expression: string): boolean => {
  const effect =
    originalPlatformImportBinding(source, 'Effect', 'effect') ??
    originalPlatformImportBinding(source, 'Effect', EFFECT_EDGE_MODULE);
  return (
    effect !== undefined &&
    isWholeCallExpression(expression, new RegExp(`^${escapeRegExp(effect)}\\.gen\\(`, 'u')) &&
    hasStableReadFactoryBindingsStaged(source, new Map([[effect, 0]]), '')
  );
};

const hasLocalRedemptionService = (source: string, tag: string, owner: string): boolean =>
  hasDisjointOwnerServiceDeclaration(
    source,
    tag,
    { ownerPath: `/verticals/${owner}`, rootFile: `/verticals/${owner}/redemption.ts`, sources: new Map() },
    false,
  );

const hasNativeRedemptionServiceEffect = (source: string, expression: string, owner: string): boolean => {
  if (hasNativeRedemptionGenerator(source, expression)) {
    return true;
  }
  const pipeline = outputPipeExpression(expression);
  const effect = originalPlatformImportBinding(source, 'Effect', 'effect');
  return (
    pipeline !== undefined &&
    effect !== undefined &&
    pipeline.transforms.length === 1 &&
    hasLocalRedemptionService(source, pipeline.base, owner) &&
    isWholeCallExpression(pipeline.transforms[0] ?? '', new RegExp(`^${escapeRegExp(effect)}\\.map\\(`, 'u')) &&
    hasStableReadFactoryBindingsStaged(source, new Map([[effect, 0]]), '')
  );
};

const hasNativeRedemptionPool = (source: string, expression: string): boolean => {
  const client = originalPlatformImportBinding(source, 'PgClient', PG_CLIENT_MODULE);
  const args =
    client === undefined
      ? undefined
      : wholeCallArguments(expression, new RegExp(`^${escapeRegExp(client)}\\.layerFrom\\(`, 'u'), true);
  return (
    client !== undefined &&
    args?.length === 1 &&
    hasNativeRedemptionGenerator(source, args[0] ?? '') &&
    hasStableReadFactoryBindingsStaged(source, new Map([[client, 0]]), '')
  );
};

const hasNativeRedemptionLayer = (
  source: string,
  expression: string,
  name: string,
  service: string,
  owner: string,
  context: OwnerApprovalSourceContext,
): boolean => {
  if (name === 'gatewayAssertionRedemptionPgClient') {
    return hasNativeRedemptionGenerator(source, expression);
  }
  if (name === 'GatewayAssertionRedemptionDatabaseLive' && hasNativeRedemptionPool(source, expression)) {
    return true;
  }
  const layer = nativeLayerNamespace(source, expression);
  const args =
    layer === undefined ? undefined : wholeCallArguments(expression, new RegExp(`^${layer}\\.effect\\(`, 'u'), true);
  if (args?.length !== 2) {
    return false;
  }
  if (name === 'GatewayAssertionRedemptionLive') {
    return args[0] === service && hasNativeRedemptionServiceEffect(source, args[1] ?? '', owner);
  }
  const client = originalPlatformImportBinding(source, 'PgClient', PG_CLIENT_MODULE);
  return (
    hasDisjointOwnerServiceTag(source, args[0] ?? '', context) ||
    (client !== undefined &&
      args[0] === `${client}.PgClient` &&
      hasNativeRedemptionGenerator(source, args[1] ?? '') &&
      hasStableReadFactoryBindingsStaged(source, new Map([[client, 0]]), ''))
  );
};

export const hasNativeGatewayRedemptionExports = (
  source: string,
  names: readonly string[],
  owner: string,
  context: OwnerApprovalSourceContext,
): boolean => {
  const service =
    originalPlatformImportBinding(source, 'GatewayAssertionRedemptionService', CORE_RUNTIME_MODULE) ??
    originalPlatformImportBinding(
      source,
      'GatewayAssertionRedemptionService',
      '@app/core-runtime/auth/gateway-assertion-redemption',
    );
  if (
    service === undefined ||
    !names.includes('GatewayAssertionRedemptionLive') ||
    !hasStableReadFactoryBindingsStaged(source, new Map([[service, 0]]), '')
  ) {
    return false;
  }
  return names.every((name) => {
    const original = originalApprovalExport(source, name, context);
    if (original === undefined) {
      return false;
    }
    const { binding, initializer, source: target } = original;
    return (
      hasNativeRedemptionLayer(target, initializer, name, service, owner, original.context) &&
      hasStableReadFactoryBindingsStaged(target, new Map([[binding, 1]]), '')
    );
  });
};

/** The registration's loader of Core's approval API, which no module read or Action contributes. */
export const isOwnerApprovalLoaderEntry = (entry: string): boolean =>
  hasExactSourceTokens(
    tokenizeGovernedClient(entry),
    `'${OWNER_ACTION_APPROVAL_PUBLICATION.key}': () => import('${OWNER_ACTION_APPROVAL_PUBLICATION.apiModule}')`,
  );

/** The manifest's entry of Core's approval API, which no module read or Action contributes. */
export const isOwnerApprovalApiEntry = (entry: string): boolean =>
  hasExactSourceTokens(
    tokenizeGovernedClient(entry),
    `'${OWNER_ACTION_APPROVAL_PUBLICATION.key}': ${OWNER_ACTION_APPROVAL_PUBLICATION.api}`,
  );
