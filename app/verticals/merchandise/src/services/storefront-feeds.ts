// Settings, run requests and last runs of the storefront product feeds (#2530), one row per feed and market. Nothing
// here touches the catalog head: a feed has its own revision, so neither an import nor another feed refuses its save.
import {
  FEED_NAMES,
  FeedRunSchema,
  FeedSettingsSchema,
  approvedFeedSourceDomains,
  defaultFeedSettings,
  isInvalidFeedSettings,
  AKROS_PUBLIC_ORIGIN,
} from '@app/merchandise-storefront-contracts/feed-settings';
import type {
  EffectiveFeedSettings,
  FeedMarketLookup,
  FeedName,
  FeedSettings,
  FeedTarget,
  InvalidFeedSettings,
  RecordFeedRunCommand,
} from '@app/merchandise-storefront-contracts/feed-settings';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { DateTime, Effect, Equal, Option, Schema } from 'effect';
import { nextFeedRunAt } from '../../shared/domain/feed-administration.ts';
import type {
  ConfigureFeedSettingsCommand,
  FeedAdministration,
  RequestFeedRunCommand,
} from '../../shared/domain/feed-administration.ts';
import { MerchandiseLifecycleConflict } from '../../shared/errors/merchandise-lifecycle-conflict.ts';
import { MerchandiseNotFound } from '../../shared/errors/merchandise-not-found.ts';
import { MerchandiseRevisionConflict } from '../../shared/errors/merchandise-revision-conflict.ts';
import { categories, products, productVariants, storefrontFeeds } from '../database/schema.ts';
import { query, whereScope } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';

const decodeSettings = Schema.decodeUnknownEffect(FeedSettingsSchema);
const encodeSettings = Schema.encodeEffect(FeedSettingsSchema);
const decodeRun = Schema.decodeUnknownEffect(FeedRunSchema);
const encodeRun = Schema.encodeEffect(FeedRunSchema);

const marketFeeds = (scope: StoreScope, { marketId, storefrontAppId }: FeedMarketLookup) =>
  and(
    whereScope(storefrontFeeds, scope),
    eq(storefrontFeeds.storefrontAppId, storefrontAppId),
    eq(storefrontFeeds.marketId, marketId),
  );
const oneFeed = (scope: StoreScope, target: FeedTarget) =>
  and(marketFeeds(scope, target), eq(storefrontFeeds.feed, target.feed));
const keyOf = (scope: StoreScope, { feed, marketId, storefrontAppId }: FeedTarget) => ({
  feed,
  legalEntityId: scope.legalEntityId,
  marketId,
  storefrontAppId,
  tenantId: scope.tenantId,
});

type FeedRow = typeof storefrontFeeds.$inferSelect;

const settingsOf = (stored: FeedRow['settings'], storefrontAppId: string) =>
  stored === null || stored === undefined
    ? Effect.succeed(defaultFeedSettings(storefrontAppId))
    : query(decodeSettings(stored), 'Stored feed settings do not decode');

/**
 * One feed from its row, or from the defaults while it has none. What of the row does not decode is marked as invalid and
 * fails neither the other feeds nor, when it is only the last run, this feed's settings.
 */
const feedOf = Effect.fn('Merchandise.feedOf')(function* feedOf(
  feed: FeedName,
  row: FeedRow | undefined,
  storefrontAppId: string,
  sourceDomains: FeedAdministration['sourceDomains'],
) {
  const stored = yield* Effect.option(settingsOf(row?.settings, storefrontAppId));
  if (Option.isNone(stored)) {
    return { feed, settingsInvalid: true } satisfies InvalidFeedSettings;
  }
  const settings = stored.value;
  let view: FeedAdministration = { ...settings, feed, revision: row?.revision ?? 0, sourceDomains };
  const sourceOrigin = sourceDomains.find(({ domain }) => domain === settings.sourceDomain)?.origin;
  if (sourceOrigin !== undefined) {
    view = { ...view, sourceOrigin };
  }
  if (row !== undefined && row.runRequestedAt !== null) {
    view = { ...view, runRequestedAt: DateTime.fromDateUnsafe(row.runRequestedAt) };
  }
  if (row !== undefined && row.lastRun !== null) {
    const lastRun = yield* Effect.option(decodeRun(row.lastRun));
    view = Option.isSome(lastRun) ? { ...view, lastRun: lastRun.value } : { ...view, lastRunInvalid: true };
  }
  const nextRunAt = nextFeedRunAt(settings, view.lastRun, view.runRequestedAt);
  return Option.isSome(nextRunAt) ? { ...view, nextRunAt: nextRunAt.value } : view;
});

