import { Effect, Option } from 'effect';
import type { Duration, Redacted } from 'effect';
import type { HttpClient } from 'effect/http';

import type { HarnessStepError } from '../search-local/outcomes.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { runColdFill } from './cold-fill.mts';

import { liveConfigurationOwner, runConfigurationLifecycle } from './configuration.mts';
import { awaitTargets } from './drill.mts';
import type { DrillProbe, DrillProduct } from './drill.mts';
import { liveLexiconOwner, withRunSynonym } from './lexicon.mts';
import { noResultsWord } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { liveProjectionOperator } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { runRebuildActivation } from './rebuild-activation.mts';
import { RECOVERY, runRecoveryDrill } from './recovery.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE, ownerStep } from './seed.mts';
import type { PinnedConfig, StorefrontProofResult } from './storefront.mts';
import { openGuestReader } from './storefront.mts';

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

export interface IndexDrills {
  readonly articles: readonly DrillProbe[];
  readonly category: Option.Option<DrillProbe>;
  readonly noResults: string;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly read: GuestRead;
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
    yield* runRebuildActivation({ activate, operator, product, read, timeout, tuple });
    yield* withSynonym((synonyms) =>
      runRecoveryDrill({
        articles: drills.articles,
        category: drills.category,
        noResults: drills.noResults,
        operator,
        product,
        read,
        synonyms,
        timeout,
      }),
    );
  });

export interface IndexDrillsInput {
  readonly actor: Option.Option<StaffSession>;
  /** Words that find a published Demo article (`--article-query`). */
  readonly articleQueries: readonly string[];
  readonly config: PinnedConfig;
  readonly projectionKey: Option.Option<Redacted.Redacted>;
  /** Renames the run Category the Product is assigned to: a shared Catalog change. */
  readonly renameCategory: Option.Option<
    (marker: string) => Effect.Effect<unknown, HarnessStepError, HttpClient.HttpClient>
  >;
  readonly runId: string;
  readonly storefront: Option.Option<StorefrontProofResult>;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

const blocked = (expected: string) => record(check(PHASE, 'index drills (G1, G5, G6, H4)', 'BLOCKED', { expected }));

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

/** The drills on the run's Storefront Client's storefront, as demo-owner and the projection integration key. */
export const runIndexDrills = (input: IndexDrillsInput) =>
  Effect.gen(function* indexDrills() {
    if (Option.isNone(input.projectionKey)) {
      yield* blocked('the DEV projection integration key (--projection-key)');
      return;
    }
    if (Option.isNone(input.actor) || Option.isNone(input.storefront)) {
      yield* blocked('demo-owner signed in and the storefront serving the run Product');
      return;
    }
    const served = input.storefront.value;
    const { client } = served;
    const read = yield* openGuestReader(input.config, client);
    if (Option.isNone(read)) {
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
    const activate = runConfigurationLifecycle({
      // Its own idempotency keys: the configuration proof earlier in the run used the run's.
      owner: liveConfigurationOwner(session, `${input.runId}:g5`, client.storefrontAppId),
      query: noResults,
      read: read.value,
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
        operator: liveProjectionOperator({
          apiKey: input.projectionKey.value,
          legalEntityId: client.sellingLegalEntityId,
          runId: input.runId,
          session,
          tuple,
        }),
        product,
        read: read.value,
        timeout: input.timeout,
        tuple,
      },
      activate,
      (recover) => withRunSynonym(runSynonym, RECOVERY, recover),
    );
  });
