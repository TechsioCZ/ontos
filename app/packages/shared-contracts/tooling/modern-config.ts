import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import type { AppUserConfig } from '@modern-js/app-tools';
import { getBuildConfigEnvironment, resolveDeployTarget } from '@modern-js/app-tools-extensions/config';
import { Cause, Effect, Exit, FileSystem, Predicate } from 'effect';
import type { Context } from 'effect';
import {
  getOrElse as getOptionOrElse,
  getOrUndefined as getOptionOrUndefined,
  isNone as isOptionNone,
  toArray as optionToArray,
} from 'effect/Option';
import type { Option } from 'effect/Option';
import { getOrThrow as getResultOrThrow, isSuccess as isResultSuccess } from 'effect/Result';
import {
  Array as ArraySchema,
  Literals,
  OptionFromNullOr,
  OptionFromUndefinedOr,
  String as StringSchema,
  Struct,
  Trim,
  check,
  decodeUnknownResult,
  isMinLength,
  makeFilter,
} from 'effect/Schema';

import type {
  CloudflareHyperdriveBinding,
  DatabaseIdentity,
} from '../../core-runtime/src/db/database-identity-manifest.ts';

type BuildEnvironmentReader = (name: string) => string | undefined;

const BROWSER_TARGETS = ['Chrome >= 144', 'Safari >= 27', 'iOS >= 27'];

const browserTargetTools: AppUserConfig['tools'] = {
  // A function replaces the preset's ['defaults'] list instead of merging it into our targets.
  autoprefixer: (config) => ({ ...config, overrideBrowserslist: BROWSER_TARGETS }),
};

/**
 * The Hyperdrive bindings a Worker build declares: the `cloudflareHyperdrive` of each database
 * identity the Worker serves. `null` marks an identity without a Worker binding and fails the build.
 * An explicit empty list declares an infrastructure-only Worker with no data-plane bindings.
 */
type CloudflareHyperdriveBuildBindings = readonly DatabaseIdentity['cloudflareHyperdrive'][];

const NonEmptyBuildStringSchema = OptionFromUndefinedOr(Trim.pipe(check(isMinLength(1))));

/** Reads a build input from the framework build environment; blank values count as unset. */
const readBuildEnvironmentValue: BuildEnvironmentReader = (name) => {
  const decoded = decodeUnknownResult(NonEmptyBuildStringSchema)(getBuildConfigEnvironment(name));
  return isResultSuccess(decoded) ? getOptionOrUndefined(decoded.success) : undefined;
};

type DevelopmentMiddlewareSetup = Parameters<
  NonNullable<NonNullable<AppUserConfig['dev']>['setupMiddlewares']>[number]
>[0];

const DEVELOPMENT_MCP_TOOL_CATALOG = '/.well-known/ontos-module-mcp-tools.json';

const DEVELOPMENT_CONTRACT_ARTIFACTS: ReadonlySet<string> = new Set([
  '/.well-known/ontos-module-manifest.json',
  DEVELOPMENT_MCP_TOOL_CATALOG,
]);

type DevelopmentMiddlewareInstaller = (setup: DevelopmentMiddlewareSetup) => void;

const installDevelopmentContractMiddleware =
  (moduleUrl: string, context: Context.Context<FileSystem.FileSystem>): DevelopmentMiddlewareInstaller =>
  ({ unshift }) => {
    unshift((request, response, next) => {
      const requestPath = request.url?.split('?', 1)[0];
      if (requestPath === undefined || !DEVELOPMENT_CONTRACT_ARTIFACTS.has(requestPath)) {
        next();
        return;
      }
      const controller = new AbortController();
      const onClose = () => controller.abort();
      response.once('close', onClose);
      Effect.runCallbackWith(context)(
        Effect.gen(function* readDevelopmentContract() {
          const fileSystem = yield* FileSystem.FileSystem;
          return yield* fileSystem.readFile(fileURLToPath(new URL(`.dev-public${requestPath}`, moduleUrl)));
        }).pipe(
          // Preparation removes a module's catalog without an MCP contribution, never its manifest.
          Effect.catchIf(
            (error) => requestPath === DEVELOPMENT_MCP_TOOL_CATALOG && Predicate.isTagged(error.reason, 'NotFound'),
            () => Effect.undefined,
          ),
        ),
        {
          onExit: (exit) => {
            response.removeListener('close', onClose);
            if (controller.signal.aborted) {
              return;
            }
            if (Exit.isFailure(exit)) {
              next(Cause.squash(exit.cause));
              return;
            }
            const contract = exit.value;
            response.setHeader('Cache-Control', 'no-cache');
            if (contract === undefined) {
              response.statusCode = 404;
              response.end(Buffer.alloc(0));
              return;
            }
            response.setHeader('Content-Type', 'application/json');
            response.setHeader('Content-Length', String(contract.byteLength));
            response.end(Buffer.from(contract));
          },
          signal: controller.signal,
        },
      );
    });
  };