/** Every feed of a market as its administration shows it: the stored settings, or the defaults where none are. */
export const readFeeds = Effect.fn('Merchandise.readFeeds')(function* readFeeds(
  db: Pick<MerchandiseDb, 'select'>,
  scope: StoreScope,
  lookup: FeedMarketLookup,
  /** The storefront's own address in this environment, when Merchandise knows it. */
  environmentOrigin: string | undefined,
) {
  const rows = yield* query(db.select().from(storefrontFeeds).where(marketFeeds(scope, lookup)));
  const origins = { environment: environmentOrigin, public: AKROS_PUBLIC_ORIGIN };
  const sourceDomains = approvedFeedSourceDomains(lookup.storefrontAppId).map((domain) => {
    const origin = origins[domain];
    return origin === undefined ? { domain } : { domain, origin };
  });
  return yield* Effect.forEach(
    FEED_NAMES,
    (feed) =>
      feedOf(
        feed,
        rows.find((row) => row.feed === feed),
        lookup.storefrontAppId,
        sourceDomains,
      ),
    { concurrency: 1 },
  );
});

/** What the storefront that builds the feed needs; never the last run or the other choices. */
export const effectiveFeedOf = (
  feed: FeedAdministration | InvalidFeedSettings,
): EffectiveFeedSettings | InvalidFeedSettings => {
  if (isInvalidFeedSettings(feed)) {
    return feed;
  }
  const {
    lastRun: _lastRun,
    lastRunInvalid: _lastRunInvalid,
    nextRunAt: _nextRunAt,
    revision: _revision,
    sourceDomains: _sourceDomains,
    ...effective
  } = feed;
  return effective;
};

/** The feed's row, created when it has none, held until the transaction ends. */
const lockFeed = Effect.fn('Merchandise.lockFeed')(function* lockFeed(
  db: MerchandiseDb,
  scope: StoreScope,
  target: FeedTarget,
) {
  yield* query(db.insert(storefrontFeeds).values(keyOf(scope, target)).onConflictDoNothing());
  const [row] = yield* query(
    db
      .select({ revision: storefrontFeeds.revision, settings: storefrontFeeds.settings })
      .from(storefrontFeeds)
      .where(oneFeed(scope, target))
      .for('update'),
  );
  if (row === undefined) {
    return yield* Effect.die('A feed row just written is not readable');
  }
  return { revision: row.revision, settings: yield* settingsOf(row.settings, target.storefrontAppId) };
});

const missing = (reason: string) => new MerchandiseNotFound({ code: 'merchandise_not_found', reason });

/** Only what this save adds must exist: a product or category deleted since stays listed and harms nothing. */
const requireKnownItems = Effect.fn('Merchandise.requireKnownFeedItems')(function* requireKnownItems(
  db: MerchandiseDb,
  scope: StoreScope,
  current: FeedSettings,
  next: FeedSettings,
) {
  const mapped = new Set(current.categoryMapping.map(({ categoryId }) => categoryId));
  const categoryIds = next.categoryMapping.flatMap(({ categoryId }) => (mapped.has(categoryId) ? [] : [categoryId]));
  if (categoryIds.length > 0) {
    const known = yield* query(
      db
        .select({ id: categories.id })
        .from(categories)
        .where(and(whereScope(categories, scope), inArray(categories.id, categoryIds))),
    );
    if (known.length < categoryIds.length) {
      return yield* missing('Některá z přiřazených kategorií neexistuje.');
    }
  }
  const added = next.excludedItems.filter((item) => !current.excludedItems.some((held) => Equal.equals(held, item)));
  const productIds = [...new Set(added.flatMap((item) => (item.variantId === undefined ? [item.productId] : [])))];
  if (productIds.length > 0) {
    const known = yield* query(
      db
        .select({ id: products.id })
        .from(products)
        .where(and(whereScope(products, scope), inArray(products.id, productIds))),
    );
    if (known.length < productIds.length) {
      return yield* missing('Některý z vyloučených produktů neexistuje.');
    }
  }
  const variants = added.flatMap(({ productId, variantId }) =>
    variantId === undefined ? [] : [{ productId, variantId }],
  );
  if (variants.length > 0) {
    const known = yield* query(
      db
        .select({ productId: productVariants.productId, variantId: productVariants.variantId })
        .from(productVariants)
        .where(
          and(
            whereScope(productVariants, scope),
            inArray(
              productVariants.variantId,
              variants.map(({ variantId }) => variantId),
            ),
          ),
        ),
    );
    const pairs = new Set(known.map(({ productId, variantId }) => `${productId}\n${variantId}`));
    if (variants.some(({ productId, variantId }) => !pairs.has(`${productId}\n${variantId}`))) {
      return yield* missing('Některá z vyloučených variant neexistuje.');
    }
  }
  return yield* Effect.void;
});

