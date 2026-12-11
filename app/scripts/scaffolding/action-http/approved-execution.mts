/**
 * Approved-command execution upgrade for Action HTTP artifacts that already exist (O63, P6).
 *
 * An Action that can park a proposal gets one more operation only when its owner asks for it:
 * `POST /<app>/actions/<action>/execute-approved`, whose whole body is the mandate handle. It is never
 * part of the default scaffold, so no endpoint becomes executable by an approval without that opt-in.
 *
 * Like the proposal upgrade, this applies minimal edits and leaves every owner decision where it is:
 * the new handler reuses the problem wiring, error mapper and registration the owner's `execute`
 * handler already names, and an unsupported source shape fails closed before a mutation exists.
 */
import { SyntaxKind } from 'tsrs/ast';
import { Effect, FileSystem } from 'effect';

import { createCodesmithGenerator } from '../generator-adapter.mts';
import {
  applySourceEdits,
  containerClose,
  cursorOf,
  endpointOptionsOpen,
  identifierIndexes,
  importAnchor,
  invokeArguments,
  memberValueTokens,
  moduleStatements,
  objectArgumentAt,
  objectMembers,
  payloadExportAnchor,
  requireActionHttpOwnership,
  requireMember,
  resultSchemaNameOf,
  runnerBindingName,
  soleObjectArgument,
  tokenAt,
} from './proposal.mts';
import type { SourceEdit, TokenCursor } from './proposal.mts';
import {
  inspectAction,
  isProposableActionDeclaration,
  validateActionRuntimeIdentity,
  validateActionSources,
} from './scaffold.mts';
import {
  discoverOntosModuleEffect,
  ensureUniqueMutationPaths,
  raiseScaffoldFailure,
  requireCanonicalSlug,
  resolveContainedPath,
  scaffoldFailure,
  toCamelCase,
  toPascalCase,
  tryScaffold,
} from '../shared.mts';
import type { ActionHttpScaffoldConfig, ActionHttpScaffoldResult, Mutation } from '../shared.mts';

const MANDATE_MODULE = '@app/core-runtime/http/action-mandate';
const MANDATE_SCHEMA = 'ActionMandateExecutionPayloadSchema';
const MANDATE_TYPE = 'ActionMandateExecutionPayload';
const MANDATE_RUNNER = 'runGovernedMandateActionHttp';
const ACTION_RUNNER_MODULE = '@app/core-runtime/http/action-runner';
const PRINCIPAL_MODULE = './auth/action-principal.ts';
const OPERATION = 'executeApproved';

export interface ActionHttpApprovedInput {
  readonly action: string;
  readonly appId: string;
  readonly content: string;
  readonly moduleId: string;
}

const textBetween = (content: string, cursor: TokenCursor, first: number, last: number): string =>
  content.slice(tokenAt(cursor, first).start, tokenAt(cursor, last).end);

const insertAt = (offset: number, text: string): SourceEdit => ({ end: offset, start: offset, text });

/** The index of the open parenthesis of the innermost `.<name>(…)` call that contains `index`. */
const enclosingCall = (cursor: TokenCursor, index: number, name: string, label: string): number => {
  const containing = [...cursor.matches.entries()]
    .flatMap(([open, close]) =>
      open < index && close > index && cursor.tokens.at(open - 1)?.text === name ? [open] : [],
    )
    .toSorted((left, right) => right - left);
  const [open] = containing;
  return open ?? raiseScaffoldFailure(`${label} is not declared inside .${name}()`);
};

const memberText = (content: string, cursor: TokenCursor, openIndex: number, name: string, label: string): string => {
  const tokens = memberValueTokens(cursor, requireMember(objectMembers(cursor, openIndex), name, label));
  const [first] = tokens;
  const last = tokens.at(-1);
  return first === undefined || last === undefined
    ? raiseScaffoldFailure(`${label} has no ${name} value`)
    : content.slice(first.start, last.end);
};

