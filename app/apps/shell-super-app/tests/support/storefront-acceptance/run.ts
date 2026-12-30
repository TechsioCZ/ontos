import { Config, DateTime, Duration, Effect, FileSystem, Option, Path } from 'effect';

import { shellAuthenticationApiContract } from '../../../shared/browser-api.ts';
import { send } from '../commerce-storefront-world.ts';

import { serviceKey } from './consumers.ts';
import { provisionAddresses, publishCommands } from './addresses.ts';
import type { DeploymentAddresses } from './addresses.ts';
import { machinePaths, runBrowserProject, withoutMachinePaths } from './browser-session.ts';
import { detectCapabilities } from './capabilities.ts';
import { withheldRows } from './withheld.ts';
import { clientFilesOfBuild, digestsOfBuild, startDeployments } from './deployments.ts';
import type { buildApplication, ChildOutput, DeploymentEntry } from './deployments.ts';
import { deploymentOf, substitutedSeeds, substitutionsOfFixtures } from './fixtures.ts';
import { redactText } from './exchange.ts';
import { ingestBrowserResult } from './browser-result.ts';
import type { IngestedTest } from './browser-result.ts';
import { openOwnerRelay } from './owner-relay.ts';
import type { RelayedCall } from './owner-relay.ts';
import { openRecorder } from './recorder.ts';
import { prepareReportDirectory } from './report-directory.ts';
import { buildReport, writeReport } from './report.ts';
import { appDirectory, checkoutMainRevision, checkoutRepository, checkoutRevision } from './repository.ts';
import { DEPLOYMENT_CHANNEL } from './profiles.ts';
import { runCanaries } from './runners/canaries.ts';
import { acceptanceRunners } from './runners/index.ts';
import type { AcceptanceRunner } from './runners/index.ts';
import { runScenarios } from './runner.ts';
import type { RunnerDefect } from './runner.ts';
import { scenarioRegistry } from './scenarios.ts';
import { UpstreamProbeFailure, detectUpstream } from './upstream.ts';
import type { AcceptanceWorld } from './world.ts';

/*
 * One composed acceptance run over a seeded world: the application is built once, the deployments are started, the
 * registry is run end to end, and the report is verified against its exchanges and written. The report goes to
 * `ONTOS_STOREFRONT_ACCEPTANCE_DIR`, which is relative to `app/` (default `.cache/storefront-acceptance`, which git
 * ignores); the directory is emptied first, so it is refused unless the harness owns it (`report-directory.ts`). The
 * output of every deployment is written below `deployments/` even when a deployment fails to start.
 */

const reportDirectory = Config.String('ONTOS_STOREFRONT_ACCEPTANCE_DIR').pipe(
  Config.withDefault('.cache/storefront-acceptance'),
);
/**
 * `on` also runs the composed browser project over the deployments of the run, which needs an installed Chromium.
 * Without it the rows a browser answers are not run.
 */
export const browserMode = Config.String('ONTOS_STOREFRONT_ACCEPTANCE_BROWSER').pipe(Config.withDefault('off'));
const inCi = Config.String('CI').pipe(Config.option);

const OPENAPI_PATH = '/commerce-storefront-api-api/storefront/v1/openapi.json';

/** The loopback name the profile of a deployment gives for an origin the world serves on `127.0.0.1`: a profile takes no IP literal. */
const asLocalhost = (origin: string) => {
  const url = new URL(origin);
  return `http://localhost:${url.port}`;
};

const writeLogs = (
  directory: string,
  deployments: readonly { readonly id: string; readonly output: ChildOutput }[],
  secrets: readonly string[],
) =>
  Effect.gen(function* writeDeploymentLogs() {
    const replacements = yield* machinePaths.pipe(Effect.orDie);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.join(directory, 'deployments'), { recursive: true }).pipe(Effect.orDie);
    for (const { id, output } of deployments) {
      // The log is evidence of the run: it holds no secret, nothing shaped like a token and no directory of the machine.
      const text = withoutMachinePaths(redactText(output.all(), secrets), replacements);
      yield* fileSystem.writeFileString(path.join(directory, 'deployments', `${id}.log`), text).pipe(Effect.orDie);
    }
  });

export const timePhase = <A, E, R>(phase: string, task: Effect.Effect<A, E, R>) =>
  Effect.gen(function* timeAcceptancePhase() {
    const [elapsed, result] = yield* Effect.timed(task);
    yield* Effect.logInfo('D25 acceptance', { ms: Math.round(Duration.toMillis(elapsed)), phase });
    return result;
  });

