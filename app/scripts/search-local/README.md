# Local end-to-end search harness

One command that runs OntOS Search and Commerce Search end to end on main's own local development setup (#1599):
it brings up the owners, seeds a run through the owners' governed Actions (never SQL), and checks OntOS staff search
per module and role and Commerce storefront search through the Storefront API edge, with timings against the
performance rulings (P-1..P-8).

```sh
cd app
mise exec -- node ./scripts/search-local/cli.mts --samples 20 --report /tmp/ontos-search-local/report.json
```

It needs Docker (it runs `docker compose up`), so it is a developer-machine or CI-runner command, not a lane check.
Every step prints one line of a PASS/FAIL table on stdout (`PASS|FAIL|BLOCKED|MISSING  phase  step | evidence`);
owner process output goes to stderr. The last line is the summary with the path of the JSON report (`--report`,
default a new temporary directory), which holds every typed outcome, the counts per outcome and the missing
capabilities. The process exits 0 only when every executed check passed and every timing met its budget.

## What one run does

1. **Environment** (`environment.mts`), exactly as `app/DEVELOPMENT.md` prepares a sandbox:
   `docker compose up --detach --wait ontos-db ontos-spicedb`, `pnpm env:local:ensure`, `pnpm spicedb:tls:local`,
   `pnpm db:migrate`, `pnpm local:initialize`; then `pnpm dev:shell`, `pnpm dev:<owner>` for every owner in
   `SEARCH_LOCAL_OWNERS` and `pnpm dev:outbox-worker-host` (the combined host, which also runs the Commerce Search
   worker). It waits for each owner's topology readiness endpoint on the owner's own development origin (the Shell
   does not proxy owner APIs locally). `--reuse-running` skips all of this and uses what is already running.
2. **Seed** (`seed.mts`), signed in as the local owner (`demo@test.com`) through the Shell, with a fresh gateway
   context per owner call and each owner's generated `execute…WithAuthorization` client. Every candidate is first
   decoded through the owner's own payload schema; a candidate the owner would refuse is never sent
   (`PayloadRefused`). Idempotency keys are run-stable. The run seeds:
   - parties: two organizations and two persons (Party Registry);
   - categories: a three-level chain (Catalog);
   - realistic products with long localized facts in `cs-CZ`, `en-GB`, `de-DE` and a category each;
   - the **worst case**: one Product with 1,000 Variants (`--worst-case-members`), each with long names and
     descriptions in three locales and four codes (an SKU renamed once and a GTIN replaced once: current and
     historical of each), so the Product carries 4,000 codes;
   - projects, published content (article, Czech variant, revision, publication);
   - a payment term, a price group, a tax rule and a market.
     Every searchable title carries a run-unique word (`alfa<token><n>`), so a run only ever asks for its own records.
3. **Access** (`staff-access.mts`): the local staff accounts (below) sign in to the Local Legal Entity; the tenant-wide
   person can select the second company and the company person cannot.
4. **Staff search** (`staff-checks.mts`), through `POST /shell-super-app-api/shell/search`:
   - **per-module coverage**: the owner finds every seeded record of every module (Party, Catalog Product and
     Category, Projects, Content, Payment Term, Price Group, Tax Rule); a miss names the module's report
     (`exact-lookup-only`, `not-ready`, …), so an owner that is not indexed yet fails here;
   - **per role**: `tenant` sees every record; `company` sees none of them (they are Tenant records, listed in the
     tenant context, where it holds only the Shell's reads); `none` gets **no hit, no count and no suggestion** for
     every record (its word answers no hit and total 0, and so does the word's prefix: staff search has no separate
     suggestion read);
   - **update in the same commit**: each record whose owner publishes a rename is renamed to `omega<token><n>` and
     searched at once (new title found, old title gone);
   - **revocation in the same commit**: `none` gets a tenant-wide run role through access administration, finds one
     record of every module, the role is revoked, and the very next search of each finds nothing;
   - the owner's staff search is timed.
     There is no polling anywhere: a corpus that catches up later fails.
5. **Storefront setup** (`storefront-setup.mts`), as the local owner through the owners' governed Actions: Storefront
   Registry registers the run's storefront application (`register-storefront-application`, its id a fresh UUID) and,
   with `--storefront-client-principal-id`, binds that Storefront Client to it; Market Catalog associates it with the
   run's market (`associate-storefront`); Catalog makes each seeded Product ACTIVE (no variant axes, its initial
   Variant confirmed) and grants the worst-case Variant's SKU and GTIN for guest lookup; Assortment publishes each
   Product with one `VISIBILITY` `ALLOW` rule and one `SHARED` Binding over B2C, the market, the seller and the
   storefront. The Shell enrolls the Tenant's system Principal of Search's projection worker
   (`commerce.search.run-search-projection-work`, which Search declares in its `systemWorkloads`): the Shell admits the
   worker's discovery build calls only for that Principal. With `SEARCH_LOCAL_PROJECTION_API_KEY` Search's own
   `request-search-projection-work` then enrolls the storefront projection.