/** Declares the approved-command operation beside the endpoint it executes, with the same public errors. */
export const upgradeActionHttpApprovedContract = (input: ActionHttpApprovedInput): string => {
  const { action, appId, content, moduleId } = input;
  const label = `Action HTTP contract for ${moduleId}/${action}`;
  requireActionHttpOwnership(content, moduleId, action, 'Action HTTP contract');
  const cursor = cursorOf(content);
  if (identifierIndexes(cursor, MANDATE_SCHEMA).length > 0) {
    return content;
  }
  const options = endpointOptionsOpen(cursor, action, appId);
  const add = enclosingCall(cursor, options, 'add', label);
  const errors = memberText(content, cursor, options, 'error', label);
  const result = resultSchemaNameOf(content, action, appId);
  const statements = moduleStatements(cursor);
  const importEnd = tokenAt(cursor, importAnchor(statements).end).end;
  const exportEnd = tokenAt(cursor, payloadExportAnchor(statements, action, toPascalCase(action)).end).end;
  const endpoint = `
    .add(
      HttpApiEndpoint.post('${OPERATION}', '/${appId}/actions/${action}/execute-approved', {
        error: ${errors},
        payload: ${MANDATE_SCHEMA},
        success: ${result},
      }),
    )`;
  const imported = `\nimport { ${MANDATE_SCHEMA} } from '${MANDATE_MODULE}';`;
  const exported = `\nexport { ${MANDATE_SCHEMA} } from '${MANDATE_MODULE}';`;
  return applySourceEdits(content, [
    ...(importEnd === exportEnd
      ? [insertAt(importEnd, `${imported}${exported}`)]
      : [insertAt(importEnd, imported), insertAt(exportEnd, exported)]),
    insertAt(tokenAt(cursor, containerClose(cursor, add, '.add()')).end, endpoint),
  ]);
};

