import { blockedCatalog, runCatalogRebuild } from './catalog-rebuild.mts';
import type { RetiredWords } from './recovery.mts';
import { FULL_DICTIONARY_FORM } from './language.mts';
import { blockedTraversal, runTraversal } from './traversal-changes.mts';
import { runRenamer, runWorker, blockedWorker } from './outage-drills.mts';
import type { OperatorWindow } from './owner-drill.mts';
import { Effect, Option, Scope } from 'effect';
import type { Duration, FileSystem, Redacted } from 'effect';
import type { HttpClient } from 'effect/http';

import type { HarnessStepError } from '../search-local/outcomes.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { runColdFill } from './cold-fill.mts';
import type { DevProofConfig } from './config.mts';
import { liveConfigurationOwner, runConfigurationLifecycle } from './configuration.mts';
import { awaitTargets } from './drill.mts';
import type { DrillProbe, DrillProduct } from './drill.mts';
import { liveLexiconOwner, withRunSynonym } from './lexicon.mts';
import { noResultsWord } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { liveProjectionOperator } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { awaitVisibleProbe, openRaceBuyer, businessQuestion, observeProbe, raceLocales } from './business.mts';
import type { BusinessProduct } from './business-seed.mts';
import { createProduct, retireProduct } from './business-seed.mts';
import { publishRunRule } from './catalog-run.mts';
import type { StorefrontCustomers } from './customers.mts';
import { isDeepStrictEqual } from 'node:util';
import { decodeFull } from './portal.mts';
import { raceChecks, runRebuildActivation } from './rebuild-activation.mts';
import { RECOVERY, runRecoveryDrill } from './recovery.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE, ownerStep } from './seed.mts';
import { openGuestReader, withOwnerApiKey } from './storefront.mts';
import type { StorefrontProofResult } from './storefront.mts';

/*
 * The index drills (#1697, #1701, #1702, #1707), last of the run because each changes Search's index state on the
 * Demo storefront: G1 fills it from empty (REBUILD), G5 activates a configuration while it rebuilds, G6 and H4 lose and
 * recover it (RECOVER). They touch only the OntOS Demo tenant's storefront and seller. First the run Category gets a
 * word of its own and the drills wait until the serving lane finds both the run Product and the Category again, so
 * no drill starts from a moving state. Every drill ends by checking that the storefront serves again; the G5
 * configuration change is restored by the configuration lifecycle itself.
 */

const PHASE = 'storefront';
/** The Category's word for the drills: its own ordinal, apart from the run's records (0–3) and the renames (12, 30). */
export const DRILL_CATEGORY_ORDINAL = 40;

export const wordFormProbe = (served: DrillProduct): DrillProbe => ({
  label: 'run Product word form',
  query: `${FULL_DICTIONARY_FORM} ${served.query}`,
  target: { id: served.productId, kind: 'product' },
});
export interface IndexDrills {
  readonly articles: readonly DrillProbe[];
  readonly category: Option.Option<DrillProbe>;
  readonly noResults: string;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly race?: ReturnType<typeof raceChecks>;
  readonly read: GuestRead;
  readonly retired: RetiredWords;
  readonly timeout: Duration.Duration;
  readonly tuple: ProjectionTuple;
}

/** G6's recovery, asking the given synonym probes before and after the loss. */
type Recover = (synonyms: readonly DrillProbe[]) => ReturnType<typeof runRecoveryDrill>;

/**
 * The three drills in order, each starting from a storefront that serves; `activate` is G5's configuration change and
 * `withSynonym` runs G6's recovery with the run's own synonym active around it (no synonym probe when it is not).
 */
