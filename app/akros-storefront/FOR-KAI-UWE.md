# AKROS storefront: market, channels and brands (for Kai Uwe)

AKROS sells only in Czechia: Czech, CZK, every page under `/cs/…`. It has one channel, B2C; a company's buyer is recognised by the session.

## The market (`src/ontos/market.ts`, `src/ontos/active-market.ts`)

- OntOS owns the market. `commerce.market-catalog` names it (id, code, countries, validity) for this storefront, channel
  and seller; merchandise reports its currency and whether an offer is set up. Nothing about prices is fixed in code.
- The process reads both once and shares them. A visitor gets the held answer while it is renewed in the background
  (AKROS every 5 minutes, at most 10 minutes old). Quotes and orders send `marketId` and are decided by the owners.
- If the market is suspended or missing, the shop shows the „temporarily unavailable“ page and the API refuses orders.
- `configured === false` (no merchandise offer yet): catalog pages show one empty state, content pages stay readable.

## Addresses (`src/proxy.ts`, `src/ontos/market-locale.ts`)

- `/cs/rest` is rewritten to the route `/rest`; the proxy asks no owner which markets there are.
- An address without `/cs` moves there with a **308**, query kept.
- Old `/sk/…` and `/en/…` addresses of AKROS move to the same Czech page in one **308** (`fromRetiredMarket`); a product
  or category no longer sold moves to the homepage.
- Links: `StoreLink`, `useStoreHref()` in the browser, `marketHref()` on the server.

## B2C and B2B

One shop on one address. `src/ontos/session-company.ts` names the company the signed-in visitor buys for, once per
request; Commerce decides it. Shared answers hold only the public shop: company prices and warehouses are laid over a
copy for that request, and shared work (`src/ontos/detached.ts`) never sees a session. Browser code sees one flag,
`market.business`.

## ŠroubShop's other markets (`src/sroubshop/`)

ŠroubShop (`STOREFRONT_BRAND=sroubshop`) runs from the same build and also sells in Slovakia and the EU. Everything only
it needs is in `src/sroubshop/`: the Slovak and English dictionaries and page copy, page words, market switcher, gate
page, hreflang and the multi-market sitemap. `hasSeveralMarkets()` (`src/brand/market-policy.ts`) is the only condition.
The browser parts load as their own chunks through `src/sroubshop/browser.tsx`; `src/i18n/index.ts` is server-only, so
shared browser code can import only `src/i18n/cs.ts`.

## Brand configuration (2026-11-02)

One build of your app now serves two shops. The brand is chosen per server instance at request time, from the
server environment. Nothing is decided at build time, and no page was redesigned. Without any new variable your shop
renders exactly as before (AKROS).

### Environment (server only, read per request)

