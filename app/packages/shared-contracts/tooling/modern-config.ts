import { fileURLToPath } from 'node:url';

import { NodeFileSystem } from '@effect/platform-node';
import type { AppUserConfig } from '@modern-js/app-tools';
import { getBuildConfigEnvironment } from '@modern-js/app-tools-extensions/config';
import { Cause, Effect, Exit, FileSystem, Predicate } from 'effect';
import type { Context } from 'effect';
import { getOrUndefined as getOptionOrUndefined } from 'effect/Option';
import { isSuccess as isResultSuccess } from 'effect/Result';
import { OptionFromUndefinedOr, Trim, check, decodeUnknownResult, isMinLength } from 'effect/Schema';

type BuildEnvironmentReader = (name: string) => string | undefined;

const BROWSER_TARGETS = ['Chrome >= 144', 'Safari >= 27', 'iOS >= 27'];

const browserTargetTools: AppUserConfig['tools'] = {
  // A function replaces the preset's ['defaults'] list instead of merging it into our targets.
  autoprefixer: (config) => ({ ...config, overrideBrowserslist: BROWSER_TARGETS }),
};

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

interface WorkspaceModernConfig {
  dev: Required<Pick<NonNullable<AppUserConfig['dev']>, 'setupMiddlewares'>>;
  output: Required<Pick<NonNullable<AppUserConfig['output']>, 'disableTsChecker' | 'overrideBrowserslist'>> &
    Pick<NonNullable<AppUserConfig['output']>, 'sourceMap'>;
  server: Required<Pick<NonNullable<AppUserConfig['server']>, 'publicDir'>>;
  source: Pick<NonNullable<AppUserConfig['source']>, 'entriesDir'> & {
    globalVars: { ULTRAMODERN_SHELL_ORIGIN: string };
  };
  tools: NonNullable<AppUserConfig['tools']>;
}

/** OntOS data-plane policy and module discovery, composed with the published workspace preset. */
export const createWorkspaceModernConfig = ({
  appId,
  headless = false,
  moduleUrl,
}: {
  appId: string;
  /**
   * An `api-only` topology unit keeps domain code in `src/`, so it points Modern's web entries at an
   * absent directory and builds only its BFF.
   */
  headless?: boolean;
  moduleUrl: string;
}): WorkspaceModernConfig => ({
  dev: {
    setupMiddlewares: appId === 'shell-super-app' ? [] : [createDevelopmentContractMiddleware(moduleUrl)],
  },
  output: {
    overrideBrowserslist: BROWSER_TARGETS,
    // The native TS-Go checker blocks every first compile on a check of the whole reference graph, which
    // holds a cold dev server past readiness budgets. Builds keep the checker; in `modern dev`,
    // `pnpm typecheck` owns type diagnostics. A build whose types the required workspace typecheck job
    // proves sets ONTOS_CI_TYPECHECK_SEPARATE=1: the gates' unit builds and the stage's
    // (scripts/zerops/build-app.sh). It also drops the JavaScript source maps, which neither reads and the
    // stage never ships.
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