/** Captures the filesystem at the native development-server composition boundary. */
export const makeDevelopmentContractMiddleware = (
  moduleUrl: string,
): Effect.Effect<DevelopmentMiddlewareInstaller, never, FileSystem.FileSystem> =>
  Effect.map(Effect.context<FileSystem.FileSystem>(), (context) =>
    installDevelopmentContractMiddleware(moduleUrl, context),
  );

/** Serves the unit's prepared development module contract and its MCP tool catalog ahead of locale redirects. */
export const createDevelopmentContractMiddleware = (moduleUrl: string): DevelopmentMiddlewareInstaller =>
  Effect.runSync(makeDevelopmentContractMiddleware(moduleUrl).pipe(Effect.provide(NodeFileSystem.layer)));

const requiredCloudflareBuildValue = (envValue: BuildEnvironmentReader, name: string): string =>
  getResultOrThrow(
    decodeUnknownResult(
      Trim.pipe(check(isMinLength(1, { message: `${name} is required for a Cloudflare Worker build` }))),
    )(envValue(name) ?? ''),
  );

const DeclaredCloudflareHyperdrivesSchema = Struct({ binding: StringSchema, idVariable: StringSchema }).pipe(
  OptionFromNullOr,
  ArraySchema,
  check(
    makeFilter((hyperdrives: readonly Option<CloudflareHyperdriveBinding>[]) =>
      hyperdrives.some(isOptionNone)
        ? 'A Cloudflare Worker build names a database identity that has no Worker Hyperdrive binding'
        : undefined,
    ),
    makeFilter((hyperdrives: readonly Option<CloudflareHyperdriveBinding>[]) => {
      const bindings = hyperdrives.flatMap((hyperdrive) => optionToArray(hyperdrive).map(({ binding }) => binding));
      const duplicate = bindings.find((binding, index) => bindings.indexOf(binding) !== index);
      return duplicate === undefined ? undefined : `Hyperdrive binding ${duplicate} is declared more than once`;
    }),
  ),
);

const declaredCloudflareHyperdrives = (declared: CloudflareHyperdriveBuildBindings) =>
  getResultOrThrow(decodeUnknownResult(DeclaredCloudflareHyperdrivesSchema)(declared)).flatMap(optionToArray);

const cloudflareHyperdriveBindings = (envValue: BuildEnvironmentReader, declared: CloudflareHyperdriveBuildBindings) =>
  declaredCloudflareHyperdrives(declared).map(({ binding, idVariable }) => ({
    binding,
    id: requiredCloudflareBuildValue(envValue, idVariable),
  }));

/**
 * A data-plane OntOS Worker reaches the private data plane through account objects: PostgreSQL through one
 * Hyperdrive binding per database identity it serves (`HYPERDRIVE` for the shared runtime role, read
 * by Core's `#database-runtime`), and SpiceDB's HTTP gateway through the `SPICEDB` Workers VPC binding
 * (Core's `#spicedb-transport`). It reads the published active Application Composition from the
 * `ONTOS_ACTIVE_APPLICATION_COMPOSITION` Workers KV binding through Core's conditional public source
 * module. Their IDs are reviewed build inputs. An infrastructure-only Worker declares no database
 * identities and receives none of these bindings or credential requirements.
 */
