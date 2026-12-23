#!/usr/bin/env node
import { captureReadReceipt } from './read-receipt.mts';
import { liveSettingsOwner } from './settings.mts';
import { synonymAlias } from './lexicon.mts';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  Cause,
  Config,
  Console,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Schema,
  Scope,
} from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { runToken } from '../search-local/seed-data.mts';
import { runBusinessProof } from './business.mts';
import { runConfigurationProof } from './configuration.mts';
import { runConfigurationAccessProof } from './configuration-access.mts';
import { loadConfig } from './config.mts';
import { runGuestRecords } from './guest-records.mts';
import { loadLogTarget, openZcliLogRead } from './dev-logs.mts';
import type { LogTarget } from './dev-logs.mts';
import { runIndexDrills } from './index-drills.mts';
import { readProjectionKey } from './projection.mts';
import { runMarketSuspension, runOutageProof } from './outage.mts';
import type { DevProofConfig } from './config.mts';
import { loadCustomers } from './customers.mts';
import type { StorefrontCustomers } from './customers.mts';
import { runFilterChecks } from './filters.mts';
import { httpStatusField } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { devOrigin, devEdge, observeRelease, withShellPin, withPinnedRelease } from './readiness.mts';
import type { ProofPhase, ProofReport, ProofRunId } from './report.mts';
import { runAxisStage } from './units.mts';
import { previewSentinelAsk } from './preview-sentinel.mts';
import { LOG_SOURCES, runQueryRetentionProof } from './query-retention.mts';
import {
  ProofRecorder,
  proofRecorderLayer,
  ProofRunIdSchema,
  check,
  checkLine,
  countVerdicts,
  encodeReport,
  exitCodeOf,
  record,
} from './report.mts';
import { runSettingsProof, runTenantTitleRecovery } from './settings-proof.mts';
import { runStaffProof, signInAll, staffSearchRequest } from './staff.mts';
import type { StaffProofInput, StaffProofResult, StaffSearchMode } from './staff.mts';
import { runRetailProof } from './retail.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader, questionOf, runStorefrontProof, withGuestReader } from './storefront.mts';
import { accountForPreviews } from './preview.mts';
import { operatorWindow, runOwners } from './owner-drill.mts';
import { runStockChecks } from './stock.mts';
import { runSuggestionGroupsProof } from './suggestion-groups.mts';
import type { PrivateFieldFixture } from './suggestion-groups.mts';
import { seedSkuOnly } from './text-products.mts';
import { openTextProducts, runSynonymLifecycle, runTextChecks } from './text-proof.mts';
import { runTimings } from './timing.mts';

/*
 * The DEV search proof (#1599): one rerunnable command that shows OntOS staff search and Commerce storefront search
 * working on the deployed DEV demo, as PASS/FAIL checks with the real HTTP status and the response fields that prove
 * them, a console table and a JSON report (--out). `--dry-run` reads and validates the inputs only and sends nothing.
 * Credentials are read inside the run from the operator's files and never printed. See README.md here.
 */

interface ProofOptions {
  readonly accounts: string;
  readonly articleQueries: readonly string[];
  readonly companyTimeoutSeconds: number;
  readonly customers: string;
  readonly devConfig: string;
  readonly drillTimeoutSeconds: number;
  readonly drillWindow: Option.Option<string>;
  readonly dryRun: boolean;
  readonly englishStorefront: boolean;
  readonly existingQueries: readonly string[];
  readonly freshnessTimeoutSeconds: number;
  readonly isolationClients: readonly string[];
  readonly out: string;
  readonly outageClient: Option.Option<string>;
  readonly privateField: PrivateFieldFixture;
  readonly projectionKey: string;
  readonly provisionBusiness: boolean;
  readonly samples: number;
  readonly sealAgeSeconds: number;
  readonly storefrontApi: Option.Option<string>;
  readonly storefrontClient: string;
  readonly wideQuery: Option.Option<string>;
  readonly zcli: string;
}

class SearchDevProofFailed extends Schema.TaggedError<SearchDevProofFailed>()('SearchDevProofFailed', {
  message: Schema.String,
}) {}

