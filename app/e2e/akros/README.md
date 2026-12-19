# AKROS storefront regression suite

Deterministic end-to-end checks of the AKROS storefront (desktop and mobile layouts) and the N1 storefront home, built on
the [e2e](https://e2e.com/docs) framework. Every step is an exact locator or a plain `expect`; no model, no API key, no
agent step. An unchanged build gives the same verdict every run.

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

## Environment

| Variable                                          | Default              | Meaning                                                    |
| ------------------------------------------------- | -------------------- | ---------------------------------------------------------- |
| `AKROS_URL`                                       | STABLE storefront    | AKROS storefront under test                                |
| `AKROS_STAFF_URL`                                 | STABLE back office   | OntOS back office of the same environment                  |
| `AKROS_N1_URL`                                    | STABLE N1 storefront | N1 storefront of the same environment                      |
| `AKROS_STAFF_EMAIL`                               | `eshop@akros.demo`   | reads AKROS orders and edits articles                      |
| `AKROS_STAFF_PASSWORD`                            | required             | its password (order and article checks)                    |
| `AKROS_CUSTOMER_EMAIL`, `AKROS_CUSTOMER_PASSWORD` | required             | a customer whose e-mail is already verified (sign-in test) |

A missing required variable fails the test that needs it, naming the variable (never its value). Credentials come only
from the environment.

## What it covers

| File                    | Flows                                                                                                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/catalog.e2e.ts`  | home page lists products; category page lists products; typing in the category filter narrows the listing (and a query nothing matches empties it); product detail shows net and gross price, availability and orderable stock                                               |
| `tests/cart.e2e.ts`     | add to cart, then `+`, typed quantity and `−`: the summary equals the net-first rule applied to the product page's net unit price × quantity; a guest cart survives a reload                                                                                                 |
| `tests/account.e2e.ts`  | registration of a new customer is accepted and its sign-in is refused until the e-mail is verified; an unknown customer is refused; a verified customer signs in and the cart is kept across a reload; a guest's cart is kept when the guest signs in, and survives a reload |
| `tests/checkout.e2e.ts` | a guest order through shipping, payment, delivery details and recap to the confirmation; the order then appears in the back office, stored and in its detail page, with customer, company (name, IČO, DIČ), billing and delivery addresses, note and amounts                 |
| `tests/n1.e2e.ts`       | the N1 storefront home loads with products                                                                                                                                                                                                                                   |

The `akros-next` tag covers ERP minimum and multiple rounding, carrier/payment compatibility, the blog and product XML
(`tests/requirements.e2e.ts`), CSV/XLSX round trips and unknown-code previews (`tests/files.e2e.ts`), and the
article editor and anonymous blog publication lifecycle (`tests/article.e2e.ts`). DEV runs it
by default. The STABLE job passes `--exclude-tag akros-next`; remove that exclusion and the tags when the release carries
these features. To run just these guest checks without credentials:

```sh
AKROS_URL=https://ontos-akros.web-revolution.cz AKROS_STAFF_URL=https://ontos.web-revolution.cz \
  npx e2e run tests/requirements.e2e.ts tests/files.e2e.ts --target desktop
```

Both targets run every test. The mobile target is a 390×844 viewport with an iPhone user agent (the web engine has no
touch emulation): it checks the narrow layout, not touch.

## Isolation and repeatability

- Each test makes its own customer (`lib/identity.ts`): a random token gives a unique e-mail
  (`akros-e2e+<token>@example.com`), company ID, phones and a fresh password. Nothing is shared between tests, targets or
  runs, and no test reads what another left behind. Tests may run in any order.
- Orders, customers and companies are marked as test data: company and order note are
  `AKROS-E2E-<token> TEST - do not fulfil`, and names start with `AKROS-E2E-<token>`.
- Each test has its own browser session; carts live in the browser, so no cart leaks between tests.
- Waits are conditions (a locator state, a URL, a polled value) with a timeout. Nothing sleeps, retries or reloads to hide a
  glitch; a flaky step is a bug to fix at its cause.
- Expected amounts come from the net unit price read on the product page before adding, the quantity the test chose and
  the rule in `lib/money.ts` (the rule of `app/packages/shared-contracts/src/order-line-amounts.ts`), never from the
  totals under test. Catalogue inputs and tariffs are in `lib/data.ts`.
- The pre-existing verified customer is only signed in; nothing of it is changed. The registration test never signs in a
  new account, because that needs the confirmation e-mail, which nobody can read at `example.com`.
- That customer is shared by both targets and by the two tests that sign in (`tests/account.e2e.ts`, four sessions at
  once). They cannot interfere: the storefront keeps no cart per account. Carts live in the browser (`localStorage`) and
  `/api/ontos/cart` is a stateless quote, so each session holds its own lines whoever is signed in. The tests share only
  the credentials and the account's prices. If an account ever gets a server-side cart, those tests must stop sharing the
  customer: run them serially, or give each target its own customer through separate variables.
- The guest-cart test needs the header's read of who is signed in (`GET /api/ontos/account`) to have answered before it
  signs in, because the storefront keeps the cart only for a browser it knows to be a guest's. It waits for that read.

## Safety

- The suite places real orders through the shopper UI (one per target per run). STABLE sends them to the Abra company
  `AKROS_WMS_TEST`, which is for testing. It never calls Abra and must not be pointed at an environment that writes to
  the production Abra company `AKROS`.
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
