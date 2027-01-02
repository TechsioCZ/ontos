// Rebuilds the 301 map of the old akros.cz addresses (src/catalog-import/generated/legacy-redirects.generated.json):
//   node scripts/generate-legacy-redirects.mts --shop https://ontos-stage-akros.web-revolution.cz
// Run it again after products or categories are added or dropped. `--refresh-sitemap` first reads the old shop's sitemap
// again (one request per 16 s, about 6 minutes); it works only while the old shop still answers on www.akros.cz. The
// copy in scripts/akros-legacy-sitemap.json is the only list of old addresses after the switch.
import { fileURLToPath } from "node:url";
import { NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, FileSystem, Layer, Option, Schedule, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { HttpClient } from "effect/http";
import { buildLegacyRedirects } from "./legacy-redirects.mts";

const OLD_SHOP = "https://www.akros.cz";
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SITEMAP_FILE = file("akros-legacy-sitemap.json");
const CATALOG_FILE = file("../src/catalog-import/generated/catalog.generated.json");
const CATEGORIES_FILE = file("../src/catalog-import/generated/categories.generated.json");
/** Pages only the old shop had, copied into Content by scripts/demo/import-akros-blog.mts. Dropping one here makes it gone. */
const COPIED_PAGES_FILE = file("../../scripts/demo/fixtures/akros-legacy-pages/posts.json");
const OUTPUT_FILE = file("../src/catalog-import/generated/legacy-redirects.generated.json");

/**
 * Old addresses whose replacement no rule finds: renamed information pages and a few products the shop now sells under
 * another slug. An information page that is not here and not in the shop is gone.
 */
const PAGES = new Map(
  Object.entries({
    "/blog": ["blog-text-100", "novinky-1"],
    "/doprava-a-platba": ["dodani", "garance-vcasneho-dodani"],
    "/faq": ["prvni-kroky-v-e-shopu"],
    "/gdpr": [
      "marketingove-cookies",
      "nastaveni-cookies",
      "souhlas-o-zpracovani-osobnich-udaju-pro-reklamaci",
      "statisticke-cookies",
      "technicke-cookies",
      "zasady-ochrany-osobnich-udaju",
      "zasady-ochrany-osobnich-udaju-registrace",
      "zpracovani-osobnich-udaju-kosik",
    ],
    "/kategorie/an-9809-category-3689": ["an-9809", "a-2-261"],
    "/kategorie/an-9825-category-3695": ["an-9825", "a-2-284"],
    "/kategorie/nerezovy-hutni-material": ["hutni-material"],
    "/kategorie/nerezovy-spojovaci-material": ["produkty", "spojovaci-material"],
    "/kategorie/ostatni-spojovaci-material-category-3682": [
      "vrut-4-5-x25-18-velka-nizka-hl-tx-solar-an-9808-a2",
    ],
    "/kategorie/pasty-brusne-a-lestici": ["brusne-a-lestici-pasty"],
    "/kategorie/plechy": ["plechy-nerezove"],
    "/kategorie/rouna-brusna-a-lestici": ["rouna-cistici-nebrusne"],
    "/kategorie/zavitove-vruty": ["zavitove-vruty-category-3656", "an-9803", "a-2-category-3658"],
    "/kontakty": ["potrebujete-poradit", "prime-kontakty"],
    "/motivation-sold-out": ["motivation_sold_out"],
    "/moznosti-vyroby": [
      "bysprint",
      "cenik-rezani",
      "kovovyroba",
      "laser",
      "svarovani-text-27",
      "tvareni-plechu",
      "tvareni-plechu-text-26",
      "zakazkova-kovovyroba-text-35",
    ],
    "/novinky-a-akce": [
      "black-friday",
      "nejzadanejsi",
      "nove-nabizime",
      "nove-naskladneno",
      "sleva",
      "zbozi-v-akci",
    ],
    "/o-nas": ["cz-o-nas", "o-nas-1"],
    "/produkt/matice-m-16-korunova-din-937-a4": ["matice-sestihranne-korunkove-nizke-din-937-a4"],
    "/produkt/priruba-tociva-din-2642-dn300-pn10-323-9-b-15-1-4301": [
      "priruba-tociva-din-2642-dn-300pn-10-3239-b",
    ],
    "/produkt/rouno-cistici-nebrusne": ["rouno-cistici-nebrusne-product-38113"],
    "/produkt/sroub-m-8-x-25-valc-hl-tx-iso-14583-a2": ["sroub-m-8-x-25-val-hl-tx-din7985tx-a2"],
    "/produkt/sroub-m-8-x-40-valc-hl-tx-iso-14583-a2": ["sroub-m-8-x-40-val-hl-tx-din7985tx-a2"],
    "/produkt/trubka-kruh-svar-lesk-f-18-00x-1-50-mat-1-4301": [
      "trubka-kruh-svar-leskf-1800x-150-mat-14301",
    ],
    "/registrace": ["registrace-noveho-uzivatele-1"],
    "/vyhledavani": ["pokrocile-vyhledavani", "vysledky-vyhledavani"],
  }).flatMap(([page, slugs]) => slugs.map((slug) => [slug, page] as const)),
);

const CategoryId = Schema.String.pipe(Schema.brand("AkrosCategoryId"));
const Sitemap = Schema.fromJsonString(
  Schema.Struct({
    products: Schema.Array(Schema.String),
    texts: Schema.Array(Schema.String),
  }),
  { space: 2 },
);
const Catalog = Schema.fromJsonString(
  Schema.Struct({
    products: Schema.Array(
      Schema.Struct({
        categoryId: Schema.optional(CategoryId),
        detail: Schema.Struct({
          variants: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
        }),
        id: Schema.String,
        slug: Schema.String,
      }),
    ),
  }),
);
const Categories = Schema.fromJsonString(
  Schema.Struct({
    categories: Schema.Array(
      Schema.Struct({
        id: Schema.optional(CategoryId),
        parentId: Schema.OptionFromNullOr(CategoryId),
        slug: Schema.String,
      }),
    ),
  }),
);
const CopiedPages = Schema.fromJsonString(Schema.Array(Schema.Struct({ url: Schema.String })));
const Redirects = Schema.fromJsonString(
  Schema.Struct({
    categories: Schema.Array(Schema.String),
    gone: Schema.Array(Schema.String),
    pages: Schema.Array(Schema.String),
    products: Schema.Array(Schema.String),
  }),
  { space: 2 },
);

class LegacyRedirectError extends Schema.TaggedError<LegacyRedirectError>()("LegacyRedirectError", {
  message: Schema.String,
}) {}

const numberOf = (id: string) => Number(id.replace(/^\D+/u, ""));

/** The `<loc>` paths of a sitemap document on `origin`, in order. */
const paths = (xml: string, origin: string) =>
  Array.from(xml.matchAll(/<loc>(?<url>[^<]+)<\/loc>/gu), (match) =>
    (match.groups?.url ?? "").replaceAll("&amp;", "&"),
  ).flatMap((url) => (url.startsWith(`${origin}/`) ? [url.slice(origin.length)] : []));

const readText = Effect.fn("LegacyRedirects.readText")(function* readText(url: string) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.get(url).pipe(Effect.timeout("120 seconds"));
  if (response.status !== 200) {
    return yield* new LegacyRedirectError({ message: `${url}: HTTP ${response.status}` });
  }
  return yield* response.text;
});

