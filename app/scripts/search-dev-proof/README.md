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
     Category or Content. A disabled group or unavailable facets are BLOCKED, never PASS. The same questions find the
     Product once it is published, in the checks below.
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
   - **Result links** (`links.mts`): the run Product's full search and suggestion hits must carry an available https
     link, which is opened anonymously (no token, redirects reported, never followed). The page must head with the
     hit's name and offer the Product's own Variant, with none marked current; an exact-Variant link must open with
     that Variant current. A missing link, an unavailable route or a storefront that does not answer is BLOCKED.
     Category, article and exact-Variant links are BLOCKED here: this run makes no such hit (`followLink` takes them).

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

8. **Filters, paging and disclosure** (`filters.mts`), after the configuration lifecycle, as demo-owner on the
   Storefront Client's storefront. `catalog-run.mts` creates three Products with one run word (`alfa<token>eb`) and a
   Category tree: `parent` with `child` under it and an empty `other`. Product 1 is assigned to `child`, Products 2
   and 3 to `parent`; the three Categories get guest `FACET` grants; the Products are activated and published
   (Assortment `ALLOW`). Every question waits out a lane catching up (no total, unavailable facets) or a declared 503,
   and is asked once a second until its answer is right or the freshness bound passes (`settle.mts`); only a complete
   HTTP 200 listing proves membership.
   - **Disclosure** (`assortment-disclosure.mts`, #1693): the run word first lists and counts all three. An Assortment
     `DENY` rule then hides Product 3: the run word, the `parent` filter and Full Search must list, total and count only
     Products 1 and 2. The company (B2B) side is BLOCKED: the proof has no signed-in company representative.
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

9. **Search unavailable is never an empty answer** (`outage.mts`, #1625, #1630), last of all: demo-owner renames the
   run Category once more (a shared Catalog change, its own word `omega<token>eb`), which makes Search rebuild the lane
   serving the run Product. From then on the listing, full search and suggestions are asked for the Product every
   second until the listing has moved (caught up or unavailable) and serves it complete again, or the freshness bound
   passes. Three checks: every 5xx is a declared retryable 503/504 problem and every question is answered (a run that
   saw no 503 reports this BLOCKED: DEV stayed available); no complete answer (no next page, an explicit total) leaves
   out the still published Product, which would be an outage shown as "no results"; and no answer discloses internal
   metadata or, as a problem, results. Its Guest reads use the release-pinned bearer of the other storefront reads.
   Without the served Product, its assigned Category or a Guest token: BLOCKED.

Records the other checks create stay in the OntOS Demo tenant under their run word; nothing else is deleted.
