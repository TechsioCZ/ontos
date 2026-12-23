#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { CodeSmith, FsMaterial, GeneratorCore } from '@modern-js/codesmith';
import type { GeneratorContext } from '@modern-js/codesmith';
import { Console, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { Argument, CliConfig, Command, Flag, GlobalFlag } from 'effect/cli';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import coreActionHttpGenerator from './action-http/core.mts';
import actionHttpGenerator from './action-http/scaffold.mts';
import { actionHttpApprovedGenerator } from './action-http/approved-execution.mts';
import { actionHttpProposalGenerator } from './action-http/proposal.mts';
import actionServiceGenerator from './action-service/scaffold.mts';
import actionGenerator from './action/scaffold.mts';
import externalHttpAdapterGenerator from './external-http-adapter/scaffold.mts';
import indexContributionGenerator, {
  STAFF_INDEX_LIST_ACCESS_COLUMNS,
} from './governed-contribution/index-contribution.mts';
import type {
  IndexContributionScaffoldConfig,
  IndexContributionScaffoldResult,
  StaffIndexListAccessColumn,
  StaffIndexListReadConfig,
  StaffIndexOwnerVisibilityConfig,
  StaffIndexRelationConfig,
} from './governed-contribution/index-contribution.mts';
import actionBoundaryGenerator from './microvertical-action-boundary/scaffold.mts';
import microverticalPageGenerator from './microvertical-page/scaffold.mts';
import moduleApiGenerator from './module-api/scaffold.mts';
import moduleContractGenerator from './module-contract/scaffold.mts';
import outboxMessageGenerator from './outbox-message/scaffold.mts';
import outboxWorkerGenerator from './outbox-worker/scaffold.mts';
import policyGenerator from './policy/scaffold.mts';
import publicComponentGenerator from './public-component/scaffold.mts';
import reportGenerator from './report/scaffold.mts';
import resourceGenerator from './resource/scaffold.mts';
import retireContributionGenerator from './retire-contribution/scaffold.mts';
import searchProviderAccessGenerator from './search-provider-access/generator.mts';
import searchProviderGenerator from './search-provider/scaffold.mts';
import { ACCESS_DECLARATION_RISKS, ACCESS_DECLARATION_SELECTORS, RETIRE_CONTRIBUTION_KINDS } from './shared.mts';
import type {
  AccessDeclarationRisk,
  AccessDeclarationSelector,
  ActionScaffoldConfig,
  ActionScaffoldResult,
  ActionHttpScaffoldConfig,
  ActionHttpScaffoldResult,
  ActionServiceScaffoldConfig,
  ActionServiceScaffoldResult,
  CoreActionHttpScaffoldConfig,
  CoreActionHttpScaffoldResult,
  ExternalHttpAdapterScaffoldConfig,
  ExternalHttpAdapterScaffoldResult,
  ModuleContractScaffoldConfig,
  ModuleContractScaffoldResult,
  ActionBoundaryScaffoldConfig,
  ActionBoundaryScaffoldResult,
  OutboxScaffoldConfig,
  OutboxScaffoldResult,
  OutboxWorkerScaffoldConfig,
  OutboxWorkerScaffoldResult,
  PageScaffoldConfig,
  PageScaffoldResult,
  PolicyScaffoldConfig,
  PolicyScaffoldResult,
  ResourceScaffoldConfig,
  ResourceScaffoldResult,
  RetireContributionScaffoldConfig,
  RetireContributionScaffoldResult,
  GovernedContributionScaffoldConfig,
  CoreReadScaffoldConfig,
  GovernedContributionScaffoldResult,
  SearchProviderAccessScaffoldConfig,
  SearchProviderAccessScaffoldResult,
} from './shared.mts';

const MODULE_API_COMMAND = 'module-api';
const ACTION_HTTP_COMMAND = 'action-http';

const scaffoldCommandValues = [
  'action',
  ACTION_HTTP_COMMAND,
  'action-service',
  'external-http-adapter',
  'microvertical-action-boundary',
  'microvertical-page',
  'module-contract',
  MODULE_API_COMMAND,
  'outbox-message',
  'outbox-worker',
  'policy',
  'public-component',
  'report',
  'resource',
  'retire-contribution',
  'search-provider-access',
  'search-provider',
  'staff-index',
] as const;

const DOMAIN_PROBLEM_FLAG = 'domain-problem';
const DOMAIN_ERROR_KIND_FLAG = 'domain-error-kind';
const CONTRACT_MODULE_FLAG = 'contract-module';
const REQUEST_SERVICES_FLAG = 'request-services';
const PRINCIPAL_RESOLVER_FLAG = 'principal-resolver';
const HOST_LAYER_FLAG = 'host-layer';
const SCHEMA_MODULE_FLAG = 'schema-module';
const RESULT_SCHEMA_FLAG = 'result-schema';
const LEGAL_ENTITY_SCOPE_FLAG = 'legal-entity-scope';
const REQUEST_FILTERS_FLAG = 'request-filters';
const ACCESS_RISK_FLAG = 'access-risk';
const ACCESS_SELECTORS_FLAG = 'access-selectors';
const ACCESS_WORKLOAD_FLAG = 'access-workload';
const ACCESS_WORKLOAD_KEYS_FLAG = 'access-workload-keys';
const PROPOSAL_ONLY_FLAG = 'proposal-only';
const APPROVED_EXECUTION_FLAG = 'approved-execution';
const BODY_FLAG = 'body';
const EXACT_LOOKUP_FLAG = 'exact-lookup';
const FIELD_GRANTS_INEXPRESSIBLE_FLAG = 'field-grants-inexpressible';
const IDENTIFIERS_FLAG = 'identifiers';
const LIST_ACCESS_FLAG = 'list-access';
const LIST_READ_FLAG = 'list-read';
const FIELD_GATES_FLAG = 'field-gates';
const OTHER_DIMENSIONS_FLAG = 'other-dimensions';
const OWNER_VISIBILITY_FLAG = 'owner-visibility';
const RELATIONS_FLAG = 'relations';
const REPEATED_FLAG = 'repeated';
const SECONDARY_FLAG = 'secondary';
const TITLE_FLAG = 'title';
/** The `scaffold:action-http` flags that may repeat; their values join with commas. */
const REPEATABLE_ACTION_HTTP_FLAGS: ReadonlySet<string> = new Set([DOMAIN_PROBLEM_FLAG, DOMAIN_ERROR_KIND_FLAG]);

export const ScaffoldCommandSchema = Schema.Literals(scaffoldCommandValues);
export type ScaffoldCommand = typeof ScaffoldCommandSchema.Type;

export class ScaffoldingError extends Schema.TaggedError<ScaffoldingError>()('ScaffoldingError', {
  cause: Schema.optional(Schema.Defect()),
  message: Schema.String,
}) {}

type GeneratorResult =
  | ActionBoundaryScaffoldResult
  | ActionHttpScaffoldResult
  | CoreActionHttpScaffoldResult
  | ActionScaffoldResult
  | ActionServiceScaffoldResult
  | ExternalHttpAdapterScaffoldResult
  | ModuleContractScaffoldResult
  | GovernedContributionScaffoldResult
  | IndexContributionScaffoldResult
  | OutboxScaffoldResult
  | OutboxWorkerScaffoldResult
  | PageScaffoldResult
  | PolicyScaffoldResult
  | ResourceScaffoldResult
  | RetireContributionScaffoldResult
  | SearchProviderAccessScaffoldResult;

type GeneratorConfig =
  | ActionBoundaryScaffoldConfig
  | ActionHttpScaffoldConfig
  | CoreActionHttpScaffoldConfig
  | ActionScaffoldConfig
  | ActionServiceScaffoldConfig
  | ExternalHttpAdapterScaffoldConfig
  | ModuleContractScaffoldConfig
  | GovernedContributionScaffoldConfig
  | IndexContributionScaffoldConfig
  | CoreReadScaffoldConfig
  | OutboxScaffoldConfig
  | OutboxWorkerScaffoldConfig
  | PageScaffoldConfig
  | PolicyScaffoldConfig
  | ResourceScaffoldConfig
  | RetireContributionScaffoldConfig
  | SearchProviderAccessScaffoldConfig;

type TypedGeneratorContext<Config> = Omit<GeneratorContext, 'config'> & {
  readonly config: Config;
};

type LocalGenerator<Config, Result extends GeneratorResult> = (
  context: TypedGeneratorContext<Config>,
  core: GeneratorCore,
) => Effect.Effect<Result, unknown, NodeServices.NodeServices>;

export interface RouteRefreshInput {
  readonly appId: string;
  readonly workspaceRoot: string;
}

export type RouteRefreshExecutor = (input: RouteRefreshInput) => Effect.Effect<void, ScaffoldingError>;

export interface RunScaffoldOptions {
  readonly routeRefresh?: RouteRefreshExecutor;
  readonly workspaceRoot?: string;
}

interface ParsedScaffoldFlags {
  readonly accessRisk: string | undefined;
  readonly accessSelectors: string | undefined;
  readonly accessWorkload: string | undefined;
  readonly accessWorkloadKeys: string | undefined;
  readonly action: string | undefined;
  readonly approvedExecution: boolean;
  readonly authorizationMode: string | undefined;
  readonly body: string | undefined;
  readonly contractModule: string | undefined;
  readonly core: boolean;
  readonly domainErrorKind: string | undefined;
  readonly domainProblem: string | undefined;
  readonly exactLookup: string | undefined;
  readonly fieldGates: string | undefined;
  readonly fieldGrantsInexpressible: string | undefined;
  readonly hostLayer: string | undefined;
  readonly identifiers: string | undefined;
  readonly kind: string | undefined;
  readonly legalEntityScope: string | undefined;
  readonly listAccess: string | undefined;
  readonly listRead: string | undefined;
  readonly module: string | undefined;
  readonly name: string | undefined;
  readonly operation: string | undefined;
  readonly otherDimensions: string | undefined;
  readonly ownerVisibility: string | undefined;
  readonly page: string | undefined;
  readonly policy: string | undefined;
  readonly principalResolver: string | undefined;
  readonly producer: string | undefined;
  readonly proposalOnly: boolean;
  readonly provider: string | undefined;
  readonly relations: string | undefined;
  readonly repeated: string | undefined;
  readonly requestFilters: string | undefined;
  readonly requestServices: string | undefined;
  readonly resource: string | undefined;
  readonly resultSchema: string | undefined;
  readonly schemaModule: string | undefined;
  readonly scope: string | undefined;
  readonly secondary: string | undefined;
  readonly service: string | undefined;
  readonly title: string | undefined;
  readonly topic: string | undefined;
  readonly url: string | undefined;
  readonly vertical: string | undefined;
  readonly worker: string | undefined;
}

interface CommandDefinition {
  readonly afterGenerate:
    | ((
        result: GeneratorResult,
        options: RunScaffoldOptions,
        workspaceRoot: string,
      ) => Effect.Effect<void, ScaffoldingError, ChildProcessSpawner.ChildProcessSpawner>)
    | undefined;
  readonly flags: readonly string[];
  readonly generate: (
    flags: ParsedScaffoldFlags,
    workspaceRoot: string,
  ) => Effect.Effect<GeneratorResult, ScaffoldingError, NodeServices.NodeServices>;
  readonly help: string;
  readonly requiredFlags: readonly string[];
}

interface CommandDefinitionInput<Config, Result extends GeneratorResult> {
  readonly afterGenerate?: (
    result: GeneratorResult,
    options: RunScaffoldOptions,
    workspaceRoot: string,
  ) => Effect.Effect<void, ScaffoldingError, ChildProcessSpawner.ChildProcessSpawner>;
  readonly flags: readonly string[];
  readonly generator: LocalGenerator<Config, Result>;
  readonly help: string;
  readonly requiredFlags: readonly string[];
  readonly toConfig: (flags: ParsedScaffoldFlags) => Effect.Effect<Config, ScaffoldingError>;
}

export type RunScaffoldResult =
  | { readonly help: string; readonly kind: 'help' }
  | { readonly kind: 'generated'; readonly result: GeneratorResult };

const failScaffolding = (message: string, cause?: unknown): Effect.Effect<never, ScaffoldingError> =>
  Effect.fail(new ScaffoldingError(cause === undefined ? { message } : { cause, message }));

const runCodesmithGenerator = Effect.fn('runCodesmithGenerator')(function* runCodesmithGeneratorEffect<
  Config extends GeneratorConfig,
  Result extends GeneratorResult,
>(
  generator: LocalGenerator<Config, Result>,
  workspaceRoot: string,
  config: Config,
): Effect.fn.Return<Result, ScaffoldingError, NodeServices.NodeServices> {
  const prepared = yield* Effect.try({
    catch: (cause) =>
      new ScaffoldingError({
        cause,
        message: 'failed to prepare the Codesmith generator',
      }),
    try: () => {
      const smith = new CodeSmith({ namespace: 'ontos-scaffolding' });
      const core = new GeneratorCore({
        logger: smith.logger,
        materialsManager: smith.materialsManager,
        outputPath: workspaceRoot,
      });
      const workspaceMaterial = new FsMaterial(workspaceRoot);
      const generatorMaterial = new FsMaterial(path.resolve(import.meta.dirname));
      core.addMaterial('default', workspaceMaterial);
      core.addMaterial('ontos-local-generator', generatorMaterial);
      core._context.config = config;
      core._context.current = { material: generatorMaterial };
      const generatorContext = { ...core._context, config };
      return { core, generatorContext };
    },
  });
  return yield* generator(prepared.generatorContext, prepared.core).pipe(
    Effect.catchDefect((cause) =>
      Effect.fail(
        new ScaffoldingError({
          cause,
          message: Predicate.isError(cause) ? cause.message : 'Codesmith generation failed',
        }),
      ),
    ),
    Effect.mapError(
      (cause) =>
        new ScaffoldingError({
          cause,
          message: Predicate.isError(cause) ? cause.message : 'Codesmith generation failed',
        }),
    ),
    Effect.ensuring(Effect.sync(() => (prepared.core._context.current = null))),
  );
});

const defineCommand = <Config extends GeneratorConfig, Result extends GeneratorResult>(
  definition: CommandDefinitionInput<Config, Result>,
): CommandDefinition => ({
  afterGenerate: definition.afterGenerate,
  flags: definition.flags,
  generate: (flags, workspaceRoot) =>
    Effect.flatMap(definition.toConfig(flags), (config) =>
      runCodesmithGenerator(definition.generator, workspaceRoot, config),
    ),
  help: definition.help,
  requiredFlags: definition.requiredFlags,
});

/**
 * `scaffold:action-http` selects its mode explicitly: the full scaffold stays the default for a fresh
 * endpoint, `--proposal-only` runs the surgical proposal upgrade instead and `--approved-execution`
 * adds the one operation that runs an approved command.
 */
const actionHttpGeneratorEntry: LocalGenerator<
  ActionHttpScaffoldConfig | CoreActionHttpScaffoldConfig,
  ActionHttpScaffoldResult | CoreActionHttpScaffoldResult
> = (context, core) => {
  const { config } = context;
  if ('scope' in config) {
    return coreActionHttpGenerator({ ...context, config }, core);
  }
  if (config.approvedExecution === true) {
    return actionHttpApprovedGenerator({ ...context, config }, core);
  }
  return config.proposalOnly === true
    ? actionHttpProposalGenerator({ ...context, config }, core)
    : actionHttpGenerator({ ...context, config }, core);
};

const defaultRouteRefresh = ({ appId, workspaceRoot }: RouteRefreshInput) =>
  Effect.gen(function* defaultRouteRefreshEffect() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner
      .exitCode(
        ChildProcess.make('pnpm', ['exec', 'ultramodern-create', 'ultramodern', 'routes-generate', '--app', appId], {
          cwd: workspaceRoot,
          shell: path.sep === '\\',
          stderr: 'inherit',
          stdin: 'inherit',
          stdout: 'inherit',
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ScaffoldingError({
              cause,
              message: `route refresh failed for ${appId}`,
            }),
        ),
      );
    if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
      return yield* failScaffolding(`route refresh failed for ${appId}: exit ${exitCode}`);
    }
    return yield* Effect.void;
  });

