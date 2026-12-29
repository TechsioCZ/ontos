# Public Product Category read: what is missing and who owns it, 26 December 2026

Discovery for [#2373](https://github.com/TechsioCZ/ontos/issues/2373), read from the source at `99656a3056`. It continues the
[handoff in 1569](1569.md#handoff-product-category-public-read-451-700-1422) and changes no contract, permission, route
or grade. The new Category evidence covers only the D24 unit tests below. No Category page was composed or deployed.

The [E1 consumer](../../../apps/shell-super-app/tests/support/storefront-acceptance/runners/e1-consumer.ts)
assigns the Category of `acceptance.shown[0]` to `/cs/cs-category/kategorie` in Czech. Registry can resolve that
address to the Category id. The consumer expects `UNKNOWN` when it asks D24 for the path. Neither registration
nor the visibility of that one Product establishes permission to show the Category.

## The three questions

1. **Which public Catalog read answers a Category's exact id, state and name in a language, a missing translation
   included?** None. What exists, and why it does not answer:

   | Catalog has                                                                                            | Lacks for a Category page                                                                                                                                                                                                                                                                                  |
   | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `list-product-categories` (staff permission)                                                           | A question by id, a locale, a public label, the public rule, a storefront caller. Its `name` states no language                                                                                                                                                                                            |
   | `product-category-classification` (staff permission)                                                   | It asks by Product. No lifecycle, no locale, no storefront caller                                                                                                                                                                                                                                          |
   | `catalog-category-source` (its one workload is the Symmy Product read)                                 | It compares a source tree. No public label or rule                                                                                                                                                                                                                                                         |
   | `catalog.public_category_documents` and `catalog.public_category_search`, SQL routines for Search only | No governed Read. A Category that is retired, hidden or not granted, one without a label in the locale and one that does not exist are all "no row"                                                                                                                                                        |
   | `catalog.public_category_hits`, the SQL routine by which Search releases a Category hit                | It confirms only ids Search presents with the label revision it indexed. It checks ACTIVE, the label and the grants, but not `hidden` or a hidden ancestor. No governed Read                                                                                                                               |
   | Public v1 Search: `POST /storefront/v1/searches`, `/search-suggestions` and `/product-searches`        | A question by Category id that answers the Category. The first two answer a Category (`categoryId`, `name`, `link`) as a hit for a text; `filters.categoryIds` of the third only narrows Products. All run under Search's permission: neither a hit nor a filter decides that a Category page may be shown |
   | `customer-product-page`, `CANDIDATES`                                                                  | A Category in the question: it takes `cursor` and `limit` only                                                                                                                                                                                                                                             |

   The [index source](../../../verticals/catalog/drizzle/20261220161048_public-category-document-visibility/migration.sql)
   requires an ACTIVE Category, no hidden node on its path including itself, an APPROVED label in the exact locale, and `B2C_GUEST_DISCOVERY` grants to show the identity and to show and match the
   label. The [hit check](../../../verticals/catalog/drizzle/20261217180430_public-category-hits-probe/migration.sql)
   omits the hidden subtree check. With unchanged grants and label revision, a previously indexed name can still
   reach results and suggestions after the Category or an ancestor is hidden. Catalog and Search need a separate
   release check and regression test. No disappearance time or Category page permission follows from indexing.

2. **Which Assortment decision lets a Category and its Products be shown, and how is an incomplete list told?** For
   Products it exists: `storefront-product-visibility` for one, `storefront-product-listing` for up to a page of ids. Both
   take Product ids only. Assortment's [publication disclosure](../../../packages/assortment-contracts/src/apis/publication-disclosure.ts)
   already decides a named Category under shared rules with `DISCLOSED`, `NOT_DISCLOSED` or `INDETERMINATE`.
   Its [admission](../../../verticals/assortment/src/api/publication-disclosure.read.ts) covers Channel Publication and
   Availability. D24 has no Category decision admitted for this page use.

   [Catalog's publication source](../../../verticals/catalog/src/persistence/catalog-publication-source.ts) confirms
   an active Category outside hidden subtrees and supplies direct and inherited assignments per Product.
   Its [admitted callers](../../../verticals/catalog/src/api/catalog-publication-source.read.ts) are also Channel
   Publication and Availability. Its answer lacks an exact-language title and a page of candidates.
   A successful D24 Product list states `NOT_EXHAUSTIVE`.
   An interrupted scan or exhausted scan budget gives `503 PRODUCT_DATA_UNAVAILABLE` without a page or cursor
   ([listing checks](../../../apps/shell-super-app/tests/support/storefront-acceptance/runners/e1-listing.ts)).

3. **Does D24 get both answers in an existing page read?** No. The Registry can name a Category for an address
   (`target.kind` `PRODUCT_CATEGORY`), but `read-page.ts` masks it, no page operation has a Category answer, and the frozen
   v1 OpenAPI document has no Category path. Adding one is an extension of v1.

## Missing fields

| Missing                                                                                                                                                                   | Owner                                  | Needed by                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------ |
| A governed read returning `categoryId`, lifecycle, `locale`, `name` and `translationStatus` for the requested id and locale. D24 masks hidden, retired and unknown alike. | Catalog                                | D24, then `CategoryFacts.read`                         |
| `categoryId` in the candidate question, descendants included, answering `productIds`, `nextCursor` and `completeness`                                                     | Catalog                                | the first page of Products                             |
| The verdict that the Category itself may be shown on a page                                                                                                               | **undecided**: Assortment or Catalog   | D24 disclosure, `DisclosureGate`                       |
| Per Product visibility of those candidates                                                                                                                                | Assortment (published, reuse)          | the same page of Products                              |
| A Category answer in the v1 page contract, with its first page of Products, `NOT_EXHAUSTIVE` and a cursor bound to the Category                                           | D24, after the Product Owner's consent | D25                                                    |
| `CategoryFacts`, the gate and `CategoryPageRenderer` wired to that answer                                                                                                 | D25                                    | heading, title, one canonical, permitted Product links |

## Open decisions

| Decision                                                                                                                                                         | Owner                                     | Resume when                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------------------------- |
| Extend the frozen v1 with a Category answer                                                                                                                      | Product Owner                             | the shape is confirmed on #1422                       |
| Who decides Category page disclosure and whether Assortment's publication decision can cover that use                                                            | Product Owner with Catalog and Assortment | the deciding owner and page admission are confirmed   |
| Which page is "the separate listing page": the Search page at `/category`, which resolves no Category address and runs under Search's own permission, or another | Product Owner                             | the page is named; Search's permission stays as it is |

## Rows of 1577

| Row                  | State            | Concrete obstacle                                                                                                                                                       | Owner                                                |
| -------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `E1-06.category`     | BLOCKED_UPSTREAM | No exact-language Category read or disclosure decision admitted for D24 pages, and no v1 answer                                                                         | Catalog, Assortment, Product Owner, then D24 and D25 |
| `H-01.categories`    | BLOCKED_UPSTREAM | The same                                                                                                                                                                | the same                                             |
| `E1-06.listing-page` | NOT_RUN          | The listing page is not named, and the acceptance world installs no `commerce-search`, which the page at `/category` depends on                                         | Product Owner, then the D25 harness                  |
| `E1-06.listing`      | unchanged        | The [archived E1 run](runs/e1-e0a42e1b3c.tar.gz) checks the list API and a Product page before and after revocation (200 then 404). Listing-page HTML remains unproved. | -                                                    |

## What holds meanwhile

The [Category address tests](../../../verticals/commerce-storefront-api/tests/unit/localized-resources.test.ts)
passed with scripted owners in tree `14e571d456aa067367d303afd3062ef086decfed`. Category routing is unchanged.

- Two different registered ids and an unassigned path get the same `200` `UNKNOWN` with identical bodies, stable headers
  and owner calls on the product, article and homepage reads. The second id represents a hypothetical hidden Category.
  Each request looks up its exact host, language and path once. Category paths need no Product or Content probes.
  Both permanent and temporary campaign redirects outside that namespace use only absent Product and Content ids. A failed Content
  probe gives the same 503 for a registered and an unassigned campaign.
- A Registry that fails, on the binding or on the address, is `503` `AUTHORIZATION_UNAVAILABLE`, never `UNKNOWN`.

The edge masks every Category. The tests still need real disclosure verdicts and browser 404 checks once a Category
can be shown.
