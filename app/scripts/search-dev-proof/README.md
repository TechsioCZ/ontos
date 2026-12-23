# DEV search proof

One rerunnable command that proves OntOS staff search and Commerce storefront search on the deployed DEV demo
(`https://ontos.web-revolution.cz`, #1599). Every check prints one table line on stdout
(`PASS|FAIL|MISSING|BLOCKED  phase  step | HTTP <status>`). Dynamic steps use the check number so account and
record identifiers stay out of the console. Key cleanup warnings remain visible. Keep the JSON report at `--out`
private: it includes each step, the HTTP status and response fields, release pins, timings, counts and `needsOnDev`.
The proof reserves a new file (mode 0600) before contacting DEV. It never overwrites a previous run.

```sh
cd app
umask 077
proof="$(mktemp -d)"
mise exec -- node ./scripts/search-dev-proof/cli.mts --dry-run --out "$proof/dry.json"
mise exec -- node ./scripts/search-dev-proof/cli.mts --out "$proof/run.json" \
  --existing-query '<a word that finds a Demo record>'
```

`--dry-run` reads and validates the inputs and sends nothing; it exits 0 when no input check FAILed (what DEV lacks is
`MISSING`). A full run exits 0 only when every check and timing PASSed.

## Inputs (read inside the run, never printed)

| Input                         | Default                                             | What                                                                                                                 |
| ----------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `--out`                       | required                                            | Where the JSON report is written.                                                                                    |
| `--dry-run`                   | off                                                 | Read and validate the inputs only; send nothing to DEV.                                                              |
| `--dev-config`                | `~/.config/ontos-zerops/dev-config.json`            | DEV ids and origins; a config whose `projectId` is STABLE's (`demoProjectId`) is refused.                            |
| `--accounts`                  | `~/.config/ontos-dev/accounts.json` (mode 600)      | The DEV service accounts and their passwords; a group- or world-readable file is refused.                            |
| `--storefront-client`         | `~/.config/ontos-dev/storefront-search-client.json` | `{clientId, secret, storefrontAppId, storefrontApplicationId, marketId, sellingLegalEntityId}` (mode 600).           |
| `--storefront-api`            | `<shell>/commerce-storefront-api-api`               | Base URL of the Commerce Storefront API edge.                                                                        |
| `--existing-query`            | none                                                | A word that finds a record already in the OntOS Demo tenant; repeat for each. Step 9 picks its words from these.     |
| `--isolation-client`          | none                                                | A peer Storefront Client file (format and mode as above); repeat. See "Peer Storefront Clients" below.               |
| `--samples`                   | 20                                                  | Sequential requests per timed kind.                                                                                  |
| `--freshness-timeout-seconds` | 120                                                 | How long the storefront may take to serve the run Product and its rename.                                            |
| `--seal-age-seconds`          | 0                                                   | How long the served lane is left alone before the rename; 330 makes its seal older than the catch-up bound.          |
| `--customers`                 | `~/.config/ontos-dev/storefront-customers.json`     | The provisioned Retail shopper and business buyers (mode 600); see 9.                                                |
| `--company-timeout-seconds`   | 960                                                 | How long company A's Search index may take to serve the run's company Products.                                      |
| `--english-storefront`        | off                                                 | Confirm English Full Search is configured on the same Demo storefront.                                               |
| `--private-product-type`      | none                                                | A Demo Product Type the private field probe assigns to its own Product (step 10).                                    |
| `--private-attribute`         | none                                                | A Product-level TEXT attribute definition of that Product Type without a MATCH grant (step 10).                      |
| `--wide-query`                | none                                                | A word whose Full Search finds more published Demo Products than the Product suggestion limit.                       |
| `--projection-key`            | `~/.config/ontos-dev/search-projection-key.json`    | `{apiKey}` (mode 600) of the integration Principal bound to `commerce.search.discovery-projection`.                  |
| `--article-query`             | none                                                | A word that finds a published Demo article in storefront full search; repeat for each.                               |
| `--drill-timeout-seconds`     | 600                                                 | How long each index drill may take until the storefront serves again.                                                |
| `--drill-window`              | none                                                | A local plain text file the operator writes each outage signal into (step 15, H4 operator windows); no secrets.      |
| `--outage-client`             | none                                                | A dedicated storefront's client, `--storefront-client`'s shape plus `productId` and `query` (mode 600); see H3.      |
| `--zcli`                      | `~/.config/ontos-zerops/zcli`                       | The zcli wrapper with its own Zerops session; reads DEV's logs (`services` app, storefront, db18 of `--dev-config`). |

`--projection-key` comes from DEV only sealed. Dispatch Zerops Dev Demo Setup (`zerops-dev-demo.yml`) with a
`demo-modules` request for `commerce.search` whose `recipient` is the base64 of your RSA public key (PEM), download
its `search-projection-key-sealed` artifact (kept one day) and unseal it once:

```sh
node ops/zerops-dev/demo-storefront.mjs open-sealed --key PRIVATE.pem --input search-projection-key.sealed.json \
  --output ~/.config/ontos-dev/search-projection-key.json
```

Every `commerce.search` demo-modules run rotates the key and saves the Demo storefront's search configuration again,
so only the newest artifact holds a working key.

### Peer Storefront Clients

A peer is a Storefront Client of a storefront other than `--storefront-client`'s. Name every peer file with
`--isolation-client`, repeated, and never under another option: each check picks the peer it needs from that list
(`isolationPeer` in `config.mts`, the first file of its scope) and reports BLOCKED, naming the kind of peer that is
missing, when none fits. A file can serve several checks.

| Scope        | A file fits when                                                                                                | Used by                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `storefront` | its legal entity is Demo's and its client, app id and Storefront Registry application all differ from the run's | settings isolation (13, Inheritance), synonym lifecycle (14) and Variant Axis and Unit isolation (8) |
| `tenant`     | its legal entity is the other Tenant's                                                                          | settings isolation (13, Inheritance), business Guest (9) and Variant Axis and Unit isolation (8)     |

What a check additionally needs from its peer (suggestions for `--existing-query`, serving the run Product in Czech)
it checks itself and reports BLOCKED when the peer does not answer it. A new peer need adds a scope here, not an
option. A storefront the run may disturb (suspend its Market, take it out of service) is not a peer: it gets its own
option, so a peer is never disturbed. The same holds for operator-supplied disturbance windows: one option, repeated
if needed, from which each drill or outage check picks the window it needs; a new check adds no window option of its own.

### DEV preconditions

Set `search.preview.maxOwnerAttempts` to at least 3 in `ONTOS_STOREFRONT_ROUTE_LIMITS`, as in
`app/.env.example`. A smaller route budget makes every preview return HTTP 503.

For step 9 set `search.list.maxOwnerAttempts` to 9 in `ONTOS_STOREFRONT_ROUTE_LIMITS`. With 8, a combined
price and stock question can return HTTP 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`: that specific refusal
blocks the combined check. Other errors fail it. Supply the Retail shopper through `--customers`. Choose a
`pricedQuery` with public Categories and Content, at most 24 Products, distinct one-unit minima, an unpriced
Product, and relevance order different from both price orders. Enable the Price facet. Include a Product whose
cheaper Variant is out of stock and dearer Variant has real stock. Among the `--existing-query` words include one
finding over 24 visible Products and that dearer Variant's SKU; the checks find each in the list. The proof reads
existing prices and stock; it never provisions them. Policy activation requires the same clean, reproducible
storefront layer as step 13, and neither policy set on a Tenant or storefront layer.

Beyond the files above, these must hold on DEV; a missing one makes only the checks that need it BLOCKED, naming it.

- demo-owner holds the governed Actions the steps use, including Assortment binding end and rule retirement, tenant
  Lexicon save, validation and activation (14) and Market Catalog suspend and activate on the `--outage-client` Market
  (H3).
- The storefront configuration has typo matching, Czech morphology and synonyms on and autocomplete at 5/2/2 (10, 11,
  14), and English is served for the run Products (the paging language restart in 8, the English check in 14).
- Content text (`CONTENT_TEXT`) is searched for the group relevance of 11: on by default from business defaults v2.
  A Tenant pinned to v1 (the Demo Tenant) adopts v2 first (a Tenant options save with `adoptDefaults`, then
  validation and an `ADOPT_DEFAULTS` activation). Catalog has no public Category description, so that comparison
  stays BLOCKED.
- `--projection-key` for the company reconcile (9) and every index drill (15).
- G1 Catalog, G3 and H4 need an authorized operator who can take one owner (Catalog inventory, Content, Assortment, Availability, Pricing) or
  Search's projection worker down alone while the Storefront API keeps answering, signalling through
  `--drill-window`. DEV's single `app` service hosts every owner and the worker, so there they stay BLOCKED.
- H4 also needs `--article-query` (Content), the `--customers` Retail shopper and priced query (Pricing), and a known
  stock answer for the run Product (Availability); the run gives that Product no stock (5), so Availability stays
  BLOCKED until DEV answers a known stock for it.
- H3 needs the dedicated `--outage-client` storefront described there.
- Buyer A's preview (13) needs demo-owner granted `commerce.search.preview.authorize` on the `--customers`
  `b2b.client` storefront.
- DEV's `ONTOS_STOREFRONT_ROUTE_LIMITS` gives `search.list` `maxOwnerAttempts` 9. Until then a priced listing that
  also asks `stock` answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`, while every other listing still answers. The
  Storefront API and Search deploy together: the edge asks Search for facet hypotheses (`metricFacets: "evaluate"`).
- Step 10's profile changes need a storefront layer that alone reproduces the fingerprint, with no pending draft, and
  demo-owner's Content create, save, publish and select Actions; otherwise those checks are BLOCKED.
- The simultaneous maximum suggestion limits (10) need a `--wide-query` word whose Full Search finds at least 24
  public Products, 24 Categories and 24 articles. The Demo data probably has no such word, so that check reports
  BLOCKED until such data is seeded. The Product cut and the autocomplete-off check need fewer (more Products than
  the Product limit, and at least one).
- The English-only page checks (10) need English Full Search served on the Demo storefront, declared with
  `--english-storefront`; without it the positive control and the Czech exclusions are BLOCKED.
- The private field probe (10) needs a Demo Product Type with a Product-level TEXT attribute without a MATCH grant,
  given as `--private-product-type` and `--private-attribute`, and, like the axis stage of 8, Cart's staff read of the
  open-selection impact basis in demo-owner's role and no open Cart selection in the Demo Tenant; the proof reads the
  basis itself.
- Row 1769#6 (an unavailable Content owner never looks ready-empty) needs the H4 Content window above:
  `--drill-window` and `--article-query`.
- The log check (12) needs `--zcli` and the `services` of `--dev-config`. It proves that DEV's logs (application
  logs of app, storefront and db18, access logs of app and storefront) hold no search word of an accepted or a
  refused question, in clear, hashed (SHA-256, SHA-1) or encoded (base64) form. It does not prove anything about
  Core's read audit or the telemetry exports; the proof never reads DEV's database or enters its containers.