const refreshSitemap = Effect.gen(function* refreshSitemap() {
  const fs = yield* FileSystem.FileSystem;
  const products: string[] = [];
  const texts: string[] = [];
  const index = yield* readText(`${OLD_SHOP}/sitemap-xml`);
  for (const page of paths(index, OLD_SHOP)) {
    // robots.txt of the old shop asks for 15 seconds between requests.
    yield* Effect.sleep("16 seconds");
    const xml = yield* readText(`${OLD_SHOP}${page.replace(/^\/sitemap\?/u, "/sitemap-xml?")}`);
    // The old sitemap also lists the homepage and menu links to other sites (`/https://akroscz.com/kontakty/`).
    const slugs = paths(xml, OLD_SHOP).flatMap((path) =>
      /^\/[^/]+$/u.test(path) ? [path.slice(1)] : [],
    );
    (page.includes("products=") ? products : texts).push(...slugs);
  }
  yield* fs.writeFileString(
    SITEMAP_FILE,
    `${yield* Schema.encodeEffect(Sitemap)({ products, texts })}\n`,
  );
});

/** Whether the shop opens a path. Only 200 and 404 are answers; anything else is asked again, then fails the run. */
const opens = Effect.fn("LegacyRedirects.opens")(function* opens(shop: string, path: string) {
  const http = yield* HttpClient.HttpClient;
  // The shop's own existence check also knows a product that its sitemap leaves out because it has no price.
  const url = /^\/(?:produkt|kategorie)\//u.test(path)
    ? `${shop}/api/ontos/exists?path=${encodeURIComponent(path)}`
    : `${shop}/cs${path}`;
  const ask = http.get(url).pipe(
    Effect.timeout("60 seconds"),
    Effect.flatMap(({ status }) =>
      status === 200 || status === 404
        ? Effect.succeed(status === 200)
        : Effect.fail(new LegacyRedirectError({ message: `${url}: HTTP ${status}` })),
    ),
  );
  return yield* ask.pipe(Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 4 }));
});