const LegalEntityScope = Schema.Literals(['required', 'optional', 'forbidden']);
const isLegalEntityScope = Schema.is(LegalEntityScope);

const ReadAuthorization = Schema.Literals(['authenticated_principal', 'protected', 'public']);
const isReadAuthorization = Schema.is(ReadAuthorization);
const RequestFilter = Schema.Literals(['includeArchived', 'role']);
const isRequestFilter = Schema.is(RequestFilter);
const isAccessRisk = Schema.is(Schema.Literals(ACCESS_DECLARATION_RISKS));
const isAccessSelector = Schema.is(Schema.Literals(ACCESS_DECLARATION_SELECTORS));

/** The access carrier flags a generated descriptor may carry; risk and selectors are optional. */
interface AccessCarrierFlags {
  readonly accessRisk?: AccessDeclarationRisk | undefined;
  readonly accessSelectors?: readonly AccessDeclarationSelector[] | undefined;
  readonly accessWorkload?: string | undefined;
  readonly accessWorkloadKeys?: readonly string[] | undefined;
}

/** The registered workload keys a generated marker admits (O73): comma-separated, never empty. */
const parseAccessWorkloadKeys = (
  value: string | undefined,
): Effect.Effect<Option.Option<readonly string[]>, ScaffoldingError> => {
  if (value === undefined) {
    return Effect.succeed(Option.none());
  }
  const keys = value
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0);
  return keys.length === 0
    ? Effect.fail(new ScaffoldingError({ message: '--access-workload-keys must name at least one workload key' }))
    : Effect.succeed(Option.some(keys));
};

const parseAccessSelectors = (
  value: string | undefined,
): Effect.Effect<Option.Option<readonly AccessDeclarationSelector[]>, ScaffoldingError> => {
  if (value === undefined) {
    return Effect.succeed(Option.none());
  }
  const selectors = value.split(',').map((selector) => selector.trim());
  if (selectors.length === 0 || selectors.some((selector) => selector.length === 0)) {
    return failScaffolding('--access-selectors must be a comma-separated list of record selectors');
  }
  if (!selectors.every(isAccessSelector)) {
    return failScaffolding(`--access-selectors may contain only ${ACCESS_DECLARATION_SELECTORS.join(', ')}`);
  }
  const parsed = selectors.filter(isAccessSelector);
  if (new Set(parsed).size !== parsed.length) {
    return failScaffolding('--access-selectors may not repeat a selector');
  }
  return Effect.succeed(Option.some(parsed));
};