/** A path under the operator's home directory. */
const home = (relative: string) => Config.String('HOME').pipe(Effect.map((directory) => `${directory}/${relative}`));

/** The flag's path, or the default path under the home directory. */
const orHome = (flag: Option.Option<string>, relative: string) =>
  Option.match(flag, { onNone: () => home(relative), onSome: Effect.succeed });

/** demo-owner's staff search, asking one question in one mode. */
const staffAsk = (staff: Option.Option<StaffProofResult>, mode: StaffSearchMode) =>
  staff.pipe(
    Option.map(
      (result) => (question: string, invalid: boolean) =>
        staffSearchRequest(result.owner, result.ownerRevision, question, mode, invalid),
    ),
  );

/** The Storefront Client's Guest search, asking one question on one route. */
const guestAsk = (guest: Option.Option<GuestRead>, route: GuestRoute) =>
  guest.pipe(
    Option.map(
      (read) => (question: string, invalid: boolean) =>
        read(route, invalid ? { ...questionOf(route, question), locale: '!' } : questionOf(route, question)),
    ),
  );

/** One Guest preview question: demo-owner authorizes it, the Storefront Client relays it once. */
const previewAsk = (staff: Option.Option<StaffProofResult>, config: PinnedConfig, runId: string) =>
  Option.zipWith(staff, config.storefrontClient, ({ owner, ownerRevision }, client) =>
    previewSentinelAsk(owner, ownerRevision, client, config, runId),
  );

interface ExtraProofInputs {
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly logTarget: Option.Option<LogTarget>;
  readonly projectionKey: Option.Option<Redacted.Redacted>;
}

const timingOwner = (result: StaffProofResult) =>
  result.timedRecord.pipe(
    Option.map((target) => ({
      browser: result.owner,
      revision: result.ownerRevision,
      target,
    })),
  );

