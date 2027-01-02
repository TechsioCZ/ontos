# AKROS × OntOS (standalone)

Kai's Next.js app stays an independent channel inside the `app/` pnpm workspace: one shared
lockfile and published UI-kit catalog, no federation, no OntOS vertical and no redesign.
The storefront always reads OntOS; there is no local prototype data source. The pure catalog model lives in `src/ontos/catalog-model.ts`; server
pages bind it to bounded owner reads, client navigation uses `CatalogProvider`. All integration code
lives under `src/ontos` and Next route handlers.

## Local startup

```sh
pnpm install --frozen-lockfile
# Local OntOS demo; reads ../.env.demo.local on the SERVER only:
node scripts/with-demo-env.mjs build
node scripts/with-demo-env.mjs start # 127.0.0.1:3070
```

Never use `NEXT_PUBLIC_` for a credential.

OntOS access (ADR-0039): the server takes an access token for its registered Storefront Client at the Shell's
`/shell-super-app-api/auth/oauth2/token` (client_credentials, one token per process, renewed before it expires) and
calls governed Storefront API routes only, under `/commerce-storefront-api-api/storefront/v1/` (Merchandise records,
media, customer orders and orders; Market catalog and Catalog images; inquiries; the portal account routes; live
changes), with `Ontos-Channel: B2C`, the shopper's origin and, for a signed-in shopper, their portal cookies in
`Ontos-Customer-Session`. The token never reaches a browser.

Server environment:

| Variable                                   | Meaning                                                            |
| ------------------------------------------ | ------------------------------------------------------------------ |
| `ONTOS_STOREFRONT_CLIENT_ID`               | Required; the registered Storefront Client (client_credentials)    |
| `ONTOS_STOREFRONT_CLIENT_SECRET`           | Required; its secret, server-only                                  |
| `ONTOS_SHELL_URL`                          | Shell gateway origin, default `http://localhost:3020`              |
| `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL` | Default `http://127.0.0.1:3041/active`                             |
| `ONTOS_COMPOSITION_REVISION`               | Optional fallback if publisher unavailable                         |
| `STOREFRONT_IMAGE_HOSTS`                   | Optional comma-separated extra https image hosts (build AND start) |
| `ONTOS_STOREFRONT_ERP_OFFERS`              | Optional JSON by company; enables „Novinky z ERP“ (see below)      |
| `STOREFRONT_INDEXING_ENABLED`              | `true` opens the public AKROS host to search engines; else off     |

A commented template is in `.env.example`.