/** Adds the one handler that runs an approved command, reusing the owner's own failure wiring. */
export const upgradeActionHttpApprovedServer = (input: Omit<ActionHttpApprovedInput, 'appId'>): string => {
  const { action, content, moduleId } = input;
  const label = `Action HTTP server for ${moduleId}/${action}`;
  requireActionHttpOwnership(content, moduleId, action, 'Action HTTP server');
  const cursor = cursorOf(content);
  if (identifierIndexes(cursor, MANDATE_RUNNER).length > 0) {
    return content;
  }
  const statements = moduleStatements(cursor);
  const runnerImport =
    statements.find((statement) => statement.kind === 'import' && statement.source === ACTION_RUNNER_MODULE) ??
    raiseScaffoldFailure(`${label} does not import ${ACTION_RUNNER_MODULE}`);
  const runnerImportEnd = tokenAt(cursor, runnerImport.end).end;
  const runnerImportBrace = content.lastIndexOf('}', runnerImportEnd);
  const problemsOpen = objectArgumentAt(
    cursor,
    invokeArguments(cursor, 'bindActionHttpRunner', label),
    'bindActionHttpRunner',
    label,
    0,
  );
  const problems = textBetween(
    content,
    cursor,
    problemsOpen,
    containerClose(cursor, problemsOpen, 'principal problems'),
  );
  const runnerCall = soleObjectArgument(cursor, runnerBindingName(cursor, moduleId, action), label);
  const invalid = memberText(content, cursor, runnerCall, 'invalidCorrelationProblem', label);
  const internal = memberText(content, cursor, runnerCall, 'internalProblem', label);
  const mapError = memberText(content, cursor, runnerCall, 'mapError', label);
  const registration = memberText(content, cursor, runnerCall, 'registration', label);

  const handlers = identifierIndexes(cursor, 'handle').filter(
    (index) =>
      cursor.tokens.at(index + 1)?.kind === SyntaxKind.OpenParenToken &&
      cursor.tokens.at(index + 2)?.text === "'execute'",
  );
  const [handle] = handlers;
  if (handle === undefined || handlers.length !== 1) {
    return raiseScaffoldFailure(`${label} must register its execute handler exactly once`);
  }
  const apiLayer =
    statements.find(
      (statement) => statement.kind === 'export' && statement.names.includes(`${toCamelCase(action)}ActionApiLive`),
    ) ?? raiseScaffoldFailure(`${label} does not export its API layer`);
  const exportKeyword = tokenAt(
    cursor,
    cursor.tokens.findLastIndex((token, index) => index <= apiLayer.end && token.kind === SyntaxKind.ExportKeyword),
  ).start;
  const type = toPascalCase(action);
  const handler = `const ${OPERATION} = Effect.fn('${type}ActionServer.${OPERATION}')(function* ${OPERATION}${type}(
  payload: ${MANDATE_TYPE},
  request: HttpServerRequest.HttpServerRequest,
) {
  const correlationId = request.headers['x-correlation-id'];
  if (correlationId !== undefined && correlationId.length > 200) {
    return yield* Effect.fail(${invalid}());
  }
  const endpointHeaders = yield* decodeActionEndpointHeaders(request.headers).pipe(
    Effect.mapError(${invalid}),
  );
  return yield* ${MANDATE_RUNNER}({
    endpointHeaders,
    internalProblem: ${internal},
    invalidCorrelationProblem: ${invalid},
    mandateId: payload.mandateId,
    mapError: ${mapError},
    principal: {
      authenticate: (authorization) => authenticateOperationPrincipal(authorization, ${problems}),
    },
    registration: ${registration},
    requestHeaders: {
      authorization: Redacted.make(request.headers['authorization']),
      'x-correlation-id': correlationId,
    },
  });
});

`;
  return applySourceEdits(content, [
    insertAt(runnerImportBrace, `, ${MANDATE_RUNNER} `),
    insertAt(
      runnerImportEnd,
      `\nimport type { ${MANDATE_TYPE} } from '${MANDATE_MODULE}';\nimport { authenticateOperationPrincipal } from '${PRINCIPAL_MODULE}';`,
    ),
    insertAt(exportKeyword, handler),
    insertAt(
      tokenAt(cursor, containerClose(cursor, handle + 1, '.handle()')).end,
      `.handle('${OPERATION}', ({ payload, request }) => ${OPERATION}(payload, request))`,
    ),
  ]);
};

/** Adds the trusted-caller operation: a relay holds the approver's assertion and the mandate handle. */
export const upgradeActionHttpApprovedClient = (input: Omit<ActionHttpApprovedInput, 'appId'>): string => {
  const { action, content, moduleId } = input;
  const label = `Action HTTP client for ${moduleId}/${action}`;
  requireActionHttpOwnership(content, moduleId, action, 'Action HTTP client');
  const type = toPascalCase(action);
  const operation = `${OPERATION}${type}WithAuthorization`;
  const cursor = cursorOf(content);
  if (identifierIndexes(cursor, operation).length > 0) {
    return content;
  }
  const config = objectArgumentAt(
    cursor,
    invokeArguments(cursor, 'makeGovernedEffectBffClient', label),
    'makeGovernedEffectBffClient',
    label,
    0,
  );
  const api = memberText(content, cursor, config, 'api', label);
  const prefix = memberText(content, cursor, config, 'defaultApiPrefix', label);
  return `${content.trimEnd()}

/**
 * Runs the command Core froze for one approval, for a trusted caller that already holds the approver's
 * assertion. Only the mandate handle travels: no payload, idempotency key or proposal intent.
 */
export const ${operation} = (
  mandateId: string,
  ...[credential, requestCorrelation, options]: readonly [
    credential: string,
    requestCorrelation: string,
    options: Omit<${type}ActionClientOptions, 'gateway' | 'idempotencyKey' | 'intent'>,
  ]
) =>
  makeGovernedEffectBffClient(
    { api: ${api}, credential: Redacted.make(credential), defaultApiPrefix: ${prefix}, requestCorrelation },
    options,
  ).pipe(Effect.flatMap((client) => client.${toCamelCase(action)}Action.${OPERATION}({ payload: { mandateId } })));
`;
};