const measuredProof = (
  options: ProofOptions,
  input: StaffProofInput,
  pin: { readonly buildMarker: string; readonly compositionRevision: string },
  extra: ExtraProofInputs,
) =>
  Effect.gen(function* measure() {
    const { enter, runId, token } = input;
    const config = { ...input.config, pin };
    const { customers, logTarget, projectionKey } = extra;
    enter('staff-search');
    const staff = yield* runStaffProof(input);
    enter('storefront');
    const storefront = yield* runStorefrontProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      freshnessTimeout: Duration.seconds(options.freshnessTimeoutSeconds),
      product: staff.pipe(Option.flatMap(({ product }) => product)),
      renameCategory: staff.pipe(Option.flatMap(({ renameCategory }) => renameCategory)),
      runId,
      sealAge: Duration.seconds(options.sealAgeSeconds),
      seedSkuOnly,
      token,
    });
    // The run Product's stock as the storefront serves it now (P6). Read-only, so it runs before the timings.
    yield* runStockChecks(
      Option.isSome(storefront) ? yield* openGuestReader(config, storefront.value.client) : Option.none(),
      storefront.pipe(Option.map(({ client, productId, query }) => ({ marketId: client.marketId, productId, query }))),
    );
    enter('timing');
    const owner = staff.pipe(Option.flatMap(timingOwner));
    if (Option.isNone(owner)) {
      yield* record(
        check('staff-search', 'staff search timings', 'BLOCKED', { expected: 'the seeded run Product to search for' }),
      );
    }
    if (Option.isNone(storefront)) {
      yield* record(
        check('storefront', 'storefront search timings', 'BLOCKED', {
          expected: 'the storefront serving the run Product',
        }),
      );
    }
    yield* runTimings({
      config,
      owner,
      pin,
      samples: options.samples,
      storefront,
    });
    // After the timings, so no Category, Content or configuration change runs under a timed read.
    enter('storefront');
    yield* runGuestRecords({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      storefront,
    });
    enter('configuration');
    yield* runTenantTitleRecovery({ actor: staff.pipe(Option.map(({ actor }) => actor)), config, runId });
    const draft = yield* runConfigurationProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // Right after the lifecycle restored the storefront: the refused writes are judged against the draft head it left.
    yield* runConfigurationAccessProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      ownerRevision: staff.pipe(Option.map(({ ownerRevision }) => ownerRevision)),
      runId,
      signedIn: input.signedIn,
    });
    // Filters, paging and disclosure change Catalog and Assortment, so they too run after the timings.
    enter('storefront');
    yield* runFilterChecks({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // Variant Axes, descriptive attributes and Units: one seed on the fixed fixture serves the axis and unit checks and
    // the exact-code sibling checks, and its cleanup runs before the next stage.
    yield* runAxisStage({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // Signed-in customers: their seeds and sessions never run under a timed read. The Retail policy matrix activates
    // each Variant × price policy pair on the storefront layer while the shopper is signed in, restoring each in turn.
    enter('storefront');
    const client = config.storefrontClient;
    const reader = Option.isSome(client) ? yield* openGuestReader(config, client.value) : Option.none<GuestRead>();
    const policy =
      Option.isSome(client) && Option.isSome(reader) && Option.isSome(staff)
        ? {
            owner: liveSettingsOwner(staff.value.actor, runId, client.value),
            queries: options.existingQueries,
            read: reader.value,
            storefrontAppId: client.value.storefrontAppId,
            tenantId: staff.value.actor.tenantId,
            timeout: Duration.seconds(options.freshnessTimeoutSeconds),
            token,
          }
        : undefined;
    if (policy !== undefined && Option.isSome(client)) {
      yield* captureReadReceipt(policy.owner.capabilities, config, client.value, runId, token);
    }
    yield* runRetailProof({ config, customers, draft, policy, queries: options.existingQueries });
    yield* runBusinessProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      customers,
      groupQueries: options.existingQueries,
      projectionKey,
      provisionBusiness: options.provisionBusiness,
      timeout: Duration.seconds(options.companyTimeoutSeconds),
      token,
    });
    yield* accountForPreviews();
    // After the configuration lifecycle restored the storefront, so the groups are judged on its own configuration.
    enter('storefront');
    yield* runSuggestionGroupsProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      englishStorefront: options.englishStorefront,
      privateField: options.privateField,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
      wideQuery: options.wideQuery,
    });
    // Typo, word form and order on the run's own text Products, which live until the synonym lifecycle (#1639, #1640).
    enter('storefront');
    const proofScope = yield* Effect.scope;
    const textProducts = yield* Scope.fork(proofScope);
    const text = yield* openTextProducts({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      publications: proofScope,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    }).pipe(Scope.provide(textProducts));
    yield* runTextChecks(text);
    // A sentinel question on every route, then DEV's logs must hold none of them (#1709). It changes nothing, so it
    // runs after the measuring stages and before the first settings change.
    enter('query-retention');
    const guest = Option.isSome(config.storefrontClient)
      ? yield* openGuestReader(config, config.storefrontClient.value)
      : Option.none<GuestRead>();
    yield* runQueryRetentionProof({
      asks: {
        'staff.full': staffAsk(staff, 'full'),
        'staff.suggestions': staffAsk(staff, 'suggestions'),
        'storefront.full': guestAsk(guest, 'full'),
        'storefront.listing': guestAsk(guest, 'listing'),
        'storefront.preview': previewAsk(staff, config, runId),
        'storefront.suggestions': guestAsk(guest, 'suggestions'),
      },
      read: Option.isSome(logTarget)
        ? Option.some(yield* openZcliLogRead(options.zcli, logTarget.value))
        : Option.none(),
      sources: LOG_SOURCES,
      token,
    });
    // Settings changes (sort, Brand facet, Pin) after every stage that measures or compares live answers; each is
    // rolled back and its rollback verified before the next reads its own baseline.
    enter('configuration');
    yield* runSettingsProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config,
      queries: options.existingQueries,
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // The synonym lifecycle changes and restores the configuration, so it follows the settings checks; then the text
    // Products are retired, before the drills (#1766). It needs a storefront Lexicon without rules, so it runs before
    // the G6 recovery, which activates its own run synonym and restores the empty Lexicon afterwards.
    enter('configuration');
    yield* runSynonymLifecycle(text);
    yield* Scope.close(textProducts, Exit.void);
    // Each drill changes the index state of the Demo storefront and ends only once it serves again, so the drills
    // follow every check that compares live answers and finish before the outage stage brings about its own rebuild.
    enter('storefront');
    const window = operatorWindow(options.drillWindow, Duration.seconds(options.drillTimeoutSeconds));
    const recorder = yield* ProofRecorder;
    const prior = yield* recorder.checks;
    const word = Option.isSome(text) ? text.value.served.get('word') : undefined;
    const retiredWord =
      word !== undefined &&
      prior.some(
        (c) => c.verdict === 'PASS' && c.fields['productId'] === word.productId && c.fields['lifecycle'] === 'RETIRED',
      );
    const retiredAlias = prior.some(
      (c) => c.step === 'lexicon: listing: the retired synonym finds nothing' && c.verdict === 'PASS',
    );
    yield* runIndexDrills({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      articleQueries: options.articleQueries,
      catalogWindowEnabled: Option.isSome(options.drillWindow),
      config,
      customers,
      projectionKey,
      renameCategory: staff.pipe(Option.flatMap(({ renameCategory }) => renameCategory)),
      retired: { alias: retiredAlias ? synonymAlias(token) : undefined, word: retiredWord ? word.servedBy : undefined },
      runId,
      storefront,
      timeout: Duration.seconds(options.drillTimeoutSeconds),
      token,
      window,
    });
    // The operator's owner outages (H4), then the dedicated Market's suspension (H3): each disturbs only what its own
    // window or `--outage-client` names, after every drill served the storefront again.
    enter('storefront');
    yield* runOwners({
      article: options.articleQueries[0],
      config,
      customers,
      enabled: Option.isSome(options.drillWindow),
      storefront,
      window,
    });
    yield* runMarketSuspension(
      config,
      staff.pipe(Option.map(({ actor }) => actor)),
      runId,
      Duration.seconds(options.drillTimeoutSeconds),
    );
    const outage = (read: Option.Option<GuestRead>) =>
      runOutageProof({
        product: storefront.pipe(Option.map(({ productId, query }) => ({ productId, query }))),
        read,
        renameCategory: staff.pipe(Option.flatMap(({ renameCategory }) => renameCategory)),
        timeout: Duration.seconds(options.freshnessTimeoutSeconds),
        token,
      });
    const outageDone = Option.isSome(storefront)
      ? yield* withGuestReader(config, storefront.value.client, (read) => outage(Option.some(read)))
      : Option.none();
    if (Option.isNone(outageDone)) {
      yield* outage(Option.none());
    }
    enter('release');
  });