export const runDrills = <E, R, SE, SR>(
  drills: IndexDrills,
  activate: Effect.Effect<void, E, R>,
  withSynonym: (recover: Recover) => Effect.Effect<void, SE, SR>,
) =>
  Effect.gen(function* allDrills() {
    const { operator, product, read, timeout, tuple } = drills;
    yield* runColdFill({
      articles: drills.articles,
      category: drills.category,
      operator,
      product,
      read,
      timeout,
      tuple,
    });
    yield* runRebuildActivation({ ...drills, activate, operator, product, read, timeout, tuple });
    yield* withSynonym((synonyms) =>
      runRecoveryDrill({
        articles: drills.articles,
        category: drills.category,
        noResults: drills.noResults,
        operator,
        product,
        read,
        retired: drills.retired,
        synonyms,
        timeout,
        wordForm: wordFormProbe(drills.product),
      }),
    );
  });

export interface IndexDrillsInput {
  readonly actor: Option.Option<StaffSession>;
  /** Words that find a published Demo article (`--article-query`). */
  readonly articleQueries: readonly string[];
  readonly catalogWindowEnabled: boolean;
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly projectionKey: Option.Option<Redacted.Redacted>;
  /** Renames the run Category the Product is assigned to: a shared Catalog change. */
  readonly renameCategory: Option.Option<
    (marker: string) => Effect.Effect<unknown, HarnessStepError, HttpClient.HttpClient>
  >;
  readonly retired: RetiredWords;
  readonly runId: string;
  readonly storefront: Option.Option<StorefrontProofResult>;
  readonly timeout: Duration.Duration;
  readonly token: string;
  readonly window: OperatorWindow<FileSystem.FileSystem>;
}

const blocked = (expected: string) =>
  record(check(PHASE, 'index drills (G1, G5, G6, H4)', 'BLOCKED', { expected })).pipe(
    Effect.andThen(blockedCatalog(expected)),
  );

/** The run Category under its own word, once the serving lane finds it and the Product again; none without it. */
const prepareCategory = (input: IndexDrillsInput, read: GuestRead, productProbe: DrillProbe) =>
  Effect.gen(function* category() {
    const categoryId = Option.fromNullishOr(Option.getOrUndefined(input.storefront)?.assignedCategoryId);
    if (Option.isNone(categoryId) || Option.isNone(input.renameCategory)) {
      const held = yield* awaitTargets(read, [productProbe], input.timeout);
      yield* record(
        check(
          PHASE,
          'index drills: the storefront serves the run Product before the drills',
          held.missing.length === 0 ? 'PASS' : 'FAIL',
          {
            expected: 'the run Product found by its word',
            fields: { attempts: held.attempts, elapsedMs: Math.round(held.elapsedMs) },
          },
        ),
      );
      return Option.none<DrillProbe>();
    }
    const marker = recordMarker(input.token, DRILL_CATEGORY_ORDINAL, true);
    const renamed = yield* ownerStep(
      PHASE,
      `index drills: catalog renames the run category → "${marker}"`,
      input.renameCategory.value(marker),
      () => ({ shared: true }),
    );
    const probe: DrillProbe = {
      label: `run Category ${marker}`,
      query: marker,
      target: { id: categoryId.value, kind: 'category' },
    };
    const probes = Option.isSome(renamed) ? [productProbe, probe] : [productProbe];
    const held = yield* awaitTargets(read, probes, input.timeout);
    yield* record(
      check(
        PHASE,
        'index drills: the storefront serves the run Product and Category before the drills',
        held.missing.length === 0 ? 'PASS' : 'FAIL',
        {
          expected: 'the run Product by its word and the run Category as a Category by its new word',
          fields: {
            attempts: held.attempts,
            elapsedMs: Math.round(held.elapsedMs),
            missing: held.missing.join(', ') || 'none',
          },
        },
      ),
    );
    return Option.isSome(renamed) && !held.missing.includes(probe.label) ? Option.some(probe) : Option.none();
  });

const probesOf = (kind: string, queries: readonly string[]): readonly DrillProbe[] =>
  queries.map((query) => ({ label: `${kind} ${query}`, query }));

interface ProbeRun {
  readonly runId: string;
  readonly session: StaffSession;
}
const retireProbe = (run: ProbeRun, product: BusinessProduct, retired: Set<string>) =>
  Effect.gen(function* confirm() {
    const receipt = yield* ownerStep('cleanup', 'G5 retire withdrawal probe', retireProduct(run, product), () => ({}));
    if (Option.isSome(receipt)) {
      retired.add(product.productId);
    }
  });