const requireAccessRisk = (
  value: string | undefined,
): Effect.Effect<Option.Option<AccessDeclarationRisk>, ScaffoldingError> => {
  if (value === undefined) {
    return Effect.succeed(Option.none());
  }
  return isAccessRisk(value)
    ? Effect.succeed(Option.some(value))
    : failScaffolding(`--access-risk must be ${ACCESS_DECLARATION_RISKS.join(', ')}`);
};

const requireAccessCarrierFlags = (flags: ParsedScaffoldFlags): Effect.Effect<AccessCarrierFlags, ScaffoldingError> =>
  Effect.gen(function* requireAccessCarrierFlagsEffect() {
    const accessRisk = Option.getOrUndefined(yield* requireAccessRisk(flags.accessRisk));
    const accessSelectors = Option.getOrUndefined(yield* parseAccessSelectors(flags.accessSelectors));
    if (accessSelectors !== undefined || accessRisk !== undefined) {
      return accessSelectors === undefined ? { accessRisk } : { accessRisk, accessSelectors };
    }
    return {};
  });

const isRecordScopedRead = (command: ScaffoldCommand): boolean => command === MODULE_API_COMMAND;

/**
 * A generated read is either protected (and then carries its own `accessDeclaration`) or one of the
 * two unprotected classifications, which carry no access metadata at all (CUTOVER-PLAN §4.2).
 */
const requireReadAuthorization = (
  flags: ParsedScaffoldFlags,
  command: ScaffoldCommand,
): Effect.Effect<Pick<GovernedContributionScaffoldConfig, 'authorization'> & AccessCarrierFlags, ScaffoldingError> =>
  Effect.gen(function* requireReadAuthorizationEffect() {
    if (!isReadAuthorization(flags.authorizationMode)) {
      return yield* failScaffolding('--authorization must be public, authenticated_principal, or protected');
    }
    const authorization = flags.authorizationMode;
    const carrier = yield* requireAccessCarrierFlags(flags);
    if (authorization !== 'protected') {
      if (carrier.accessRisk !== undefined || carrier.accessSelectors !== undefined) {
        return yield* failScaffolding('--access-risk and --access-selectors require protected authorization');
      }
      return { authorization };
    }
    if (!isRecordScopedRead(command) && carrier.accessSelectors !== undefined) {
      return yield* failScaffolding(
        '--access-selectors require a single-record read: a list, search, report, page or component row is decided per row',
      );
    }
    return { authorization, ...carrier };
  });

const isSearchLegalEntityScope = Schema.is(Schema.Literals(['required', 'optional']));
const isBooleanFlag = Schema.is(Schema.Literals(['true', 'false']));
const isStaffIndexListAccessColumn: (value: string) => value is StaffIndexListAccessColumn = Schema.is(
  Schema.Literals(STAFF_INDEX_LIST_ACCESS_COLUMNS),
);

/** The non-empty entries of a comma-separated flag value; an absent flag lists none. */
const commaSeparated = (value: string | undefined): readonly string[] =>
  (value ?? '').split(',').filter((entry) => entry !== '');

/** The Shell HTTP transport of a Core Action: the flags that only a vertical route understands are refused. */
const coreActionHttpConfig = (
  flags: ParsedScaffoldFlags,
  scope: string,
  module: string | undefined,
): Effect.Effect<CoreActionHttpScaffoldConfig, ScaffoldingError> =>
  Effect.gen(function* coreActionHttpConfigEffect() {
    if (scope !== 'core') {
      return yield* failScaffolding('--scope must be core');
    }
    if (module === undefined) {
      return yield* failScaffolding('--module is required for Core Action ownership');
    }
    if (flags.contractModule === undefined) {
      return yield* failScaffolding('--contract-module is required for Core Action ownership');
    }
    if (
      flags.approvedExecution ||
      flags.proposalOnly ||
      flags.domainProblem !== undefined ||
      flags.schemaModule !== undefined ||
      flags.resultSchema !== undefined
    ) {
      return yield* failScaffolding(
        'a Core Action transport takes no --proposal-only, --approved-execution, --domain-problem, --schema-module or --result-schema',
      );
    }
    return {
      action: flags.action ?? '',
      contractModule: flags.contractModule,
      domainErrorKinds: flags.domainErrorKind?.split(','),
      hostLayer: flags.hostLayer,
      module,
      principalResolver: flags.principalResolver,
      requestServices: flags.requestServices,
      scope,
    };
  });

/** The vertical's own HTTP transport: the Core-only flags are refused. */
const verticalActionHttpConfig = (
  flags: ParsedScaffoldFlags,
  vertical: string,
): Effect.Effect<ActionHttpScaffoldConfig, ScaffoldingError> =>
  Effect.gen(function* verticalActionHttpConfigEffect() {
    if (
      flags.scope !== undefined ||
      flags.module !== undefined ||
      flags.contractModule !== undefined ||
      flags.domainErrorKind !== undefined ||
      flags.hostLayer !== undefined ||
      flags.requestServices !== undefined ||
      flags.principalResolver !== undefined
    ) {
      return yield* failScaffolding(
        '--vertical is mutually exclusive with --scope, --module, --contract-module, --domain-error-kind, --request-services, --principal-resolver and --host-layer',
      );
    }
    const config = {
      action: flags.action ?? '',
      approvedExecution: flags.approvedExecution,
      proposalOnly: flags.proposalOnly,
      vertical,
    };
    if (flags.domainProblem !== undefined) {
      Object.assign(config, { domainProblems: flags.domainProblem.split(',') });
    }
    if (flags.schemaModule !== undefined) {
      Object.assign(config, { schemaModule: flags.schemaModule });
    }
    if (flags.resultSchema !== undefined) {
      Object.assign(config, { resultSchema: flags.resultSchema });
    }
    const upgradeOnly = flags.proposalOnly || flags.approvedExecution;
    if (flags.proposalOnly && flags.approvedExecution) {
      return yield* failScaffolding('--proposal-only and --approved-execution are separate upgrades');
    }
    if (
      upgradeOnly &&
      (flags.domainProblem !== undefined || flags.schemaModule !== undefined || flags.resultSchema !== undefined)
    ) {
      return yield* failScaffolding(
        'an upgrade of existing artifacts takes no --domain-problem, --schema-module or --result-schema',
      );
    }
    return config;
  });

/** The bound staff LIST read of `--list-read <module>#<export>` with its `--field-gates field=gate+gate,...`. */
const staffIndexListRead = (listRead: string | undefined, fieldGates: string | undefined) =>
  Effect.gen(function* staffIndexListReadEffect() {
    if (listRead === undefined) {
      return fieldGates === undefined
        ? undefined
        : yield* failScaffolding('--field-gates belongs to the list read named by --list-read');
    }
    const [module = '', read = '', ...rest] = listRead.split('#');
    if (module === '' || read === '' || rest.length > 0) {
      return yield* failScaffolding('--list-read must be <module>#<export>');
    }
    const entries = commaSeparated(fieldGates);
    if (!entries.every((entry) => entry.includes('='))) {
      return yield* failScaffolding('--field-gates must name every mapped field as field=gate+gate (field= for none)');
    }
    const gates = entries.map((entry) => {
      const [field = '', named = ''] = entry.split('=');
      return { field, gates: named === '' ? [] : named.split('+') };
    });
    const bound: StaffIndexListReadConfig = { fieldGates: gates, module, read };
    return bound;
  });

/** The owner's published visibility function of `--owner-visibility <schema>.<function>`. */
const staffIndexOwnerVisibility = (ownerVisibility: string | undefined) =>
  Effect.gen(function* staffIndexOwnerVisibilityEffect() {
    const bound: StaffIndexOwnerVisibilityConfig | undefined =
      ownerVisibility === undefined ? undefined : { sqlFunction: ownerVisibility };
    return bound !== undefined && ownerVisibility?.split('.').length !== 2
      ? yield* failScaffolding('--owner-visibility must be <schema>.<function>')
      : bound;
  });

/** The related units of `--relations <name>=<module>/<resource type>,...`. */
const staffIndexRelations = (relations: string | undefined) =>
  Effect.forEach(commaSeparated(relations), (relation) => {
    const [name = '', target = ''] = relation.split('=');
    const [moduleId = '', resourceType = ''] = target.split('/');
    const parsed: StaffIndexRelationConfig = { moduleId, name, resourceType };
    return name === '' || moduleId === '' || resourceType === '' || target.split('/').length !== 2
      ? failScaffolding('--relations must be <name>=<module>/<resource type>,...')
      : Effect.succeed(parsed);
  });