const runProof =
  (options: ProofOptions, config: DevProofConfig, runId: ProofRunId, token: string, extra: ExtraProofInputs) =>
  (buildMarker: string) => {
    let stage: ProofPhase | 'timing' | 'cleanup' = 'sign-in';
    const enter: StaffProofInput['enter'] = (next) => {
      stage = next;
    };
    return Effect.gen(function* proof() {
      const signedIn = yield* signInAll(config);
      enter('release');
      const input = { config, enter, existingQueries: options.existingQueries, runId, signedIn, token };
      const pin = yield* withShellPin(signedIn, (compositionRevision) =>
        measuredProof(options, input, { buildMarker, compositionRevision }, extra),
      );
      enter('cleanup');
      return pin;
    }).pipe(
      // Close sessions and keys before recording a defect. Return to the pin so it still observes the edge again.
      Effect.scoped,
      Effect.catchCauseIf(
        (cause) => Cause.hasDies(cause) && !Cause.hasFails(cause) && !Cause.hasInterrupts(cause),
        () =>
          record(
            check('release', 'DEV proof inconclusive: unexpected failure', 'BLOCKED', {
              expected: 'the pinned proof and cleanup to complete',
              fields: { stage },
            }),
          ).pipe(Effect.as({ releaseStatus: 'inconclusive' } as const)),
      ),
    );
  };