// Fork first: the parent retires the Product before closing either channel's publications (LIFO).
export const createWithdrawalProbe = (run: ProbeRun, query: string) =>
  Effect.gen(function* acquireProbe() {
    const publications = yield* Scope.fork(yield* Effect.scope);
    const retired = new Set<string>();
    const created = yield* ownerStep(
      PHASE,
      'G5 create withdrawal probe',
      createProduct(
        run,
        'G5 probe',
        query,
        41,
        (product) => Effect.addFinalizer(() => retireProbe(run, product, retired)),
        raceLocales,
      ),
      ({ productId }) => ({ productId }),
    );
    return created.pipe(Option.map(({ productId }) => ({ productId, publications, query, retired })));
  });
const raceProbe = (
  input: IndexDrillsInput,
  session: StaffSession,
  client: StorefrontProofResult['client'],
  read: GuestRead,
) =>
  Effect.gen(function* prepareProbe() {
    const query = recordMarker(input.token, 41, true);
    const run = { client, runId: input.runId, session, token: input.token };
    const created = yield* createWithdrawalProbe(run, query);
    if (Option.isNone(created)) {
      return null;
    }
    const probe = created.value;
    const rule = (mode: 'ALLOW' | 'DENY') =>
      ownerStep(
        PHASE,
        `G5 ${mode} withdrawal probe`,
        withOwnerApiKey(`g5-${mode}-${input.runId}`, session, (key) =>
          publishRunRule(run, `G5 ${mode}`, key, client, probe.productId, { effect: mode, retired: probe.retired }),
        ),
        () => ({}),
      ).pipe(Scope.provide(probe.publications), Effect.map(Option.isSome));
    if (!(yield* rule('ALLOW'))) {
      return null;
    }
    const observe = (visible: boolean) =>
      observeProbe(
        { productId: probe.productId, query },
        (route, locale) => read(route, businessQuestion(route, query, locale)),
        visible,
      );
    const visible = yield* awaitVisibleProbe(observe(true), input.timeout);
    yield* record(
      check(PHASE, 'G5 withdrawal positive control', visible ? 'PASS' : 'FAIL', {
        expected: 'ENROLL cs and en and serve the probe alone on listing, Full Search and suggestions',
      }),
    );
    if (!visible) {
      return null;
    }
    return {
      absent: observe(false),
      deny: rule('DENY'),
      ...probe,
    };
  });
const englishProbe = (
  operator: ProjectionOperator,
  tuple: ProjectionTuple,
  read: GuestRead,
  queries: readonly string[],
) =>
  Effect.gen(function* englishReading() {
    const status = yield* Effect.option(operator.status);
    if (
      !Option.exists(status, (current) =>
        current.slices.some(
          (slice) =>
            slice.marketId === tuple.marketId &&
            slice.storefrontAppId === tuple.storefrontAppId &&
            slice.languageTag === 'en' &&
            slice.state === 'ACTIVE',
        ),
      )
    ) {
      return null;
    }
    for (const query of queries) {
      const ask = read('full', { limit: 24, locale: 'en', query });
      const before = yield* ask;
      if (
        before.status === 200 &&
        Option.exists(
          decodeFull(before.body),
          (page) => page.content.state === 'ready' && page.content.items.length > 0,
        )
      ) {
        const { content } = Option.getOrThrow(decodeFull(before.body));
        return ask.pipe(
          Effect.map(
            (answer) =>
              answer.status === 200 &&
              Option.exists(decodeFull(answer.body), (page) => isDeepStrictEqual(page.content, content)),
          ),
        );
      }
    }
    return null;
  });