const commandDefinitions = {
  action: defineCommand({
    flags: [
      ACCESS_RISK_FLAG,
      ACCESS_SELECTORS_FLAG,
      ACCESS_WORKLOAD_FLAG,
      ACCESS_WORKLOAD_KEYS_FLAG,
      'action',
      'authorization',
      LEGAL_ENTITY_SCOPE_FLAG,
      'module',
      'scope',
      'vertical',
    ],
    generator: actionGenerator,
    help: `Usage:
  pnpm scaffold:action -- --vertical <vertical> --action <action> --legal-entity-scope <required|optional|forbidden> --authorization protected [--access-risk <routine|sensitive|critical>] [--access-selectors <all|assigned|entrusted|team>[,...]] [--access-workload <reason>] [--access-workload-keys <key>[,...]]
  pnpm scaffold:action -- --scope core --module <core.module> --action <action> --legal-entity-scope <required|optional|forbidden> --authorization protected [--access-risk <routine|sensitive|critical>] [--access-selectors <all|assigned|entrusted|team>[,...]] [--access-workload <reason>] [--access-workload-keys <key>[,...]]

Generate one typed, fail-closed Action registration with a governed write entrypoint.
MicroVertical Actions are tenant-scoped; Core Actions are explicitly system-scoped.

Required flags:
  --action <action>      Action name (lower-kebab-case)
  --legal-entity-scope   Required legal-entity behavior: required, optional, or forbidden
  --vertical <vertical>  Existing generated vertical folder; exclusive with Core ownership
  --scope core           Required only for Core ownership; forbidden with --vertical
  --module <core.module> Stable core.* module key; required only with --scope core
  --authorization       Must be protected: every Action carries its own access carrier

Options:
  --access-risk <risk>   Declaration risk tier; defaults to sensitive
  --access-selectors <selectors>  Record slots the capability is granted on; defaults to none (scope-wide)
  --access-workload <reason>      Emit a trusted-workload marker instead of a human capability (O29/O59)
  --access-workload-keys <keys>   Registered workload keys the marker admits, comma-separated; required with --access-workload (O73)
  --help                 Show this help without writing
`,
    requiredFlags: ['action', 'authorization', LEGAL_ENTITY_SCOPE_FLAG],
    toConfig: (flags) =>
      Effect.gen(function* actionConfigEffect() {
        const action = flags.action ?? '';
        const { legalEntityScope } = flags;
        if (!isLegalEntityScope(legalEntityScope)) {
          return yield* failScaffolding('--legal-entity-scope must be required, optional, or forbidden');
        }
        if (flags.authorizationMode !== 'protected') {
          return yield* failScaffolding('--authorization must be protected for Actions');
        }
        const accessCarrier = yield* requireAccessCarrierFlags(flags);
        const { accessWorkload } = flags;
        if (
          accessWorkload !== undefined &&
          (accessCarrier.accessRisk !== undefined || accessCarrier.accessSelectors !== undefined)
        ) {
          return yield* failScaffolding('a workload Action declares no access risk or selectors');
        }
        const workloadKeys = Option.getOrUndefined(yield* parseAccessWorkloadKeys(flags.accessWorkloadKeys));
        if (accessWorkload !== undefined && workloadKeys === undefined) {
          return yield* failScaffolding('--access-workload requires --access-workload-keys (O73)');
        }
        const carrier: AccessCarrierFlags =
          accessWorkload === undefined ? accessCarrier : { accessWorkload, accessWorkloadKeys: workloadKeys };
        const { module, scope, vertical } = flags;
        if (vertical !== undefined) {
          if (scope !== undefined || module !== undefined) {
            return yield* failScaffolding('--vertical is mutually exclusive with --scope and --module');
          }
          return {
            action,
            authorization: 'protected' as const,
            legalEntityScope,
            ...carrier,
            vertical,
          };
        }
        if (scope !== 'core') {
          return yield* failScaffolding('--scope core is required when --vertical is not supplied');
        }
        if (module === undefined) {
          return yield* failScaffolding('--module is required for Core Action ownership');
        }
        return {
          action,
          authorization: 'protected' as const,
          legalEntityScope,
          module,
          ...carrier,
          scope,
        };
      }),
  }),
  'action-http': defineCommand({
    flags: [
      'action',
      APPROVED_EXECUTION_FLAG,
      PROPOSAL_ONLY_FLAG,
      'vertical',
      SCHEMA_MODULE_FLAG,
      RESULT_SCHEMA_FLAG,
      DOMAIN_PROBLEM_FLAG,
      'scope',
      'module',
      CONTRACT_MODULE_FLAG,
      DOMAIN_ERROR_KIND_FLAG,
      REQUEST_SERVICES_FLAG,
      PRINCIPAL_RESOLVER_FLAG,
      HOST_LAYER_FLAG,
    ],
    generator: actionHttpGeneratorEntry,
    help: `Usage:
  pnpm scaffold:action-http -- --vertical <vertical> --action <action> [--proposal-only | --approved-execution]
  pnpm scaffold:action-http -- --scope core --module <core.module> --action <action> --contract-module <@app/core-runtime/export> [--domain-error-kind <Tag=kind>] [--request-services <./file.ts#export | name>] [--host-layer <name>] [--principal-resolver <name>]

Generate one explicit, typed public HTTP transport for an existing Action: a MicroVertical Action on its own
API, or a Core-owned Action on the Shell host (\`POST /core/actions/<action>\`, the Shell's Idempotency-Key header).

Required flags:
  --action <action>      Existing Action name (lower-kebab-case)
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case); exclusive with Core ownership
  --scope core           Core ownership; forbidden with --vertical
  --module <core.module> Stable core.* module key that owns the Action; required with --scope core
  --contract-module <specifier>
                         Core only: the published browser-safe @app/core-runtime/<export> that carries the
                         Action's <Type>PayloadSchema and <Type>ResultSchema; they must be the registration's own

Options:
  --approved-execution   Add the one operation that runs an approved command by its mandate to an existing,
                         proposable endpoint: POST .../execute-approved, whose body is only mandateId.
                         Never part of the default scaffold.
  --proposal-only        Upgrade only the parked-proposal transport of an existing endpoint: the 202
                         success entry, the trusted handler's success contract and the client intent.
                         Preserves owner error schemas, problem mappers, recovery text, custom server
                         header decoding, custom client composition and runtime argument positions.
                         Never rewrites problem mappers, barrels or package files, and leaves a
                         run-only or ephemeral Action unchanged.
  --domain-problem <Tag=shared/module.ts#Schema#Mapper> Preserve a typed domain Problem (repeatable)
  --schema-module <path> Adopt canonical schema exports from an owner shared/ module
  --result-schema <name> Result schema export (requires --schema-module)
  --domain-error-kind <Tag=kind> Core only: state the problem kind of a domain error the name heuristic cannot
                         decide (conflict, forbidden, ineligible, notFound or unavailable; repeatable)
  --principal-resolver <name> Core only: host-owned request authentication resolver; defaults to session.
  --request-services <./file.ts#export | name> Core only: an owner-written provider of the request-scoped service the
                         Action needs and no host layer can supply: an export of a module under apps/shell-super-app/api,
                         or a name api/index.ts defines (it must run where the host provides services)
  --host-layer <name>    Core only: a <name>Live layer api/index.ts defines that the Action needs from the host at run
                         time (for example the object store); the route's group is provided with it
  --help                 Show this help without writing
`,
    requiredFlags: ['action'],
    toConfig: (flags) => {
      const { module, scope, vertical } = flags;
      if (vertical !== undefined) {
        return verticalActionHttpConfig(flags, vertical);
      }
      if (scope === undefined) {
        return failScaffolding('missing required flag --vertical');
      }
      return coreActionHttpConfig(flags, scope, module);
    },
  }),
  'action-service': defineCommand({
    flags: ['service', 'vertical'],
    generator: actionServiceGenerator,
    help: `Usage: pnpm scaffold:action-service -- --vertical <vertical> --service <service>

Generate one owner-local Effect service used by generated Actions to access scoped persistence.

Required flags:
  --service <service>    Service name (lower-kebab-case)
  --vertical <vertical> Existing generated vertical folder (lower-kebab-case)

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['service', 'vertical'],
    toConfig: (flags) =>
      Effect.succeed({
        service: flags.service ?? '',
        vertical: flags.vertical ?? '',
      }),
  }),
  'external-http-adapter': defineCommand({
    flags: ['operation', 'provider', 'vertical'],
    generator: externalHttpAdapterGenerator,
    help: `Usage: pnpm scaffold:external-http-adapter -- --vertical <vertical> --provider <provider> --operation <operation>

Generate one private, owner-local Effect HTTP adapter starting point without publishing it.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --provider <provider>  External provider name (lower-kebab-case)
  --operation <operation> Adapter operation name (lower-kebab-case)

Options:
  --help                 Show this help without writing

Example:
  mise exec -- pnpm scaffold:external-http-adapter -- --vertical contacts --provider ares --operation subject
`,
    requiredFlags: ['operation', 'provider', 'vertical'],
    toConfig: (flags) =>
      Effect.succeed({
        operation: flags.operation ?? '',
        provider: flags.provider ?? '',
        vertical: flags.vertical ?? '',
      }),
  }),
  'microvertical-action-boundary': defineCommand({
    flags: ['vertical'],
    generator: actionBoundaryGenerator,
    help: `Usage: pnpm scaffold:microvertical-action-boundary -- --vertical <vertical>

Generate one Shell-user Action identity boundary and fail-closed assertion-redemption seam.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['vertical'],
    toConfig: (flags) => Effect.succeed({ vertical: flags.vertical ?? '' }),
  }),
  'microvertical-page': defineCommand({
    afterGenerate: (result, options, workspaceRoot) => {
      const refresh = (input: RouteRefreshInput) => {
        if (options.routeRefresh === undefined) {
          return defaultRouteRefresh(input);
        }
        return options.routeRefresh(input);
      };
      return Effect.gen(function* refreshGeneratedPagesEffect() {
        if (!('appId' in result) || !Predicate.isString(result.appId)) {
          return yield* failScaffolding('microvertical-page generator returned an invalid result');
        }
        yield* refresh({ appId: result.appId, workspaceRoot });
        return yield* Effect.void;
      });
    },
    flags: [ACCESS_RISK_FLAG, ACCESS_SELECTORS_FLAG, 'authorization', 'page', 'url', 'vertical'],
    generator: microverticalPageGenerator,
    help: `Usage: pnpm scaffold:microvertical-page -- --vertical <vertical> --page <page> --authorization <public|authenticated_principal|protected> [--access-risk <routine|sensitive|critical>] [--url <url>]

Generate one localized, private-first page with a governed tenant page/read entrypoint.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --page <page>          Stable page name (lower-kebab-case)
  --authorization       Explicit page authorization classification

Options:
  --url <url>            Root-relative canonical template of lowercase kebab segments and unique named :parameters; defaults to /<vertical>/<page>
  --access-risk <risk>   Declaration risk tier of a protected page; defaults to sensitive
  --help                 Show this help without writing

Example:
  mise exec -- pnpm scaffold:microvertical-page -- --vertical contacts --page customer-edit --url /contacts/customers/:id/edit
`,
    requiredFlags: ['authorization', 'page', 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* pageConfigEffect() {
        const page = flags.page ?? '';
        const vertical = flags.vertical ?? '';
        const { url } = flags;
        const authorization = yield* requireReadAuthorization(flags, 'microvertical-page');
        return url === undefined ? { ...authorization, page, vertical } : { ...authorization, page, url, vertical };
      }),
  }),
  [MODULE_API_COMMAND]: defineCommand({
    flags: [
      ACCESS_RISK_FLAG,
      ACCESS_SELECTORS_FLAG,
      'authorization',
      'core',
      'module',
      'name',
      PRINCIPAL_RESOLVER_FLAG,
      'vertical',
    ],
    generator: moduleApiGenerator,
    help: `Usage: pnpm scaffold:module-api -- --vertical <vertical> --name <name> --authorization <public|authenticated_principal|protected> [--access-risk <routine|sensitive|critical>] [--access-selectors <all|assigned|entrusted|team>[,...]]
  pnpm scaffold:module-api -- --core --module <core.module> --name <name> --authorization <authenticated_principal|protected> [--access-risk <routine|sensitive|critical>] [--access-selectors <all|assigned|entrusted|team>[,...]] [--principal-resolver <name>]

Generate one typed owner-local module API contract and generated Effect client adapter.

Required flags:
  --vertical <vertical>  Existing generated vertical folder; required without --core
  --core                 Core-owned governed READ; exclusive with --vertical
  --module <core.module> Stable Core module key, required with --core
  --name <name>          API name (lower-kebab-case)
  --authorization       Explicit API authorization classification

Options:
  --access-risk <risk>            Declaration risk tier of a protected read; defaults to sensitive
  --access-selectors <selectors>  Record slots of a record-scoped read; adds the accessTarget scaffold
  --principal-resolver <name>     Core only: host-owned request authentication resolver; defaults to session
  --help                          Show this help without writing
`,
    requiredFlags: ['authorization', 'name'],
    toConfig: (flags) =>
      Effect.gen(function* moduleApiConfigEffect() {
        const authorization = yield* requireReadAuthorization(flags, MODULE_API_COMMAND);
        if (flags.core) {
          if (flags.vertical !== undefined || flags.module === undefined) {
            return yield* failScaffolding('--core requires --module and forbids --vertical');
          }
          return {
            ...authorization,
            core: true as const,
            module: flags.module,
            name: flags.name ?? '',
            principalResolver: flags.principalResolver,
          };
        }
        if (flags.vertical === undefined || flags.module !== undefined || flags.principalResolver !== undefined) {
          return yield* failScaffolding(
            '--vertical is required and --module and --principal-resolver are valid only with --core',
          );
        }
        return {
          ...authorization,
          name: flags.name ?? '',
          vertical: flags.vertical ?? '',
        };
      }),
  }),
  'module-contract': defineCommand({
    flags: ['module', 'vertical'],
    generator: moduleContractGenerator,
    help: `Usage: pnpm scaffold:module-contract -- --vertical <vertical> --module <dotted.module-id>

Generate the mandatory typed OntOS Module Manifest and private owner-local runtime registration.

Required flags:
  --vertical <vertical>       Existing generated vertical folder (lower-kebab-case)
  --module <dotted.module-id> Stable dotted non-core OntOS business module ID

Options:
  --help                      Show this help without writing
`,
    requiredFlags: ['module', 'vertical'],
    toConfig: (flags) =>
      Effect.succeed({
        module: flags.module ?? '',
        vertical: flags.vertical ?? '',
      }),
  }),
  'outbox-message': defineCommand({
    flags: ['action', 'module', 'scope', 'topic', 'vertical'],
    generator: outboxMessageGenerator,
    help: `Usage:
  pnpm scaffold:outbox-message -- --vertical <vertical> --action <action> --topic <topic>
  pnpm scaffold:outbox-message -- --scope core --module <core.module> --action <action> --topic <topic>

Generate one typed Outbox Message factory and schema owned by a generated Action.
MicroVertical messages are owned by a tenant-scoped Action; Core messages are owned by a system-scoped Action.

Required flags:
  --action <action>      Existing generated Action name (lower-kebab-case)
  --topic <topic>        Stable lowercase dot-separated topic
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case); exclusive with Core ownership
  --scope core           Required only for Core ownership; forbidden with --vertical
  --module <core.module> Stable core.* module key; required only with --scope core

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['action', 'topic'],
    toConfig: (flags) =>
      Effect.gen(function* outboxMessageConfigEffect() {
        const action = flags.action ?? '';
        const topic = flags.topic ?? '';
        const { module, scope, vertical } = flags;
        if (vertical !== undefined) {
          if (scope !== undefined || module !== undefined) {
            return yield* failScaffolding('--vertical is mutually exclusive with --scope and --module');
          }
          return { action, topic, vertical };
        }
        if (scope !== 'core') {
          return yield* failScaffolding('--scope core is required when --vertical is not supplied');
        }
        if (module === undefined) {
          return yield* failScaffolding('--module is required for Core Outbox Message ownership');
        }
        return { action, module, scope, topic };
      }),
  }),
  'outbox-worker': defineCommand({
    flags: ['authorization', 'producer', 'topic', 'vertical', 'worker'],
    generator: outboxWorkerGenerator,
    help: `Usage: pnpm scaffold:outbox-worker -- --vertical <vertical> --worker <worker> --producer <producer> --topic <topic> --authorization owner_local_background

Generate one typed, owner-local Outbox Worker with a governed tenant worker/background entrypoint.

Required flags:
  --vertical <vertical>  Existing consumer vertical folder (lower-kebab-case)
  --worker <worker>      Worker name (lower-kebab-case)
  --producer <producer>  Existing producer vertical folder (lower-kebab-case)
  --topic <topic>        Exact published lowercase dot-separated topic
  --authorization       Must be owner_local_background

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['authorization', 'producer', 'topic', 'vertical', 'worker'],
    toConfig: (flags) =>
      Effect.gen(function* outboxWorkerConfigEffect() {
        if (flags.authorizationMode !== 'owner_local_background') {
          return yield* failScaffolding('--authorization must be owner_local_background for Outbox Workers');
        }
        return {
          authorization: 'owner_local_background',
          producer: flags.producer ?? '',
          topic: flags.topic ?? '',
          vertical: flags.vertical ?? '',
          worker: flags.worker ?? '',
        };
      }),
  }),
  policy: defineCommand({
    flags: ['policy', 'scope', 'vertical'],
    generator: policyGenerator,
    help: `Usage:
  pnpm scaffold:policy -- --scope global --policy <policy>
  pnpm scaffold:policy -- --scope microvertical --policy <policy> --vertical <vertical>

Generate one typed, fail-closed global or owner-local Policy.

Required flags:
  --scope <scope>        global or microvertical
  --policy <policy>      Policy name (lower-kebab-case)
  --vertical <vertical>  Required only for microvertical scope; forbidden for global

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['policy', 'scope'],
    toConfig: (flags) =>
      Effect.gen(function* policyConfigEffect() {
        const { scope, vertical } = flags;
        if (scope !== 'global' && scope !== 'microvertical') {
          return yield* failScaffolding('--scope must be global or microvertical');
        }
        const policy = flags.policy ?? '';
        return vertical === undefined ? { policy, scope } : { policy, scope, vertical };
      }),
  }),
  'public-component': defineCommand({
    flags: [ACCESS_RISK_FLAG, ACCESS_SELECTORS_FLAG, 'authorization', 'name', 'vertical'],
    generator: publicComponentGenerator,
    help: `Usage: pnpm scaffold:public-component -- --vertical <vertical> --name <name> --authorization <public|authenticated_principal|protected> [--access-risk <routine|sensitive|critical>]

Generate one owner-local public component with safe Shell contribution and lazy registration.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --name <name>          Component name (lower-kebab-case)
  --authorization       Explicit authorization classification

Options:
  --access-risk <risk>   Declaration risk tier of a protected component; defaults to sensitive
  --help                 Show this help without writing
`,
    requiredFlags: ['authorization', 'name', 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* publicComponentConfigEffect() {
        const authorization = yield* requireReadAuthorization(flags, 'public-component');
        return {
          ...authorization,
          name: flags.name ?? '',
          vertical: flags.vertical ?? '',
        };
      }),
  }),
  report: defineCommand({
    flags: [ACCESS_RISK_FLAG, ACCESS_SELECTORS_FLAG, 'authorization', 'name', 'resource', 'vertical'],
    generator: reportGenerator,
    help: `Usage: pnpm scaffold:report -- --vertical <vertical> --name <name> --resource <resource> --authorization <authenticated_principal|protected> [--access-risk <routine|sensitive|critical>]

Generate one owner-local report provider with a generated Effect adapter and safe Shell binding.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --name <name>          Report name (lower-kebab-case)
  --resource <resource>  Existing owner-local resource key (lower-kebab-case)
  --authorization       Explicit authorization classification

Options:
  --access-risk <risk>   Declaration risk tier of a protected report; defaults to sensitive
  --help                 Show this help without writing
`,
    requiredFlags: ['authorization', 'name', 'resource', 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* reportConfigEffect() {
        const authorization = yield* requireReadAuthorization(flags, 'report');
        return {
          ...authorization,
          name: flags.name ?? '',
          resource: flags.resource ?? '',
          vertical: flags.vertical ?? '',
        };
      }),
  }),
  resource: defineCommand({
    flags: ['resource', 'vertical'],
    generator: resourceGenerator,
    help: `Usage: pnpm scaffold:resource -- --vertical <vertical> --resource <resource>

Generate one public Effect Schema-backed ResourceRef and register its conservative descriptor.

Required flags:
  --vertical <vertical>  Existing generated vertical folder or core for Core-owned references
  --resource <resource>  Stable resource name (lower-kebab-case)

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['resource', 'vertical'],
    toConfig: (flags) =>
      Effect.succeed({
        resource: flags.resource ?? '',
        vertical: flags.vertical ?? '',
      }),
  }),
  'retire-contribution': defineCommand({
    flags: ['kind', 'name', 'topic', 'vertical'],
    generator: retireContributionGenerator,
    help: `Usage: pnpm scaffold:retire-contribution -- --vertical <vertical> --kind <action|api|page|worker|outbox-message|action-http> --name <name>

Retire one exact generated contribution atomically.

Before writing, every surviving workspace source and package.json is scanned as text for the base names of the
deleted files, the names they export, and the keys the retirement removes. The scan is textual and conservative:
any whole-token mention refuses the retirement and changes nothing. The compiler and CI prove import correctness.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --kind <action|api|page|worker|outbox-message|action-http> Generated contribution category
  --name <name>          Stable contribution name (lower-kebab-case)
  --topic <topic>        Published topic (required only for outbox-message)

Options:
  --help                 Show this help without writing
`,
    requiredFlags: ['kind', 'name', 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* retireContributionConfigEffect() {
        const { kind, topic } = flags;
        if (!Schema.is(Schema.Literals(RETIRE_CONTRIBUTION_KINDS))(kind)) {
          return yield* failScaffolding(`--kind must be one of: ${RETIRE_CONTRIBUTION_KINDS.join(', ')}`);
        }
        const name = flags.name ?? '';
        const vertical = flags.vertical ?? '';
        if (kind === 'outbox-message') {
          if (topic === undefined) {
            return yield* failScaffolding('--topic is required for outbox-message retirement');
          }
          return { kind, name, topic, vertical };
        }
        if (topic !== undefined) {
          return yield* failScaffolding('--topic is only allowed for outbox-message retirement');
        }
        return { kind, name, vertical };
      }),
  }),
  'search-provider': defineCommand({
    flags: [ACCESS_RISK_FLAG, ACCESS_SELECTORS_FLAG, 'authorization', 'name', 'resource', 'vertical'],
    generator: searchProviderGenerator,
    help: `Usage: pnpm scaffold:search-provider -- --vertical <vertical> --name <name> --resource <resource> --authorization <authenticated_principal|protected> [--access-risk <routine|sensitive|critical>]

Generate one owner-local search provider with a generated Effect adapter and safe Shell binding.

Required flags:
  --vertical <vertical>  Existing generated vertical folder (lower-kebab-case)
  --name <name>          Provider name (lower-kebab-case)
  --resource <resource>  Existing owner-local resource key (lower-kebab-case)
  --authorization       Explicit authorization classification

Options:
  --access-risk <risk>   Declaration risk tier of a protected provider read; defaults to sensitive
  --help                 Show this help without writing
`,
    requiredFlags: ['authorization', 'name', 'resource', 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* searchProviderConfigEffect() {
        const authorization = yield* requireReadAuthorization(flags, 'search-provider');
        return {
          ...authorization,
          name: flags.name ?? '',
          resource: flags.resource ?? '',
          vertical: flags.vertical ?? '',
        };
      }),
  }),
  'search-provider-access': defineCommand({
    flags: [LEGAL_ENTITY_SCOPE_FLAG, 'name', REQUEST_FILTERS_FLAG, 'vertical'],
    generator: searchProviderAccessGenerator,
    help: `Usage: pnpm scaffold:search-provider-access -- --vertical <vertical> --name <name> --legal-entity-scope <required|optional> --request-filters <includeArchived[,role]>

Safely update only Codesmith-owned access metadata and request filters for an existing search provider.
The descriptor's accessKey is the declaration key of the provider's own governed search read.

Required flags:
  --vertical <vertical>          Existing generated vertical folder (lower-kebab-case)
  --name <name>                  Existing generated provider name (lower-kebab-case)
  --legal-entity-scope <scope>   required or optional
  --request-filters <filters>    Comma-separated includeArchived and role allowlist

Options:
  --help                         Show this help without writing
`,
    requiredFlags: [LEGAL_ENTITY_SCOPE_FLAG, 'name', REQUEST_FILTERS_FLAG, 'vertical'],
    toConfig: (flags) =>
      Effect.gen(function* searchProviderAccessConfigEffect() {
        const { legalEntityScope } = flags;
        const filters = (flags.requestFilters ?? '').split(',').filter((value) => value !== '');
        if (!isSearchLegalEntityScope(legalEntityScope)) {
          return yield* failScaffolding('--legal-entity-scope must be required or optional');
        }
        if (!filters.every(isRequestFilter)) {
          return yield* failScaffolding('--request-filters may contain only includeArchived and role');
        }
        const config: SearchProviderAccessScaffoldConfig = {
          legalEntityScope,
          name: flags.name ?? '',
          requestFilters: filters.filter(isRequestFilter),
          vertical: flags.vertical ?? '',
        };
        return config;
      }),
  }),
  'staff-index': defineCommand({
    flags: [
      BODY_FLAG,
      EXACT_LOOKUP_FLAG,
      FIELD_GATES_FLAG,
      FIELD_GRANTS_INEXPRESSIBLE_FLAG,
      IDENTIFIERS_FLAG,
      LEGAL_ENTITY_SCOPE_FLAG,
      LIST_ACCESS_FLAG,
      LIST_READ_FLAG,
      'name',
      OTHER_DIMENSIONS_FLAG,
      OWNER_VISIBILITY_FLAG,
      RELATIONS_FLAG,
      REPEATED_FLAG,
      'resource',
      SECONDARY_FLAG,
      TITLE_FLAG,
      'vertical',
    ],
    generator: indexContributionGenerator,
    help: `Usage: pnpm scaffold:staff-index -- --vertical <vertical> --name <name> --resource <resource> --title <field> --legal-entity-scope <required|optional|forbidden> --exact-lookup <true|false> --field-grants-inexpressible <true|false> [--identifiers <fields>] [--secondary <fields>] [--body <fields>] [--repeated <fields>] [--list-access <${STAFF_INDEX_LIST_ACCESS_COLUMNS.join(',')}>] [--other-dimensions <dimensions>] [--list-read <module>#<export> --field-gates <field>=<gate>+<gate>,...] [--owner-visibility <schema>.<function>] [--relations <name>=<module>/<resource type>,...]

Contribute one resource type of an owner MicroVertical to the unified OntOS Search staff corpus: registers the unit in
src/staff-search.registrations.ts (UI-free; the module manifest spreads it into publicSurface.staffSearch and the API and
worker hosts read it there) and, for a unit Core indexes, generates src/search/<name>.staff-index.ts with the typed entry
and the Core staff writer operations (upsert, tombstone, backfill, begin and flip of a rebuild epoch).
Use the full governed field path (e.g. address.origin.postalAddress) for facts and field gates. The writer
uses the leaf (postalAddress) as its input member, so every mapped field must have a distinct member name.

Required flags:
  --vertical <vertical>              Existing generated vertical folder (lower-kebab-case)
  --name <name>                      Staff index name (lower-kebab-case); names the generated file
  --resource <resource>              Resource the module declares (lower-kebab-case)
  --title <field>                    Field key of the title text (weight class A)
  --legal-entity-scope <scope>       Company scope of the unit's staff LIST read: required, optional or forbidden
  --exact-lookup <true|false>        The owner serves a governed exact lookup of one record
  --field-grants-inexpressible <true|false>  Caller-dependent field grants cannot be expressed as hiding the title and roles

Options:
  --identifiers <fields>             Comma-separated exact identifier field keys
  --secondary <fields>               Comma-separated secondary text field keys (weight class B)
  --body <fields>                    Comma-separated body text field keys (weight class C)
  --repeated <fields>                Comma-separated text field keys a record lists several values of
  --list-access <columns>            Comma-separated list-access columns: ${STAFF_INDEX_LIST_ACCESS_COLUMNS.join(', ')}
  --other-dimensions <dimensions>    Comma-separated further visibility dimensions Core Access does not evaluate
  --list-read <module>#<export>      The governed staff read of the unit (its LIST read, or its detail read when the owner
                                     lists it nowhere): ./relative owner module and its Read export; required for an
                                     indexed unit (without it the unit is never indexed)
  --field-gates <gates>              With --list-read: every mapped field once as field=gate+gate (field= attests no gate)
  --owner-visibility <function>      The owner's published staff visibility function, <schema>.<function>: the unit is
                                     owner-checked and indexed although Core Access does not evaluate its other dimensions
  --relations <relations>            Units of other owners an entry may be related to, as name=<module>/<resource type>:
                                     the entry also matches what an admitted related entry matches
  --help                             Show this help without writing
`,
    requiredFlags: [
      EXACT_LOOKUP_FLAG,
      FIELD_GRANTS_INEXPRESSIBLE_FLAG,
      LEGAL_ENTITY_SCOPE_FLAG,
      'name',
      'resource',
      TITLE_FLAG,
      'vertical',
    ],
    toConfig: (flags) =>
      Effect.gen(function* staffIndexConfigEffect() {
        const { exactLookup, fieldGrantsInexpressible, legalEntityScope } = flags;
        if (!isLegalEntityScope(legalEntityScope)) {
          return yield* failScaffolding('--legal-entity-scope must be required, optional or forbidden');
        }
        if (!isBooleanFlag(exactLookup) || !isBooleanFlag(fieldGrantsInexpressible)) {
          return yield* failScaffolding('--exact-lookup and --field-grants-inexpressible must be true or false');
        }
        const listAccess = commaSeparated(flags.listAccess);
        if (!listAccess.every(isStaffIndexListAccessColumn)) {
          return yield* failScaffolding(`--list-access may contain only ${STAFF_INDEX_LIST_ACCESS_COLUMNS.join(', ')}`);
        }
        const listRead = yield* staffIndexListRead(flags.listRead, flags.fieldGates);
        const ownerVisibility = yield* staffIndexOwnerVisibility(flags.ownerVisibility);
        const relations = yield* staffIndexRelations(flags.relations);
        const config: IndexContributionScaffoldConfig = {
          body: commaSeparated(flags.body),
          exactLookup: exactLookup === 'true',
          fieldGrantsInexpressible: fieldGrantsInexpressible === 'true',
          identifiers: commaSeparated(flags.identifiers),
          legalEntityScope,
          listAccess,
          listRead,
          name: flags.name ?? '',
          otherDimensions: commaSeparated(flags.otherDimensions),
          ownerVisibility,
          relations,
          repeated: commaSeparated(flags.repeated),
          resource: flags.resource ?? '',
          secondary: commaSeparated(flags.secondary),
          title: flags.title ?? '',
          vertical: flags.vertical ?? '',
        };
        return config;
      }),
  }),
} satisfies Readonly<Record<ScaffoldCommand, CommandDefinition>>;