const approvedDev = (config: DevProofConfig) => config.shellOrigin === devOrigin && config.storefrontApi === devEdge;
const prove = (options: ProofOptions) =>
  Effect.gen(function* proveOnDev() {
    const startedAt = yield* DateTime.now;
    const runId = ProofRunIdSchema.make(yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()));
    const token = runToken(runId);
    yield* Console.log(
      `search DEV proof${options.dryRun ? ' (dry run: validates the inputs, sends nothing)' : ''} started`,
    );
    const config = yield* loadConfig({
      accounts: options.accounts,
      devConfig: options.devConfig,
      isolationClients: options.isolationClients,
      outageClient: options.outageClient,
      outPath: options.out,
      storefrontApi: options.storefrontApi,
      storefrontClient: options.storefrontClient,
    }).pipe(
      Effect.updateService(ProofRecorder, (recorder) => ({
        ...recorder,
        // Invalid input URLs may contain credentials. Never echo them into the table or report.
        add: (item) =>
          recorder.add('shell' in item.fields || 'storefrontApi' in item.fields ? { ...item, fields: {} } : item),
      })),
    );
    const customers = Option.isSome(config)
      ? yield* loadCustomers(options.customers, config.value.shellOrigin, options.devConfig)
      : Option.none<StorefrontCustomers>();
    const projectionKey = Option.isSome(config) ? yield* readProjectionKey(options.projectionKey) : Option.none();
    const logTarget = Option.isSome(config) ? yield* loadLogTarget(options.devConfig, options.zcli) : Option.none();
    // Reserve the private destination before any remote request or persistent fixture creation.
    const fileSystem = yield* FileSystem.FileSystem;
    const output = yield* fileSystem
      .open(options.out, { flag: 'wx', mode: 0o600 })
      .pipe(Effect.mapError(() => new SearchDevProofFailed({ message: 'FAIL: --out must be a new writable file.' })));
    const approved = Option.isSome(config) && approvedDev(config.value);
    let release: Pick<ProofReport, 'edgeSha' | 'edgeBuildMarker' | 'compositionRevision' | 'releaseStatus'> = {
      releaseStatus: options.dryRun ? 'not-run' : 'refused',
    };
    if (Option.isSome(config) && !approved) {
      yield* record(check('release', 'target', 'FAIL', { expected: 'the approved DEV shell and storefront edge' }));
    } else if (Option.isSome(config) && !options.dryRun) {
      release = yield* withPinnedRelease(
        observeRelease,
        runProof(options, config.value, runId, token, { customers, logTarget, projectionKey }),
      );
    }

    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    const timings = yield* recorder.timings;
    const mode = options.dryRun ? 'dry-run' : 'run';
    const verdicts = [...checks.map(({ verdict }) => verdict), ...timings.map(({ verdict }) => verdict)];
    const exitCode =
      Option.isNone(config) || (!options.dryRun && (release.releaseStatus !== 'stable' || timings.length === 0))
        ? 1
        : exitCodeOf(mode, verdicts);
    const counts = countVerdicts(verdicts);
    const base: ProofReport = {
      checks,
      counts,
      exitCode,
      finishedAt: yield* DateTime.now,
      kind: 'ontos.search-dev-proof.report',
      mode,
      needsOnDev: yield* recorder.needsOnDev,
      ...release,
      runId,
      runToken: token,
      schemaVersion: 2,
      startedAt,
      timings,
    };
    const report = yield* encodeReport(
      approved ? { ...base, origins: { shell: devOrigin, storefrontApi: devEdge } } : base,
    );
    yield* output
      .writeAll(new TextEncoder().encode(`${report}\n`))
      .pipe(
        Effect.mapError(() => new SearchDevProofFailed({ message: 'FAIL: could not write the DEV proof report.' })),
      );
    const summary = Object.entries(counts)
      .flatMap(([verdict, count]) => (count > 0 ? [`${verdict} ${String(count)}`] : []))
      .join(', ');
    const successLabel = options.dryRun ? 'INPUTS VALIDATED' : 'PASS';
    yield* Console.log(
      `${exitCode === 0 ? successLabel : 'FAIL'}    summary      release ${release.releaseStatus} | ${summary} | report written`,
    );
    if (exitCode !== 0) {
      return yield* new SearchDevProofFailed({ message: 'Some DEV search checks did not pass; see the JSON report.' });
    }
    return yield* Effect.void;
  });

