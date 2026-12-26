import { Console, Effect, Layer, Result, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { NodeServices, NodeRuntime } from "@effect/platform-node";
import type { ProductCardModel } from "../src/ontos/catalog-model.ts";
import { loadCatalog } from "../src/ontos/catalog.ts";
import type { StorefrontConfiguration } from "../src/ontos/config.ts";
import { readProductAddress } from "../src/ontos/owner-catalog-address.ts";
import { comparison } from "../src/ontos/owner-catalog-compare.ts";
import { groupSlice, joinGroups } from "../src/ontos/owner-catalog-groups.ts";
import type { Group } from "../src/ontos/owner-catalog-groups.ts";
import { ownerConfiguration, ownerMarket, readOwnerCatalog } from "../src/ontos/owner-catalog.ts";
import { withOwnerOperation, storefrontHttpClientLayer } from "../src/ontos/owner-operation.ts";
import { FetchHttpClient } from "effect/http";

const enumerate = (config: StorefrontConfiguration, marketId: string, locale: string) =>
  Effect.gen(function* enumerateGroups() {
    const groups = new Map<string, Group>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    // Enumerate the new owner independently, once, to detect additions as well as lost addresses.
    do {
      const answer = yield* withOwnerOperation(
        groupSlice(config, marketId, locale, { limit: 24, operation: "PAGE" }, cursor),
      );
      cursor = answer.nextCursor;
      if (!joinGroups(groups, answer.groups) || (cursor !== undefined && seen.has(cursor))) {
        return yield* Effect.fail("Changed or incomplete group traversal");
      }
      if (cursor !== undefined) {
        seen.add(cursor);
        yield* Effect.sleep("1 second");
      }
    } while (cursor !== undefined);
    return groups;
  });
const reportSchema = Schema.Struct({
  differences: Schema.Record(
    Schema.String,
    Schema.Struct({
      count: Schema.Int,
      examples: Schema.Array(
        Schema.Struct({ id: Schema.String, owners: Schema.Json, shop: Schema.Json }),
      ),
    }),
  ),
  equal: Schema.Boolean,
  locale: Schema.String,
  owners: Schema.Int,
  shop: Schema.Int,
});
const command = Command.make(
  "compare-owner-reads",
  {
    expected: Flag.Int("expected").pipe(Flag.withDefault(5584)),
    host: Flag.String("host"),
    locale: Flag.Literals("locale", ["cs", "en"]).pipe(Flag.withDefault("cs")),
  },
  ({ expected, host, locale }) =>
    Effect.gen(function* compareCatalog() {
      const config = yield* ownerConfiguration();
      const { locale: catalogLocale, marketId } = yield* withOwnerOperation(
        ownerMarket(config, locale),
      );
      const diff = comparison();
      const groups = yield* enumerate(config, marketId, catalogLocale);
      const ordered = [...groups.keys()];
      const ownerRead = (query: Parameters<typeof readOwnerCatalog>[2]) =>
        withOwnerOperation(readOwnerCatalog(config, locale, query));
      const compareProduct = (card: ProductCardModel) =>
        Effect.gen(function* compareAddress() {
          diff.compare(card.id, "listingSlug", card.slug, groups.get(card.id)?.slug ?? null);
          const before = yield* loadCatalog(locale, { slug: card.slug });
          const [product] = before.details;
          if (product?.id !== card.id || product.slug !== card.slug) {
            return yield* Effect.fail("Shop address changed");
          }
          const registry = yield* Effect.result(
            withOwnerOperation(
              readProductAddress(config, marketId, { host, language: locale, slug: card.slug }),
            ),
          );
          if (Result.isFailure(registry)) {
            diff.compare(card.id, "registryFailed", card.slug, registry.failure._tag);
          } else {
            const address = registry.success;
            diff.compare(
              card.id,
              "registryTarget",
              groups.get(card.id)?.members[0].productId ?? card.id,
              address?.productId ?? null,
            );
            diff.compare(card.id, "registrySlug", card.slug, address?.slug ?? null);
          }
          const result = yield* Effect.result(ownerRead({ slug: card.slug }));
          if (Result.isFailure(result)) {
            diff.compare(card.id, "addressFailed", card.slug, result.failure._tag);
          } else {
            diff.detail(product, result.success.details[0]);
          }
          return yield* Effect.void;
        });
      const featured = yield* loadCatalog(locale, { featured: true });
      const currentFeatured = yield* Effect.result(ownerRead({ featured: true }));
      if (Result.isSuccess(currentFeatured)) {
        diff.navigation(featured, currentFeatured.success);
      } else {
        diff.compare("homepage", "featuredFailed", featured.total, currentFeatured.failure._tag);
      }
      const ids = new Set<string>();
      const listing = yield* loadCatalog(locale, { page: 1 });
      const first = yield* Effect.result(ownerRead({ page: 1 }));
      diff.compare("catalog", "expected", expected, listing.total);
      diff.compare("catalog", "listed", listing.total, groups.size);
      diff.compare(
        "catalog",
        "pagerTotal",
        listing.total,
        Result.isSuccess(first) ? first.success.total : first.failure._tag,
      );
      for (let page = 1; page <= Math.ceil(listing.total / listing.pageSize); page += 1) {
        const data = page === 1 ? listing : yield* loadCatalog(locale, { page });
        if (data.total !== listing.total || data.page !== page || !data.products.length) {
          return yield* Effect.fail("Shop page changed");
        }
        for (const card of data.products) {
          if (ids.has(card.id)) {
            return yield* Effect.fail("Duplicate shop identity");
          }
          diff.compare(card.id, "listOrder", card.id, ordered[ids.size] ?? null);
          ids.add(card.id);
          yield* compareProduct(card);
        }
        yield* Console.error(`Compared ${ids.size}/${listing.total} addresses`);
        yield* Effect.sleep("1 second");
      }
      for (const [id, group] of groups) {
        if (!ids.has(id)) {
          diff.compare(id, "extraProduct", null, group.slug);
        }
      }
      diff.compare("catalog", "scanned", listing.total, ids.size);
      const report = diff.report();
      const data = yield* Schema.decodeUnknownEffect(reportSchema)({
        locale,
        owners: groups.size,
        shop: ids.size,
        ...report,
      });
      yield* Console.log(
        yield* Schema.encodeEffect(Schema.fromJsonString(reportSchema, { space: 2 }))(data),
      );
      if (!report.equal || !ids.size) {
        return yield* Effect.fail("Differences found");
      }
      return yield* Effect.void;
    }),
);
NodeRuntime.runMain(
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.tapError((problem) =>
      Console.error(Schema.is(Schema.String)(problem) ? problem : problem._tag),
    ),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        storefrontHttpClientLayer,
        Layer.succeed(FetchHttpClient.RequestInit, { cache: "no-store", redirect: "manual" }),
      ),
    ),
  ),
  { disableErrorReporting: true },
);