export const runAcceptance = Effect.fn('StorefrontAcceptance.run')(function* runAcceptance(
  acceptance: AcceptanceWorld,
  build: Effect.Success<ReturnType<typeof buildApplication>>,
) {
  const path = yield* Path.Path;
  const revision = yield* checkoutRevision;
  const directory = yield* prepareReportDirectory(path.resolve(appDirectory, yield* reportDirectory), appDirectory);
  const secrets = [
    ...acceptance.clients.map(({ secret }) => secret),
    ...acceptance.clients.map(({ urlManager }) => urlManager.secret),
    acceptance.staffSecret,
    acceptance.world.revalidator.secret,
  ];
  const clientFiles = yield* clientFilesOfBuild();
  const { buildDigest, clientDigests } = yield* digestsOfBuild();

  // Each deployment's output is written when the run ends, whether it ends with a report or with a failure; `secrets`
  // is the recorder's own list, so what the run learns later is redacted too.
  const outputs: { id: string; output: ChildOutput }[] = [];
  yield* Effect.addFinalizer(() => writeLogs(directory, outputs, secrets));

  const { world } = acceptance;
  const relay = yield* openOwnerRelay(world.edgeOrigin, (token) => {
    if (!secrets.includes(token)) {
      secrets.push(token);
    }
  });
  const endpoints = {
    apiBaseUrl: `${asLocalhost(relay.origin)}/commerce-storefront-api-api`,
    tokenUrl: `${asLocalhost(world.shellOrigin)}${shellAuthenticationApiContract.apiPrefix}/auth/oauth2/token`,
  };

  const entries: DeploymentEntry[] = [];
  const revisions = new Map<string, number>();
  const pages: (DeploymentAddresses['pages'][number] & { readonly deployment: string })[] = [];
  const textPages: (DeploymentAddresses['textPages'][number] & { readonly deployment: string })[] = [];
  for (const original of acceptance.clients) {
    const client =
      original.tenantId === world.tenantA
        ? { ...original, publication: yield* serviceKey(world), search: yield* serviceKey(world) }
        : original;
    if (client.publication !== undefined) {
      secrets.push(client.publication.secret);
    }
    if (client.search !== undefined) {
      secrets.push(client.search.secret);
    }
    const entry = {
      client,
      fixture: deploymentOf[client.deployment],
      identity: {
        applicationUuid: client.applicationUuid,
        marketId: client.marketId,
        sellingLegalEntityId: client.sellingLegalEntityId,
        tenantId: client.tenantId,
      },
    };
    entries.push(entry);
  }
  // Each deployment's addresses have their own application and revision chain, so deployments provision concurrently.
  const provided = yield* timePhase(
    'addresses',
    Effect.forEach(
      entries,
      (entry) => timePhase(`addresses:${entry.fixture.id}`, provisionAddresses(acceptance, entry, revisions)),
      { concurrency: 'unbounded', discard: false },
    ),
  );
  for (const [index, addresses] of provided.entries()) {
    const deployment = entries[index]?.fixture.id ?? '';
    pages.push(...addresses.pages.map((page) => ({ ...page, deployment })));
    textPages.push(...addresses.textPages.map((page) => ({ ...page, deployment })));
  }
  const { deployments, restart } = yield* timePhase('deployments', startDeployments(entries, endpoints, outputs));

  const recorder = yield* openRecorder(
    directory,
    secrets,
    new Map(deployments.map(({ client, port }) => [port, client.principalId])),
    relay.calls,
  );
  const repository = yield* checkoutRepository;
  const capabilities = yield* detectCapabilities(repository);
  const deployed = yield* send(`${world.edgeOrigin}${OPENAPI_PATH}`, {});
  if (deployed.status !== 200) {
    return yield* new UpstreamProbeFailure({
      reason: `The deployed Storefront API answered ${deployed.status} for ${OPENAPI_PATH}`,
      source: 'deployment',
    });
  }
  const upstream = yield* detectUpstream(repository, deployed.text);

  const entryOf = (deployment: string) =>
    Effect.fromNullishOr(entries.find(({ fixture }) => fixture.id === deployment)).pipe(
      Effect.mapError(() => `the run has no ${deployment} deployment`),
    );
  const services = yield* Effect.context();
  // What a command says of itself can reach a row's observed value, so it names no directory of the machine either.
  const replacements = yield* machinePaths;
  const operate = (deployment: string, commands: readonly object[]) =>
    entryOf(deployment).pipe(
      Effect.flatMap((entry) =>
        publishCommands(acceptance, entry, revisions, commands).pipe(
          Effect.mapError((failure) => failure.message),
          Effect.provide(services),
        ),
      ),
      Effect.map(({ code, output }) => ({
        code,
        output: withoutMachinePaths(redactText(output.all(), secrets), replacements),
      })),
    );
  let browserCalls: readonly RelayedCall[] = [];
  const context = {
    acceptance,
    addressRevision: (deployment: string) => revisions.get(deployment) ?? 0,
    browserCalls: () => browserCalls,
    clientDigests,
    clientFiles,
    deployments,
    operate,
    ownerCalls: relay.calls,
    pages,
    recorder,
    restart,
    textPages,
  };

  const browsed = (yield* browserMode) === 'on';
  let browser: readonly IngestedTest[] = [];
  if (browsed) {
    const before = relay.calls().length;
    const tests = yield* runBrowserProject({
      canaries: runCanaries({ ...context, browser }),
      deployments: deployments.map(({ fixture, port }) => ({ hosts: fixture.hosts, id: fixture.id, port })),
      pages: pages.map(({ deployment, host, language, path: at, state }) => ({
        deployment,
        host,
        language,
        path: at,
        state,
      })),
      textPages,
    });
    browserCalls = relay.calls().slice(before);
    browser = yield* ingestBrowserResult(directory, tests, (text) =>
      withoutMachinePaths(redactText(text, secrets), replacements),
    );
  }

  const run = yield* timePhase(
    'registry',
    runScenarios({
      capabilities,
      context: { ...context, browser },
      registry: scenarioRegistry,
      runners: acceptanceRunners.map<AcceptanceRunner>((runner) => ({
        id: runner.id,
        run: (input) => timePhase(`registry:${runner.id}`, runner.run(input)),
      })),
      substitutionsOf: ({ fixtures }) => substitutionsOfFixtures(fixtures),
      upstream: upstream.findings,
      withheld: withheldRows(browsed),
    }),
  );
  const defects: readonly RunnerDefect[] = [
    ...run.defects,
    ...upstream.drift.map(({ only, path: route }): RunnerDefect => ({
      code: 'upstream_drift',
      id: 'upstream',
      message: `The deployed OpenAPI document differs from the versioned file: ${route} is ${only} only`,
    })),
  ];
  const report = buildReport(
    {
      capabilities: Object.fromEntries(capabilities.evidence),
      deployments: deployments.map(
        ({ client, fixture, port }) =>
          `${fixture.id} (${fixture.appId}): modern serve on loopback port ${port}, hosts ${fixture.hosts.join(', ')}; ` +
          `Tenant ${client.tenantId}, Storefront application ${client.applicationUuid}, client Principal ` +
          `${client.principalId}, Channel ${DEPLOYMENT_CHANNEL}, languages ${fixture.languages
            .map(({ language }) => language)
            .join(' and ')}; every visitor is an anonymous Guest`,
      ),
      environment: {
        application: `apps/storefront-reference, ${build}, one \`modern serve\` process per deployment with its own deployment profile`,
        browser: browsed
          ? 'the composed browser project ran in Chromium over these deployments (`e2e-storefront-composed.config.mts`)'
          : 'no browser ran (ONTOS_STOREFRONT_ACCEPTANCE_BROWSER is not `on`): a browser row cannot pass',
        'build digest': buildDigest,
        'composition revision': world.compositionRevision,
        database: 'one isolated case database; the Shell and the owner processes of this run',
        'main revision': yield* checkoutMainRevision,
        'owner evidence':
          'every call a deployment made of the Storefront API passed a recording pass-through of the harness, which changes nothing; a row that cites one records it as an exchange with the edge. The deployment logs name the reason codes and correlation ids',
        storefrontClients: `${acceptance.clients.length} Tenant-bound client credentials`,
      },
      generatedAt: yield* DateTime.now,
      revision,
      runName: 'd25-composed-acceptance',
      substitutions: Object.fromEntries(
        Object.entries(substitutedSeeds).map(([key, seed]) => [key, `${seed.description}. Why: ${seed.why}`]),
      ),
    },
    run.results,
    defects,
  );
  yield* timePhase(
    'report',
    writeReport(directory, report, recorder.secrets, {
      registry: scenarioRegistry,
      requireRevision: Option.isSome(yield* inCi),
      targets: {
        deployments: deployments.map(({ fixture, port }) => ({ hosts: fixture.hosts, port })),
        edgePort: Number(new URL(world.edgeOrigin).port),
      },
      upstream: upstream.findings,
    }),
  );
  return { defects, report };
});