| Variable                           | Default                                | Meaning                                                                                                                                                                  |
| ---------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STOREFRONT_BRAND`                 | `akros`                                | `akros` or `sroubshop`. Any other value fails the first request loudly (500 with `STOREFRONT_BRAND="x" is not a storefront brand`); it never falls back to AKROS.        |
| `ONTOS_STOREFRONT_APP_ID`          | `akros-storefront`                     | Storefront Application in `commerce.market-catalog` whose market associations this instance serves (replaces the constant `STOREFRONT_APP_ID` in `src/ontos/market.ts`). |
| `ONTOS_STOREFRONT_LEGAL_ENTITY_ID` | `71000000-0000-4000-8000-000000000024` | Selling Legal Entity: every read/action and the market selection use it (replaces the constant in `src/ontos/config.ts`). Must be a UUID.                                |

`ONTOS_AKROS_STOREFRONT_API_KEY` and `ONTOS_SHELL_URL` are unchanged. Both identities come from `getConfig()`, and
`storefrontMarkets()` / `hasMarketData()` take `{ appId, legalEntityId }`.

On stage the ŠroubShop instance (`shop`) runs as its own Storefront Application `sroubshop-storefront` with its own
managed key and the SROUB-\* markets; the AKROS instance keeps `akros-storefront` in the AKROS tenant. Your code does
not change for this: only the two service variables differ, and the deploy writes them.

### The brand module (`src/brand/`)

- `types.ts`: the `Brand` shape (name, legal name, logo or `null`, contacts, metadata, per-language copy, home
  banners, page content) and the serializable `ClientBrand`.
- `akros.tsx` + `akros-copy.ts`: your AKROS content, moved here unchanged (about page, AKROS CZ výroba page,
  branches, galleries, carousel, blog images, company intro, copyright).
- `sroubshop.tsx`: ŠroubShop of the fictional Šroubárna Vysočina s.r.o. Text wordmark instead of a logo, demo-only
  contacts (`eshop@sroubarna.demo`, no IČO, phone or address), neutral images only, no AKROS CZ výroba.
- `index.ts` (server-only): `getBrand()`, `brandLocale()` and `toClientBrand(brand, locale)`.
- `brand-context.tsx` (client): the root layout wraps the app in `<BrandProvider>`. Client components call
  `useBrand()`; it has no default, so no brand profile is ever bundled for the browser. Test suites get AKROS
  from `tests/setup-match-media.ts` unless they mount their own provider.

### What moved

- Dictionaries `src/i18n/{cs,sk,en}.ts`: the AKROS-only keys moved to `akros-copy.ts`: `header.production`,
  `catalog.production`, `home.companyTitle`, `home.companyIntro`, `footer.copyright`. `catalog.description` was
  unused and is gone. `footer.homeLinkLabel` is now `(store) => "… – domovská stránka"`.
- `src/content/home-carousel.ts` moved into the brands. `HomeCarousel` takes `slides` and `title` props.
- `src/content/editorial.ts`: `faqGroups(inquiryEmail)` and `blogArticles(images)` are functions now. `FaqExplorer`
  takes `faqGroups` as a prop from the server page. The about galleries and branches live in the brands.
- Pages reading the brand: layout (title template, description, favicon), home, `o-nas`, `kontakty` (branch map
  and phone are optional now), `kategorie/akroscz-vyroba` (404 for a brand without it), `obchodni-podminky`,
  `gdpr`, `reklamace`, `partnersky-program`, `prihlaseni`, `faq`, `blog`, `novinky-a-akce`, and the inquiry API
  fallback message. Client components reading it: header (logo or wordmark, production link), footer (logo or
  wordmark, contacts, copyright), catalog sidebar ("Speciální kategorie" only with a production site) and the
  contact form.
- `src/app/icon.svg` became `public/akros/icon.svg` (set through metadata `icons`). ŠroubShop uses
  `public/sroubshop/icon.svg`.
- Error pages: `error.tsx` shows the brand name from the provider. `global-error.tsx` replaces the root layout and
  knows no brand, so it shows a brand-neutral "DEMO". This is the only visible AKROS difference: the title is
  now "Katalog je dočasně nedostupný | DEMO" instead of "… | AKROS DEMO".

### Neutral markup prefix (both brands)

Everything that reaches HTML now uses `sf-` instead of `akros-`:

- classes `akros-*` → `sf-*`
- `data-akros-*` → `data-sf-*`
- CSS custom properties `--akros-*` / `--color-akros-*` / `--container-akros-*` → `sf`
- the font variable `--font-akros` → `--font-sf`
- Tailwind containers and variants `@container/akros-*`, `@max-akros-*` → `sf`
- Iconify sets and utilities `token-icon-akros-*` → `sf`
- the unknown-market rewrite target `/_akros-unknown-market` → `/_unknown-market`

The rename was mechanical (a one-off operator script, not kept in the repo). It covers `src`, the
tests (also `tests/browser/*.mjs`) and the stage readiness probe (`app/scripts/ops/stage-demo-readiness.mjs`).
These kept their names because they never reach HTML: the CSS partial file names (`src/tokens/**/_akros-*.css`), the
icon folders, the localStorage/sessionStorage keys (`akros-demo-cart-v3`, `akros-favorite-*`,
`akros-ontos-pending:*`), the request headers (`x-akros-market-locale`, `x-akros-store-path`), and the package/directory
name. (The OntOS request ids were renamed afterwards, see below.)

### Public assets

- Brand-neutral assets both shops use moved to `public/storefront/`: footer phone, e-mail and Heureka icons, the
  checkout flag, the neutral photos (warehouses, welding, railing, powder coating, blog and news images) and a copy
  of the image placeholder (`/storefront/products/image-unavailable.svg`, now `imagePlaceholder` in
  `src/ontos/media-path.ts`).
- AKROS-only assets stay under `public/akros/` (logos, carousel banners, branch photo, certificate, branch maps,
  the contact banner used as a blog image). Only the AKROS brand references them.
- `public/akros/products/*` and `public/akros/categories/*` stay where they are, because product data in OntOS links
  them. The catalog projection serves a stored `/akros/products/image-unavailable.svg` as the neutral placeholder.
- The proxy passes `/storefront/**`, `/sroubshop/**` and `/akros/**` through without a locale.
- Variant images that are `media:<asset>` references of the parent product's gallery are served like the gallery:
  `/obrazky/<product>/<asset>`.

### Adding a brand

1. Add the id to `BRAND_IDS` in `src/brand/types.ts`.
2. Create `src/brand/<id>.tsx` exporting a `Brand`. Use `sroubshop.tsx` as the template: `logo: null` gives the
   wordmark, and `production: null` hides the manufacturing page and links. Add `copy` for `cs`, `sk` and `en`.
3. Register it in `brands` in `src/brand/index.ts`. Put brand-only assets under `public/<id>/` and add `<id>` to
   the pass-through list in `src/proxy.ts`.
4. Extend `tests/component/brand-pages.test.tsx` with the new brand.
5. Deploy the same artifact with `STOREFRONT_BRAND=<id>` (plus that instance's app id, legal entity and API key).

### Rendering stays dynamic

The root layout is `force-dynamic`, so every page renders per request. `next build` prerenders only `/robots.txt`
(brand-free: disallow all). `/sitemap.xml` and the product feeds are read per request (see ONTOS-INTEGRATION.md,
"Product feeds and sitemap"); there is no manifest. `/_not-found` and `icon` are no longer static.

### Tests and proof

- `tests/unit/brand.test.ts`: default, `sroubshop`, unknown values, and the per-language chrome.
- `tests/unit/storefront-config.test.ts`: app id and legal entity defaults, overrides, invalid values.
- `tests/component/brand-pages.test.tsx`:
  - ŠroubShop: renders the header, sidebar and footer in cs/sk/en/pl, every content page, the metadata, and the
    market gate and error pages. It asserts no `/akros/i` anywhere.
  - AKROS: checks that the logo, contacts, links, metadata and content pages are unchanged.
- Local crawl of the built standalone server for both brands, with a fake Shell
  (a one-off operator crawl script, not kept in the repo):
  - ŠroubShop HTML has no `akros` on any page. The one exception is a direct request for
    `/cs/kategorie/akroscz-vyroba`: its 404 echoes the requested URL in the canonical link and the RSC route
    segments.
  - AKROS renders as before (screenshots in the same folder).

### Still containing "akros" with `STOREFRONT_BRAND=sroubshop` (not HTML)

- The compiled CSS file contains `@techsio/ui-kit` theme tokens (`--*-akros-product-card-*`,
  `[data-theme=akros]`). They come from the UI kit's figma variables. No HTML element uses an akros theme.
- The browser JS contains the storage keys and header names listed above.
- Order and quote request ids that persist in OntOS now use `sf-` for both brands (`sf-<uuid>`,
  `sf-quote-*`, order idempotency key `sf-<request id>-<digest>`; `e5e0c77a8`). OntOS treats them as opaque.
  Orders placed before this change keep their `akros-` ids, and a checkout left half-finished in a browser
  during the deploy has to be submitted again.
- OntOS data is out of this change and comes from the demo tenant: product names and descriptions, photos hosted
  on `www.akros.cz`, and market codes (`AKROS-CZ` appears in the RSC payload as the cart storage scope). Lane P's
  data migration handles them.

## Kai's feat/akros merged onto OntOS (2026-11-02)

All 21 commits of `origin/feat/akros` (97b937f77..f1b74b02a, 2026-10-20 → 10-26) are in demo/sales-crm, ported onto the
OntOS storefront (not a git merge: your `mock-storefront` layer no longer exists here). Commits:
`ba2077152` (variant weights index + your plans), `37a8f61ca` (the frontend: catalog/search, product detail + modal +
favourites, cart weight + Smart Address, account reorder/content, your tokens/styles), `5116b291f` (sk/en chrome for
auth, contacts, account and checkout steps), `6093322e5` (sk/en editorial pages, server messages, last leftovers). Kept: live OntOS data, markets `/cs /sk /en`, cs/sk/en dictionaries (all your
new copy is in `src/i18n/*`, Czech word for word), the OntOS cart quote/order, `STOREFRONT_BRAND` and the `sf-` prefix
(your `akros-*` classes/tokens/data attributes are `sf-*`; CSS partial file names and storage keys kept).
How it was merged: a prefix-normalised 3-way merge per file (one-off operator script, not kept in the repo).

### Wired to OntOS

- Product detail, variant table (all variants, no pagination; live dimension filters + reset), variant detail modal
  (`?variantDetail=<OntOS variant id>`), shared selections (`?variantIds=a,b`), prices only for concrete items
  („Cena dle varianty“ for groups; `priceIsFrom` = more than one variant) — all OntOS reads.
- Variant chooser and favourites list: `GET /api/ontos/product-variants/<slug>` (market-aware `readProducts`), replacing
  your `/api/favorites/catalog/[slug]` that read the static catalog.
- Search → exact variants: OntOS search returns cards without variant records, so `src/ontos/search-variants.ts` reads the
  page's variant groups in full and applies your rule (exact SKU wins, product match = plain link, else matching variants).
  Bounded: 8 groups per search page, 2 per header suggestion; the rest (and a failed read) keep `?variant=<query>`.
  An OntOS search response carrying the matching variant ids would remove these reads.
- Reorder: `POST /api/ontos/account/reorder` reads the signed-in customer's OntOS order and resolves the lines against the
  current catalogue of the active market; the cart quote re-prices them. Unavailable/unpriced/unknown lines are skipped
  with a notice. Order list/detail keep the real OntOS orders with your layout (period filter from real order months).
- Contacts product question: `?productId=<OntOS id>&variantIds=…` (your `?product=<slug>` is not used).

### Fallback data (OntOS has nothing yet)

- Variant weights / cart weight: OntOS merchandise has no variant weight. `src/ontos/variant-weights.ts` reads a
  server-only SKU index generated from the AKROS source feed (`scripts/variant-weights.mjs`, written by
  `generate-akros-catalog.mjs`), your approved rule (positive kg/ks and kg/m only, never inherited, ambiguous SKU =
  unknown). Cart lines carry `unitWeightKg`, refreshed by every OntOS quote. Needs a weight field in merchandise to retire.
- Variant description: none in OntOS; the modal shows the product description.
- Favourites, watched variants, variant references: browser-local as you designed (storage keys unchanged); data read live.
- Smart Address: public Smart Suggest v1 via `/api/address-suggestions`; the provider covers CZ only (SK/PL return nothing),
  other countries get manual entry.
- Password change: no signed-in change-password endpoint in the OntOS portal; your form validates and says it is not
  connected (never sends, never claims success). Forgotten-password link, billing/company/delivery profile sections and
  checkout prefill from the mock account are not ported (no OntOS fields/flows yet; OntOS saved-address actions exist
  but are not wired).
- „Cena na dotaz“ stays the demo's „Cena není dostupná“ + OntOS reason.

### Other deviations

- Variant table uses the demo's plain `Table` (performance) with your layout. Watch: the largest group has 386 rows.
- Header shows your six informational links; production stays in the catalogue sidebar.
- `patches/@techsio+ui-kit+0.56.1.patch` (Combobox key warning) is not ported: ui-kit is 0.57.0 from the workspace
  catalog; the warning is development-only. Follow-up: add the hunk to `app/patches/@techsio__ui-kit@0.57.0.patch`.
- Your browser scripts are copied (`/cs` URLs) and listed in `package.json` (`pnpm run test:browser`); several still assume
  mock flows (header notes). `content.mjs` form part would create real OntOS inquiries on stage.
- `/sk` and `/en` carry no Czech except OntOS product data, branch names/addresses (brand data) and the IČ/DIČ order
  note sent to OntOS (`6093322e5`): editorial/legal pages per language for both brands (`src/content/pages.ts`,
  `src/content/editorial.ts`, brand copy), server messages of the routes and the quote from the market dictionary
  (`requestDictionary()` in `src/ontos/http.ts`, header `x-akros-market-locale`; no header = Czech), price-unavailable
  reasons as codes worded at render time (`priceUnavailableText`), cart toasts and errors localized.

### Stage check (2026-11-02, release `67799adb3`)

Isolated headless Chrome on https://ontos-stage-akros.web-revolution.cz and https://ontos-stage-shop.web-revolution.cz,
`/cs` `/sk` `/en`, side by side with your Vercel build: home, category, product (20 and 386 variants, 1.0–3.1 s),
search incl. exact SKU, variant modal, contacts, login, favourites; add to cart → two OntOS quotes HTTP 200, cart shows
the OntOS-verified line and „Celková hmotnost“. No console errors. Remaining Czech on `/sk` `/en` was product data and
AKROS branch addresses; the ŠroubShop contact disclaimer was translated afterwards. On the shop host the only „akros“ in
HTML are product photo URLs on www.akros.cz (OntOS product data, moved to Core Media by the pseudonymisation operator).

## Storefront leftovers (2026-11-02)

### Cart quote problems speak the market language

The long sentences of a blocked cart (OntOS verification panel, the line tooltip, the add-to-cart error and the
checkout's stock message) were the owner's Czech `message` on `/sk` and `/en`. Merchandise already returns a
language-neutral `code` plus structured fields on every `PlaceStorefrontOrder` issue (`availableQuantity`,
`expectedUnitPriceMinor`, `currentUnitPriceMinor`), so no API change was needed. Same pattern as the price-unavailable
reason codes: the storefront words the code at the edge.

- `src/ontos/owner-issues.ts` (new): `ownerIssueText(issue, line, t, money)` maps every owner code
  (`NOT_FOUND`, `NOT_AVAILABLE`, `NOT_OFFERED_IN_MARKET`, `VARIANT_REQUIRED`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK`,
  `AVAILABILITY_UNKNOWN`, `MINIMUM_QUANTITY`, `PACKAGE_QUANTITY`, `PRICE_UNAVAILABLE`, `PRICE_CHANGED`,
  `SHIPPING_PRICE_CHANGED`, `PAYMENT_PRICE_CHANGED`, `MARKET_UNAVAILABLE`, anything new → `ownerRejected`) to
  `t.server.cart.*`. Prices are
  formatted in the market currency; the line label, unit, minimum and package come from the fresh catalog item
  (quote) or the cart line (order). The owner's `message` is never shown.
- `src/ontos/quote.ts`: the dry-run issues use it (the BFF's own checks were already localized).
- `src/app/api/ontos/orders/route.ts`: a 409 rejection rewrites each `issues[].message` and the joined `message`, so
  `checkout-response.ts` (`errors.stockAdjust(...)`) shows the market language too.
- `src/ontos/cart-revalidation.tsx`: the last literal of the price-change panel („Za {unit}:“) is
  `cart.quote.unitPriceLine(unit)`.
- Dictionaries: `server.cart.{variantRequired, stockShort, quantityRejected, priceChanged, priceChangedPlain,
  shippingPriceChanged, marketUnavailable, ownerRejected}` and `cart.quote.unitPriceLine` in cs/sk/en. Czech output for
  the owner codes reads like before (the owner's own Czech sentences, now from `cs.ts`).
- Tests: `tests/unit/ontos-owner-issues.test.ts` (every code in sk/en without Czech, numbers kept, English dry run,
  Slovak 409 order).
- Units (`ks`, `m`) and product names stay as stored in OntOS (product data).

### Your three LinkButton pages, checked against your Vercel build

`novinky-a-akce`, `blog` and the account overview were the server pages that once passed `LinkButton` handlers
across the server/client boundary. Measured side by side with
https://akros-l1k8fzuvl-kaiuweczes-projects.vercel.app (1440 and 390 px, computed styles of every link button):

- `blog` and `novinky-a-akce`: identical (`PrimaryLinkButton` uppercase primary 263×44 / 299×44, `ContentLink`
  read-more links, no server render error). No change.
- **Account overview (`/muj-ucet/prehled`)**: the OntOS port had cut your page down to two small panels. It is your
  layout again on OntOS data (`src/features/account/account-overview.tsx`, `src/app/muj-ucet/prehled/page.tsx`):
  - „Poslední objednávka“: newest saved OntOS order (number, date, status, item count, total in the order's
    currency) with your two buttons: primary „Sledovat zásilku“ (`/sledovani-zasilky?order=<id>`, „Stav
    objednávky“ until the order is shipped) and outlined „Detail objednávky“. No order yet: „Zatím nemáte žádné
    objednávky.“ + „Prohlédnout produkty“. If OntOS cannot be read, the panel says so and the rest of the page
    still renders.
  - „Váš účet“: name and login e-mail of the portal account + outlined „Upravit můj účet“. OntOS has no billing
    address on the customer, so that line is not shown.
  - Your four shortcut cards with the unstyled underlined `LinkButton`: Objednávky, Oblíbené produkty, Kontaktní
    údaje (→ `/muj-ucet`) and **Reklamace** instead of „Fakturační údaje“ (no billing profile in OntOS yet).
  - Customer number („Zákazník č. …“) is not shown: the portal account has none.
  - Copy in `account.overview.*` (cs/sk/en). Test: `tests/component/account-overview.test.tsx`.