6. **Storefront search** (`storefront-checks.mts`): a Storefront Client token from the Shell's OAuth 2.0 endpoint;
   every request then takes a fresh assertion that the Shell delegates to the edge's module credential
   (`SEARCH_LOCAL_STOREFRONT_MODULE_API_KEY`) for that token, exactly as the edge does, and calls Commerce Search's own
   storefront reads directly (the edge's search routes are not mounted yet): the first listing that returns the run's
   Products (freshness from the end of seeding), the worst-case Product found by the current and historical SKU and
   GTIN of the Variant the storefront offers, and timed listing (with facets and by worst-case code), full search and
   suggestions, each decoded with the schemas of `@app/commerce-search-contracts`.
7. **Archive in the same commit** (`staff-checks.mts`, last, because a retired Product or Category also leaves the
   storefront): one record of each kind is archived or retired through its owner (Party archive, Product and Category
   retire, Project archive, Payment Term and Price Group retire) and the owner's very next search lacks it. Content is
   never archived and a Tax Rule is never retired (only its revisions end), so they have no archive step.

## Local Application Composition

main's local setup configures no active Application Composition, so the Shell answers 503 to every composed
operation. With the owners running, `composition.mts` observes their served contracts (and Module Federation manifests),
publishes the snapshot into the native authority and serves it on a loopback port:

```sh
mise exec -- node ./scripts/search-local/composition.mts --owners party-registry,content --port 6041
```

Start the Shell and the owners with `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=http://127.0.0.1:6041/active` and every
`app/.env` value in their process environment (the gateway verifier reads `ONTOS_GATEWAY_ISSUER` and
`ONTOS_GATEWAY_PUBLIC_JWKS` from it). Re-run the command after an owner's contract changes.

## Local module credentials

Module-to-module calls (Market Catalog asking Storefront Registry, the Commerce Search worker and reads asking Catalog,
Assortment and Customer Context) need module credentials, which local development leaves unprovisioned
(`ONTOS_GATEWAY_MODULE_BINDINGS=[]`). With the Shell running, `module-credentials.mts issue` creates one service
Principal and one managed API key per module as the local owner and writes the keys to a file outside the repository:

```sh
mise exec -- node ./scripts/search-local/module-credentials.mts issue --modules catalog,assortment,commerce-search --out /tmp/keys.json
```

Start each owner with its key as `ONTOS_GATEWAY_MODULE_API_KEY` (the combined outbox host with
`ONTOS_GATEWAY_MODULE_API_KEY_<UNIT>`), publish the local composition, then print the Shell's bindings for exactly that
composition and restart the Shell with them as `ONTOS_GATEWAY_MODULE_BINDINGS`:

```sh
mise exec -- node ./scripts/search-local/module-credentials.mts bindings --in /tmp/keys.json
```

## Timings

`timing.mts` issues N sequential requests per class (`--samples`, default 20), each after the previous answer, with
no retries; an error counts against the class and its time is kept. Each `Timing` outcome reports `p50Ms`, `maxMs`,
`errors` and `withinBudget` against the uncached budgets of `rulings-perf.md`: listing and full search 800 ms,
suggestions 300 ms. The sequential max is a local smoke signal, not the p99 proof at 50 in flight (that is the
capacity job, P-8).

## Local staff accounts

`pnpm local:initialize` provisions the Local Tenant with a second company (`Local Second Legal Entity`) and three
staff people beside the owner `demo@test.com`, all with the local password:

| Account            | Access                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `tenant@test.com`  | "Plný přístup" in the tenant context and both companies.                                                   |
| `company@test.com` | Member of the Local Legal Entity only; "Plný přístup" there, only the Shell's reads in the tenant context. |
| `nolist@test.com`  | Only the Shell's reads ("Jen Shell (lokální)") everywhere: no list read of any search contributor.         |

## Storefront search inputs

Commerce Search's storefront reads admit only the Commerce Storefront API edge acting for a Storefront Client, so the
harness needs what the edge has:

- a fresh Storefront Client per run (a Principal is bound to one application), registered locally by
  `module-credentials.mts storefront-client --out /tmp/sf-client.json`: a service Principal with its Core storefront
  workloads and its managed API key. Pass its Principal as both `--storefront-client-id` and
  `--storefront-client-principal-id` (the run binds it to its own storefront application) and its secret in
  `SEARCH_LOCAL_STOREFRONT_CLIENT_SECRET`;
- the edge's module credential in `SEARCH_LOCAL_STOREFRONT_MODULE_API_KEY`, listed in the Shell's
  `ONTOS_GATEWAY_MODULE_BINDINGS` (`moduleCredentials` below); the Commerce Search worker and API need their own;
- the API key of an integration Principal bound to `commerce.search.discovery-projection` in
  `SEARCH_LOCAL_PROJECTION_API_KEY`, which requests the storefront projection; locally
  `module-credentials.mts projection-requester --out /tmp/projection-key` creates that Principal, its workload binding
  and its key.

## Outcomes

| Outcome             | Meaning                                                                        |
| ------------------- | ------------------------------------------------------------------------------ |
| `Passed`            | The step ran and its expectation held.                                         |
| `Failed`            | The step ran and observed something else (`expected` / `observed`).            |
| `OwnerRefused`      | The owner answered with a refusal or the transport failed.                     |
| `PayloadRefused`    | The candidate did not decode through the owner's payload schema; nothing sent. |
| `CapabilityMissing` | The step needs an owner capability main does not publish yet (list below).     |
| `Blocked`           | The step needs the result of an earlier step that did not pass.                |
| `Timing`            | p50 and max of N sequential requests against the class budget.                 |

In the table `Passed` and a `Timing` within budget are `PASS`; `Blocked` is `BLOCKED`, `CapabilityMissing` is
`MISSING`, everything else is `FAIL`.

## Owner capabilities this harness depends on that main does not publish yet

`capabilities.mts` is the single list; each step that needs one ends in `CapabilityMissing` with its key.

| Key                         | Owner                                     | Needed                                                                                                                                                      |
| --------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `freshTenant`               | core-runtime (install)                    | A development entrypoint that provisions a new Tenant with Legal Entity and owner; `local:initialize` only reconciles the fixed Local Tenant.               |
| `moduleActivation`          | core-runtime (modules) + shell-super-app  | A governed route for `core.modules.change-tenant-module-state`; `local:initialize` activates only party-registry, market catalog, customer context.         |
| `teamCreation`              | core-runtime (access) + access admin      | A governed way to create an access Team (only membership of existing Teams is published).                                                                   |
| `moduleCredentials`         | shell-super-app gateway + local env       | Module credentials: local development sets `ONTOS_GATEWAY_MODULE_BINDINGS=[]`, so every module-to-module call (Search worker and reads, edge) fails closed. |
| `searchProjectionRequester` | core-runtime (identity) + commerce-search | An integration Principal bound to `commerce.search.discovery-projection` with an API key, the only caller `request-search-projection-work` admits.          |
| `storefrontSearchEdge`      | commerce-storefront-api                   | A mounted public route group for `search.list` / `search.full` / `search.suggestions`; until then the harness calls Search's reads directly.                |

Present and used: Storefront Registry application registration and client binding, Market Catalog storefront
association, Catalog product activation and discovery authority, Assortment rules and Bindings, `local:initialize`, Shell sign-in / composition / gateway context / staff search / access
administration, Party Registry create and update, Catalog product / variant / localized facts / SKU / GTIN /
category, Projects, Content, Payment Term Catalog, Price Group Catalog, Tax, Market Catalog, the Commerce Search
worker, and the Shell's Storefront Client token endpoint.

## Known run-time assumptions

These are owner behaviours the harness assumes and reports as `OwnerRefused` if they do not hold: a new Party is at
revision 1; a new Price Group is created against Catalog fence revision 0 (true for the first Price Group of a
Tenant, so a second run in the same Tenant is refused until `freshTenant` exists); setting localized facts does not
advance a Product's revision nor does assigning its category (a Product is retired at the revision its creation
answered); publishing content does not advance its rename version.