export const createCloudflareDataPlaneBindings = (
  envValue: BuildEnvironmentReader,
  hyperdrives: CloudflareHyperdriveBuildBindings,
) => {
  const bindings = cloudflareHyperdriveBindings(envValue, hyperdrives);
  return {
    vpcServices:
      bindings.length === 0
        ? []
        : [
            {
              binding: 'SPICEDB',
              serviceId: requiredCloudflareBuildValue(envValue, 'ULTRAMODERN_CLOUDFLARE_SPICEDB_VPC_SERVICE_ID'),
            },
          ],
    wrangler: {
      hyperdrive: bindings,
      kv_namespaces:
        bindings.length === 0
          ? []
          : [
              {
                binding: 'ONTOS_ACTIVE_APPLICATION_COMPOSITION',
                id: requiredCloudflareBuildValue(envValue, 'ULTRAMODERN_CLOUDFLARE_COMPOSITION_KV_ID'),
              },
            ],
    },
  };
};

/**
 * CPU budgets per invocation. Workers Paid includes 30M CPU ms a month, so a runaway request is cut
 * off here instead of billed. An API vertical does a few database and SpiceDB round trips (waiting on
 * I/O is not CPU time), and the Shell also renders SSR, so it gets twice the vertical budget.
 *
 * Every BFF request builds and disposes the whole Effect HTTP API runtime, because workerd ties I/O
 * objects to the request that created them, so its CPU cost grows with the API's endpoint count.
 * Catalog (about 200 endpoints) and commerce-customer-context (about 115) spend far more than 100 ms
 * per request, while the next largest vertical has about 20. Workers analytics on stage (72 h, µs
 * rounded to ms): successful requests peaked at 1590 ms (Catalog) and 2015 ms (commerce-customer-context),
 * and the requests Cloudflare cut off had already spent up to 2539 ms. `largeApiVertical` is the
 * smallest round cap above all of them. Raise a cap only with a measured p99 from Workers analytics.
 */
export const CLOUDFLARE_WORKER_CPU_MS = { largeApiVertical: 3000, shell: 200, vertical: 100 } as const;

/**
 * Workers Logs per deployment environment. Every Worker build states its setting, so a deploy never
 * keeps whatever the dashboard last had. The edge deploy sets `ULTRAMODERN_DEPLOYMENT_ENVIRONMENT`;
 * a build without it (a local preview or a CI proof) deploys nowhere and keeps logs off.
 *
 * Stage keeps every invocation: Workers Paid includes 20M log events a month for the account, and
 * stage served about 7.8k Worker invocations a day on its busiest day (Workers analytics,
 * 2026-09-30), about 0.25M a month. Even at ten log lines per invocation that stays near 2.5M events.
 * Lower `head_sampling_rate` only with a measured event count from the Workers Logs telemetry API.
 * Production does not run on Cloudflare yet; its cutover must choose a measured rate here.
 */
export const CLOUDFLARE_WORKER_OBSERVABILITY = {
  development: { enabled: false },
  production: { enabled: false },
  stage: { enabled: true, head_sampling_rate: 1 },
} as const;

const CloudflareDeploymentEnvironmentSchema = OptionFromUndefinedOr(Literals(['stage', 'production']));

/** The Workers Logs setting for the deployment environment this Worker build is for. */
const resolveCloudflareWorkerObservability = (envValue: BuildEnvironmentReader) =>
  CLOUDFLARE_WORKER_OBSERVABILITY[
    getOptionOrElse(
      getResultOrThrow(
        decodeUnknownResult(CloudflareDeploymentEnvironmentSchema)(envValue('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT')),
      ),
      () => 'development' as const,
    )
  ];

/**
 * The data plane plus the cost guards every OntOS Worker carries: it answers only on its reviewed
 * custom domain, the hostname of `publicUrlVariable` (no `*.workers.dev` route and no preview URLs,
 * which would bypass the stage zone's WAF kill switch), and stops after `cpuMs` of CPU per request.
 * Wrangler creates the custom domain's DNS record and certificate on deploy. Workers Logs follow
 * the deployment environment (`CLOUDFLARE_WORKER_OBSERVABILITY`).
 */
