# AKROS storefront regression suite

Deterministic end-to-end checks of the AKROS storefront (desktop and mobile layouts) and the N1 storefront home, built on
the [e2e](https://e2e.com/docs) framework. Every step is an exact locator or a plain `expect`; no model, no API key, no
agent step. Pin the build, market configuration and fixture data when comparing runs.

This is a standalone package with its own `package-lock.json`. It is deliberately not a pnpm workspace member: it ships
nothing, so it must not touch the workspace lockfile, the install cache keys or the delivery planner's inputs.

## Run

```sh
cd app/e2e/akros
npm ci                      # once
npm run install:browser     # once: Chromium for the e2e web engine (CI: install:browser:ci adds system libraries)

export AKROS_STAFF_PASSWORD=...        # see the table below
export AKROS_CUSTOMER_EMAIL=... AKROS_CUSTOMER_PASSWORD=...
npm run run                 # both targets, all tests (defaults to STABLE)
npm run run:desktop         # one target
npm run run:mobile
npx e2e run tests/cart.e2e.ts --target desktop   # one file
npm run typecheck
```

The HTML report is written to `.e2e/report.html` (screenshots of failed attempts are in `.e2e/results/`). No video, no
trace.

## Page times

`page-times/pages.e2e.ts` runs first and records when a customer sees what they opened the page for: the price on a
product, the prices in a category, search results, the confirmed total in the cart, the orders in the account, a checkout
ready to fill in. It covers guests, the B2C customer and (tag `akros-next`) the B2B buyer. The table is
`.e2e/results/page-times.html`, uploaded with the report, and is repeated in the log and on the page of the GitHub run.

- **What is timed.** From the start of the navigation until the content is on screen and stays there for half a second.
  A placeholder, a hidden streamed part or a price that disappears again does not stop the clock (`page-times/clock.ts`).
- **First and repeat visit.** The first has an empty browser cache, also for a signed-in customer; the repeat opens the
  same address again in the same browser. Desktop and mobile are separate rows and take turns in opening a page first.
- **Requests.** Those that went to the network until the content was there and the document had loaded.
- **Speed warning.** The target is 2.00 s. The report flags a slow median across three visits separately from a
  single slow visit. Both produce warnings in GitHub Actions, never test failures. `*` marks the layout opened first.
- **Required checks.** `… every page shows what the customer came for` fails if content does not appear on any visit.
  The `page-time` test checks coverage, not speed: every page must be measured on both layouts for first and repeat
  visits. The first round covers every page before further rounds. Cart and checkout rounds share one prepared cart;
  remaining browsing rounds follow cleanup. If the six-minute budget per audience expires, the report lists incomplete rounds and any unmeasured rows.
- **Import running.** The shop does not tell, so whoever starts the suite sets `AKROS_IMPORT_RUNNING` to `yes` or `no`;
  otherwise the table says `unknown`. A STABLE release takes it from its input `import_running`.
- **A home that was not shown** says why, as far as its page's own markers prove it: no cards, still loading, prices
  unavailable, prices hidden or cards replaced, with counts alone; otherwise `unknown`. It is looked up once, after the
  visit has already failed.
- **A category that was not shown** says in one word what the clock's last look found wanting: no cards in a ready list,
  a price absent, empty or hidden, no card with a price, or prices not yet there for long enough; otherwise `unknown`. The
  page is not looked at again for it.
- **Data.** Only times and counts are stored. Signed-in pages open in browsers outside the runner, so no screenshot or
  trace can show them. The checkout is opened, never sent; its goods are in a draft that is removed again.

```sh
npx e2e run page-times/pages.e2e.ts --grep '^Guest'            # guests only, no credentials
AKROS_PAGE_TIME_ROUNDS=1 npx e2e run page-times/pages.e2e.ts   # one visit each: a quick look, not the rule
npm run test:page-times                                        # the clock and the rule themselves, on local pages
```

## Acceptance, not just regression

The acceptance probes are opt-in. Use `npm run run:acceptance -- scenarios/paging.e2e.ts --target desktop,mobile`
for one probe, or `npm run run:acceptance` for both `scenarios/` and `parity/` on the current implementation.
Set `AKROS_URL` explicitly. These probes exercise guest carts or read public pages, **never submit an order** and are separate
from the default suite. Shipping and gateway probes require the agreed tariff and sandbox configuration. A missing
fixture or an unreachable environment blocks verification; it is not automatically a product defect.

### Same guest journeys on current and Blood

Use the two running **AKROS B2C** origins (no path, credentials or trailing parameters). Do not point the Blood
target at its generic sample shop, or use another tenant as B2B. This command does not start either application.

```sh
export AKROS_URL=https://ontos-stage-akros.web-revolution.cz
export AKROS_BLOOD_URL=http://akros.localhost:4603
npm run run:parity                                      # both implementations, both layouts, one worker
npm run run:parity -- parity/minimum.e2e.ts --target current-desktop,blood-desktop
npm run run:parity -- parity/step.e2e.ts --target current-mobile,blood-mobile
npm run run:acceptance -- parity/exact.e2e.ts            # current only; no Blood URL needed
```

Each `parity/*.e2e.ts` states the same customer expectation on all four targets. Only the controls, routes
and reading the displayed values differ (`storefront.ts`, `review.ts`). An empty cart is not a successful removal
unless the test saw the original line. A blocked button is not proof of a minimum unless the page explains why.
These are independent checks of the requirements, not snapshots in which one shop defines the correct answer.

- Use the Czech DIN 933/A2 data with M2×5 and M2×8 at 2.55 and 4.24 Kč net, plus M2×16, M2.5×20 and M3×6.
  The tests bind a displayed length to the original code before adding. They inspect customer-visible cart rows,
  not the order sent to an ERP. The current-only probes additionally check persisted guest SKUs and unit prices.
- Search compares the links on all linked result pages within each storefront. A grouped link does not disclose
  the complete list of matching SKUs. The exact-code check needs the nondefault variant selected even on reload.
- The minimum baskets verify the exact net inputs and totals at 49.99, 50.00 and 50.01 Kč. They use paid delivery
  and bank transfer if checkout is reachable. They stop at the order action. Server rejection, discounts, COD,
  stale recap submission and signed-in B2B still require isolated acceptance tests. Never submit to STABLE.
- Record the serving versions separately from the Git revision of this runner. For a Blood preview, retain
  `/healthz` before and after the run, including both the served and built commit. Flag a moving build as mixed.
  Archive `.e2e` privately before running another command. The default CI regression suite does not run parity.

### Private release ledger

The Node 24.8+ ledger runs without the browser or a package install. The workspace's Storefront Artifact Native Tests
run its synthetic tests in memory, without connecting to a shop or using private data. Keep the approved source, reviewed cards,
release settings, proofs, SQLite file and generated report together in a **private directory outside Git**.

```sh
export AKROS_UAT=/absolute/path/to/private/acceptance
node acceptance/cli.mjs check                      # verify source hash, both inventories and links
node acceptance/cli.mjs report                     # refresh $AKROS_UAT/report.html
node acceptance/cli.mjs queue B2B AC-26            # slot, status, code assessment, action
node acceptance/cli.mjs show UAT-05                # procedure, expected result, evidence and history
node acceptance/cli.mjs template UAT-05@B2B@all > "$AKROS_UAT/result.json"
# Run the card, fill the template with the actual outcome and a private proof reference, then:
node acceptance/cli.mjs record "$AKROS_UAT/result.json"
node acceptance/cli.mjs history UAT-05
node acceptance/cli.mjs ingest .e2e/report.json 'QA B2C' 'Environment, build if known, scope and limitations'
node acceptance/cli.mjs gate                       # 0 GO, 1 NO-GO, 2 invalid inputs
npm run test:acceptance                            # synthetic in-memory gate tests
```

`source.md` is the unmodified checklist and scenario table. `catalog.json` pins that source and the inspected
Git revision; links between the two inventories do not transfer a pass. `release.json` identifies the actual
builds, domains, isolated data, scope decisions and combinations. Include references to the comparison with
current production samples (`currentSamplesProof`) and confirmation that the accounting period accepts the actual
order dates (`orderDateProof`). A date alone is insufficient. A slot ending in `@all` requires the entire
applicable row. A named combination narrows only the named input; every other step and expected outcome still
applies. `observations.json` is optional commentary, separate from acceptance results. Each item has `title`,
`text`, `ids`, and optionally `priority`, a relative `proof` under `evidence/`, a `probe` or a shared `journey`
(test filename without `.e2e.ts`). The report links observations to cards and shows imported runs separately.

Optional `blood.json` pins a full Git `sha` and an `items` object keyed by every named scenario ID. Each entry
contains `tests` (assertion paths with `:line`, or an empty array) and `reuse` (portable check and limitations).
These annotations provide a filter for checks found only in Blood, only in current, in both, or in neither
reviewed revision. They never alter acceptance credit or the candidate fingerprint.

Record a single JSON object or a transactional array. Use `pass`, `fail` (requires `defect`) or `blocked`, a
timestamp including its timezone, and a private evidence reference. Do not enter credentials or customer data.
Imports retain only diagnostic fields, never confer acceptance credit, and do not archive `.e2e` for you.
Save any required run artifacts privately before another run overwrites them. Record retests as new observations.
The latest observation per slot counts. Changing the builds, source, data or scope creates a new candidate;
earlier results remain in `ledger.sqlite`. Joint approvals come last and are invalidated by a later retest.

## Environment

| Variable                                          | Default                   | Meaning                                                    |
| ------------------------------------------------- | ------------------------- | ---------------------------------------------------------- |
| `AKROS_URL`                                       | STABLE storefront         | AKROS storefront under test                                |
| `AKROS_BLOOD_URL`                                 | required for `run:parity` | Distinct Blood AKROS storefront origin                     |
| `AKROS_B2B_TEST_EMAIL`, `AKROS_B2B_TEST_PASSWORD` | B2B checks only           | buyer of a company in price class 3 with 45 % discount     |
| `AKROS_STAFF_URL`                                 | STABLE back office        | OntOS back office of the same environment                  |
| `AKROS_N1_URL`                                    | STABLE N1 storefront      | N1 storefront of the same environment                      |
| `AKROS_STAFF_EMAIL`                               | `eshop@akros.demo`        | edits AKROS articles                                       |
| `AKROS_STAFF_PASSWORD`                            | required                  | demo password shared by e-shop and dispatch staff          |
| `AKROS_CUSTOMER_EMAIL`, `AKROS_CUSTOMER_PASSWORD` | required                  | a customer whose e-mail is already verified (sign-in test) |
| `AKROS_IMPORT_RUNNING`                            | `unknown`                 | `yes` or `no`: whether a Symmy import runs during the run  |
| `AKROS_PAGE_TIME_ROUNDS`                          | `3`                       | visits per row of the page time table, an odd number       |

A missing required variable fails the test that needs it, naming the variable (never its value). Credentials come only
from the environment.

## What it covers

| File                    | Flows                                                                                                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/catalog.e2e.ts`  | home page lists products; category page lists products; typing in the category filter narrows the listing (and a query nothing matches empties it); product detail shows net and gross price, availability and orderable stock                                               |
| `tests/cart.e2e.ts`     | add to cart, then `+`, typed quantity and `−`: the summary equals the net-first rule applied to the product page's net unit price × quantity; a guest cart survives a reload                                                                                                 |
| `tests/account.e2e.ts`  | registration of a new customer is accepted and its sign-in is refused until the e-mail is verified; an unknown customer is refused; a verified customer signs in and the cart is kept across a reload; a guest's cart is kept when the guest signs in, and survives a reload |
| `tests/checkout.e2e.ts` | guest checkout through shipping, payment and addresses to the recap, including quantities, fees, totals and note                                                                                                                                                             |
| `tests/n1.e2e.ts`       | the N1 storefront home loads with products                                                                                                                                                                                                                                   |

The `akros-next` tag covers ERP minimum and multiple rounding, carrier/payment compatibility and the blog
(`tests/requirements.e2e.ts`), CSV/XLSX round trips and unknown-code previews (`tests/files.e2e.ts`), and the
article editor and anonymous blog publication lifecycle (`tests/article.e2e.ts`). It also covers:

- `tests/public.e2e.ts`: Czech information pages and sitemap, missing pages, Czech-only routing, and three XML feeds
  with over 10,000 offers each and a working product link.
- `tests/account.e2e.ts`: invoices and a saved cart reopened in a second isolated session and removed in `finally`.
- `tests/staff.e2e.ts`: direct access to Stránky and Feedy for e-shop staff and refusal for `expedice@akros.demo`.
- `tests/company.e2e.ts`: a company's buyer on the normal address: own price, excluded card, warehouses, cart and recap
  of 100 pieces for 57,75 Kč net (never sent), then a guest and a retail account who get none of it.
- `tests/vies.e2e.ts`: Czech DIČ field feedback and recovery after an intercepted VIES refusal, not a live VAT lookup.

DEV runs it
by default. The STABLE job passes `--exclude-tag akros-next`; remove that exclusion and the tags when the release carries
these features. To run just these guest checks without credentials:

```sh
AKROS_URL=https://ontos-akros.web-revolution.cz AKROS_STAFF_URL=https://ontos.web-revolution.cz \
  npx e2e run tests/requirements.e2e.ts tests/public.e2e.ts tests/vies.e2e.ts --target desktop
```

For the guest file restriction alone, select `tests/files.e2e.ts --grep '^KOS-11 '`. The CSV/XLSX and unknown-code
checks in that file sign in a separate approved synthetic test buyer of a company. Run them serially only in an
isolated acceptance environment: they create, verify and remove their own named draft, not the retail fixture's cart.

Both targets run every test. The mobile target is a 390×844 viewport with an iPhone user agent (the web engine has no
touch emulation): it checks the narrow layout, not touch.

## Isolation and repeatability

- Each test makes its own customer (`lib/identity.ts`): a random token gives a unique e-mail
  (`akros-e2e+<token>@example.com`), company ID, phones and a fresh password. Nothing is shared between tests, targets or
  runs, and no test reads what another left behind. Tests may run in any order.
- Customers and companies are marked as test data: company and order note are
  `AKROS-E2E-<token> TEST - do not fulfil`, and names start with `AKROS-E2E-<token>`.
- Each guest has a separate browser session and one local cart.
- Waits are conditions (a locator state, a URL, a polled value) with a timeout. Nothing sleeps, retries or reloads to hide a
  glitch; a flaky step is a bug to fix at its cause.
- Expected amounts come from the net unit price read on the product page before adding, the quantity the test chose and
  the rule in `lib/money.ts` (the rule of `app/packages/shared-contracts/src/order-line-amounts.ts`), never from the
  totals under test. Catalogue inputs and tariffs are in `lib/data.ts`.
- The verified customer has one server-side active cart shared by both targets. Run serially. Each account test creates
  its own named draft, checks the persisted selections and removes only that draft, restoring the prior selection.
- An open cart page also saves the carts itself, when a check brings fresh prices or limits. The harness waits for the
  save that holds its own draft, and a removal refused with 409 reads the carts again (at most five times), then fails.
- A draft stays behind when the shop is too slow or unavailable while a test removes it; that test fails and says so.
  `setup/old-drafts.e2e.ts` runs first and removes this suite's drafts older than an hour, recognised by their exact name
  (`lib/draft-name.ts`), and no other cart. If that fails it is its own failed test; the others still run.
- The guest-cart test signs in only once the header knows that the visitor is a guest
  (`data-sf-header-session="anonymous"`), because the storefront keeps the cart only for a browser it knows to be a
  guest's. A guest's document says so itself, so there is no request to wait for.

## Safety

- Never send an order to the server. Live checkout stops at the recap. The VIES test installs a browser route before
  navigation that blocks writes except quote reads and fulfills the order request locally with `409 INVALID_VAT_ID`.
  Symmy can export a submitted order as a real received order in production
  ABRA (`AKROS`). The test label is not an export filter. Never rerun a pre-cutover suite that submits orders.
- The article test writes only the reserved `e2e-editor-desktop` and `e2e-editor-mobile` articles. It briefly
  publishes each on the public blog, then withdraws it and retains the draft for reuse. Do not run two copies of the
  same target against one environment at once. Other tests only read the back office.

## CI

`.github/workflows/zerops-stage.yml` has a job `e2e` that runs after a delivery that finished: it checks out the released
commit, installs this package with `npm ci`, installs Chromium and runs `npm run run` against the released STABLE. The
HTML report is uploaded as the artifact `akros-e2e-report-stable` (screenshots of failed attempts only).

The job reads three secrets of the `stage-edge` environment and fails at once, naming the missing one, when one is absent:

| Secret                        | Becomes                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `AKROS_E2E_STAFF_PASSWORD`    | `AKROS_STAFF_PASSWORD`: password of the back-office login `eshop@akros.demo` on STABLE |
| `AKROS_E2E_CUSTOMER_EMAIL`    | `AKROS_CUSTOMER_EMAIL`: a STABLE customer whose e-mail is already verified             |
| `AKROS_E2E_CUSTOMER_PASSWORD` | `AKROS_CUSTOMER_PASSWORD`: its password                                                |

The job is `continue-on-error`: the delivery planner reads each release run's conclusion to find the verified base, so a
red suite must not mark a delivered run as unverified. A red suite still shows as a red job with its report.

`.github/workflows/zerops-dev.yml` has a job `e2e` that runs after every DEV install (push, or `mode=deploy`) and runs the
suite against DEV (`https://ontos-akros.web-revolution.cz`, back office `https://ontos.web-revolution.cz`) on the
deployed commit, so a break shows on DEV before the release reaches STABLE. It waits (at most 10 minutes) until DEV
answers, runs `npm run run -- --exclude-tag n1` (DEV has no N1 storefront runtime) and uploads `akros-e2e-report-dev`.
It is not `continue-on-error`: nothing reads DEV run conclusions, so a red suite is a red run. Credentials, from the
`sales-stable` environment:

| Credential                                         | Source                                                                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `AKROS_STAFF_PASSWORD` (`eshop@akros.demo` on DEV) | `members.akros` in the `DEV_EXTRA_ACCOUNTS_JSON` secret                                                             |
| `AKROS_CUSTOMER_EMAIL`, `AKROS_CUSTOMER_PASSWORD`  | secrets `AKROS_E2E_CUSTOMER_EMAIL`, `AKROS_E2E_CUSTOMER_PASSWORD`: a DEV storefront customer with a verified e-mail |

DEV seeds no storefront shopper, so those two secrets exist only once someone registers one on DEV and verifies the
e-mail. Until then the job still runs the suite, names each missing credential in an error annotation and fails at its
end; the tests that sign in fail naming the variable.
