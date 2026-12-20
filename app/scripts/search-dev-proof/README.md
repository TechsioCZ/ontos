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
| `--dev-config`                | `~/.config/ontos-zerops/dev-config.json`            | DEV ids and origins; a config whose `projectId` is STABLE's (`demoProjectId`) is refused.                            |
| `--accounts`                  | `~/.config/ontos-dev/accounts.json` (mode 600)      | The DEV service accounts and their passwords; a group- or world-readable file is refused.                            |
| `--storefront-client`         | `~/.config/ontos-dev/storefront-search-client.json` | `{clientId, secret, storefrontAppId, storefrontApplicationId, marketId, sellingLegalEntityId}` (mode 600).           |
| `--storefront-api`            | `<shell>/commerce-storefront-api-api`               | Base URL of the Commerce Storefront API edge.                                                                        |
| `--existing-query`            | none                                                | A word that finds a record already in the OntOS Demo tenant; repeat for each.                                        |
| `--samples`                   | 20                                                  | Sequential requests per timed kind.                                                                                  |
| `--freshness-timeout-seconds` | 120                                                 | How long the storefront may take to serve the run Product and its rename.                                            |
| `--seal-age-seconds`          | 0                                                   | How long the served lane is left alone before the rename; 330 makes its seal older than the catch-up bound.          |
| `--customers`                 | `~/.config/ontos-dev/storefront-customers.json`     | The provisioned Retail shopper and business buyers (mode 600); see 9.                                                |
| `--company-timeout-seconds`   | 960                                                 | How long company A's Search index may take to serve the run's company Products.                                      |
| `--wide-query`                | none                                                | A word whose Full Search finds more published Demo Products than the Product suggestion limit.                       |
| `--projection-key`            | `~/.config/ontos-dev/search-projection-key.json`    | `{apiKey}` (mode 600) of the integration Principal bound to `commerce.search.discovery-projection`.                  |
| `--article-query`             | none                                                | A word that finds a published Demo article in storefront full search; repeat for each.                               |
| `--drill-timeout-seconds`     | 600                                                 | How long each index drill may take until the storefront serves again.                                                |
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
     Availability is not asked) and an UNKNOWN Variant (Availability could not prove its stock). DEV has no governed
     Action that sets an on-hand quantity (the Inventory worker host binds no backend adapter for stock receipts).

   These suites read with the same release-pinned bearer as the other storefront reads; without one they are BLOCKED.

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
   search must answer Category results as configured. Then save a draft that turns Category results the other way,
   validate it (READY at the active generation), authorize its Staff preview, and check the live answer did not
   move; the Guest preview comparison is BLOCKED (it needs a module-key Guest test context). Activate it and poll
   the live answer to the freshness bound for the change. The restore always runs once anything changed, also on a
   failure or interruption: it saves the original layer again, validates it and rolls back to the original
   activation, then requires the original effective options, fingerprint, draft head and live answer. The Guest
   reads use the release-pinned bearer of the other storefront reads.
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
   Category tree: `parent` with `child` under it and an empty `other`. Product 1 is assigned to `child`, Products 2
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
     branch), `child` only Product 1, `other` nothing, and the run word counts parent 2, child 1, other 0. Catalog then
     moves `child` under `other` without touching a Product: the counts must become 1, 1, 1 and `other` must list
     Product 1, `parent` only Product 2.
   - **Units** (`units.mts`, #1683, #1686): a Variant Axis in cm with a range asked in mm, an axis value change and a
     Unit change are BLOCKED. A Variant Axis needs a Product Type assignment, which Catalog validates against a Cart
     impact basis no staff read answers; `needsOnDev` names it.
   - The cleanup always runs, also on a failure or interruption: Catalog retires the three Products, then `child`,
     `other` and `parent`. Their Assortment rules stay, naming retired Products only.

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
    Storefront Client's storefront: demo-owner's effective autocomplete configuration is read first (limits and order
    are judged as configured; anything but the default 5/2/2 in the order Products, Categories, Content is reported
    BLOCKED, never FAIL; autocomplete turned off blocks the rest and seeds nothing). As demo-owner the run creates three
    Categories (label approved, identity and label granted for guest display and matching) and three published Content
    pages (each selected for its own run use), all carrying the run word `sada<token>`. Once the suggestions name them
    (polled to the freshness bound), the suggestions and Full Search for that word must show: the groups in the
    configured order with a zero-limit group left out; no Product row; and per group exactly the first
    `min(limit, 3)` Full Search hits, the run's own, each once with its name, never more from room another group left
    unused (a limit of 3 or more shows no cut and is BLOCKED). With `--wide-query`, the Product suggestions for that word
    must be exactly the Product limit, each Product once, in its Full Search order; without it, or with too few
    Products, that check is BLOCKED. The proof opens every Category and article hit from Full Search for the
    run word as in step 5. A kind that Full Search does not return is BLOCKED. Whatever happened, the run then unsets the selections, withdraws the pages and
    retires the Categories (each a `cleanup` check), and the word must then suggest and find in Full Search none of
    them, with no hidden value or internal metadata in those answers.

11. **Typo, word form and order** (`text-proof.mts`), after the suggestion groups, as demo-owner on the Storefront
    Client's storefront: three run Products are created, activated and published (`text-products.mts`):
    `Dřevěný stůl <word>`, one titled exactly `kod<token>` and one whose Variant carries `KOD<TOKEN>` as its current SKU
    (with that Variant's guest SKU lookup, match and display grants). Each must be served by the listing first. They
    stay published until the synonym lifecycle (14) and are then retired in Catalog (`cleanup` phase), whatever
    happened, before the index drills. A Product whose SKU an owner refused after activation is among them, but no
    check uses it.
    - **Typo and word form** (`language.mts`, #1639): `drveny <word>` (one letter dropped from `dřevěný`) must name the
      Product with a `TYPO` match and `stolem <word>` (a form of the seed lexeme `stůl`) with a `MORPHOLOGY` match, on
      the listing, the full search and the suggestions. A switch the active configuration turned off makes the check
      BLOCKED without a question.
    - **Order** (`order.mts`, #1640): `kod<token>` must answer the SKU Product (current `SKU` code match) before the
      exact-title Product (`EXACT_TITLE` match) on all three routes, and the same listing asked again the same order.
    - **Full Czech dictionary** (`language.mts`, #1599): `šroubovákem <word>` (a form of `šroubovák`, a lexeme the
      full data has and the seed lexicon lacks) must name the SKU run Product, titled `Šroubovák nerezový <word>`, with
      a `MORPHOLOGY` match on the listing, the full search and the suggestions; a lane built with the seed lexicon
      cannot. Morphology switched off makes the check BLOCKED without a question.

12. **No search words in DEV's logs** (`query-retention.mts`, `dev-logs.mts`, #1709 H6-F01), after the text checks
    and before the settings checks: it changes nothing. demo-owner asks staff full search and suggestions, and
    the Storefront Client asks the listing, full search and suggestions, one sentinel question each (`stopa<token>` and
    two letters per route): a word no record carries. A question not answered with HTTP 200 is BLOCKED, since it proves
    nothing about its route. Then the zcli wrapper reads the newest 1000 lines of each DEV log sink: the application
    logs of app, storefront and db18 and the access (webserver) logs of app and storefront. A sink FAILs when any line
    holds a sentinel, its prefix down to the marker, or its SHA-256, SHA-1 or base64 form; the line itself is never
    printed, only how many lines and which forms and routes. A sink PASSes only when its read covers the questions:
    back past the first one (fewer lines than the limit, or an older line) and forward past the last one (a line logged
    after it, or 30 s of delivery time since its answer, re-reading every 5 s). A read cut too short, an unreadable sink
    or no answered sentinel is BLOCKED. The Shell super-app also exports OTLP logs and VictoriaMetrics metrics to
    `MODERN_TELEMETRY_*` endpoints or container loopback. No operator read covers these exports. See the sentinel sweep. The check creates nothing.

13. **Settings checks** (`settings-proof.mts`), after the log check and before the synonym lifecycle, as demo-owner
    on the storefront of the lifecycle (7). Each change reads its own baseline exactly like the lifecycle
    (`settings.mts`: storefront layer alone reproduces the fingerprint, no pending draft, otherwise BLOCKED and nothing
    changes), is saved, validated READY, activated, polled live to the freshness bound, and then always rolled back
    (save the original, validate, ROLLBACK to the original activation) with the original options, fingerprint, draft
    head and live answer verified. Step names carry the check's label.
    - **Preview** (`preview.mts`, read-only, #1772): the capabilities read must state `preview.guest-test-scope`
      installed and usable for the Demo storefront; otherwise FAIL and `needsOnDev` names the Search host's preview key
      (`COMMERCE_SEARCH_PREVIEW_KEYS`). Preview as a signed-in Retail or business customer is not built (owner decision
      DEC-PREVIEW): the read must offer no other preview scope, so it answers unavailable; a customer scope appearing
      FAILs, because this check would then have to test it.
    - **Dictionary** (`dictionary.mts`, read-only, #1599): the capabilities read must state `morphology.cs` installed
      with coverage `full` (the full Czech data, not the seed lexicon) and usable now for the Demo storefront; the data
      version is reported as found, never required. Otherwise FAIL; when the coverage is not `full`, `needsOnDev` names
      a Search build serving the full data.
    - **Sort and facets** (`sort-facets.mts`, #1768): the default sort turns to a title order the storefront allows,
      read from the `sort` of a listing no record answers (`nula<token>`); the Brand facet turns off on the first
      `--existing-query` whose listing offers one. Without such a query, or with Brand already off, the facet part is
      BLOCKED and only the default sort changes.
    - **Pin** (`pin.mts`, #1770): on the first `--existing-query` whose relevance listing has at least two Products, a
      Pin conditioned on exactly that question puts the last of them first; the others must keep their order, and the
      rollback must bring back the original order. Without such a query it is BLOCKED.

14. **Synonym lifecycle** (`lexicon.mts`, #1766), after the settings checks and before the index drills, as demo-owner
    on the storefront of the lifecycle (7), on the word Product of step 11: only over an active draft head whose
    storefront options layer alone reproduces the fingerprint (so no Lexicon rule exists) and with synonyms on, else
    BLOCKED. The alias `sopka<token>` must find nothing; a ONE_WAY rule `sopka<token>` → `<word>` is saved (a LEXICON
    revision naming demo-owner), validated READY and activated; the alias must then name the Product with a `SYNONYM`
    match on every route. The rule is retired (its layer keeps the ADD and adds the RETIRE), validated and activated;
    the alias must find nothing again. The restore always runs once anything changed: it saves the storefront Lexicon
    empty, validates it and rolls back to the original activation, then requires the original options, fingerprint,
    draft head and an alias that finds nothing.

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
    - **G1 fill from empty** (`cold-fill.mts`): REBUILD of the storefront tuple, a new generation filled from empty by
      traversing Catalog from ROOT (RETIRE cannot empty a live eligible slice, so it is not used).
    - **G5 activation during a rebuild** (`rebuild-activation.mts`): REBUILD, and once its run is seen open, the
      configuration lifecycle of step 7 on the same storefront (its own idempotency keys; it restores the original
      activation). The Category group of the answers must follow the activation and its rollback in order; a rebuild
      that ended first leaves the overlap BLOCKED.
    - **G6 recovery after a lost index / H4 lost index** (`recovery.mts`): RECOVER fences the Demo seller, closing every
      serving lane; every slice of the seller must serve again, the run synonym must answer as before (Search's own
      Lexicon, nothing retired revived) and the no-results word must still find nothing. Just before the loss,
      demo-owner activates the run's own synonym with the Lexicon steps of 14 (alias `sopka<token>obnova` → the run
      Product's word, its own idempotency keys, over the same baseline, else BLOCKED); full search must name the run
      Product with a `SYNONYM` match before the loss and again after it, and the storefront Lexicon is then restored as
      found whatever happened. So the synonym lifecycle (14) and G6 both pass in one run, with no standing synonym. The
      H4 owner outage is BLOCKED and listed in `needsOnDev`: the proof cannot take an owner out of service through the
      product's API.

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
Categories and pages are retired and withdrawn again, and the text Products retired, not deleted.

## Sentinel sweep (H6, after a deploy)

```sh
mise exec -- node ./scripts/search-dev-proof/sentinel-sweep.mts --zcli <wrapper> --project <DEV project id> --app-service <id> --storefront-service <id> --db-service <id> --out /tmp/sentinel-sweep.json
```

The sweep asks staff full search and suggestions and the Guest listing, full search and suggestions a random sentinel.
It reads the newest 1,000 lines per DEV app, storefront and db18 log sink and prints counts only, never log lines.
It distinguishes covered, empty and unreadable sinks. An empty read of a sink is reported BLOCKED, not PASS.
Shell OTLP and VictoriaMetrics exports and `core.data_access_events`
are not covered; APM, external providers and answer caches are absent.
