# OntOS browser performance baseline

Uses the existing locked e2e-inc framework, deterministic locators and one desktop
worker. This suite is opt-in and not included in the existing regression glob.
The public set covers the N1 home; it does not sign in, modify data, submit orders or call a model.
AKROS shop pages are timed by the regression suite itself, see "Page times" in [../README.md](../README.md#page-times).

```sh
cd app/e2e/akros
npm ci --ignore-scripts
E2E_TELEMETRY_DISABLED=1 npm run install:browser
./node_modules/.bin/tsc -p tsconfig.performance.json
E2E_TELEMETRY_DISABLED=1 ./node_modules/.bin/e2e list --config=e2e.performance.config.ts
E2E_TELEMETRY_DISABLED=1 ./node_modules/.bin/e2e run --config=e2e.performance.config.ts --tag performance-public --target desktop
```

For protected tests, use an approved, dedicated non-production or synthetic-only
read-only staff fixture with scoped permissions and supply `AKROS_STAFF_EMAIL`
plus `AKROS_STAFF_PASSWORD` through the runner's secret environment, never chat,
CLI literals, public logs or repository. Pass `ONTOS_E2E_STAFF_READ_ONLY=1` and
`--tag performance-staff`. Target environment URL variables match the existing suite.
Authentication remains normal authentication. Automatically captured failure
artifacts may show fixture data: keep the test artifacts private and share only
numeric/redacted output. The browser connection override, if needed, accepts
only an explicitly supplied loopback Chromium CDP endpoint for a dedicated
local test browser. Never point it at a real user browser or export its session.

Measurement: record actual clicked-to-usable content (heading and table or
explicit empty state), not 200/DOMContentLoaded alone. Separate signed-in cold
document, first menu open and in-document repeated menu open; a new document is
reported and fails the menu expectation. Sample a visible module skeleton or
progress marker during client navigation. Separate hard navigation TTFB, resource
count, and count of available Server-Timing entries; no URLs, bodies, cookies,
credentials or trace IDs are printed. Trace correlation is a separate task;
use a non-customer canary trace, approved receiver, bounded span names and only
numeric metrics in shared output. The provisional warm budget is 1000 ms
(`ONTOS_E2E_WARM_BUDGET_MS` override); validate the budget with real fixtures.
Do not report percentiles from one trip. Preserve browser version, viewport,
network region, time, build SHA and sample count for comparisons.

## Coverage backlog; no blanket claim

| Surface / role                                      | Scenario to add and demonstrate                                                                                                                 | Side-effect policy                                                                             |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Guest AKROS / N1                                    | Public home, category, product detail, search, blog, information pages, feeds; local cart + checkout recap                                      | Public read and browser-local only, stop before place order                                    |
| Verified retail                                     | Registration, verified login, guest cart carry-over, saved carts, order history and documents                                                   | Dedicated synthetic fixtures; signup/e-mail and saved-cart writes only in isolated environment |
| B2B buyer                                           | Company admission, effective market, price group, stock, price/units, order recap                                                               | Dedicated synthetic company and customer; no order submission on live/STABLE                   |
| AKROS staff                                         | Shell Home/menu/tenant, Products and product detail; Orders and chosen order detail; Customers and selected detail; Pages, Articles, Feeds      | Current baseline adds six list routes; extend by exact synthetic detail IDs and approved role  |
| Staff cross-cutting                                 | Permission denial for a genuine dispatch role fixture, switching permitted seller/tenant, exact route correctness on back/refresh, Shell search | No ACL manipulation, compare safely configured roles                                           |
| Stock, assortment, pricing, integrations            | Catalog/SKU mapping, stock movement and availability, price lists, quantity breaks, promotions/tax, symmetry of ABRA export/receipt             | Stage bounded isolated fixtures; no production ABRA, checkout, bank, mail or payment calls     |
| CRM, projects, work tasks, workforce                | Pipeline/leads, permitted contacts, activities/tasks, project overview, workforce roster                                                        | Confirm deployment and roles; writes only on dedicated isolated fixture                        |
| Finance, property, facility, privacy and agreements | Billing/payment views, property/lease/facility views, agreement/privacy read paths                                                              | Confirm manifest and actually enabled tenant/role; no real records                             |
| Operations / administrator                          | Enabled integrations and services, explicit error rendering and cross-tenant separation                                                         | Read-only test roles; no elevated production sessions or changes                               |

The role-specific manifest and safe dataset determine the exact active pages.
Enumerate each permitted surface with the loaded Shell menu under each fixture;
unsupported, not covered and unexposed must be reported separately. CI's
existing AKROS suite is evidence for its own scenarios, not for the entire product.