export const isScaffoldCommand = Schema.is(ScaffoldCommandSchema);

export const getHelpText = (command: ScaffoldCommand): string => commandDefinitions[command].help;

const isFlagArgument = (flag: string): boolean => flag.startsWith('--') && flag !== '--' && !flag.includes('=');

const parseFlagPair = (
  command: ScaffoldCommand,
  allowed: ReadonlySet<string>,
  parsed: Map<string, string>,
  flag: string | undefined,
  value: string | undefined,
) =>
  Effect.gen(function* parseFlagPairEffect() {
    if (flag === undefined || !isFlagArgument(flag)) {
      return yield* failScaffolding(`invalid argument ${flag ?? '<missing>'}; use separate --flag value pairs`);
    }
    const name = flag.slice(2);
    if (!allowed.has(name)) {
      return yield* failScaffolding(`unknown flag --${name} for scaffold:${command}`);
    }
    if (parsed.has(name) && !(command === 'action-http' && REPEATABLE_ACTION_HTTP_FLAGS.has(name))) {
      return yield* failScaffolding(`flag --${name} may be supplied only once`);
    }
    if (value === undefined || value.startsWith('--') || value.trim().length === 0) {
      return yield* failScaffolding(`flag --${name} requires one non-empty value`);
    }
    const previous = parsed.get(name);
    parsed.set(name, REPEATABLE_ACTION_HTTP_FLAGS.has(name) && previous !== undefined ? `${previous},${value}` : value);
    return yield* Effect.void;
  });