`ONTOS_STOREFRONT_ERP_OFFERS` enables `/novinky-z-erp`: the products Symmy imported into Catalog (DRAFT, with
WORK_IN_PROGRESS Variants, as every import leaves them; ACTIVE ones too; RETIRED Variants are not shown), read with
Catalog's `product-page` (no company), Inventory's `catalog-variant-on-hand-page` and Pricing's `catalog-page-prices`
(the storefront's company), all as `commerce.storefront-client`. Its value names the Inventory Customer Configuration and
the exact Price key scope of the imported prices, one entry per company (Legal Entity id), because every brand service
runs the same `setup: storefront` (`app/zerops.yaml`). A storefront takes the entry of its own
`ONTOS_STOREFRONT_LEGAL_ENTITY_ID`; no entry turns the pages off. Every entry must be valid:
`{"<Legal Entity UUID>":{"customerConfigurationId":"…","channelId":"B2C","marketId":"…","currencyCode":"CZK","unitId":"<Catalog Product Unit UUID>","unitQuantity":"1"}}`.
Imported products cannot be ordered yet and show the no-image placeholder (no admitted read serves Catalog media).
The homepage links to the ERP listing without reading ERP products. Product previews load only on the ERP pages,
so ERP reads cannot hold the homepage response open.

## Production deploy

```sh
pnpm install --frozen-lockfile
export ONTOS_STOREFRONT_CLIENT_ID=… ONTOS_STOREFRONT_CLIENT_SECRET=… \
  ONTOS_SHELL_URL=https://… ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=https://…/active
pnpm run build
pnpm run check:browser-bundle       # fails if the client secret appears anywhere in .next/static
pnpm start -p 3070 -H 0.0.0.0
```

All variables are read by the Node server at runtime (`getConfig()`); none is inlined
into the browser bundle. `STOREFRONT_IMAGE_HOSTS` is also read by `next.config.ts`, so set it for
both build and start. Any Node 22+ host that can run `next start` works; no OntOS code is bundled.

Legal entity is pinned to `71000000-0000-4000-8000-000000000024` (AKROS demo), not supplied by a browser.

The shared demo runs committed code in `ontos-runtime`:
`app/scripts/demo/rebuild-one.sh akros-storefront`. This fast-forwards the runtime then runs only
the workspace's frozen pnpm install and this app's build/start. PID: `app/.scratch/demo-pids/akros-storefront.pid`;
logs: `app/.scratch/demo-logs/{build-akros-storefront,akros-storefront}.log`.
From `app/`, `mise run demo:up` starts the storefront. `mise run demo:down` stops every registered process group.

## OntOS identities

| Identity        | Value in the demo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant          | Demo tenant `70000000-0000-4000-8000-000000000020` (shared by all demo companies; data is separated per Legal Entity).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Legal Entity    | AKROS `71000000-0000-4000-8000-000000000024` (`ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID`). Every read/action carries it; Core rejects other companies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Storefront      | Service principal `akros-storefront` (`35de81d2-adc3-5ca7-bcbb-319267a218ce`, `ONTOS_AKROS_STOREFRONT_PRINCIPAL_ID`, role `storefront`) with its own API key held only by this BFF. Staff links open it at `storefrontOrigin` `http://localhost:3070`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Channel         | `STOREFRONT`: every order the BFF places is stored by merchandise with `channel: "STOREFRONT"`, author „Zákazník – e-shop (DEMO)“ and `demo: true`. Staff-created orders use `channel: "STAFF"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Commerce Market | The Czech `commerce.market-catalog` Market associated with the `akros-storefront` Storefront Application (B2C, also for a company's buyer). `src/ontos/market.ts` reads it from `current-market-catalog`, shared by the process; it is open when ACTIVE and inside its validity (`resolve-commerce-market` needs a trusted-storefront gateway context the Shell does not issue to this service key). Every merchandise catalog read, quote and order carries its `marketId`, and merchandise answers with the offer and prices in its currency. A suspended or missing market shows the unavailable page. ŠroubShop, served by the same build, adds its Slovak and EU markets in `src/sroubshop/`. |

## Safety and data model

`config`, `gateway`, `catalog-server`, `quote`, `http`, and every API route import `server-only`.
Only these server modules read the key. No direct vertical/backend URL or bearer token is
serialized to the browser. Each read or action receives a fresh single-use assertion for its
owner audience and the configured company. Both storefront implementations use
`@ontos/storefront-runtime` for operation deadlines, byte limits, cancellation and fail-fast
owner-work admission. Retries are restricted to replay-safe reads and recoverable admission
failures. A mutation is not retried after an uncertain result.
Product, category and market results are not retained in process caches. Equal reads can share
one result within an operation or React render. Checkout, quote and order-revision reads remain fresh.

Catalog source: EVERYTHING the customer sees comes from OntOS. No page, provider or route reads
Kai's generated JSON (it is only the OntOS seed input). `src/ontos/catalog-server.ts` sends
merchandise `records` with `{view:{storefront:true,storefrontCatalog:{…}}}`. Product reads always
send `includeCategories:false`; listings read `fields:"card"`, only product detail reads `"full"`.
The navigation tree is a separate request-local read merged into the model (`createCatalog`).
Every category projection is checked before merging; the merged graph is checked again before use.

| Page / caller                                           | `storefrontCatalog`                                                                            | Size (AKROS) |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------ |
| Navigation tree (layout sidebar, trails, header search) | `{mode:"categories",includeCategories:true}`                                                   | ≈ 230 kB     |
| Category content (`/kategorie/[slug]` heading, grid)    | `{pageSize:24,fields:"card",includeCategories:false,includeCategoryContent:true,categorySlug}` | ≈ 230 kB     |
| Homepage, cart/product recommendations, favourites      | `{featured:true,pageSize:20,fields:"card"}`                                                    | ≈ 26 kB      |
| `/kategorie/[slug]`                                     | `{categorySlug,page,pageSize:24,sort,q?,minMinor?,maxMinor?,availability?,fields:"card"}`      | ≈ 30 kB      |
| `/vyhledavani`                                          | `{q,page,pageSize:24,fields:"card"}`                                                           | ≈ 30 kB      |
| Header suggestions `POST /api/ontos/search`             | `{q,page:1,pageSize:6,fields:"card"}` + request-local tree                                     | ≈ 8 kB       |
| `/novinky-a-akce`                                       | `{label:"new"\|"action"\|"sale",pageSize:48,fields:"card"}`                                    | ≈ 60 kB      |
| `/produkt/[slug]`                                       | `{slug,pageSize:1,fields:"full"}`                                                              | ≤ 210 kB     |
| Cart quote / checkout                                   | `{productIds,variantIds,pageSize:n,fields:"full"}` fresh (only the cart's variants)            | small        |
| Order revision                                          | `{pageSize:1,fields:"card"}` fresh                                                             | ≈ 2 kB       |

Every product response carries `total`, `page`, `pageSize`, `revision` and
`homepageFeaturedProductIds`; every product carries the owner's `variantSummary`
(`count`, `minGrossPriceMinor`, `stockOnHand`, `units`), which listing cards use for „od“ prices,
„Vybrat variantu“ and stock. `catalog-projection.ts` maps only owner fields: names, slugs, SKUs,
`description` (authoritative; split on blank lines into detail paragraphs), gallery/images,
parameters, labels (`flags`), prices/tiers, stock and minimums. Unknown/new owner products are
offered when the market offers them; unpublished or inactive ones never are. A missing, zero or
foreign-currency owner price (not the market currency) is shown as
**cena není dostupná** with its reason and an inactive buy button; owner availability `UNKNOWN`,
untracked stock (`stockTracked:false`) or a missing availability is shown as **dostupnost nyní nelze
ověřit** and is never sold (the raw `stockOnHand` alone never means „skladem“). Images that `next/image` cannot serve (non-https or a host outside
`www.akros.cz/data/**` + `STOREFRONT_IMAGE_HOSTS`) become the honest "image unavailable" placeholder.
Navigation payload: the browser never receives the whole category tree or product data from the
layout. The root layout ships only Kai's curated sidebar sections (2 roots + their listed children,
id/parentId/slug/name/position/image only) and no products. Category and product pages add their
active branch (trail + children of each trail level) through `CategoryBranch`
(`src/ontos/category-branch.tsx`). Header suggestions get category matches from
`POST /api/ontos/search` (`categories: [{id,slug,name,trail}]`). This keeps `/` at roughly 0.2 MB of
HTML instead of about 1.9 MB. Search results and header suggestions are cards: a variant group links
to its detail page with `?variant=<query>`, which pre-filters the variant table when a variant matches.
Kai's placeholder group named "AKCE" stays in search results and totals
but is listed after real goods (search page and header suggestions).
Kai's homepage banner carousel and content pages are static marketing content, not catalog data.
The sidebar keeps Kai's curated section order by category slug; renamed categories update live,
a category whose slug changes in OntOS drops out of that curated sidebar but stays reachable.
Outage shows a Czech error, never prototype stock. Header search shows a failed OntOS search as an
error with **Zkusit znovu**, never as „0 produktů“; pages use the error boundary with a retry button.

Guests keep one local cart per market. On sign-in, its lines merge into the active account cart.
`GET` and `POST /api/ontos/carts` read and save the named collection through the Storefront API
(`/merchandise/customer-carts`), scoped by the portal session and market. Merchandise compares
revisions before replacing a collection. Stored prices do not authorize a purchase.
`POST /api/ontos/cart` (`{cart, deliveryId?}`) reads fresh owner records, then asks OntOS itself to validate
the lines without saving (`PlaceStorefrontOrder` with `dryRun:true`) by the rule in
[Pravidlo kontroly ceny a dostupnosti](#pravidlo-kontroly-ceny-a-dostupnosti-t03-t11). The response is
`{cart, priceChanged, issues, lineIssues[{productId,variantId,code,message}], canCheckout, totals}`;
`totals` (`totalMinor`, `totalVatMinor`, `netMinor`, `shippingMinor`) are the owner's dry-run totals,
so the browser never computes VAT. A blocked line names product and variant and shows its state
instead of „Skladem“; every continue/confirm action stays disabled (with the reason) until the quote
succeeds. A failed quote shows an error with **Zkusit znovu**. Current prices
and totals are applied at once. Only a line the shop made more expensive says so, under its name:
old and new net unit price where the line shows one, else the amount for its quantity, until a later
check changes the price again or the customer changes the cart, orders or leaves it.
An order is never sent at another price than the one shown: a change found at submit refreshes the
summary and the customer submits again.

Mandatory package quantities are selling constraints, not an optional discount.
`purchase-constraints.ts` rounds the owner minimum up to a complete package and publishes an
additive `quantityStep` for purchase controls, cart edits and browser storage. Both purchase
buttons therefore add only legal package multiples (including metre-based products). The UI
explains this before adding; grouped product summaries defer to each variant rather than
advertising another variant’s minimum. The server still rechecks all constraints independently.

`POST /api/ontos/orders` and the cart quote only construct `PlaceStorefrontOrder`, through merchandise's
`place-storefront-order` Action (the only merchandise Action the storefront key is admitted on). It validates the input and delivery details, uses the fresh aggregate revision
and an idempotency key derived from the persisted `clientRequestId` + exact payload. The owner
rechecks prices/stock/quantities and persists/deduplicates the order by clientRequestId. It never
accepts a browser-requested arbitrary Action. Origin/content-type/body-size checks protect the BFF.
BFF status codes: cross-origin 403, non-JSON content type 415, oversized body 413, malformed JSON or
invalid cart/delivery data 400; only a real OntOS failure is 503, with a
route-specific Czech message (cart, order status, search). The summary button locks on the first
click (ref, not state), so a fast double/triple click sends one order request.

The browser persists the pending request ID before sending, then stores the real order number,
owner order id, request id and owner totals in Kai's order snapshot. Confirmation survives refresh
in the same tab/session.

Live order status: the confirmation page polls `POST /api/ontos/order-status` with
`{orderId, clientRequestId}` every 10 seconds (and on window focus) and stops at **Dokončená** or
**Stornovaná**. The BFF reads `{view:{storefront:true,storefrontOrderStatus:{orderId,clientRequestId}}}`
and returns only `{id,number,status,statusLabel,updatedAt,final}` with the staff workflow's Czech
labels (Nová, Zpracovává se, Připravená k předání, Předáno dopravci (simulace), Dokončená,
Stornovaná). Both ids must match, so the endpoint cannot enumerate orders. No staff orders read,
customer data or order-search endpoint is exposed to the public browser.

Inquiries: the contact, FAQ, product-question and complaint forms post to `POST /api/ontos/inquiries`
(`{requestId, kind, name, email, subject, message, productId?}`). The BFF files each one through the
Work Tasks Action `work.tasks.submit-storefront-inquiry`
(`callAction("work-tasks", "submit-storefront-inquiry", payload, key)`), the only Work Tasks surface a
storefront key is admitted on. It reads no Work Tasks records and sends no revision. The payload is
exactly `{title, description, storefrontInquiry}`; the owner answers any other field with a 400 and
creates an unassigned task with normal priority. For a product question the BFF reads the product
again and sends the owner's `productId`, `productName` and `productSlug`, never a browser label.

| Field                         | Limit sent to the owner                             |
| ----------------------------- | --------------------------------------------------- |
| `title`                       | 1–200, `<kind label>: <subject>`                    |
| `description`                 | up to 2000: contact line, product line, the message |
| `storefrontInquiry.requestId` | UUID, one per submission; the owner's duplicate key |
| `storefrontInquiry.kind`      | `CONTACT`, `PRODUCT_QUESTION` or `COMPLAINT`        |
| `name` / `email` / `subject`  | 1–120 / up to 254 in e-mail shape / 1–160           |
| `message`                     | 1–1500                                              |
| `productId` / `Name` / `Slug` | 1–300 each, only for a product question             |

Text is trimmed and checked against these limits before the call. Nothing is clipped: input that
would not fit (also a description over 2000 characters) gets the form's validation message with
HTTP 400. The Action answers `{requestId, taskRef}`; the form shows `taskRef.resourceId` only when
`requestId` matches the submission.

The browser keeps one `requestId` for an unchanged form. Each explicit submission dispatches once
with a fresh Action key, `sf-inquiry-<requestId>-<uuid>`. After an uncertain response, the customer
can submit the unchanged form again. Work Tasks returns the existing `taskRef` for matching
customer fields instead of creating another task. Changed content under the same `requestId`
is refused with `work_lifecycle_conflict`. No transport failure or refusal triggers an automatic
mutation resend. Unconfirmed outcomes show „Přijetí dotazu se nepodařilo potvrdit“.

Product questions still require a current product before dispatch. If a product is delisted after
an uncertain submission, the route returns 404 even if Work Tasks committed the original inquiry.
Receipt recovery for that case is not implemented.

Every 403 (`action_permission_denied` and the other denials) shows „Kontaktní formulář je dočasně
nedostupný. Dotaz nebyl odeslán.“ with the brand's e-mail and phone. A key is admitted only when an
operator has bound its principal to the workload `work.storefront-client`; the local demo seed binds
`akros-storefront` (`scripts/demo/permissions.mts`), on stage the form stays unavailable until the
operator binds it.

## Product feeds and sitemap

Read-only, no sign-in. Feeds start public. In **Feedy**, catalogue managers can lock a single feed for one
storefront and market, copy its private `?token=…` URL once, rotate it, or publish again. Only a SHA-256 digest
is stored. Missing or invalid tokens on locked feeds return 404. Both GET and HEAD check the current Merchandise
setting before serving even a conditional request. `<locale>` is `cs` (ŠroubShop also `sk` and `en`); an unknown one answers
404, a suspended one 409.

| URL                               | Format                                                                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/feeds/<locale>/heureka.xml` | Heureka (`SHOP/SHOPITEM`): ITEM_ID, PRODUCTNAME, PRODUCT, DESCRIPTION, URL, IMGURL, PRICE_VAT, MANUFACTURER, CATEGORYTEXT, DELIVERY_DATE, ITEMGROUP_ID                                  |
| `/api/feeds/<locale>/zbozi.xml`   | Zboží.cz (`http://www.zbozi.cz/ns/offer/1.0`), same fields; DELIVERY_DATE -1 when out of stock                                                                                          |
| `/api/feeds/<locale>/google.xml`  | Google Merchant Center RSS 2.0 (`g:`): id, title, description, link, image_link, availability, price with currency, condition, brand, identifier_exists no, item_group_id, product_type |
| `/sitemap.xml`                    | homepage, information pages, blog, categories and products (ŠroubShop: of every live market, with hreflang)                                                                             |

- One item per sellable variant (a product without variants is its own item), grouped by the product id. An offer
  whose price is unavailable or whose availability is unknown stays out; unpublished products are never read.
- Each feed has its own settings in OntOS (`storefrontFeeds`, read on every request): switched off it answers 404 and is
  not built; its refresh interval, source domain, excluded items and category mapping change that feed alone. After
  every build the storefront reports the run with its counts and up to 100 problem items (`/merchandise/feed-runs`).
  Settings that cannot be read in 3 seconds, or are not valid, leave the feed's last good ones in force, or the defaults.
  A copy with an item excluded since is not served. Links lead to the source domain's origin as Merchandise
  answers it: the public one, or this environment's own shop (the app's `ONTOS_STOREFRONT_ORIGIN`). Without that origin
  they lead to the public one and the run says so.
- Prices are the public gross prices of the market in its currency (no customer group prices). A
  variant links to `/produkt/<slug>?variantDetail=<id>`.
- An ID outside an engine's allowed length or alphabet (e.g. a 42-character Symmy ID on Heureka) is represented
  by `h_` and the first 32 hex digits of its SHA-256. This prefix is reserved. Links always use the original ID.
- Descriptions use plain variant or full product copy, then SEO copy; where prose is absent they describe the
  actual item and its minimum order. Zboží recommends up to 1,024 characters; Google allows 5,000.
- Both [Heureka](https://sluzby.heureka.cz/napoveda/xml-feed/) and [Zboží](https://napoveda.zbozi.cz/xml-feed/specifikace/)
  use 0 for in stock. The catalog has no restock lead time: unknown delivery is empty for Heureka, -1 for Zboží.
- OntOS holds no EAN/GTIN, so Google items say `identifier_exists` no. Categories are the shop's own path
  (Heureka/Zboží `A | B`, Google `product_type` `A > B`). A mapped category replaces it in `CATEGORYTEXT`; on Google it is
  added as `google_product_category`.
- Performance (`src/feeds/`): one catalogue walk writes every feed of the market that is due gzip-compressed into memory
  (about 0.7 MB each). A walk is about ten owner reads for 19,000 offers, one after another: an owner read from an
  `offset` holds up to 2,000 variants, 250 products and 3 MiB. Each page starts at the last product of the one before; when
  that is another product, the catalogue moved and the walk starts again, so no offer is skipped.
- After a start the first build waits until the search memory is filled, at most until the process is four minutes old;
  requests meanwhile join that build. The warm-up looks every four minutes which Czech AKROS feeds are due: older than
  their interval (15 minutes to 24 hours), changed in their settings or requested by staff. A copy is served until it is
  two intervals old, so a failed build leaves the last good one in place. Only a request without a usable copy streams
  the build as it goes (`cache-control: no-store`, no `etag`); a build that fails breaks that
  answer off. The sitemap reads only the tree and listing cards, shared for an hour.
- The copy lives only in process memory, per container. Show items with
  `curl -s --compressed <url> | head -c 4000`; a browser's XML viewer stalls on a feed of about 20 000 items.
- robots.txt still disallows everything and every page says noindex: stage stays out of search engines.

## Honest demo boundaries

**DEMO – objednávky se jen ukládají pro ukázku; nic neplatíte a nic vám nedoručíme.** Orders are
real in OntOS and order e-mails are really sent (local Mailpit inbox `http://localhost:8025`, order
confirmation and every status change, receipts on the confirmation page). Carriers, payment,
account/login and parcel tracking are simulated. The top banner labels this on every live page.
Checkout offers the owner's carriers PPL, DPD and Toptrans, personal pickup at the store, and the
payment methods the owner enables (online card gateway, cash on delivery, cash at the store, bank transfer);
Zásilkovna is not offered. Orders use the Czech staff note **Platba se neprovádí (DEMO).**
The CTA is **Potvrdit DEMO objednávku** with the exact notice before and after confirmation:
**E-shop je prezentační demo. Žádné zboží vám nebude doručeno a nic neplatíte.**
HTTP errors (including non-JSON), invalid success payloads and network failures show Czech retry
guidance without clearing the cart or inventing a local success. The same persisted submission ID
is reused on retry, including after an ambiguous response; only validated owner order numbers and
totals produce confirmation.

Category lists combine name/SKU text, unit/from price range (CZK with VAT), availability
and sorting (Czech name A–Z by default, price ascending/descending). Filters apply server-side to
the current permitted catalog, not to the current page only. GET query keys `q`, `min`, `max`,
`availability=in-stock|out-of-stock`, `sort=name|price-asc|price-desc` survive reload/back and
pagination. Filter submit resets pagination; **Vymazat filtry** clears the complete selection.
A grouped product uses its displayed lowest/from price and the owner's availability of its variants.
No query parameter changes backend authorization or company.

Without `STOREFRONT_INDEXING_ENABLED=true` the storefront is nonproduction: all pages inherit robots `noindex, nofollow`, every response has
`X-Robots-Tag: noindex, nofollow, noarchive`, and `/robots.txt` disallows all crawlers. This is
indexing guidance, not authentication or access control. With it, `akros.cz`
opens and any other host stays closed as above: robots.txt names the sitemap, canonical and sitemap
URLs use `https://akros.cz`, and only the private pages (`src/ontos/indexing.ts`) stay noindex.
With or without it, `www.akros.cz` answers every address with one 301 to its final address on `https://akros.cz`
(`src/ontos/canonical-host.ts`).

Staff: `eshop@sroubarna.demo`, the e-shop administrator of company `71000000-0000-4000-8000-000000000024`, at `http://localhost:3020/cs/provoz/produkty`. `eshop@akros.demo` is a stage login of the AKROS tenant only.
Edit a product name, description, image, label, category or variant net price, save, wait at most
10 seconds, reload the storefront. An existing cart
shows a price-change acceptance state; new additions use the fresh price. Orders appear in
`http://localhost:3020/cs/prodej/objednavky`; moving an order through the workflow there updates
the open confirmation page within 10 seconds.

## Comgate

Comgate (REST v2, https://apidoc.comgate.cz/en/api/rest/) is the card gateway for `ONLINE_GATEWAY` when the storefront
has a Comgate merchant. Without it the method is not offered. The demo gateway (`MOCK_HOSTED`, `ONTOS_DEMO_CARD_GATEWAY`)
stays only where it is switched on today. The storefront has its own client in `src/ontos/comgate.ts`; the Payment
vertical adapter (`app/verticals/payment/src/integrations/comgate`) is the reference for the wire shapes and the push
rules, and it is not imported.

Server environment (all three together, or none):

| Variable                 | Meaning                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `AKROS_COMGATE_MERCHANT` | Comgate merchant id. Sent as the Basic authorization user with the secret; compared with every push and status.        |
| `AKROS_COMGATE_SECRET`   | Comgate shop secret. Basic authorization password; the push carries it in plain text and it is compared, never stored. |
| `AKROS_COMGATE_TEST`     | `true` for the Comgate test environment, `false` for production. Must match the merchant's mode.                       |

Comgate has no webhook signature. The notify URL is configured in the Comgate merchant administration, not per payment:
`POST /api/ontos/payments/comgate/notify`.

Sequence:

1. The shopper submits the order. OntOS places it with `payment.method: ONLINE_GATEWAY`, `status: PENDING` and no provider
   reference yet.
   The shop then opens the confirmation with `payment=comgate`, which starts the payment (step 2) once and goes to
   Comgate by itself.
2. `POST /api/ontos/payments/comgate/start` proves the order to the owner with `StartStorefrontPayment` (the same proof as
   the mock start route: the secret submission id for a guest, the portal account for a customer). The route then creates
   the Comgate payment (`POST /v2.0/payment.json`, Basic authorization): `curr` = the order's market currency (with
   the matching Comgate `country`), `price` = the order total in minor units, `refId` = the order number, `email` and
   `fullName` from the order, `method: "CARD_ALL"`, `test` from `AKROS_COMGATE_TEST`, and `url_paid` / `url_pending` /
   `url_cancelled` pointing at the shop's confirmation page (no payment state in the query). It stores the returned
   `transId` on the order's payment through the owner (`RecordStorefrontPayment` with outcome `PENDING`,
   `payment.provider: "COMGATE"`, `payment.providerRef: transId`) and answers the `redirect` URL to the shopper.
3. The shopper pays at Comgate and returns to `/potvrzeni-objednavky?order=…`. That page shows the payment state the owner
   holds. Query parameters are never read as the state. While the payment is pending the page calls
   `POST /api/ontos/payments/comgate/status`, which reads the transaction's status from Comgate and records it exactly as
   a notification would (same checks, same invocation key), so a later notification changes nothing.
4. Comgate calls the notify endpoint server to server. It verifies the push (below), then reads the status of the
   `transId` again with `GET /v2.0/payment/transId/{id}.json` and records only that answer with `RecordStorefrontPayment`.
   The notify response is always a plain 200 with `code=0&message=OK` for a recorded outcome, so Comgate does not
   retry a settled one.

Push verification (`verifyComgatePush`): the body decodes by its content type (JSON, or form-urlencoded with no repeated
key); `secret` equals `AKROS_COMGATE_SECRET` (compared through SHA-256 digests); `merchant` equals
`AKROS_COMGATE_MERCHANT`; `test` equals `AKROS_COMGATE_TEST`. Any failure answers an error and changes no order. A verified
push only names the transaction. Its own `status` is kept for audit and never recorded.

Status lookup verification (`verifyComgateStatus`): the answer must be the same `transId`, the same `refId` (order number),
the same merchant and mode. For `PAID` the currency and `price` must also equal the order's total in haléře. A mismatch
records nothing and answers an error.

Status mapping (`mapComgateStatus`): `PAID` -> `PAID`; `CANCELLED` -> `CANCELLED`; `PENDING` and `AUTHORIZED` -> `PENDING`;
any other status -> `FAILED`. Only `PAID` is a payment.

Duplicate and out-of-order notifications: the owner's `RecordStorefrontPayment` replays the same outcome for the same
provider reference without a change. A second notify for a transaction the order already has as `PAID` is answered as
recorded and changes nothing. A notify for an unknown `transId`, or one whose `refId` is not the order's, answers an error
and changes no order. A `PENDING` lookup after `PAID` never downgrades the order.

Retry: after `FAILED` or `CANCELLED`, the checkout's "Zaplatit" calls `start` again. That creates a new Comgate payment
with a new `transId`, stored as the order's `providerRef`. Comgate has no idempotency key, so the start is called once
per press. An attempt the owner holds as PENDING is first checked at Comgate: still payable, the same `transId` is
opened again; paid, nothing is opened; cancelled (Comgate reports an expired payment so too), a new payment is created.
When Comgate cannot answer, no new payment is created. Overlapping starts of one order take turns, so the second resumes
the payment the first registered. Should two storefront processes create one each, the owner registers only the first;
the other is cancelled at Comgate (`DELETE /v2.0/payment/transId/{id}.json`) and its link is never given out.

Owner side (merchandise): `OrderPayment.provider` takes `COMGATE` besides `MOCK_HOSTED`; `RecordStorefrontPayment` names
its provider and accepts a Comgate `transId`; a Comgate `PAID` is not gated by the demo switch but by the storefront's
verified lookup. The order export reports `payment.provider` and `payment.status` as they are (see `docs.ts`).

## Screen matrix

Result column: unit and component tests plus the live headless check on
2026-10-21 (screenshots in `techsio-demo/v2/shots/reqfix-akros-storefront/`).
Run the Rstest suites with `pnpm run test:unit` (`tests/unit/`) and
`pnpm run test:component` (`tests/component/`).

| Screen                        | Data shown                                                       | Read / Action                                                                               | Typed owner response                                                                         | Error states                                                                                                                                                     | Test result                                                      |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Home `/`                      | featured products, curated sidebar                               | read `records` `{featured:true,pageSize:20}`                                                | `ProductRecord[]` + categories, `revision`                                                   | OntOS down → error page + „Zkusit znovu“                                                                                                                         | PASS (catalog tests, live)                                       |
| Category `/kategorie/[slug]`  | cards, filters, pagination                                       | read `{categorySlug,page,pageSize:24,sort,q,min,max,availability}`                          | page of `ProductRecord` + `total`                                                            | unknown slug 404; outage → error page; empty filter → „Nic nenalezeno“                                                                                           | PASS (category filter tests, live)                               |
| Search `/vyhledavani`, header | results, suggestions                                             | read `{q,page,pageSize}`; `POST /api/ontos/search`                                          | page of `ProductRecord` + `categories[{id,slug,name,trail}]`                                 | header: error + „Zkusit znovu“ (never 0 results); page: error boundary                                                                                           | PASS (search route test, live fault injection)                   |
| Product `/produkt/[slug]`     | gallery, texts, parameters, variants, tiers, price, availability | read `{slug,pageSize:1}`                                                                    | `ProductRecord` with `variantRecords[{availability,grossPriceMinor,priceTiers,stockOnHand}]` | 404; „cena není dostupná“ + reason, buy disabled; „dostupnost nyní nelze ověřit“, buy disabled                                                                   | PASS (projection tests, live product-34459 zero price / UNKNOWN) |
| Cart `/kosik`                 | lines, line state, demo label, verification                      | `POST /api/ontos/cart` → fresh read `{productIds}` + action `PlaceStorefrontOrder` `dryRun` | `StorefrontOrderResult` `VALID`/`REJECTED` with `issues[{code,message,productId,variantId}]` | price change → applied, a dearer line says so; blocked line (UNKNOWN, no price, stock, minimum, package) → named reason, continue disabled; 503 → „Zkusit znovu“ | PASS (quote + cart component tests, live)                        |
| Delivery / address steps      | methods, contact (fictitious prefill), summary with owner VAT    | same cart quote with `deliveryId`                                                           | dry-run `totalMinor`, `totalVatMinor`, `shippingPriceMinor`                                  | quote blocked/failed → continue disabled with reason                                                                                                             | PASS (live)                                                      |
| Review `/kosik/shrnuti`       | lines, totals, exact demo notice                                 | action `PlaceStorefrontOrder` (`POST /api/ontos/orders`)                                    | `StorefrontOrderResult` `PLACED`/`REPLAYED` (number, id, totals) or `REJECTED` 409           | 409 owner issues shown; 503 → retry with the same `clientRequestId`; confirm disabled while the quote is blocked                                                 | PASS (order route test, live)                                    |
| Confirmation                  | order number, live status, e-mail receipts                       | read `storefrontOrderStatus`; dispatcher receipts                                           | `{id,number,status,statusLabel,updatedAt,final}`                                             | 404/400/503 → Czech message, polling continues                                                                                                                   | PASS (order-status tests, live)                                  |

## OntOS owner side (merchandise, two-way)

OntOS is the source of truth for everything the storefront shows: product and variant names, short and long
description (`description`, paragraphs separated by a blank line; `descriptionParagraphs` is derived), gallery
(`images`, exposed as `gallery`), main image `imageSrc`/`imageAlt`, category tree (`categories`: id, parentId, name,
slug, heading, description, longDescription, position, imageSrc, imageAlt, hasChildren), parameters, labels
(`isAction` akce, `isNew` novinka, `isRecommended` doporučujeme, `isSale` výprodej, on products and variants), units,
minimum and package quantities, price tiers, gross prices and stock. Kai's generated JSON is only the seed input.

### Catalog read

```json
{
  "view": {
    "storefront": true,
    "storefrontCatalog": {
      "page": 1,
      "pageSize": 24,
      "categorySlug": "kava",
      "q": "espresso",
      "label": "recommended",
      "availability": "in-stock",
      "sort": "price-asc",
      "minMinor": 10000,
      "maxMinor": 50000,
      "fields": "card",
      "includeCategories": false
    }
  }
}
```

- Filters: `slug`, `categorySlug`, `q`, `featured`, `label` (`action|recommended|sale|new`), `productIds` (up to 200),
  `variantIds` (up to 200; with `full`, each product's `variantRecords` hold only these variants),
  `minMinor`/`maxMinor`, `availability` (`in-stock|out-of-stock`), `sort` (`name|price-asc|price-desc`).
  `pageSize` is 1 to 250, default 24. `fields` is `card` or `full` (default `full`); `card` omits `variantRecords`,
  `description`, `descriptionParagraphs` and `parameters`. `full` pages hold at most 2 products (50 with `variantIds`).
- Response: `{ products, total, page, pageSize, categories?, homepageFeaturedProductIds, revision }`.
- `featured` returns `homepageFeaturedProductIds` order first, then `isRecommended` products.
- `in-stock` means IN_STOCK or LOW_STOCK. `out-of-stock` is everything else (OUT_OF_STOCK, UNKNOWN).
- Price filters compare the gross `grossPriceMinor`.
- `q` ignores case and diacritics (`sroub` finds `šroub`). Every word must occur in the name,
  SKU, short description, parameters, or a variant's name, SKU, attributes or parameters, in any order.
- `categories` (unless `includeCategories:false`) is the navigation tree: id, parentId, name, slug, position,
  hasChildren, published. `description`, `imageSrc` and `imageAlt` are present only for root categories, the
  `categorySlug` category and its direct children; `heading` and `longDescription` only for the `categorySlug` category.
- Without `storefrontCatalog`, the legacy `{ "storefront": true }` read returns the whole published catalog
  (about 13 MB for AKROS). Do not use it.

### Order status

```json
{
  "view": {
    "storefront": true,
    "storefrontOrderStatus": { "orderId": "…", "clientRequestId": "…" }
  }
}
```

Response: `orderStatus: { id, number, status, statusLabel, updatedAt } | null` and `products: []`. Both `orderId` and
`clientRequestId` must match, so the lookup cannot enumerate orders. No contact, address, lines or totals are ever
returned.

| Status    | Czech label                 |
| --------- | --------------------------- |
| NEW       | Nová                        |
| CONFIRMED | Zpracovává se               |
| PACKING   | Připravená k předání        |
| SHIPPED   | Předáno dopravci (simulace) |
| DELIVERED | Dokončená                   |
| CANCELLED | Stornovaná                  |

### Pravidlo kontroly ceny a dostupnosti (T03, T11)

Platí pro vydání s pravidlem částek `NET_FIRST` (trunk `demo/sales-crm` od 2026-12-17). STABLE do dalšího vydání
porovnává ceny s DPH. `PlaceStorefrontOrder` kontroluje vše níže na serveru, při ověření košíku (`dryRun`) i při
odeslání objednávky. Odmítnutí vrátí výsledek `REJECTED` se srozumitelnými důvody a nic neuloží.

**Cena.** Porovnává se jednotková cena bez DPH, kterou zákazník viděl, s aktuální cenou bez DPH v OntOS v okamžiku
odeslání. Je to základní cena z Pricingu (u propojených produktů poslední cena, kterou poslala Symmy z Abry), případně
cena množstevního pásma, kterého řádek dosáhne. Přihlášený zákazník s vlastní cenovou skupinou platí cenu své skupiny,
ale jen když ji storefront uvádí pro vlastní katalogovou variantu dané položky. Jakýkoli rozdíl, i 0,01 Kč, objednávku
odmítne (`PRICE_CHANGED`). Košík aktuální cenu rovnou použije a u zdražené položky ukáže pod názvem starou a novou cenu. Chybějící nebo
nulovou cenu nelze objednat (`PRICE_UNAVAILABLE`).

**Dostupnost.** Rozhoduje stav skladu v OntOS (`stockOnHand`). Je to poslední množství volné k prodeji, které poslala
Symmy; každá objednávka e-shopu ho hned sníží a další číslo od Symmy ho celé nahradí.

- Množství nad stavem skladu se odmítne (`INSUFFICIENT_STOCK` s `availableQuantity`, „k dispozici je jen N ks“).
- Stav 0 nebo nižší než první objednatelné množství (minimum zaokrouhlené nahoru na celá balení) znamená „není skladem“
  (`OUT_OF_STOCK`): 999 ks položky prodávané po 1 000 ks není skladem.
- Položka, jejíž stav skladu nikdy nedorazil, ukazuje „dostupnost nyní nelze ověřit“ a nelze ji objednat
  (`AVAILABILITY_UNKNOWN`).
- Minimum a násobky balení: `MINIMUM_QUANTITY`, `PACKAGE_QUANTITY`. Neaktivní nebo nezveřejněný produkt:
  `NOT_AVAILABLE`.
- Objednávka zboží, které není skladem (backorder), neexistuje.
- Stav od Symmy s `businessObservedAt` v čase objednávky téže varianty nebo dříve se do e-shopu nepromítne, protože
  Abra tu objednávku ještě nemusí mít. Při testu proto po objednávce posílejte stav načtený z Abry až po jejím importu.

**Doprava, platba a celková cena** musí odpovídat rekapitulaci, kterou zákazník viděl; jinak `SHIPPING_PRICE_CHANGED`,
`PAYMENT_PRICE_CHANGED` nebo `TOTAL_CHANGED`.

**Přijatá objednávka** sníží sklad ve stejném uložení. Drží si vlastní jednotkové ceny, sazby DPH a součty; pozdější
změna ceníku ani stavu skladu ji nezmění. Export do Symmy posílá uložené hodnoty a Symmy je má do Abry zapsat s
jednotkovou cenou z OntOS, ne s cenou z ceníku Abry.

**Zpoždění na straně OntOS.** Cíl: přijatá změna ceny nebo stavu se v e-shopu ukáže při dalším zobrazení stránky po
dokončení úlohy (zatím neměřeno). Celková doba je interval, ve kterém Symmy čte Abru, plus toto zpoždění.

**Otevřené body, které rozhodne a potvrdí AKROS se Symmy:**

- které sklady Abry tvoří množství, které Symmy posílá (dnes pozorováno: součet všech skladů);
- zda se odečítají rezervace a otevřené objednávky e-shopu, které Abra ještě nevydala;
- zda je „bez objednávky zboží, které není skladem“ požadované pravidlo;
- časový limit, do kdy se změna ceny nebo stavu musí projevit v e-shopu, a interval, ve kterém Symmy čte Abru.

Pokrytí testy: `tests/unit/ontos-quote.test.ts`, `tests/unit/ontos-owner-issues.test.ts`,
`tests/component/ontos-cart-revalidation.test.tsx`.

### Order placement and stock

- The price and availability rule is the section above.
- A `PLACED` order writes one negative ORDER stock movement per line, in the same optimistic-revision save as the
  order. Reference is the order number, note `Objednávka <číslo> z e-shopu`.
- A concurrent order that loses the revision race retries up to twice against the newer state.
- Cancelling (`ChangeOrderStatus` to CANCELLED) writes the compensating positive ORDER movement per line.
  Removing an open DEMO order does the same.
- Replays with the same `clientRequestId` return outcome `REPLAYED` and never move stock twice.
- Success and replay results carry `orderId` and `orderNumber`.

```diff
  PlaceStorefrontOrder (revision N)
    order      NEW  +1 line set
  + ORDER movement  -2  ref=<number>  "Objednávka <number> z e-shopu"   (same save)
  Cancel
  + ORDER movement  +2  compensating
```

### Staff side

- Product detail tab „Obsah e-shopu“: category from the tree, parameters, labels, alt text and the history
  „Historie změn obsahu“.
- Name and descriptions are on „Detail“. Images are on „E-shop a obrázky“.
- „Kategorie e-shopu“ on the product list edits name, heading, descriptions and order. This is `UpdateCategory`,
  administrator only, audited. The list uses the storefront order (position, then Czech name). The seed numbers
  Kai's unordered siblings 10, 20, 30… by name, so the storefront order stays the same and a category can be
  moved first („Na začátek“), last („Na konec“) or between two others.
- The product slug must be unique. `UpdateProduct`/`CreateProduct` with a slug another product uses is refused
  (409), and the editor says „Adresu produktu už používá jiný produkt“.
- On a product with variants every manual stock movement („Pohyby“ or „Varianty a ceny“) names the variant; a
  product-level movement is refused (409), because the storefront sells variant stock. „Pohyby“ shows the variant
  of each row.
- The service key may only place storefront orders and read the storefront views.

### Performance

The owner caches the decoded aggregate per revision. Storefront reads are paged and filtered server-side.
Target: under 300 ms per warm read.

### Seed

```bash
cd app && mise exec -- pnpm demo:seed:akros                 # import, idempotent
cd app && mise exec -- pnpm demo:seed:akros --validate-only  # check without writing
cd app && mise exec -- pnpm demo:seed:akros --restore-catalog # reset seed products only
```

- Full catalog: 1 289 groups, 19 025 explicit variants plus single-item groups, 20 304 sellable units, 2 125 categories.
- Existing products, prices, stock, live orders and the 6 sample orders are kept.
- Kai's copy promises quantity discounts („Limity množstevních slev … Snížená cena se projeví po vložení zboží do
  košíku“) in 1 018 texts, but his data has one price tier per item. OntOS cannot honour them, so the import (and a
  re-run on existing data) removes that sentence. Real tiers can be added later as `priceTiers`.
- A second run prints `already seeded … nothing changed`.

### Environment

Unchanged: `ONTOS_AKROS_STOREFRONT_API_KEY`, `ONTOS_SHELL_URL`,
`ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`, optional `ONTOS_COMPOSITION_REVISION`. The legal entity is pinned to
`71000000-0000-4000-8000-000000000024`.