export const createCloudflareWorkerConfig = (
  envValue: BuildEnvironmentReader,
  {
    cpuMs,
    hyperdrives,
    publicUrlVariable,
  }: {
    readonly cpuMs: number;
    readonly hyperdrives: CloudflareHyperdriveBuildBindings;
    readonly publicUrlVariable: string;
  },
) => {
  const dataPlane = createCloudflareDataPlaneBindings(envValue, hyperdrives);
  const customDomain = new URL(requiredCloudflareBuildValue(envValue, publicUrlVariable)).hostname;
  return {
    ...dataPlane,
    wrangler: {
      ...dataPlane.wrangler,
      compatibility_flags: ['global_fetch_strictly_public'],
      limits: { cpu_ms: cpuMs },
      observability: resolveCloudflareWorkerObservability(envValue),
      preview_urls: false,
      routes: [{ custom_domain: true, pattern: customDomain }],
      workers_dev: false,
    },
  };
};

type WorkspaceModernConfig = Pick<AppUserConfig, 'deploy'> & {
  dev: Required<Pick<NonNullable<AppUserConfig['dev']>, 'setupMiddlewares'>>;
  output: Required<Pick<NonNullable<AppUserConfig['output']>, 'disableTsChecker' | 'overrideBrowserslist'>> &
    Pick<NonNullable<AppUserConfig['output']>, 'sourceMap'>;
  server: Required<Pick<NonNullable<AppUserConfig['server']>, 'publicDir'>>;
  source: Pick<NonNullable<AppUserConfig['source']>, 'entriesDir'> & {
    globalVars: { ULTRAMODERN_SHELL_ORIGIN: string };
  };
  tools: NonNullable<AppUserConfig['tools']>;
};

/** OntOS data-plane policy and module discovery, composed with the published workspace preset. */
export const createWorkspaceModernConfig = ({
  appId,
  cloudflareCpuMs = CLOUDFLARE_WORKER_CPU_MS.vertical,
  cloudflareHyperdrives,
  headless = false,
  moduleUrl,
}: {
  appId: string;
  cloudflareCpuMs?: number;
  /** The database identities this Worker serves; explicitly [] for an infrastructure-only unit. */
  cloudflareHyperdrives: CloudflareHyperdriveBuildBindings;
  /**
   * An `api-only` topology unit keeps domain code in `src/`, so it points Modern's web entries at an
   * absent directory and builds only its BFF.
   */
  headless?: boolean;
  moduleUrl: string;
}): WorkspaceModernConfig => ({
  ...(resolveDeployTarget().target === 'cloudflare'
    ? {
        deploy: {
          worker: createCloudflareWorkerConfig(readBuildEnvironmentValue, {
            cpuMs: cloudflareCpuMs,
            hyperdrives: cloudflareHyperdrives,
            publicUrlVariable: `ULTRAMODERN_PUBLIC_URL_${appId.replaceAll('-', '_').toUpperCase()}`,
          }),
        },
      }
    : undefined),
  dev: {
    setupMiddlewares: appId === 'shell-super-app' ? [] : [createDevelopmentContractMiddleware(moduleUrl)],
  },
  output: {
    overrideBrowserslist: BROWSER_TARGETS,
    // The native TS-Go checker blocks every first compile on a check of the whole reference graph, which
    // holds a cold dev server past readiness budgets. The required workspace CI job owns type
    // diagnostics once; deployment and local builds still check unless explicitly separated.
    // Native output policy skips diagnostics, not declaration emission, in both browser and server builds.
    disableTsChecker:
      readBuildEnvironmentValue('NODE_ENV') === 'development' ||
      readBuildEnvironmentValue('ONTOS_CI_TYPECHECK_SEPARATE') === '1',
    ...(readBuildEnvironmentValue('ONTOS_CI_TYPECHECK_SEPARATE') === '1' ? { sourceMap: { js: false } } : undefined),
  } satisfies AppUserConfig['output'],
  server: {
    publicDir: ['./.dev-public'],
  },
  source: {
    ...(headless ? { entriesDir: '.api-only-no-web-entry' } : undefined),
    globalVars: {
      ULTRAMODERN_SHELL_ORIGIN: readBuildEnvironmentValue('ULTRAMODERN_MF_DEV_ORIGIN') ?? 'http://localhost:3020',
    },
  },
  tools: {
    ...browserTargetTools,
  } satisfies AppUserConfig['tools'],
});