const normalizeForwardedArguments = (argumentsList: readonly string[]): readonly string[] => {
  if (argumentsList[0] === '--') {
    return argumentsList.slice(1);
  }
  return argumentsList;
};

const parseFlags = (
  command: ScaffoldCommand,
  argumentsList: readonly string[],
): Effect.Effect<ParsedScaffoldFlags, ScaffoldingError> =>
  Effect.gen(function* parseFlagsEffect() {
    const definition = commandDefinitions[command];
    const allowed = new Set(definition.flags);
    const parsed = new Map<string, string>();
    const coreCount = argumentsList.filter((argument) => argument === '--core').length;
    if (coreCount > 1) {
      return yield* failScaffolding('flag --core may be supplied only once');
    }
    const core = command === MODULE_API_COMMAND && coreCount === 1;
    const proposalOnlyCount = argumentsList.filter((argument) => argument === `--${PROPOSAL_ONLY_FLAG}`).length;
    if (proposalOnlyCount > 1) {
      return yield* failScaffolding(`flag --${PROPOSAL_ONLY_FLAG} may be supplied only once`);
    }
    const proposalOnly = command === ACTION_HTTP_COMMAND && proposalOnlyCount === 1;
    const approvedCount = argumentsList.filter((argument) => argument === `--${APPROVED_EXECUTION_FLAG}`).length;
    if (approvedCount > 1) {
      return yield* failScaffolding(`flag --${APPROVED_EXECUTION_FLAG} may be supplied only once`);
    }
    const approvedExecution = command === ACTION_HTTP_COMMAND && approvedCount === 1;
    const booleanArguments = new Set(
      [
        core ? '--core' : undefined,
        proposalOnly ? `--${PROPOSAL_ONLY_FLAG}` : undefined,
        approvedExecution ? `--${APPROVED_EXECUTION_FLAG}` : undefined,
      ].filter((argument) => argument !== undefined),
    );
    const normalizedArguments =
      booleanArguments.size === 0 ? argumentsList : argumentsList.filter((argument) => !booleanArguments.has(argument));
    for (let index = 0; index < normalizedArguments.length; index += 2) {
      const flag = normalizedArguments[index];
      const value = normalizedArguments[index + 1];
      yield* parseFlagPair(command, allowed, parsed, flag, value);
    }
    for (const required of definition.requiredFlags) {
      if (!parsed.has(required)) {
        return yield* failScaffolding(`missing required flag --${required}`);
      }
    }
    return {
      accessRisk: parsed.get(ACCESS_RISK_FLAG),
      accessSelectors: parsed.get(ACCESS_SELECTORS_FLAG),
      accessWorkload: parsed.get(ACCESS_WORKLOAD_FLAG),
      accessWorkloadKeys: parsed.get(ACCESS_WORKLOAD_KEYS_FLAG),
      action: parsed.get('action'),
      approvedExecution,
      authorizationMode: parsed.get('authorization'),
      body: parsed.get(BODY_FLAG),
      contractModule: parsed.get(CONTRACT_MODULE_FLAG),
      core,
      domainErrorKind: parsed.get(DOMAIN_ERROR_KIND_FLAG),
      domainProblem: parsed.get(DOMAIN_PROBLEM_FLAG),
      exactLookup: parsed.get(EXACT_LOOKUP_FLAG),
      fieldGates: parsed.get(FIELD_GATES_FLAG),
      fieldGrantsInexpressible: parsed.get(FIELD_GRANTS_INEXPRESSIBLE_FLAG),
      hostLayer: parsed.get(HOST_LAYER_FLAG),
      identifiers: parsed.get(IDENTIFIERS_FLAG),
      kind: parsed.get('kind'),
      legalEntityScope: parsed.get(LEGAL_ENTITY_SCOPE_FLAG),
      listAccess: parsed.get(LIST_ACCESS_FLAG),
      listRead: parsed.get(LIST_READ_FLAG),
      module: parsed.get('module'),
      name: parsed.get('name'),
      operation: parsed.get('operation'),
      otherDimensions: parsed.get(OTHER_DIMENSIONS_FLAG),
      ownerVisibility: parsed.get(OWNER_VISIBILITY_FLAG),
      page: parsed.get('page'),
      policy: parsed.get('policy'),
      principalResolver: parsed.get(PRINCIPAL_RESOLVER_FLAG),
      producer: parsed.get('producer'),
      proposalOnly,
      provider: parsed.get('provider'),
      relations: parsed.get(RELATIONS_FLAG),
      repeated: parsed.get(REPEATED_FLAG),
      requestFilters: parsed.get(REQUEST_FILTERS_FLAG),
      requestServices: parsed.get(REQUEST_SERVICES_FLAG),
      resource: parsed.get('resource'),
      resultSchema: parsed.get(RESULT_SCHEMA_FLAG),
      schemaModule: parsed.get(SCHEMA_MODULE_FLAG),
      scope: parsed.get('scope'),
      secondary: parsed.get(SECONDARY_FLAG),
      service: parsed.get('service'),
      title: parsed.get(TITLE_FLAG),
      topic: parsed.get('topic'),
      url: parsed.get('url'),
      vertical: parsed.get('vertical'),
      worker: parsed.get('worker'),
    };
  });