/** Saves the named settings of one feed against the feed's own revision; answers the revision after it. */
export const configureFeedSettings = Effect.fn('Merchandise.configureFeedSettings')(function* configureFeedSettings(
  db: MerchandiseDb,
  scope: StoreScope,
  command: ConfigureFeedSettingsCommand,
  expectedRevision: number,
) {
  const { revision, settings: current } = yield* lockFeed(db, scope, command);
  if (revision !== expectedRevision) {
    return yield* new MerchandiseRevisionConflict({
      code: 'merchandise_revision_conflict',
      reason: 'The feed settings changed; refresh before another change',
    });
  }
  const next: FeedSettings = { ...current, ...command.settings };
  if (!approvedFeedSourceDomains(command.storefrontAppId).includes(next.sourceDomain)) {
    return yield* new MerchandiseLifecycleConflict({
      code: 'merchandise_lifecycle_conflict',
      reason: 'Tato zdrojová doména není pro vybraný e-shop schválená.',
    });
  }
  if (Equal.equals(current, next)) {
    return revision;
  }
  yield* requireKnownItems(db, scope, current, next);
  const settings = yield* query(encodeSettings(next));
  yield* query(
    db
      .update(storefrontFeeds)
      .set({ revision: revision + 1, settings })
      .where(oneFeed(scope, command)),
  );
  return revision + 1;
});

/** Makes one active feed due now; the storefront builds it at its next look at the settings. */
export const requestFeedRun = Effect.fn('Merchandise.requestFeedRun')(function* requestFeedRun(
  db: MerchandiseDb,
  scope: StoreScope,
  command: RequestFeedRunCommand,
  now: DateTime.Utc,
) {
  const { revision, settings } = yield* lockFeed(db, scope, command);
  if (!settings.active) {
    return yield* new MerchandiseLifecycleConflict({
      code: 'merchandise_lifecycle_conflict',
      reason: 'Vypnutý feed nelze vygenerovat. Nejdříve ho zapněte.',
    });
  }
  yield* query(
    db
      .update(storefrontFeeds)
      .set({ runRequestedAt: DateTime.toDateUtc(now) })
      .where(oneFeed(scope, command)),
  );
  return revision;
});

/** Keeps the run that started last, whichever storefront process reports first. */
export const recordFeedRun = Effect.fn('Merchandise.recordFeedRun')(function* recordFeedRun(
  db: MerchandiseDb,
  scope: StoreScope,
  command: RecordFeedRunCommand,
) {
  const run = {
    lastRun: yield* query(encodeRun(command.run)),
    lastRunStartedAt: DateTime.toDateUtc(command.run.startedAt),
  };
  yield* query(
    db
      .insert(storefrontFeeds)
      .values({ ...keyOf(scope, command), ...run })
      .onConflictDoUpdate({
        set: run,
        setWhere: sql`${storefrontFeeds.lastRunStartedAt} is null or ${lte(storefrontFeeds.lastRunStartedAt, run.lastRunStartedAt)}`,
        target: [
          storefrontFeeds.tenantId,
          storefrontFeeds.legalEntityId,
          storefrontFeeds.storefrontAppId,
          storefrontFeeds.marketId,
          storefrontFeeds.feed,
        ],
      }),
  );
});