const command = Command.make(
  "generate-legacy-redirects",
  {
    refresh: Flag.Boolean("refresh-sitemap").pipe(Flag.withDefault(false)),
    shop: Flag.String("shop").pipe(
      Flag.withDescription("Origin of the running shop that decides which pages exist."),
    ),
  },
  ({ refresh, shop }) =>
    Effect.gen(function* generate() {
      const fs = yield* FileSystem.FileSystem;
      if (refresh) {
        yield* refreshSitemap;
      }
      const sitemap = yield* Schema.decodeEffect(Sitemap)(yield* fs.readFileString(SITEMAP_FILE));
      const { products } = yield* Schema.decodeEffect(Catalog)(
        yield* fs.readFileString(CATALOG_FILE),
      );
      const { categories } = yield* Schema.decodeEffect(Categories)(
        yield* fs.readFileString(CATEGORIES_FILE),
      );
      const live = new Set(
        paths(yield* readText(`${shop}/sitemap.xml`), shop).map((path) =>
          path.replace(/^\/cs(?=\/)/u, ""),
        ),
      );
      // The map may be built before the copied pages are published, so the shop is not asked about them.
      const copied = yield* Schema.decodeEffect(CopiedPages)(
        yield* fs.readFileString(COPIED_PAGES_FILE),
      );
      for (const { url } of copied) {
        live.add(new URL(url).pathname);
      }
      const categorySlugs = new Set(categories.map(({ slug }) => slug));
      const candidates = [
        // One product without a slug has an address the shop cannot open.
        ...products.flatMap(({ slug }) => (slug.includes("/") ? [] : [`/produkt/${slug}`])),
        ...categories.map(({ slug }) => `/kategorie/${slug}`),
        ...sitemap.texts.flatMap((slug) =>
          categorySlugs.has(slug) ? [] : [`/${slug}`, `/blog/${slug}`],
        ),
        ...PAGES.values(),
      ].filter((path) => !live.has(path));
      const answers = yield* Effect.forEach(
        new Set(candidates),
        (path) => opens(shop, path).pipe(Effect.map((open) => ({ open, path }))),
        { concurrency: 4 },
      );
      for (const { open, path } of answers) {
        if (open) {
          live.add(path);
        }
      }
      const closed = [...new Set(PAGES.values())].filter((path) => !live.has(path));
      if (closed.length > 0) {
        return yield* new LegacyRedirectError({
          message: `The shop does not open ${closed.join(", ")}`,
        });
      }
      const { redirects, report } = buildLegacyRedirects({
        categories: categories.map(({ id, parentId, slug }) => ({
          id,
          parentId: Option.getOrUndefined(parentId),
          slug,
        })),
        live,
        pages: PAGES,
        products: products.map(({ categoryId, detail, id, slug }) => ({
          categoryId,
          id: numberOf(id),
          slug,
          variants: detail.variants.map((variant) => ({
            id: numberOf(variant.id),
            label: variant.label,
          })),
        })),
        sitemap,
      });
      yield* fs.writeFileString(
        OUTPUT_FILE,
        `${yield* Schema.encodeEffect(Redirects)(redirects)}\n`,
      );
      return yield* Console.log(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json, { space: 2 }))(report),
      );
    }),
);

NodeRuntime.runMain(
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
  ),
);