export const runScaffoldEffect = Effect.fn('runScaffold')(function* runScaffoldEffectGenerator(
  command: ScaffoldCommand,
  rawArguments: readonly string[],
  options: RunScaffoldOptions = {},
): Effect.fn.Return<RunScaffoldResult, ScaffoldingError, NodeServices.NodeServices> {
  const argumentsList = normalizeForwardedArguments(rawArguments);
  if (argumentsList.length === 1 && argumentsList[0] === '--help') {
    return { help: getHelpText(command), kind: 'help' };
  }
  const flags = yield* parseFlags(command, argumentsList);
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const definition = commandDefinitions[command];
  const result = yield* definition.generate(flags, workspaceRoot);
  if (definition.afterGenerate !== undefined) {
    yield* definition.afterGenerate(result, options, workspaceRoot);
  }
  return { kind: 'generated', result };
});

const optionalTextFlag = (name: string) => Flag.String(name).pipe(Flag.optional);
const forwardedArguments = Argument.variadic(Argument.String('forwarded flags'));
const cliFlags = {
  accessRisk: optionalTextFlag(ACCESS_RISK_FLAG),
  accessSelectors: optionalTextFlag(ACCESS_SELECTORS_FLAG),
  accessWorkload: optionalTextFlag(ACCESS_WORKLOAD_FLAG),
  accessWorkloadKeys: optionalTextFlag(ACCESS_WORKLOAD_KEYS_FLAG),
  action: optionalTextFlag('action'),
  approvedExecution: Flag.Boolean(APPROVED_EXECUTION_FLAG).pipe(Flag.withDefault(false)),
  authorization: optionalTextFlag('authorization'),
  body: optionalTextFlag(BODY_FLAG),
  contractModule: optionalTextFlag(CONTRACT_MODULE_FLAG),
  core: Flag.Boolean('core').pipe(Flag.withDefault(false)),
  domainErrorKind: Flag.String(DOMAIN_ERROR_KIND_FLAG).pipe(
    Flag.atLeast(0),
    Flag.map((values) => (values.length === 0 ? Option.none<string>() : Option.some(values.join(',')))),
  ),
  domainProblem: Flag.String(DOMAIN_PROBLEM_FLAG).pipe(
    Flag.atLeast(0),
    Flag.map((values) => (values.length === 0 ? Option.none<string>() : Option.some(values.join(',')))),
  ),
  exactLookup: optionalTextFlag(EXACT_LOOKUP_FLAG),
  fieldGates: optionalTextFlag(FIELD_GATES_FLAG),
  fieldGrantsInexpressible: optionalTextFlag(FIELD_GRANTS_INEXPRESSIBLE_FLAG),
  hostLayer: optionalTextFlag(HOST_LAYER_FLAG),
  identifiers: optionalTextFlag(IDENTIFIERS_FLAG),
  kind: optionalTextFlag('kind'),
  legalEntityScope: optionalTextFlag(LEGAL_ENTITY_SCOPE_FLAG),
  listAccess: optionalTextFlag(LIST_ACCESS_FLAG),
  listRead: optionalTextFlag(LIST_READ_FLAG),
  module: optionalTextFlag('module'),
  name: optionalTextFlag('name'),
  operation: optionalTextFlag('operation'),
  otherDimensions: optionalTextFlag(OTHER_DIMENSIONS_FLAG),
  ownerVisibility: optionalTextFlag(OWNER_VISIBILITY_FLAG),
  page: optionalTextFlag('page'),
  policy: optionalTextFlag('policy'),
  principalResolver: optionalTextFlag(PRINCIPAL_RESOLVER_FLAG),
  producer: optionalTextFlag('producer'),
  proposalOnly: Flag.Boolean(PROPOSAL_ONLY_FLAG).pipe(Flag.withDefault(false)),
  provider: optionalTextFlag('provider'),
  relations: optionalTextFlag(RELATIONS_FLAG),
  repeated: optionalTextFlag(REPEATED_FLAG),
  requestFilters: optionalTextFlag(REQUEST_FILTERS_FLAG),
  requestServices: optionalTextFlag(REQUEST_SERVICES_FLAG),
  resource: optionalTextFlag('resource'),
  resultSchema: optionalTextFlag(RESULT_SCHEMA_FLAG),
  schemaModule: optionalTextFlag(SCHEMA_MODULE_FLAG),
  scope: optionalTextFlag('scope'),
  secondary: optionalTextFlag(SECONDARY_FLAG),
  service: optionalTextFlag('service'),
  title: optionalTextFlag(TITLE_FLAG),
  topic: optionalTextFlag('topic'),
  url: optionalTextFlag('url'),
  vertical: optionalTextFlag('vertical'),
  worker: optionalTextFlag('worker'),
} as const;