export interface ActionHttpApprovedScaffoldResult extends ActionHttpScaffoldResult {
  /** The generated artifacts this run had to change; empty when they already offer the operation. */
  readonly updated: readonly string[];
}

/** The opt-in CLI/generator entry: the same owner metadata checks as the other two Action HTTP modes. */
export const planActionHttpApprovedUpgrade = Effect.fn('ActionHttpApprovedScaffold.plan')(
  function* planActionHttpApprovedUpgradeEffect(workspaceRoot: string, config: ActionHttpScaffoldConfig) {
    const action = yield* tryScaffold('Action name is invalid', () => requireCanonicalSlug(config.action, 'action'));
    const vertical = yield* discoverOntosModuleEffect(workspaceRoot, config.vertical);
    const actionPath = resolveContainedPath(vertical.directory, 'src', 'actions', `${action}.action.ts`);
    const publicActionPath = resolveContainedPath(vertical.directory, 'shared', 'actions', `${action}.ts`);
    const contractPath = resolveContainedPath(vertical.directory, 'shared', 'apis', `${action}-action.ts`);
    const serverPath = resolveContainedPath(vertical.directory, 'api', `${action}-action-server.ts`);
    const clientPath = resolveContainedPath(vertical.directory, 'src', 'api', `${action}-action-client.ts`);
    const fileSystem = yield* FileSystem.FileSystem;
    const [contract, server, client, actionSource, publicActionSource] = yield* Effect.all([
      fileSystem.readFileString(contractPath),
      fileSystem.readFileString(serverPath),
      fileSystem.readFileString(clientPath),
      fileSystem.readFileString(actionPath),
      fileSystem.readFileString(publicActionPath),
    ]).pipe(
      Effect.mapError((cause) => scaffoldFailure('failed to read the existing Action HTTP owner sources', cause)),
    );
    yield* validateActionSources(vertical, action, actionSource, publicActionSource);
    const inspected = yield* inspectAction(actionPath, `${toCamelCase(action)}Action`);
    yield* validateActionRuntimeIdentity(inspected, vertical.moduleId, action);
    const mutations = yield* tryScaffold('Action HTTP approved-execution upgrade is unsupported', () => {
      if (!isProposableActionDeclaration(inspected.descriptor.accessDeclaration)) {
        return raiseScaffoldFailure(`${action} cannot park a proposal, so no approval can ever execute it`);
      }
      const shared = { action, moduleId: vertical.moduleId };
      const planned: readonly Mutation[] = [
        {
          content: upgradeActionHttpApprovedContract({ ...shared, appId: vertical.appId, content: contract }),
          kind: 'update' as const,
          path: contractPath,
          previous: contract,
        },
        {
          content: upgradeActionHttpApprovedServer({ ...shared, content: server }),
          kind: 'update' as const,
          path: serverPath,
          previous: server,
        },
        {
          content: upgradeActionHttpApprovedClient({ ...shared, content: client }),
          kind: 'update' as const,
          path: clientPath,
          previous: client,
        },
      ].flatMap(({ previous, ...mutation }) => (mutation.content === previous ? [] : [mutation]));
      ensureUniqueMutationPaths(planned);
      return planned;
    });
    return {
      mutations,
      result: {
        clientPath,
        contractPath,
        serverPath,
        updated: mutations.map((mutation) => mutation.path),
      } satisfies ActionHttpApprovedScaffoldResult,
    };
  },
);

export const actionHttpApprovedGenerator = createCodesmithGenerator(planActionHttpApprovedUpgrade);