- The Variant Axis stage (8) and the four exact-code sibling checks it runs need Cart's staff read of the
  open-selection impact basis deployed and its access key `commerce.cart.open-selection-impact-basis.read` in
  demo-owner's role, next to Catalog's Product Type, attribute, Unit, Variant, SKU and discovery Actions and reads
  and Assortment's rule and Binding Actions (create, end, retire). Catalog types no Product while any Cart of the
  Demo Tenant holds an open selection, so the Demo Tenant must hold none; otherwise every check of the stage is
  BLOCKED and the need is in `needsOnDev`.
- The stage's two settings changes (descriptive facets, the other Variant policy) need the storefront layer to
  reproduce the active fingerprint alone, as in 10; otherwise those checks are BLOCKED.

## What one run proves

1. **Sign-in** (`staff.mts`): demo-owner, demo-sales, demo-finance, demo-warehouse, demo-norole and superadmin (the
   other tenant) sign in through the Shell (`/auth/sign-in`, `/auth/session`, `/shell/composition`) and must be
   `authenticated` in their tenant (`access_blocked` for demo-norole).
2. **Seed** (`seed.mts`), as demo-owner through the owners' governed Actions with run-stable idempotency keys (the local
   harness's `governedAction`): a Party, a Category, a Product (with `cs` facts) and a Project, each titled with the
   run's own word (`alfa<token><n>`). Catalog must confirm the new Product’s assignment to this new Category. Only the
   storefront proof with a configured client then requests guest `FACET` use of `CATEGORY_IDENTITY` for that Category
   only, through the owner's governed discovery authority Action; the proof cannot grant itself access.
3. **Access oracle**: demo-owner asks the Shell's access explanation (`/shell/access/explain`) whether each Demo account
   holds each owner's LIST capability. Visibility is never assumed from role names, except for Parties: a Party belongs
   to no company, and the owner decided that demo-sales and demo-finance find every Party of the tenant (their tenant
   role "Vyhledávání Party pro Obchod a Finance") while demo-warehouse and demo-norole do not. The run's Party is judged
   on that requirement, and the explanation of each account's Party search must agree with it.
4. **Staff search**: for every run and `--existing-query` record, each account sends the full word to
   `POST /shell/search` and its prefix to `POST /shell/search-suggestions` with `purpose: "suggestions"`.
   Both reads require HTTP 200 and their own response shape. A person with LIST access (for a Party: the required
   visibility) must find the exact owner, resource type and ID in their tenant, even if the title is hidden. A person without access,
   demo-norole and the other tenant must not receive that record. A documented 401/403 or legal-entity selection
   409 can prove access denial, never freshness. The no-role account must receive no hits, suggestions, count
   or continuation. The same applies to the other tenant for run markers. Foreign tenant references fail
   either read. The owner must first find the Party and Project in both reads. After the Party rename (new word
   found, old word gone) and Project archive (gone), both reads must reflect the change without polling. Both must
   still find a run Market (`market.mts`, no storefront association) whose retirement is scheduled for tomorrow. A
   separate Market scheduled for suspension tomorrow must also remain visible today in both reads.