/** The drills on the run's Storefront Client's storefront, as demo-owner and the projection integration key. */
export const runIndexDrills = (input: IndexDrillsInput) =>
  Effect.gen(function* indexDrills() {
    if (Option.isNone(input.projectionKey)) {
      yield* blockedWorker();
      yield* blockedTraversal();
      yield* blocked('the DEV projection integration key (--projection-key)');
      return;
    }
    if (Option.isNone(input.actor) || Option.isNone(input.storefront)) {
      yield* blockedWorker();
      yield* blockedTraversal();
      yield* blocked('demo-owner signed in and the storefront serving the run Product');
      return;
    }
    const served = input.storefront.value;
    const { client } = served;
    const read = yield* openGuestReader(input.config, client);
    if (Option.isNone(read)) {
      yield* blockedWorker();
      yield* blockedTraversal();
      yield* blocked('a Storefront Client token for the Guest reader');
      return;
    }
    const session = input.actor.value;
    const tuple: ProjectionTuple = {
      languageTag: STOREFRONT_LOCALE,
      marketId: client.marketId,
      storefrontAppId: client.storefrontAppId,
    };
    const product: DrillProduct = { productId: served.productId, query: served.query };
    const productProbe: DrillProbe = {
      label: `run Product ${served.query}`,
      query: served.query,
      target: { id: served.productId, kind: 'product' },
    };
    const category = yield* prepareCategory(input, read.value, productProbe);
    const noResults = noResultsWord(input.token);
    const operator = liveProjectionOperator({
      apiKey: input.projectionKey.value,
      legalEntityId: client.sellingLegalEntityId,
      runId: input.runId,
      session,
      tuple,
    });
    const probe = yield* raceProbe(input, session, client, read.value);
    const buyer = probe === null ? null : yield* openRaceBuyer(input, client.storefrontAppId, probe);
    const english = yield* englishProbe(operator, tuple, read.value, input.articleQueries);
    const race = raceChecks({
      absent: probe?.absent ?? null,
      buyer,
      deny: probe?.deny ?? null,
      english,
    });
    const activate = runConfigurationLifecycle({
      afterActivation: race.afterActivation,
      afterRollback: race.afterRollback,
      // Its own idempotency keys: the configuration proof earlier in the run used the run's.
      owner: liveConfigurationOwner(session, `${input.runId}:g5`, client.storefrontAppId),
      // G5 proves the activation during a rebuild; the configuration proof compares the preview.
      preview: Option.none(),
      query: noResults,
      read: read.value,
      sellingLegalEntityId: client.sellingLegalEntityId,
      storefrontAppId: client.storefrontAppId,
      tenantId: session.tenantId,
      timeout: input.timeout,
    });
    const runSynonym = {
      // Its own idempotency keys and alias: the synonym lifecycle earlier in the run used the run's.
      owner: liveLexiconOwner(session, `${input.runId}:g6`, client.storefrontAppId),
      principalId: session.principalId,
      read: read.value,
      storefrontAppId: client.storefrontAppId,
      target: { marker: served.query, productId: served.productId },
      tenantId: session.tenantId,
      timeout: input.timeout,
      token: `${input.token}obnova`,
    };
    yield* runDrills(
      {
        articles: probesOf('article', input.articleQueries),
        category,
        noResults,
        operator,
        product,
        race,
        read: read.value,
        retired: input.retired,
        timeout: input.timeout,
        tuple,
      },
      activate,
      (recover) => withRunSynonym(runSynonym, RECOVERY, recover),
    );
    const rename = runRenamer(session, input.runId, input.token, product);
    yield* runWorker(
      { fresh: recordMarker(input.token, 41), product, read: read.value, rename, timeout: input.timeout },
      input.window,
    );
    yield* runTraversal({
      client,
      deniedWord: recordMarker(input.token, 44),
      fresh: recordMarker(input.token, 42),
      insertedWord: recordMarker(input.token, 43),
      operator,
      product,
      read: read.value,
      rename,
      runId: `${input.runId}/g4`,
      session,
      timeout: input.timeout,
      tuple,
    });
    yield* runCatalogRebuild({
      operator,
      product,
      read: read.value,
      timeout: input.timeout,
      tuple,
      window: input.catalogWindowEnabled ? input.window : undefined,
    });
  }).pipe(Effect.scoped);