const cli = Command.make(
  'search-dev-proof',
  {
    accounts: Flag.String('accounts').pipe(
      Flag.withDescription('DEV service accounts (default ~/.config/ontos-dev/accounts.json); read, never printed'),
      Flag.optional,
    ),
    articleQueries: Flag.String('article-query').pipe(
      Flag.withDescription('A word that finds a published Demo article in storefront full search; repeat for each'),
      Flag.atLeast(0),
    ),
    companyTimeoutSeconds: Flag.Int('company-timeout-seconds').pipe(
      Flag.withDescription("How long company A's Search index may take to serve the run's company Products"),
      Flag.withDefault(960),
    ),
    customers: Flag.String('customers').pipe(
      Flag.withDescription(
        'DEV Retail and isolated B2B buyer pair with company IDs and existing Assortment key (default ~/.config/ontos-dev/storefront-customers.json); read, never printed',
      ),
      Flag.optional,
    ),
    devConfig: Flag.String('dev-config').pipe(
      Flag.withDescription('DEV ids and origins (default ~/.config/ontos-zerops/dev-config.json)'),
      Flag.optional,
    ),
    drillTimeoutSeconds: Flag.Int('drill-timeout-seconds').pipe(
      Flag.withDescription('How long each index drill may take to serve the storefront again'),
      Flag.withDefault(600),
    ),
    drillWindow: Flag.String('drill-window').pipe(
      Flag.withDescription('Operator signal file for bounded owner and worker outages'),
      Flag.optional,
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDescription('Read and validate the inputs only; send nothing to DEV'),
      Flag.withDefault(false),
    ),
    englishStorefront: Flag.Boolean('english-storefront').pipe(
      Flag.withDescription('The Demo storefront serves English Full Search'),
      Flag.withDefault(false),
    ),
    existingQueries: Flag.String('existing-query').pipe(
      Flag.withDescription('A word that finds a record already in the OntOS Demo tenant; repeat for each'),
      Flag.atLeast(0),
    ),
    freshnessTimeoutSeconds: Flag.Int('freshness-timeout-seconds').pipe(
      Flag.withDescription('How long the storefront may take to serve the run Product and its rename'),
      Flag.withDefault(120),
    ),
    isolationClients: Flag.String('isolation-client').pipe(
      Flag.withDescription(
        'A peer Storefront Client file (as --storefront-client) of another Demo storefront or of the other Tenant; the settings isolation and the synonym lifecycle each pick the peer they need; repeat for each',
      ),
      Flag.atLeast(0),
    ),
    out: Flag.String('out').pipe(Flag.withDescription('A new file for the private JSON report (mode 0600)')),
    outageClient: Flag.String('outage-client').pipe(
      Flag.withDescription('Dedicated isolated B2C Storefront Client file for Market suspension'),
      Flag.optional,
    ),
    privateAttribute: Flag.String('private-attribute').pipe(
      Flag.withDescription('A Product-level TEXT attribute definition of --private-product-type without a MATCH grant'),
      Flag.optional,
    ),
    privateProductType: Flag.String('private-product-type').pipe(
      Flag.withDescription('A Demo Product Type the private field probe assigns to its own Product'),
      Flag.optional,
    ),
    projectionKey: Flag.String('projection-key').pipe(
      Flag.withDescription(
        'The DEV Search projection integration key (default ~/.config/ontos-dev/search-projection-key.json); never printed',
      ),
      Flag.optional,
    ),
    provisionBusiness: Flag.Boolean('provision-business').pipe(
      Flag.withDescription(
        'Create dedicated DEV companies and permanent administrator grants using --customers b2b.provision; revoke temporary buyer grants after the proof',
      ),
    ),
    samples: Flag.Int('samples').pipe(Flag.withDescription('Sequential requests per timed kind'), Flag.withDefault(20)),
    sealAgeSeconds: Flag.Int('seal-age-seconds').pipe(
      Flag.withDescription('Seconds the served lane is left alone before the rename (330: older than catch-up)'),
      Flag.withDefault(0),
    ),
    storefrontApi: Flag.String('storefront-api').pipe(
      Flag.withDescription(
        'Base URL of the Commerce Storefront API edge (default <shell>/commerce-storefront-api-api)',
      ),
      Flag.optional,
    ),
    storefrontClient: Flag.String('storefront-client').pipe(
      Flag.withDescription(
        'The DEV Storefront Client file (default ~/.config/ontos-dev/storefront-search-client.json); never printed',
      ),
      Flag.optional,
    ),
    wideQuery: Flag.String('wide-query').pipe(
      Flag.withDescription('A word that finds more published Demo Products than the Product suggestion limit'),
      Flag.optional,
    ),
    zcli: Flag.String('zcli').pipe(
      Flag.withDescription('The zcli wrapper with its own Zerops session (default ~/.config/ontos-zerops/zcli)'),
      Flag.optional,
    ),
  },
  (flags) =>
    Effect.gen(function* command() {
      return yield* prove({
        accounts: yield* orHome(flags.accounts, '.config/ontos-dev/accounts.json'),
        articleQueries: flags.articleQueries,
        companyTimeoutSeconds: Math.max(1, flags.companyTimeoutSeconds),
        customers: yield* orHome(flags.customers, '.config/ontos-dev/storefront-customers.json'),
        devConfig: yield* orHome(flags.devConfig, '.config/ontos-zerops/dev-config.json'),
        drillTimeoutSeconds: Math.max(1, flags.drillTimeoutSeconds),
        drillWindow: flags.drillWindow,
        dryRun: flags.dryRun,
        englishStorefront: flags.englishStorefront,
        existingQueries: flags.existingQueries,
        freshnessTimeoutSeconds: Math.max(1, flags.freshnessTimeoutSeconds),
        isolationClients: flags.isolationClients,
        out: flags.out,
        outageClient: flags.outageClient,
        privateField: {
          attribute: flags.privateAttribute,
          productType: flags.privateProductType,
        },
        projectionKey: yield* orHome(flags.projectionKey, '.config/ontos-dev/search-projection-key.json'),
        provisionBusiness: flags.provisionBusiness,
        samples: Math.max(1, flags.samples),
        sealAgeSeconds: Math.max(0, flags.sealAgeSeconds),
        storefrontApi: flags.storefrontApi,
        storefrontClient: yield* orHome(flags.storefrontClient, '.config/ontos-dev/storefront-search-client.json'),
        wideQuery: flags.wideQuery,
        zcli: yield* orHome(flags.zcli, '.config/ontos-zerops/zcli'),
      });
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    proofRecorderLayer((item, index) => {
      // Dynamic steps and evidence can identify accounts and run records; keep them in the private report only.
      const publicStep =
        item.phase === 'config' ||
        item.phase === 'release' ||
        (item.phase === 'cleanup' && item.step === 'owner api key revoke');
      const step = publicStep ? item.step : `check ${String(index)}`;
      return checkLine(check(item.phase, step, item.verdict, httpStatusField(item.httpStatus ?? null)));
    }),
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    // A redirect is reported with its status, never followed: it could carry a session or a secret off the origin.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  );
  // SIGINT and SIGTERM interrupt the proof fiber, leaving its key and session finalizers time to finish.
  NodeRuntime.runMain(
    Effect.scoped(Command.run(cli, { version: '2.0.0' })).pipe(
      Effect.tapError((issue) =>
        Console.error(Schema.is(SearchDevProofFailed)(issue) ? issue.message : 'DEV search proof failed.'),
      ),
      Effect.provide(services),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        // Let stdout drain rather than calling process.exit with a partially written table.
        process.stdout.write('', () => onExit(Exit.isSuccess(exit) ? 0 : 1));
      },
    },
  );
}