5. **Storefront search** (`storefront.mts`): a Storefront Client token from the Shell (`/auth/oauth2/token`,
   `client_credentials`); Catalog activates the run Product and Assortment publishes it on the registered storefront;
   then `POST /storefront/v1/product-searches`, `/searches` and `/search-suggestions` (`ontos-channel: B2C`) must name
   it. Exact SKU and GTIN searches must rank the Product first and identify the correct Variant.
   Before that, Catalog gives the run Variant a SKU `SKU-00<n>` and a GTIN, both guest lookup keys: while
   the Product is unpublished no search by their start names it; once it is served, the SKU's start in lower case and past
   its dash, and the GTIN's leading digits, find it in the listing and the suggestions. A Catalog rename of its `cs` name must reach the serving lane (new word finds it, old word no longer does).
   Only a complete listing (no next cursor and an explicit total equal to the item count) can prove absence by Product ID.
   Before and after the rename, the guest Product detail must return the current Czech name, the same Variant and
   its Catalog piece unit. A search hit alone does not count as a successful open.
   Each poll searches every second and reports its attempts, elapsed time and non-200 answers; the rename passes only
   when every answer meanwhile was HTTP 200. Then the run Category (the seed assigns the run Product to it) is renamed,
   a shared Catalog change: the listing must keep answering 200, dropping the affected Product while the runner
   rebuilds, until the listing serves it again. Presence alone does not establish a new seal.
   With confirmed assignment and grant, a separate poll before timing uses the same freshness timeout and requires
   the full `storefront.filter` answer described below, using the original name if Catalog refused the Product rename.
   Valid misses, 5xx and attempts without any HTTP answer can retry; malformed HTTP 200 answers and 4xx fail
   immediately. An attempt without an answer is also reported as its own FAIL, and the poll keeps searching to its
   bound. Timed reads start only after a poll saw the state they search for; otherwise they are BLOCKED. Token
   exchanges are not Search attempts. Readiness is reported separately and never replaces, skips or retries a timing sample.
   - **Leak suite** (`leak.mts`), while Catalog has made the run Product ACTIVE and Assortment has not published it:
     its word must bring no hit and a complete listing whose total is exactly its items; no facet value may count more
     than the visible items; browsing the run Category (its only member) lists and counts nothing; full search shows
     no Product and an empty ready Category and Content group; suggestions name it in no group and bring up no
     Category or Content. Every answer is also checked by the shared leak check (`disclosure.mts`): no internal
     metadata, no hidden Product ID and no hidden word in its body, decoded body or headers. A disabled group or
     unavailable facets are BLOCKED, never PASS. The same questions find the Product once it is published, in the
     checks below.
   - **Answer outcomes** (`outcomes.mts`), on each route: a blank question must answer `empty_query`, a language tag
     the contract refuses must answer a 400 problem, and a word nothing carries (`nula<token>`) a complete HTTP 200
     answer with no hit and an explicit zero total. A declared 503 meanwhile is waited out and counted; a no-results
     question still unavailable at the bound FAILs as unavailable. A 5xx without a declared retryable problem, or a
     lost answer, FAILs; a run that saw no 503 reports the unavailable side BLOCKED.
   - **Question bounds** (`questions.mts`, #1642), on each route: whitespace of any kind (tab, newline, no-break and
     ideographic space) must answer `empty_query`; a question of 201 characters, one with a NUL and one with an
     unpaired surrogate must each answer a 400 problem, never a question cut down and searched; the longest legal
     question (200 characters of words starting with `nula<token>`) must answer a complete HTTP 200 with no hit and an
     explicit zero total. No answer may carry internal metadata (`partial`, `omittedCount`, `degraded`, `indexTotal`,
     `complete`, `hiddenProducts` …), and no problem may carry result members (`items`, `total`, `groups` …)
     (`disclosure.mts`, #1630). A declared 503 meanwhile is waited out and counted like the outcomes.
   - **Exact codes** (`exact-codes.mts`, #1620, #1637): between activation and publication Catalog gives the run
     Variant a SKU that is then renamed (the first becomes a Historical SKU), a GTIN of its own, and two package levels
     (6 and 12 pieces of a run unit) with a GTIN each, none a selectable Package Option; the current SKU is spelled
     like package B's GTIN. All codes are GS1 restricted-circulation numbers (prefix 20) derived from the run token,
     granted for guest lookup. Once the Product is served, each code is asked on the listing (to the freshness bound),
     then once on full search and suggestions. Each answer must hold exactly one hit of the run Product and no other
     Product claiming the code: the Variant GTIN a current GTIN match, ranked first, with the run Variant as exact
     target; the Historical SKU only a historical SKU match and no exact target (no successor preselected); package
     A's GTIN a current GTIN match and no exact target; the shared code both current matches (two Catalog targets of
     one Product on one hit), ranked first, and no exact target. When the proof's scope closes the GTINs, package
     levels and unit are retired again (`cleanup` checks); the renamed SKU stays on the run Product.
     Before publication a separate, scoped Product proves that a current SKU works without Variant identity display:
     no Variant ID in the body or headers and no exact target. On each route where that SKU was found, the
     unpublished Variant GTIN and shared code must get the answer of a valid GTIN of the run's block that nothing
     carries: status, every byte of the body and every header except `date` and correlation or trace ids. After
     publication the exact spellings must work before testing a nearby valid GTIN, the Historical SKU without its
     hyphen, with an added leading zero, and lower-case between spaces (#1637, #419). The first three must return
     complete empty answers; the last must match the exact Historical SKU answer. Elapsed time is not compared.
     The four sibling and retirement checks run in the axis stage of 8, on its split Product (Variants blue-M and
     red-L): Catalog gives red-L its own SKU (`<TOKEN>-SIB`, granted for guest lookup), then the run word with
     `blue red`, one word of each Variant, must yield that one Product without a Variant hint, while the run word with
     `green` (no Variant's colour) must find nothing, else the check is BLOCKED. The proof saves and opens red-L's
     exact link, retires red-L through Catalog and opens the same URL anonymously. blue-M must be offered but none
     selected, and the SKU must stop returning an exact target or the retired identity within the freshness bound.
   - **Result links** (`links.mts`): the run Product's full search and suggestion hits must carry an available https
     link, which is opened anonymously (no token, redirects reported, never followed). The page must head with the
     hit's name and offer the Product's own Variant, with none marked current; an exact-Variant link must open with
     that Variant current. A missing link, an unavailable route or a storefront that does not answer is BLOCKED.
     The exact-Variant hits of the Variant GTIN are followed too. Step 10 follows Category and article links on the
     suggestion groups' run Categories and Content.
   - **Stock** (`stock.mts`, P6): read-only, on the run Product once it is served. A stocked listing and a stocked
     Full Search (`stock: { marketId }`, the Storefront Client's Market) must name the Product with its stock as
     Availability reads it now: IN_STOCK or OUT_OF_STOCK, each proven Variant with its amount in its own Unit. The
     in-stock filter (`filters.stock.inStock`) must then keep the Product exactly when it is in stock, on a complete
     answer, and the listing without `stock` must carry no stock at all. BLOCKED, and listed in `needsOnDev`: a stock
     outage (`stock: unavailable`), a 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` (DEV's `search.list` below 8 owner
     attempts for the stocked listing, `search.full` below 5 for the stocked Full Search; the check names the route
     that answered), an UNKNOWN stock without any Variant (Search's Catalog roster names no Variant of the Product, so
     Availability is not asked) and an UNKNOWN Variant (Availability could not prove its stock). The run Product is
     given no stock, so its Variants answer UNKNOWN. A caller that put a known amount on hand for one Variant passes
     it as `expected` (`{ variantId, amount }`, a whole number): both stocked answers must then state exactly that
     Variant with that amount (IN_STOCK above zero, OUT_OF_STOCK at zero), and `filters.stock.minimum` must keep the
     Product at the amount (above zero) and drop it at one more.
6. **Timings** (`timing.mts`): `--samples` sequential requests per kind (staff full and suggestions, storefront
   listing, full, suggestions and category-filtered listing), p50, p95 and max against the budgets of `rulings-perf.md` (800 ms, suggestions
   300 ms); a kind passes when no request failed and even the slowest met the budget. Times are wall clock from this
   machine, network included. Each timed answer must contain the seeded Product, not just return HTTP 200.
   Storefront timings and positive freshness checks require exactly one hit for the run Product ID, with its current
   `cs` name on that hit, in listing items, full search Products or the PRODUCTS suggestion group. Only HTTP 200 with
   the route’s strict results or suggestions shape counts; `empty_query` and `disabled` never prove absence.
   `storefront.filter` runs last with the same release-pinned bearer lifecycle and the listing budget (800 ms),
   without retries. It filters by the assigned run Category and requests facets. Each sample requires HTTP 200,
   strict, complete results (no next cursor and an explicit total equal to the item count), only the seeded Product ID
   with its current `cs` name, and a ready category facet whose count for that Category matches the filtered total of
   one. Without the confirmed assignment and grant, the run records `BLOCKED` instead of a filter timing. A failed
   token exchange blocks only that timing kind and never counts as a Search sample. Diagnostics omit customer
   queries. Small samples describe this run only; they do not establish p95 acceptance or capacity.
   For each storefront route, `slowestCorrelationId` in the private JSON identifies
   the same request as `slowestIndex` and `slowestPhases` when the edge supplied a UUIDv4. Match that ID to the
   private `Commerce storefront request` log to compare edge and client durations. Neither identifies owner cost.

   - **Category, Content and paging** (`guest-records.mts`), after the timings and before the configuration
     lifecycle, as demo-owner on the pinned release with the release-pinned Storefront Client bearer. Each runs once
     under its own fresh run word: the Category proof (`category.mts`) creates a root Category, finds it on full
     search and suggestions only once its label and guest grants are approved, keeps the run Product (its read-only
     control) listed, and retires it again; the Content proof (`content.mts`) creates, publishes and selects one
     article, finds it only while published and selected, then withdraws it and unsets the selection; the paging
     proof (`listing.mts`) pages the shared run Product name (`Šroubovák nerezový`, one Product per run, so always
     more than one page of one) on listing and full search: identical ordered hits and totals, consistent cursors,
     stable ready facets, and HTTP 409 `SEARCH_RESTART_REQUIRED` for a Full Search cursor on the listing. A refusal
     or failure is one FAIL check with its fields and never stops the run; without the owner session or the served
     run Product all three are BLOCKED. Each proof is bounded to 4 minutes. The paging proof does not filter: the
     run Category filter is proven exactly by `storefront.filter` above.

7. **Configuration lifecycle** (`configuration.mts`), after the timings, as demo-owner on the Storefront Client's
   storefront (`cs`): read the active configuration and reproduce its revision fingerprint from the storefront layer
   alone (a pending draft or any other layer leaves everything untouched and the lifecycle BLOCKED); the live full
   search must answer Category results as configured. Then save a draft that turns Category results the other
   way and reverses the group order, validate it (READY at the active generation), and authorize its Guest
   preview as demo-owner for the Storefront Client's selling company: Search issues a single-use receipt for
   that exact request, valid 30 seconds. As the storefront backend, the proof sends the receipt with the same
   request to `POST /storefront/v1/search-previews` with the Storefront Client's token: live must answer in the
   active group order and the draft in the reversed one, both without a Product for the no-results word. Then
   the live answer must not have moved, and the live side of the preview must answer that live answer's group
   order (without a Storefront Client token the comparison is BLOCKED). Activate it and poll the live answer to the
   freshness bound for the change; the activated live answer must then answer the group order the preview showed
   for the draft. The restore always runs once anything changed, also on a
   failure or interruption: it saves the original layer again, validates it and rolls back to the original
   activation, then requires the original effective options, fingerprint, draft head and live answer.
   - **Inheritance** (`configuration-inheritance.mts`, in the later settings pass): supply an `--existing-query` with
     at least three distinct Guest Product suggestions and a working listing cursor. With an inherited Product limit
     above two, set the Tenant limit to two, override it at the storefront with one, then RESET the storefront.
     Require the effective limit, provenance and live count at each step, the same generation on activation replay,
     and 409 `SEARCH_RESTART_REQUIRED` for a cursor that paged right before the RESET activation (BLOCKED when it no
     longer pages or its five minute lifetime passed first). A validation refusal is a FAIL; only a profile or group
     generation still preparing is BLOCKED. Restore both layers and verify the original fingerprint, options and live
     count. Without these prerequisites the check is BLOCKED before any write.
     Also require zero to suppress Product suggestions, a stale save to leave the head untouched, and a Tenant
     TITLE_ASC default to fail validation and activation when the shop permits only RELEVANCE. Replay separate
     working cursors across a variant policy, a price policy and a Brand facet change, each until Search asks to
     restart or the freshness bound passes. Turn typos off for Czech and compare English effective options. Peer
     isolation needs an `--isolation-client` peer of each scope, `storefront` and `tenant` (see Peer Storefront
     Clients). The other Tenant is read before the Tenant change and needs three suggestions for the witness query, the
     other storefront is read after it and needs two; both must answer the same Products in the same order after the
     storefront override. A missing peer, or fewer suggestions, is BLOCKED for that scope.
   - **Configuration permissions and Full access follow** (`configuration-access.mts`, #1771), right after the
     lifecycle. demo-owner reads every page of Novinky (`POST /shell/access/changes/list`) and asks
     `POST /shell/access/explain` about itself for each split Search configuration key: the four Storefront keys
     (`commerce.search.storefront-search-configuration-draft.save`, `…-lexicon-draft.save`,
     `…-merchandising-draft.save` and `commerce.search.storefront-search-configuration.validate`) on the Storefront
     Client's storefront, and the four Tenant keys (`commerce.search.tenant-search-…`) in the Tenant. Each must be
     ALLOWED through the unchanged Tenant Full access role ("Plný přístup": scope `tenant`, provenance `template`,
     template key `full_access`) that the key's release item lists in `automaticRoleIds`, not in
     `automaticPendingRoleIds`, with no Adoption of it in the item's history. Any other role, however it follows the
     release, FAILs.
     A key no release item brought (the tenant got it at bootstrap) or withheld role metadata is BLOCKED.
     demo-owner's explanation of demo-sales must be DENIED for all eight keys by a published declaration
     (`deny.declaration_missing` FAILs; an ALLOWED key BLOCKs the refusal checks). demo-sales then saves a Storefront
     draft and validates the active revision through Commerce Search's own Action clients: each must answer HTTP 403
     `action_permission_denied`. The save names the draft version after the head, so a save that a broken permission
     check let through is still refused as stale and writes nothing. demo-owner must then read the same draft
     version and no revision after it. demo-norole's session must still read `access_blocked` (`GET /auth/session`;
     any other state BLOCKs, since an expired session gets the same 401) and must get no Commerce Search gateway
     context (`POST /auth/gateway-context`: HTTP 401 `GatewayAuthenticationRequiredProblem`), so it reaches no owner
     Action. demo-owner's own save, validation and activation are the lifecycle's checks above.

8. **Filters, paging and disclosure** (`filters.mts`), after the configuration lifecycle, as demo-owner on the
   Storefront Client's storefront. `catalog-run.mts` creates three Products with one run word (`alfa<token>eb`) and a
   Category tree: `parent` with `child` under it and an empty `other`. Products 1 and 2 go to `child`, Products 2
   and 3 to `parent`; the three Categories get guest `FACET` grants; the Products are activated and published
   (Assortment `ALLOW`). Every question waits out a lane catching up (no total, unavailable facets) or a declared 503,
   and is asked once a second until its answer is right or the freshness bound passes (`settle.mts`); only a complete
   HTTP 200 listing proves membership.
   - **Disclosure** (`assortment-disclosure.mts`, #1693): the run word first lists and counts all three. An Assortment
     `DENY` rule then hides Product 3: the run word, the `parent` filter and Full Search must list, total and count only
     Products 1 and 2. The business buyers in step 9 prove the company (B2B) side.
   - **Paging** (`paging.mts`, #1685, #1629): one page short of both visible Products on Full Search and the listing.
     The two routes must agree on the explicit total and ordered hits (one disagreement is asked again once), the second
     page must complete the set with the same total, sort and facets, a Full Search cursor on the listing must answer
     409 `SEARCH_RESTART_REQUIRED`, and the `parent` filter must list and count the same two Products.
   - **Category branch** (`category-moves.mts`, #1684, #1686): browsing `parent` lists Products 1 and 2 (its whole
     branch), counting Product 2 once despite both paths. `child` lists both, `other` neither; counts are 2, 2, 0.
     Moving `child` under `other` without Product edits changes counts to 1, 2, 2. Only Product 2 stays in `parent`.
   - The listing cursor that served the second page must serve it again unchanged, then restart after adding the
     parent filter or switching to English (both BLOCKED without that control; English BLOCKED when not served).
     After the move a limit-one cursor must serve the unseen Product twice. Assortment denies that Product (its own
     run DENY rule, ended during cleanup); once a new listing counts only the first Product, the old cursor
     must restart or return an empty page with total one, never the denied Product (BLOCKED without the controls).
   - The cleanup always runs, also on a failure or interruption: Catalog retires the three Products, then `child`,
     `other` and `parent`. Their Assortment rules are removed at the end of the run (below).
   - **Variant Axes, descriptive attributes and Units** (`units.mts`, `axis-seed.mts`, `axis-fixture.mts`, #1683,
     #1685, #1692, #1767, #1768): a stage of its own right after the filter checks, seeded once for every check below
     and for the exact-code sibling checks (5). It reads Cart's open-selection impact basis through Cart's staff read
     (`commerce.cart.open-selection-impact-basis.read`, the token Catalog compares when it assigns a Product Type,
     never a Cart's content), then finds or creates the fixed fixture and seeds the run on it.
     - **Kept on DEV, one set for all runs** (Catalog cannot retire definitions or Product Types, and two runs binding
       their own Units to one definition would overwrite each other): the attribute definitions `Search proof
       colour`, `Search proof size` (Variant, text), `Search proof finish`, `Search proof pattern` (Product, text) and
       `Search proof distance` (Variant, cm); the Product Types `Search proof colour and size`, `Search proof finish
       and pattern` and `Search proof distance`; the Units coded `search-proof-cm` and `search-proof-mm`, bound to
       the distance definition as `cm` and `mm`. Each is found through its own create Action under a fixed key
       (`search-dev-proof:fixture:v1:…`) with a fixed payload: Core answers the committed result while it keeps the
       reply (seven days), then `action_already_committed`, and Catalog's recovery read of that Action returns it.
       Definitions and Product Types are then read by id and must still carry their name; a renamed one is BLOCKED,
       naming its id and fixture name, and no second one is made. The keys belong to demo-owner: the two Units come
       first and their ids do not depend on the account, so another account is refused there (the Unit identity
       already exists, a FAIL) before it creates anything. Catalog has no staff read of a configuration Unit or a
       Unit binding, so a fixture Unit revised or retired, or `cm`/`mm` re-bound, in the Shell is not detected: the
       seed or the unit checks then fail on Catalog's refusal.
     - **Per run, removed again**: six Products named by run words (the split Product with Variants blue-M and red-L,
       the trio red-M, red-L, blue-M, an axisless Product with `finish` matte and `pattern` striped, a ruler of
       127/254 cm), each typed against the basis; the merchant Units `palec-<token>` (2.54 cm) and `loket-<token>`
       (no conversion); every guest field grant (axis values FACET, split values MATCH, `finish` FACET, `pattern`
       DISPLAY only, Variant identity DISPLAY, red-L's SKU); one Assortment `ALLOW` rule and Binding per Product.
     - Checks (`units: …`): blue alone and L alone find the split Product, blue AND L does not, M OR L counts it once
       and its axes are facets without any setting; red AND M returns P1 and counts M once, adding L predicts and
       returns two Products, red AND (M OR L) returns P1 and P2; the same blue AND L stays empty under the other
       Variant policy (a restored settings change, seen live once a cursor of the earlier policy restarts); with
       both `finish` and `pattern` opted into the storefront's facets (a restored settings change), `finish` is a
       facet and `pattern` never is; the ruler counts once in its cm bucket, 1270 mm and 50 merchant units find
       127 cm, 100 find 254 cm, then after the merchant Unit's revision 100 find 127 cm and 50 nothing, and `loket`
       is refused. With `--isolation-client` peers, the peer storefront and the peer Tenant serve no run axis
       Product and none of its ids, the peer storefront counts nothing in the run's cm Unit, and the peer Tenant
       refuses that Unit like an unknown one; without a peer those checks are BLOCKED naming it.
     - The cleanup always runs once the seed began, one recorded check per removal: grants revoked (revision 2),
       red-L and the ruler's second Variant retired (unless the sibling checks did), the six Products and the two
       merchant Units retired. Their Assortment rules and Bindings are removed at the end of the run with every other
       publication of the run (below).

9. **Signed-in customers** (`retail.mts`, `business.mts`, `business-seed.mts`), after the filters and before the
   outage. Commerce Portal people cannot be created through an owner, so the operator provisions them once and lists
   them in `--customers` (`customers.mts`: `schemaVersion: 1`, `portal {authBaseUrl, trustedOrigin}`, optional
   `retail {shopper, retailProfileId, pricedQuery}` and `b2b {client, languageTag, buyerA, buyerB, companyA, companyB, assortmentKey}`).
   The shopper and buyers supply `{email, password}` only. `companyA` and `companyB` are distinct Counterparty UUIDs. Supply the
   existing demo-owner Tenant Assortment API key as `assortmentKey` in this private file. The business journey
   issues no API key. Missing buyers are MISSING; incomplete inputs block preview and fixture writes.
   - **Retail** (#1626, #1696, #1705), on the Storefront Client's B2C storefront: a Retail listing without the
     shopper's session must answer 401 `CUSTOMER_SESSION_REQUIRED`; signed in, the `pricing: "one_unit"` listing for
     `pricedQuery` must give every Product its one-unit prices (an empty list when Pricing holds none) and at least one
     priced Product, or the check is BLOCKED. The Guest sees no price. Pricing must preserve the signed-in
     Product order; Full Search must keep the Guest Category and Content identities. Price orders use exact minima,
     unpriced last and Product ID for ties. The inclusive range at the highest minimum must return the exact total;
     the Price facet spans the shown minima. A broad unpriced control must page without price orders and the same
     priced question must return 413 `REQUEST_TOO_LARGE`. Only **unpriced** listings continue to the next page.
     `retail-policy.mts` temporarily activates each Variant × price policy pair using the settings lifecycle,
     verifies old cursor restart, repeats order and range, checks exact SKU pricing, and compares real stock lines
     and the stock-filtered range to the unfiltered answer. It replays a positive counted facet where available.
     Each activation restores the original settings even on failure or interruption. Before the first, the
     unconfigured storefront must use both default policies; a policy found on a layer, such as the pair a killed
     run leaves, is BLOCKED and named, never removed. The run does not keep prices or stock amounts;
     no answer names the shopper. After the portal's sign-out the stored next page and a
     priced listing must answer 401 `CUSTOMER_SESSION_INVALID` or `_EXPIRED`, never a Guest answer. The session is
     signed out on every path.
   - **Business boundaries**: supply a distinct B2C `--storefront-client` and `--existing-query` matching public
     Categories and Content in B2B. Their IDs must be equal for A, B and Guest; a word whose groups are empty for all
     three compares nothing and is BLOCKED. B, the B2B shop's Guest, the foreign Tenant Guest and the B2C Guest must get
     exactly the answer of a nonexistent word on all routes (body, counts and headers, minus date, correlation and
     trace ids; a Guest refused the Channel for both words passes); private markers in headers fail too. B cannot reuse A’s cursor, nor its own session after sign-out. The extra
     `tenantId` check proves strict body validation only, not foreign-Tenant isolation.
   - **Business buyers** (#1626, #1645, #1691, #1705): provision two isolated accounts outside the proof.
     Customer setup alone cannot establish this pair. No administrator or supplied buyer Principal is used.
     Before business fixture writes, the proof compares the token's Demo tenant, seller, client and both app IDs,
     asks the edge to resolve the explicit B2B seller and market, then uses that token with two fresh portal sessions
     on `GET /storefront/v1/me`. Each must list only its own ACTIVE company with `counterparty.profile.read`;
     emails, cookies and purchasing profiles must differ. Each buyer must be refused the opposite company exactly
     like an unknown company on all three Search routes. Only then does demo-owner create a shared Product and a
     private Product of A, ACTIVE in Catalog and published by Assortment
     on B2B (SHARED, and A as SUBJECT); with the projection integration key (BLOCKED without it, FAIL when Search
     refuses it) Search is asked to reconcile the
     B2B slice. Once A's listing serves exactly both Products (polled to `--company-timeout-seconds`): A finds its
     private Product on the listing, full search and suggestions (a 503 on the last two while the listing serves names
     the route limits, 3 owner attempts, in `needsOnDev`); B lists exactly the shared Product; B and a Guest asking for
     the private word get no hit, no word, a complete listing and no facet count above it (a Guest may instead be
     refused the Channel); A naming B is refused 403 `PROFILE_ACCESS_DENIED` identically to naming an unknown company
     on every route. Cleanup retires run Products, removes run publications and signs out fresh sessions. No company,
     purchasing profile or grant is changed. NOTICES (b), post-revocation Search including stored cursor and revoked
     preview remain BLOCKED: they require a separate disposable grant and authorized controller to observe fresh
     enrolment and confirmed revocation without ending the buyer session. Sign-out is not that evidence.

10. **Suggestion groups and their limits** (`suggestion-groups.mts`, #1644), after the configuration lifecycle, on the
    Storefront Client's storefront. With autocomplete on, demo-owner seeds three disclosed Categories and three
    published, selected Czech pages for `sada<token>`. Suggestions must follow the configured group order, omit
    zero-limit groups and return the first eligible Full Search hits once each, without borrowing another group's
    unused room. `--wide-query` needs more Products than the tested cap; otherwise that cut is BLOCKED.
    Starting from a reproducible storefront layer without pending drafts, the proof exercises 5/2/2 if not already
    configured, then Content first with Product/Category/Content limits 3/0/1, then 3/2/0 (Content suggestions omitted while Categories still work), then Full Search Content disabled
    (explicitly disabled, not ready-empty, with Content suggestions still on). Each activation uses step 7's
    save, validate and rollback checks, including the original fingerprint, options and served answers.

    - Whether an unavailable Content owner is answered as unavailable, never as a ready and empty Content group
      (row 1769#6), is judged inside step 15's H4 Content window, not here.
    - Switching autocomplete off must return disabled, not empty suggestions. Full Search must still return the
      same Products (`--wide-query` needs at least one match), then rollback must serve the original groups again.
    - For the maximum profile, supply `--wide-query` matching at least 24 distinct public Products, Categories
      and articles **each** in Full Search. Without that fixture the simultaneous 24/24/24 check is BLOCKED.
      The next draft (25 Products) is stored as a draft and must validate as BLOCKED for UNSUPPORTED_LIMIT alone. It
      must never become active: the activation, active revision, options and live profile stay those found for the
      whole freshness bound. The rollback then makes the original configuration the draft head again.
    - Supply `--english-storefront` only when English is served. Otherwise the control and Czech exclusions are BLOCKED.
      English Full Search must first find the selected page by its unique word with the right ID, language and title.
      Only then can the Czech exclusions by shared and unique words pass. Saving revision 2
      of Czech page 1 without publishing must leave its published title searchable. `draft<token>` and
      `koncept<token>` must give complete empty answers on listing, Full Search and suggestions. Each of these
      absences is asked once a second for the whole freshness bound, so a draft or page served late still fails;
      the published title is checked after that.
    - For the private field probe, give `--private-product-type` (a Demo Product Type ID) and
      `--private-attribute` (its Product-level TEXT attribute definition ID, without a MATCH grant); without both the
      check is BLOCKED. The proof reads the Cart impact basis for typing its Product through Cart's staff read (see
      step 8) and reports `private Cart impact basis` BLOCKED, naming the need, when Cart refuses it or any Cart holds
      an open selection. The proof sets `skryty<token> sada<token>` on its own Product before
      activation, confirms the listing serves its public name, then checks all three routes for empty private-word
      results, unchanged shared-word totals and no private text in response bodies or headers. Cleanup removes
      the value and retires the Product.
    - The run opens Full Search Category and article links, unsets the selections, withdraws every publication and
      retires the Categories even after failure. Every URL that opened its record before must then return 404 or
      410 without the old name in body or headers (a kind with no such URL is BLOCKED), and the shared word must no longer return the withdrawn records in Full Search or suggestions.

11. **Typo, word form and order** (`text-proof.mts`), after the suggestion groups, as demo-owner on the Storefront
    Client's storefront: nine run Products are created, activated and published (`text-products.mts`):
    `Dřevěný stůl <word>`, one titled exactly `kod<token>` and one whose Variant carries `KOD<TOKEN>` as its current SKU
    (with that Variant's guest SKU lookup, match and display grants), and the six ladder Products of the populated
    listings below. Each must be served by the listing first. They
    stay published until the synonym lifecycle (14) and are then retired in Catalog (`cleanup` phase), whatever
    happened, before the index drills. A Product whose SKU an owner refused after activation is among them, but no
    check uses it.
    - **Typo and word form** (`language.mts`, #1639): `drveny <word>` (one letter dropped from `dřevěný`) must name the
      Product with a `TYPO` match and `stolem <word>` (a form of the seed lexeme `stůl`) with a `MORPHOLOGY` match, on
      the listing, the full search and the suggestions. A switch the active configuration turned off makes the check
      BLOCKED without a question.
    - **Order** (`order.mts`, #1640): `kod<token>` must answer the SKU Product (current `SKU` code match) before the
      exact-title Product (`EXACT_TITLE` match) on all three routes, and the same listing asked again the same order.
    - **Populated listings** (`relevance.mts`, #1640): `kod<token>` must answer the SKU Product, the exact-title
      Product and `Alfa kod<token> radakod<token> stolem popis` (direct) in that order, and `TITLE_ASC` must reorder
      those same three hits to direct, title, SKU (BLOCKED unless the relevance order came first). One listing for
      `stolem radakod<token>` must then answer the whole ladder in order: a Product whose current SKU is
      `STOLEM RADAKOD<TOKEN>`, one titled exactly the question, the direct Product, `Beta radakod<token> stůl` (word
      form) and `Delta radakod<token> stoxem` (typo), each disclosing exactly its reasons (`DIRECT`;
      `DIRECT,MORPHOLOGY`; `DIRECT,TYPO`). Morphology or typo switched off makes the ladder BLOCKED. In step 14 the same complete listing first excludes
      `Epsilon stolem mostkod<token>`. With the approved one-way rule `radakod<token>` → `mostkod<token>` it must
      include that Product (`DIRECT,SYNONYM`) between word form and typo, preserving the other five tiers. Both
      storefront rules are retired together inside the same restore frame. Requires demo-owner storefront Lexicon
      save, validation and activation rights.
    - **Group relevance** runs inside the preceding suggestion fixture so the same cleanup covers it. `Inspirace`
      with the run word must rank the first Content title before the second page's body match. Disabled `CONTENT_TEXT`
      blocks that comparison. Category descriptions are not projected, so their comparison is BLOCKED.
    - **Full Czech dictionary** (`language.mts`, #1599): `šroubovákem <word>` (a form of `šroubovák`, a lexeme the
      full data has and the seed lexicon lacks) must name the SKU run Product, titled `Šroubovák nerezový <word>`, with
      a `MORPHOLOGY` match on the listing, the full search and the suggestions; a lane built with the seed lexicon
      cannot. Morphology switched off makes the check BLOCKED without a question.

12. **No search words in DEV's logs** (`query-retention.mts`, `dev-logs.mts`, #1709 H6-F01), after the text checks
    and before the settings checks: it changes nothing. demo-owner asks staff full search and suggestions, and
    the Storefront Client asks the listing, full search and suggestions and relays one Guest preview of the active
    revision that demo-owner authorized for its question (`preview-sentinel.mts`), one sentinel question each
    (`stopa<token>` and two letters per route): a word no record carries. A question not answered with HTTP 200 is
    BLOCKED, since it proves nothing about its route. Each route is also asked the sentinel as two questions it must
    refuse with HTTP 400: 201 characters, and an invalid language tag (staff search, which takes no language, gets an
    unknown field instead). A refusal answered 200 FAILs; any other answer is BLOCKED. Then the zcli wrapper's
    `service log` reads the newest 1000 lines of each DEV log sink: the application logs of app, storefront and db18
    and the access (webserver) logs of app and storefront. A sink FAILs when any line holds a sentinel of an accepted
    or a refused question, its prefix down to the marker, or its SHA-256, SHA-1 or base64 form; the line itself is
    never printed, only how many lines and which forms and routes. A sink PASSes only when its read covers the
    questions: back past the first one (fewer lines than the limit, or an older line) and forward past the last one (a
    line logged after it, or 30 s of delivery time since its answer, re-reading every 5 s). A read cut too short, an
    unreadable sink or no answered sentinel is BLOCKED. This proves DEV's logs only. Core's read audit
    (`core.data_access_events`) and the Shell super-app's telemetry (OTLP logs and VictoriaMetrics metrics sent to
    `MODERN_TELEMETRY_*` endpoints or container loopback) are not proven: the proof reads neither the database nor
    the containers, and no operator log read covers them. The check creates only the preview receipt's one-use record
    in Search.

13. **Settings checks** (`settings-proof.mts`), after the log check and before the synonym lifecycle, as demo-owner
    on the storefront of the lifecycle (7). Each change reads its own baseline exactly like the lifecycle
    (`settings.mts`: storefront layer alone reproduces the fingerprint, no pending draft, otherwise BLOCKED and nothing
    changes), is saved, validated READY, activated, polled live to the freshness bound, and then always rolled back
    (save the original, validate, ROLLBACK to the original activation) with the original options, fingerprint, draft
    head and live answer verified. Step names carry the check's label.
    - **Preview** (`preview.mts`, read-only, #1772): the check verifies the Demo Tenant, storefront and language.
      It requires `preview.guest-test-scope` installed and usable. For a missing installation in that scope,
      `needsOnDev` names `COMMERCE_SEARCH_PREVIEW_KEYS`. Any other installed or usable `preview.*` scope fails the check.
      `configuration.mts` compares the Guest draft with live through `POST /storefront/v1/search-previews`
      (`packages/commerce-storefront-api-contracts/src/search.ts`). Signed-in Retail and B2B previews use real
      Customer Context proofs and Assortment disclosure, not synthetic customers
      (`verticals/commerce-search/src/query/preview.ts`, `verticals/commerce-search/tests/unit/preview-signed-in.test.ts`).
      Retail in step 9 reuses step 7’s validated revision after its recorded rollback. Supply `--customers` for the same
      storefront, seller and language. Retail and buyer A compare both pages and totals with their own nonempty
      Full Search and require the reversed draft group order. A must see exactly its private Product for its word;
      after revocation both reads must refuse A (BLOCKED as described in step 9). Each preview uses a fresh staff receipt and a real test session.
      No extra activation or grant is made. Missing accounts, revision or matching storefront are BLOCKED.
      Buyer A uses a separate draft saved and validated on `--customers`’ `b2b.client` storefront. Grant demo-owner
      `commerce.search.preview.authorize` there. Before A uses the receipt, company B and the live revision must be
      refused; afterwards A's replay must be refused. Preview returns no prices. The run saves the original layer back
      even on failure and checks the new draft head's fingerprint, unchanged activation and buyer answer.
      Left behind on that storefront: two draft revisions per run (the reversed one and the restored original), so the
      draft head is a revision equal to the active one by fingerprint but not activated. A settings page opened before
      the run answers `STALE_DRAFT` on save until reloaded. A draft head that differs from the active revision blocks
      the run, which then changes nothing.
    - **Dictionary** (`dictionary.mts`, read-only, #1599): the capabilities read must state `morphology.cs` installed
      with coverage `full` (the full Czech data, not the seed lexicon) and usable now for the Demo storefront; the data
      version is reported as found, never required. Otherwise FAIL; when the coverage is not `full`, `needsOnDev` names
      a Search build serving the full data.
    - **Sort and facets** (`sort-facets.mts`, #1768): the default sort turns to a title order the storefront allows,
      read from the `sort` of a listing no record answers (`nula<token>`); the Brand facet turns off on the first
      `--existing-query` whose listing offers one. Without such a query, or with Brand already off, the facet part is
      BLOCKED and only the default sort changes.
    - **Denied Pin** (`pin.mts`): before the disclosure fixture retires, pin its previously served, now DENY-hidden Product. The Guest listing (including order, total and counted facets) and Product suggestions must equal their unpinned answers on every read for the whole freshness bound; one changed answer fails. Requires two visible Products, counted facets and working suggestions.
    - **Pin** (`pin.mts`, #1770): on the first `--existing-query` whose relevance listing has at least two Products, a
      Pin conditioned on exactly that question puts the last of them first; the others must keep their order, and the
      rollback must bring back the original order. Supply a complete `--existing-query` (2–24 non-code Products,
      explicit total, counted facets) for separate maximum Boost of the last Product and Bury of the first, then a
      one-minute Pin. Compare every position, total and facets before, during and after each change. While pinned,
      TITLE_ASC must keep its own order and Product suggestions must follow the changed prefix. After expiry, before
      rollback, relevance must return to baseline, asked until the freshness bound. A Pin of a Product only another
      `--existing-query` finds, beside a Pin of the last Product, must add nothing at any position. Supply another
      `--existing-query` matching one current SKU and a non-code competitor: pinning the competitor must leave the SKU
      first. With inherited relevance (no storefront default override) and TITLE_ASC allowed, the Tenant default changes to title: omitting sort must preserve title order under Boost, Bury and Pin while explicit relevance moves. Before the configuration lifecycle (7) every run first clears a Tenant layer holding only `defaultSort: TITLE_ASC` under an active draft head saved by demo-owner (what a killed run or a refused restore leaves); any other Tenant title default is reported BLOCKED and left alone. Supply a complete title listing with relevance last not first and relevance first not last. Missing prerequisites are BLOCKED.

    - **Field switches** (`settings-proof.mts`), before step 14: disable description matching and then typo matching
      separately. The word Product must disappear for its description-only word but remain for its title marker.
      The typo query must lose the hit without losing the MORPHOLOGY hit for the Czech word form. Missing baseline
      witnesses or generations still preparing at the freshness bound are BLOCKED; each rollback must recover the
      original answers.

    - **Ranking and typo boundaries**: reverse title versus description weights and direct versus typo priority on
      the run Products. Require matching reasons and both Product identities, and the code Product still first by
      its current SKU above the exact-title Product. For long typo budgets 0, 1 and 2,
      check exact and one-, two- and three-edit queries against the word Product. A Lexicon TYPO_EXCEPTION must
      keep the exact answer but suppress all three misspellings. Each change uses the settings rollback and
      fingerprint check. Missing witnesses or disabled two-edit matching block the corresponding probe.
14. **Synonym lifecycle** (`lexicon.mts`, #1766), after the settings checks and before the index drills, as demo-owner
    on the storefront of the lifecycle (7), on the word Product of step 11: only over an active draft head whose
    storefront options layer alone reproduces the fingerprint (so no Lexicon rule exists) and with synonyms on, else
    BLOCKED. The alias `sopka<token>` must find nothing; a ONE_WAY rule `sopka<token>` → `<word>` is saved (a LEXICON
    revision naming demo-owner), validated READY and activated; the alias must then name the Product with a `SYNONYM`
    match on every route. Both this and the ladder rule are retired (the layer keeps each ADD and adds its RETIRE), validated and activated;
    the alias must find nothing again. The restore always runs once anything changed: it saves the storefront Lexicon
    empty, validates it and rolls back to the original activation, then requires the original options, fingerprint,
    draft head and an alias that finds nothing.
    With an `--isolation-client` peer of scope `storefront` (see Peer Storefront Clients), that second storefront
    must serve the word Product in Czech directly but not expand the Demo-only alias. Before suppression, Demo overrides the tenant alias to the served code Product’s marker:
    only that replacement may match by SYNONYM. The second storefront must still return only the inherited Product.
    Missing the code Product blocks override; missing that peer or the positive controls blocks cross-storefront checks only.
    A separate Czech TENANT alias `sopkadedic<token>` must reach Demo by inheritance, not expand in `en`, disappear
    under a Demo SUPPRESS and return when that layer is cleared. A second destination for that alias must validate
    BLOCKED with `INVALID_LEXICON` without changing the live answer. The run clears the storefront draft and tenant
    rule, rolls back and verifies the original fingerprint, options, active head and empty alias. The English check
    is BLOCKED unless an English listing of the target word finds the run Product. This check needs tenant Lexicon save, validation and activation permissions.

15. **Index drills** (`index-drills.mts`, #1697, #1701, #1702, #1707), after every check that compares live answers
    and before the outage, because each changes Search's index state on the Demo storefront and seller; each drill
    ends only once the storefront serves again. Search's projection work (`request-search-projection-work`) is asked
    for with the projection integration key, the only caller Search admits; its status (`search-projection-status`) is
    read as demo-owner in the selling company. A slice serves again only when the status shows it ACTIVE and READY,
    serving the lane that a run begun after the request (a run id the status did not name before) ACTIVATED, with no
    run open. First the run Category gets its own word (`omega<token>ob`) and the drills wait until full search finds
    the run Product and the Category as a Category. Every drill asks its probe questions (run Product, run Category,
    each `--article-query`, for G6 also the run synonym and the no-results word) before and after, and requires
    every Product, Category and Content found before, the probe's own record, and no Product a complete answer did not
    have; a probe that found nothing before is BLOCKED. Meanwhile the three Guest routes are asked for the published
    Product every second: only the Product, a lane catching up or a declared retryable 503/504 is honest; a complete
    answer without it, an undeclared 5xx, a lost or malformed answer, a refusal or a problem with results FAILs.
    They run in the order G1, G5, G6, G3, G4, G1 Catalog, then H4's owner windows and H3, each after the previous one ended.
    - **G1 fill from empty** (`cold-fill.mts`): REBUILD of the storefront tuple, a new generation filled from empty by
      traversing Catalog from ROOT (RETIRE cannot empty a live eligible slice, so it is not used).
    - **G5 activation during a rebuild** (`rebuild-activation.mts`): REBUILD, and once its run is seen open, the
      configuration lifecycle of step 7 on the same storefront (its own idempotency keys; it restores the original
      activation). G5 records no Guest preview comparison. The Category group of the answers must follow the activation and its rollback in order; a rebuild
      that ended first leaves the overlap BLOCKED. Before the REBUILD the run creates its own probe Product (word
      `<token>` ordinal 41) with localized facts and ALLOW rules on both storefronts. Guest and both buyers must find it alone in CS and EN on listing, Full Search and suggestions (`G5 withdrawal positive
      control`); once the run is seen open it commits a DENY on each channel for that same probe. Any Assortment write, these
      included, moves the Demo Tenant's policy past every seal: until the runner reseals, which waits for the
      REBUILD, every Guest storefront page of the Tenant is decided live and withholds its totals, counts and
      continuation, and a business buyer's company answer is a declared 503 or such a live page. Seven named checks,
      each BLOCKED with the missing input. With `--customers` naming a B2B storefront other than the Storefront
      Client's, buyer A's company listing is asked every second: `neither buyer shows the withdrawn Product in CS or EN on any route` (both buyers serve empty answers to the probe on all three routes after DENY, including activation and rollback), `buyer A unchanged or declared unavailable` (every answer equals its baseline, is a
      declared retryable 503/504, or lists exactly the baseline's Products) and, after the drill, `buyer A unchanged
      once resealed` (asked every second until it equals its baseline again, FAIL once the freshness bound passes).
      `English answer unchanged` (an ACTIVE `en` slice and a published English `--article-query`), `withdrawn
      throughout rebuild`, `withdrawn after activation` and `withdrawn after rollback` (each Guest route in both languages serves an empty answer that never names it, on every sample and right after the activation and the configuration restore).
      The probe is retired in cleanup.
    - **G6 recovery after a lost index / H4 lost index** (`recovery.mts`): RECOVER fences the Demo seller, closing every
      serving lane; every slice of the seller must serve again, the run synonym must answer as before (Search's own
      Lexicon, nothing retired revived) and the no-results word must still find nothing. Just before the loss,
      demo-owner activates the run's own synonym with the Lexicon steps of 14 (alias `sopka<token>obnova` → the run
      Product's word, its own idempotency keys, over the same baseline, else BLOCKED); full search must name the run
      Product with a `SYNONYM` match before the loss and again after it, and the storefront Lexicon is then restored as
      found whatever happened. So the synonym lifecycle (14) and G6 both pass in one run, with no standing synonym.
      Recovery also asks `šroubovákem <run marker>` for the same Product. Two independent complete-empty checks
      compare the retired `sopka<token>` alias and step 11's retired text Product marker before and after RECOVER.
      Missing retirement evidence or an unproven empty baseline blocks that check; a revived hit fails it.
    - **G3 worker downtime**: with the operator window below, verify the original word, rename the run Product while
      down and sample Full Search for the new word each second. A declared outage, a lane catching up or a lost read
      passes; a complete answer without the renamed Product, a refusal or an undeclared 5xx fails; an already
      projected rename cannot prove downtime (BLOCKED). After restart the new word must find the Product and the old
      one must not. Cleanup restores the original facts and checks both words in reverse. The window needs Search's
      projection stopped while Catalog and the Storefront API answer: on DEV one `app` service hosts every owner and
      the worker, so restarting it is not this window (the rename cannot commit and G3 stays BLOCKED).
    - **G4 changes during traversal**: after observing a new REBUILD running on this tuple, publish a new Product,
      rename the run Product and DENY a third served fixture. Each change needs the same run still open afterwards
      or its overlap is BLOCKED. Sample Full Search every second through settlement for disclosure after DENY.
      Verify publication, new and old words separately, and zero hits and count for the denied word. Restore the
      original word and retire both temporary Products even when an answer fails.
    - **G1 Catalog outage (#1697)**: use the window protocol below. Signal `Catalog ready` for the healthy
      Product and projection baseline, then `Catalog down` only when Catalog inventory reads alone are unavailable.
      Keep the window open through the one governed tuple REBUILD and its status and Full Search samples. Restore
      inventory and signal `Catalog restored` at the prompt. The previous answer must retain the run Product and all
      baseline Products. A typed unavailable response is safe but cannot prove serving. A new RUNNING run must not
      have activated. Within the confirmed window, the new run must report `failure.owner: catalog` in
      `search-projection-status`. A missing reason or another owner fails the check; RUNNING alone is not proof.
      When an earlier step already fails (the status is unreadable, the run Product has no baseline or the REBUILD
      is refused), this check and the other Catalog checks are BLOCKED, not failed again.
      After restoration the drill waits for activation without another request and checks the
      published Products again. No Product is changed. DEV cannot currently isolate this outage.
    - **H4 operator windows**: `--drill-window <path>` names a local plain text file, initially empty. The proof
      never stops services or accesses a database. An authorized operator supplies and reverses each isolated
      disturbance. Follow the console prompts, in order Worker (G3), Catalog, Content, Assortment, Availability, Pricing.
      Replace the entire file with the exact requested line, e.g. `Content ready` while healthy, `Content down`
      only during the outage, `Content restored` only after recovery. Keep each until the next prompt, except
      `Worker down`: allow time for the rename and several samples, then restore and signal `Worker restored`
      without waiting for another prompt. Always restore even if the proof exits. Missing signals, timeouts or
      missing healthy fixtures block the affected checks. No credentials belong in this file. An owner's window
      means that owner's reads fail while the Storefront API and the other owners keep answering; stopping DEV's
      single `app` service takes every owner down at once and is not an isolated owner outage.
      - Content: supply `--article-query`; Full Search and suggestions must declare Content/Search unavailable,
        never drop the article. An unchanged answer means the outage never reached Search: BLOCKED, not PASS. The
        same answer, sampled inside the window, also decides row 1769#6 per route (`unavailable Content owner never
        looks ready-empty`): a declared retryable 503/504 `CONTENT_UNAVAILABLE`, `SEARCH_UNAVAILABLE` or
        `OWNER_SERVICE_TIMEOUT` without results passes; a ready and empty Content group, or any other answer, fails.
        The healthy article before the window and the restored checks after it are the drill's own. Without
        `--drill-window`, its signals or the article answered before, the row is BLOCKED.
      - Assortment: all three Guest routes must declare verification/Search unavailable for the served run Product.
      - Availability: a known stock answer must degrade to unavailable without changing the Products.
      - Pricing: supply the Retail shopper and priced query. One-unit pricing must degrade to unavailable with
        the same Products; PRICE_ASC must return CUSTOMER_DATA_UNAVAILABLE (503). Check sign-out separately.
      - Each probe repeats after restoration and compares against its own healthy baseline.
    - **H3 isolated Market suspension**: in addition to demo-owner and `--storefront-client`, supply
      `--outage-client <path>` (mode 600, same JSON fields plus `productId` UUID and `query` served on all three
      routes). Use a separate B2C client and storefront with its own exclusively associated ACTIVE Market, never
      the shared Demo Market. The token binds storefront and seller; that storefront has one Market, so the token
      scopes listing, Full Search and suggestions. Without the dedicated fixture all four checks are BLOCKED.
      A client sharing the client, Market, storefront app or application of `--storefront-client` is refused (all
      four BLOCKED) and nothing is suspended. Search observes a suspension through its own notice: each route is asked
      every second until it stops serving the Product, and must then declare unavailability or catch up, never answer
      complete empty results; a route still serving it at `--drill-timeout-seconds` fails. Cleanup reactivates the
      Market, also when a check fails or the run is interrupted, and checks ACTIVE history and the original Product
      on all three routes within the same bound. A dedicated Market an earlier run left SUSPENDED is reactivated
      first and reported as its own check.

16. **Search unavailable is never an empty answer** (`outage.mts`, #1625, #1630), last of all: demo-owner renames the
    run Category once more (a shared Catalog change, its own word `omega<token>eb`), which makes Search rebuild the lane
    serving the run Product. From then on the listing, full search and suggestions are asked for the Product every
    second until the listing has moved (caught up or unavailable) and serves it complete again, or the freshness bound
    passes. Three checks: every 5xx is a declared retryable 503/504 problem and every question is answered (a run that
    saw no 503 reports this BLOCKED: DEV stayed available); no complete answer (no next page, an explicit total) leaves
    out the still published Product, which would be an outage shown as "no results"; and no answer discloses internal
    metadata or, as a problem, results. Without the served Product, its assigned Category or a Guest token: BLOCKED.

Records the other checks create stay in the OntOS Demo tenant under their run word; nothing else is deleted. The
exact-code fixtures (GTINs, package levels and their unit) are retired at the end of the run; the suggestion-group
Categories and pages are retired and withdrawn again, and the text Products retired, not deleted. On the `--customers`
`b2b.client` storefront buyer A's preview (13) leaves two draft revisions per run, the reversed one and the restored
original, as its draft head. The Variant Axis stage's fixed fixture (8: the `Search proof …` attribute definitions and
Product Types and the Units `search-proof-cm` and `search-proof-mm`) stays as one set for all runs; each run's axis
Products and merchant Units are retired.

Every Assortment rule and binding the run creates (`storefront.mts` `publishOnStorefront`: the run Product, the SKU-only
and text Products, the filter `ALLOW` and `DENY` rules, the Variant Axis Products, the business Product publications, the G4
traversal) is removed when the run ends, also after a failure or an interruption: after the index drills and after every
run Product was retired in Catalog, so ending a `DENY` never shows its Product again and G6 sees a retired text Product
absent only because Catalog retired it. Each binding is ended (`EndApplicabilityBinding`) and then its rule retired
(`RetireRule`), each by the reference and basis fingerprint of its own create receipt, never by a name; a refused,
timed-out or unconfirmed removal fails its own `cleanup` check (`run's Assortment rules removed: …`) and the others
still run. Assortment keeps them as history, a bounded number per run: per publication one retired rule
(`search-dev-proof-<productId>`, `search-dev-proof-allow-<productId>` or `search-dev-proof-deny-<productId>`) and one
ended binding, provenance starting `search-dev-proof:<runId>`; neither applies to any customer any more.

## Sentinel sweep (H6, after a deploy)

```sh
mise exec -- node ./scripts/search-dev-proof/sentinel-sweep.mts --zcli <wrapper> --project <DEV project id> --app-service <id> --storefront-service <id> --db-service <id> --out /tmp/sentinel-sweep.json
```

The sweep asks staff full search and suggestions and the Guest listing, full search, suggestions and preview a random
sentinel; demo-owner authorizes the one preview of the active revision.
It reads the newest 1,000 lines per DEV app, storefront and db18 log sink and prints counts only, never log lines.
It distinguishes covered, empty and unreadable sinks. An empty read of a sink is reported BLOCKED, not PASS.
Shell OTLP and VictoriaMetrics exports are not covered and `core.data_access_events` has its own read audit below;
APM, external providers and answer caches are absent.

## Browser journeys on the deployed shop (#1303, #1644–#1647, #1673–#1704)

The proof does not start a browser: its only child program is the log reader. The customer journeys are a separate
operator command, run from `app/` against the deployed reference shop:

```sh
STOREFRONT_LIVE_BASE_URL=<shop origin> STOREFRONT_LIVE_LANGUAGE=cs STOREFRONT_LIVE_QUERY=<published word> \
RUN_PRODUCT_NAME=<first selectable Product for that word> \
  pnpm --filter @app/storefront-reference exec playwright test search-live catalog-live --reporter=list
```

Without the first three variables every journey is skipped (as in CI), and each further journey is skipped until its
own variable is set (see the headers of `search-live.spec.ts` and `catalog-live.spec.ts`), so an exit status of 0 says
nothing on its own: the list reporter's passed and skipped lines are the evidence. Signed-in journeys sign in through
the shop's own page with `STOREFRONT_LIVE_LOGIN_PATH`, `STOREFRONT_LIVE_EMAIL` and `STOREFRONT_LIVE_PASSWORD` from the
operator's shell; `catalog-live` turns traces, screenshots and video off, and the command must also carry
`PLAYWRIGHT_NO_COPY_PROMPT=1` whenever they are set, because on a failure Playwright otherwise writes a page snapshot
(`error-context.md`) that can hold the e-mail of a sign-in form the shop shows again. Revocation runs alone and headed with
`STOREFRONT_LIVE_REVOKE=operator`: the operator revokes the buyer's grant when the private suggestion appears and
restores it afterwards; the journey changes no grant itself.

## Settings audit (#1599, after a proof run)

Every Search configuration save and activation is a governed Action, so Core keeps its Audit Event: an allowed change
is one `action.executed` record naming the actor (principal, authentication method and binding) and, for a per-shop
Action, the Storefront, with the change's evidence (`operation`, `target`, `previousRevisionId`, `revisionId`); a
refused one is one `action.rejected` record (denied at `authz`) and Search records nothing. Core's audit table has no
staff read, so DEV's read-only inspect job prints it, and `settings-audit.mts` judges one proof run from that log:

```sh
gh workflow run zerops-dev.yml -R TechsioCZ/ontos --ref demo/sales-crm -f mode=inspect    # after the proof run
gh run view <inspect run id> -R TechsioCZ/ontos --log > /tmp/dev-inspect.log
mise exec -- node ./scripts/search-dev-proof/settings-audit.mts --report /tmp/search-dev-proof.json \
  --inspect-log /tmp/dev-inspect.log --out /tmp/search-settings-audit.json
```

It reads the proof report's `runId`, the DEV accounts and the Storefront Client file (same defaults as the proof), and
the last `SEARCH_SETTINGS_AUDIT` line of the log: every Search configuration invocation that proof runs sent in the last
two days, keyed by their run-stable idempotency keys, with its Audit Events and the revisions Search recorded for it.
Two checks: every allowed Storefront save and activation of the run by demo-owner has exactly one `action.executed`
record by demo-owner on the proof storefront whose evidence names the revision before and after that Search recorded;
demo-sales' refused Storefront save is one rejected invocation with exactly one `action.rejected` record by demo-sales
on the proof storefront and no Search revision. A run that changed nothing or sent no refused save, or a log without
the line, is BLOCKED. The command sends nothing and creates nothing on DEV.

## Read audit of the questions (#1676, #1709, after a proof run)

Core's read audit is `core.data_access_events`. A read declares its capture mode: `metadata_only` writes one row
without the input, `hash_only` also writes `query_hash`, a hash of the whole decoded input with the question, and
`none` writes no row at all. Every Search read that carries a question declares `none`: the Guest listing, full
search and suggestions, the Guest preview and staff's preview authorization (`query-retention.test.ts` of
Commerce Search fails when one of them changes). #1676 forbids “ani hash jako náhradu historie” and #1709 says
“Neobcházet zákaz historie prostřednictvím hashů, skrytého analytics storage nebo zákaznických identifikátorů”, so for
these reads a payload, an input hash, and even a metadata-only row (a principal and a time per question) is retention.

```sh
gh workflow run zerops-dev.yml -R TechsioCZ/ontos --ref demo/sales-crm -f mode=inspect \
  -f search_read_from=<startedAt> -f search_read_until=<finishedAt>    # the proof report's UTC values
gh run view <inspect run id> -R TechsioCZ/ontos --log > /tmp/dev-inspect.log
mise exec -- node ./scripts/search-dev-proof/settings-audit.mts --report /tmp/search-dev-proof.json \
  --inspect-log /tmp/dev-inspect.log --out /tmp/search-settings-audit.json
```

The inspect job counts the OntOS Demo tenant's rows from `startedAt` (inclusive) to `finishedAt` (exclusive), at most
one day, and prints one `SEARCH_READ_AUDIT` JSON object. Keep `questionRows`, `questionPayloads`,
`questionInputHashes` and `recordedStaffReads` as nonnegative integer counts. Add `tenant` (`ontos-demo`),
`from` and `until` (actual SQL bounds in `YYYY-MM-DDTHH:mm:ss.SSSZ` UTC, exactly the report timestamps), and
`ownerCapabilitiesAt`: an array of floor Unix epoch milliseconds of allowed demo-owner `metadata_only` events for
`commerce.search.api.search-configuration-capabilities.evidence.v1` in that same tenant and window. Emit no identities.

The run records a receipt only after scoped owner capabilities and a nonblank Guest listing both answer successfully.
Zero retention requires that run's receipt inside the window and an owner event during the capabilities request.
This is temporal corroboration, not unique attribution: Core stores no request ID here. Clock skew can block proof.
Missing evidence blocks zero counts; positive retention counts still fail without window metadata. Logs, traces and
metrics are not covered here.

## Customer setup (signed-in rows #1626, #1645, #1691, #1696, #1705)

**B2B is provisioned separately.** Use a separate `--out` for setup so a rerun cannot overwrite the isolated
pair. Copy the Retail and portal fields into the private `--customers` input and supply the `b2b` fields in step 9.
The setup utility's administrator and Principal IDs are not business-proof inputs.

`customers-setup.mts` provisions a Retail shopper and writes the `--customers` file without any Principal export.
Only an explicit `--principals` requests the three additional B2B accounts. Run it from `app/`:

```sh
mise exec -- node ./scripts/search-dev-proof/customers-setup.mts --auth-base-url '<portal sign-in base>' \
  --demo-shop '<registered Demo app id>' --demo-client '<registered Demo client id>' \
  --trusted-origin '<shopper origin the Demo storefront registers>' --priced-query '<word>' [--principals <file>]
```

| Input                                                                   | Default                                                 | What                                                                                                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--auth-base-url`                                                       | required                                                | The base the proof signs portal people in at; written as `portal.authBaseUrl`.                                           |
| `--trusted-origin`                                                      | required                                                | The shopper `Origin` the Demo storefront's registration lists and the portal trusts; `portal.trustedOrigin`.             |
| `--priced-query`                                                        | required                                                | A word whose one-unit priced Retail listing shows the shopper a price; `retail.pricedQuery`.                             |
| `--principals`                                                          | none                                                    | B2B only: SHA-256 (hex) of each lowercase company e-mail to its active Demo portal Principal, as JSON.                   |
| `--b2b-client`                                                          | `~/.config/ontos-dev/storefront-search-b2b-client.json` | The B2B storefront's Storefront Client (mode 600), the shape of `--storefront-client`.                                   |
| `--state`                                                               | `~/.config/ontos-dev/storefront-customers-setup.json`   | The setup state (mode 600): each person's e-mail, portal password, mail.tm login, enrollment and whether it is verified. |
| `--out`                                                                 | `~/.config/ontos-dev/storefront-customers.json`         | The customers file (mode 600).                                                                                           |
| `--language-tag`                                                        | `cs`                                                    | `b2b.languageTag`.                                                                                                       |
| `--verification-timeout-seconds`                                        | 300                                                     | How long each verification e-mail may take.                                                                              |
| `--accounts`, `--dev-config`, `--storefront-client`, `--storefront-api` | as the proof                                            | Read as the proof reads them; a STABLE config is refused.                                                                |

Supply `--demo-shop` and `--demo-client` independently from the approved Demo B2C Registry binding, not from
an unverified client file. Before creating inboxes or writing state, setup checks the Demo seller and these pins,
then requires a successful B2C Guest listing with the exact Shell bearer bound to that tenant, seller, client,
shop and Registry resource. Each refreshed bearer must pass the same check. Saved logins are not proof: every
requested person must sign in again and every session must return HTTP 200 SESSION_REVOKED on sign-out,
even if its action failed. A refused or ambiguous sign-out stops setup. Both post-revocation search answers
are included in the disclosure check, even on expected 401s.

Per person (shopper first, then administrator, buyer A and buyer B only for B2B):

1. A throwaway mail.tm inbox `ontos-search-proof-<role>-<random>@<mail.tm domain>` and two fresh passwords, written to
   the state at once.
2. `POST /storefront/v1/customer-enrollments` (Retail self-enrollment) on the Demo B2C storefront of
   `--storefront-client`, with `Origin: --trusted-origin` and an Idempotency-Key derived from the e-mail, so a rerun
   replays the same enrollment. `ORIGIN_NOT_ALLOWED` means the Demo storefront's registration does not list that origin.
3. If the person already signs in, an earlier run verified its e-mail and nothing is read. Otherwise the verification
   e-mail is read from the inbox through mail.tm's API (every 5 s, up to the timeout) and the `token` of its first https
   link that carries one is handed to the portal's verification. The link itself is never opened: the portal points it
   at the storefront the person registered on, which DEV may not serve.
4. The enrollment is read until `COMPLETE`, `RECONCILIATION_REQUIRED` or `TERMINATED` (2 minutes). Then the portal must
   sign the person in; it is signed out at once. Only then is the person `verified` in the state.

Then the shopper signs in once more: `GET /storefront/v1/me` must list exactly one ACTIVE Retail profile
(`retail.retailProfileId`), and the one-unit priced listing of `--priced-query` is judged as the proof judges it;
anything but PASS is MISSING. The signed-in proof checks exact listing and full-search response schemas at every
nesting level and scans bodies and headers for the shopper e-mail, profile ID and session value. It does not know the
shopper Principal and cannot compare arbitrary free text against that value.

Without `--principals`, B2B is explicitly BLOCKED, not a Retail setup failure. With it, company accounts also need
verified logins, their own Principal mappings and a B2B client proving `client_credentials`. No shopper mapping is used.
The setup writes a schema-checked mode-600 file only for a complete shopper, including B2B only when complete. It
refuses to overwrite a B2B file with Retail alone; use a different `--out`. Missing requested prerequisites or a
priced query without a price cause exit 1. Reruns sign in again and check the shopper enrollment and profile.

Provisioned portal accounts and profiles remain on DEV. The mail.tm inboxes stay with mail.tm; their logins stay in the state file for a later password reset.
