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

| Input                         | Default                                             | What                                                                                                        |
| ----------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `--dev-config`                | `~/.config/ontos-zerops/dev-config.json`            | DEV ids and origins; a config whose `projectId` is STABLE's (`demoProjectId`) is refused.                   |
| `--accounts`                  | `~/.config/ontos-dev/accounts.json` (mode 600)      | The DEV service accounts and their passwords; a group- or world-readable file is refused.                   |
| `--storefront-client`         | `~/.config/ontos-dev/storefront-search-client.json` | `{clientId, secret, storefrontAppId, storefrontApplicationId, marketId, sellingLegalEntityId}` (mode 600).  |
| `--storefront-api`            | `<shell>/commerce-storefront-api-api`               | Base URL of the Commerce Storefront API edge.                                                               |
| `--existing-query`            | none                                                | A word that finds a record already in the OntOS Demo tenant; repeat for each.                               |
| `--samples`                   | 20                                                  | Sequential requests per timed kind.                                                                         |
| `--freshness-timeout-seconds` | 120                                                 | How long the storefront may take to serve the run Product and its rename.                                   |
| `--seal-age-seconds`          | 0                                                   | How long the served lane is left alone before the rename; 330 makes its seal older than the catch-up bound. |

## What one run proves

1. **Sign-in** (`staff.mts`): demo-owner, demo-sales, demo-finance, demo-warehouse, demo-norole and superadmin (the
   other tenant) sign in through the Shell (`/auth/sign-in`, `/auth/session`, `/shell/composition`) and must be
   `authenticated` in their tenant (`access_blocked` for demo-norole).
2. **Seed** (`seed.mts`), as demo-owner through the owners' governed Actions with run-stable idempotency keys (the local
   harness's `governedAction`): a Party, a Category, a Product (with `cs` facts) and a Project, each titled with the
   run's own word (`alfa<token><n>`). Catalog must confirm the Product assignment to the run Category. Only the
   storefront proof with a configured client then
   requests guest `FACET` use of `CATEGORY_IDENTITY` for that Category only through the governed discovery Action.
3. **Access oracle**: demo-owner asks the Shell's access explanation (`/shell/access/explain`) whether each Demo account
   holds each owner's LIST capability. Visibility is never assumed from role names, except for Parties: a Party belongs
   to no company, and the owner decided that demo-sales and demo-finance find every Party of the tenant (their tenant
   role "Vyhledávání Party pro Obchod a Finance") while demo-warehouse and demo-norole do not. The run's Party is judged
   on that requirement, and the explanation of each account's Party search must agree with it.
4. **Staff search** (`POST /shell/search` and `POST /shell/search-suggestions`): for every record (the run's and the `--existing-query` ones) and every
   account, the full word (search page) and the word's prefix (as-you-type suggestions with `purpose: 'suggestions'`). A person with LIST access (for a Party: the required visibility) finds it; a person without it, demo-norole and the other tenant get no hit, no count
   and no suggestion (or a 401/403 refusal). The Party is renamed (new word found, old word gone) and the Project
   archived (gone) through their owners; the very next search must show it, without polling. A run Market
   (`market.mts`, no storefront association) is created and its retirement scheduled for tomorrow: staff search must
   still find it today. A separate Market scheduled for suspension tomorrow must also remain visible today in both reads.
5. **Storefront search** (`storefront.mts`): a Storefront Client token from the Shell (`/auth/oauth2/token`,
   `client_credentials`); Catalog activates the run Product and Assortment publishes it on the registered storefront;
   then `POST /storefront/v1/product-searches`, `/searches` and `/search-suggestions` (`ontos-channel: B2C`) must name
   it. Exact SKU and GTIN searches must rank the Product first and identify the correct Variant.
   Before that, Catalog gives the run Variant a SKU `SKU-00<n>` and a GTIN, both guest lookup keys: while
   the Product is unpublished no search by their start names it; once it is served, the SKU's start in lower case and past
   its dash, and the GTIN's leading digits, find it in the listing and the suggestions. A Catalog rename of its `cs` name must reach the serving lane (new word finds it, old word no longer does).
   Only a listing with no next cursor and an explicit total equal to the item count proves absence by Product ID.
   Before and after the rename, the guest Product detail must return the current Czech name, the same Variant and
   its Catalog piece unit. A search hit alone does not count as a successful open.
   Each poll searches every second and reports its attempts, elapsed time and non-200 answers; the rename passes only
   when every answer meanwhile was HTTP 200. Then the run Category (the seed assigns the run Product to it) is renamed,
   a shared Catalog change: the listing must keep answering 200, dropping the affected Product while the runner
   rebuilds, until the listing serves it again. Presence alone does not prove a new seal.
   After the Category rename, a separate readiness poll uses the freshness timeout and the `storefront.filter`
   checks below when assignment and grant are confirmed. It uses the original Product name if Catalog refused
   the Product rename. Valid misses, 5xx and attempts without any HTTP answer can retry; malformed HTTP 200
   answers and 4xx fail immediately. An attempt without an answer is also reported as its own FAIL, and the poll
   keeps searching to its bound. Timed reads start only after a poll saw the state they search for; otherwise they
   are BLOCKED. Readiness never replaces, skips or retries a timing sample.
   - **Leak suite** (`leak.mts`), while Catalog has made the run Product ACTIVE and Assortment has not published it:
     its word must bring no hit and a complete listing whose total is exactly its items; no facet value may count more
     than the visible items; browsing the run Category (its only member) lists and counts nothing; full search shows
     no Product and an empty ready Category and Content group; suggestions name it in no group and bring up no
     Category or Content. A disabled group or unavailable facets are BLOCKED, never PASS. The same questions find the
     Product once it is published, in the checks below.
   - **Answer outcomes** (`outcomes.mts`), on each route: a blank question must answer `empty_query`, a language tag
     the contract refuses must answer a 400 problem, and a word nothing carries (`nula<token>`) a complete HTTP 200
     answer with no hit and an explicit zero total. A declared 503 meanwhile is waited out and counted; a no-results
     question still unavailable at the bound FAILs as unavailable. A 5xx without a declared retryable problem, or a
     lost answer, FAILs; a run that saw no 503 reports the unavailable side BLOCKED.
     Both suites read with the same release-pinned bearer as the other storefront reads; without one they are BLOCKED.
6. **Timings** (`timing.mts`): `--samples` sequential requests per kind (staff full and suggestions, storefront
   listing, full, suggestions and category-filtered listing), p50, p95 and max against the budgets of `rulings-perf.md` (800 ms, suggestions
   300 ms); a kind passes when no request failed and even the slowest met the budget. Times are wall clock from this
   machine, network included. Each storefront timing and positive word check requires exactly one hit for the run
   Product ID, with its current `cs` name on that hit, in listing items, full search Products or the PRODUCTS
   suggestion group.
   `storefront.filter` runs last with the same release-pinned bearer lifecycle and the 800 ms listing budget.
   It requests facets and filters by the assigned Category. Each HTTP 200 answer must be a complete listing
   (no next cursor, explicit total of one) containing only the run Product, with a ready category facet showing
   one match for that Category. Without confirmed assignment and grant, the proof records a `BLOCKED` check
   and no filter timing. Token exchanges are not Search samples. This positive check does not prove exclusion
   of unrelated Products or establish capacity.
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

Records the run creates stay in the OntOS Demo tenant under their run word; nothing is deleted.