const cliFlagName = (key: string): string => key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

const toCliArguments = (
  values: Readonly<
    Partial<
      Record<Exclude<keyof typeof cliFlags, 'approvedExecution' | 'core' | 'proposalOnly'>, Option.Option<string>>
    >
  > & {
    readonly approvedExecution?: boolean;
    readonly core?: boolean;
    readonly proposalOnly?: boolean;
  },
): readonly string[] =>
  Object.entries(values).flatMap(([key, value]) => {
    if (key === 'approvedExecution' || key === 'core' || key === 'proposalOnly') {
      return value === true ? [`--${cliFlagName(key)}`] : [];
    }
    return value !== undefined && Option.isOption(value) && Option.isSome(value)
      ? [`--${cliFlagName(key)}`, value.value]
      : [];
  });

const executeCliCommand =
  (command: ScaffoldCommand) =>
  ({
    forwarded,
    ...values
  }: Readonly<
    Partial<
      Record<Exclude<keyof typeof cliFlags, 'approvedExecution' | 'core' | 'proposalOnly'>, Option.Option<string>>
    >
  > & {
    readonly approvedExecution?: boolean;
    readonly core?: boolean;
    readonly forwarded: readonly string[];
    readonly proposalOnly?: boolean;
  }) =>
    Effect.gen(function* executeCliCommandEffect() {
      const result = yield* runScaffoldEffect(command, [...toCliArguments(values), ...forwarded]);
      if (result.kind === 'help') {
        yield* Console.log(result.help);
      }
    });

const cliSubcommands = scaffoldCommandValues.map((command) =>
  Command.make(
    command,
    {
      ...Object.fromEntries(
        Object.entries(cliFlags).filter(([key]) => commandDefinitions[command].flags.includes(cliFlagName(key))),
      ),
      forwarded: forwardedArguments,
    },
    executeCliCommand(command),
  ),
);

const cliRoot = Command.make('scaffold').pipe(Command.withSubcommands(cliSubcommands));

const customHelp = GlobalFlag.Action({
  flag: Flag.Boolean('help').pipe(Flag.withAlias('h')),
  run: (_enabled, { commandPath }) => {
    const command = commandPath.at(-1);
    return command !== undefined && isScaffoldCommand(command)
      ? Console.log(getHelpText(command))
      : Console.log(`Available scaffold commands:\n${scaffoldCommandValues.join('\n')}`);
  },
});

const [, entryPath] = process.argv;
if (entryPath !== undefined && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
  const cliProgram = Effect.updateService(
    Effect.matchEffect(Command.run(cliRoot, { version: '0.1.0' }), {
      onFailure: (error) =>
        Effect.logError(`Scaffold failed: ${String(error)}`).pipe(Effect.andThen(Effect.fail(error))),
      onSuccess: () => Effect.void,
    }),
    CliConfig.CliConfig,
    () => CliConfig.make({ builtIns: [customHelp] }),
  );
  const cliLayer = Layer.effectDiscard(cliProgram).pipe(Layer.provide(NodeServices.layer));
  NodeRuntime.runMain(Effect.scoped(Layer.build(cliLayer)), { disableErrorReporting: true });
}
