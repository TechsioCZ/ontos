# Local end-to-end search harness

One command that runs OntOS Search and Commerce Search end to end on main's own local development setup (#1599):
it brings up the owners, seeds a run through the owners' governed Actions (never SQL), and checks OntOS staff search
per module and role and Commerce storefront search through the Storefront API edge, with timings against the
performance rulings (P-1..P-8).

```sh
cd app
mise exec -- node ./scripts/search-local/cli.mts \
  --staff-accounts ~/.ontos/search-local-staff.json \
  --samples 20
```

It needs Docker (it runs `docker compose up`), so it is a developer-machine or CI-runner command, not a lane check.
Every step prints one JSON outcome per line on stdout; owner process output goes to stderr. The last line is the
summary. The process exits 0 only when every executed check passed and every timing met its budget.

## What one run does

1. **Environment** (`environment.mts`), exactly as `app/DEVELOPMENT.md` prepares a sandbox:
   `docker compose up --detach --wait ontos-db ontos-spicedb`, `pnpm env:local:ensure`, `pnpm spicedb:tls:local`,
   `pnpm db:migrate`, `pnpm local:initialize`; then `pnpm dev:shell`, `pnpm dev:<owner>` for every owner in
   `SEARCH_LOCAL_OWNERS`, `pnpm dev:outbox-worker-host` and the Commerce Search worker
   (`pnpm --filter @app/commerce-search worker:start`). It waits for each owner's topology readiness endpoint through
   the Shell origin. `--reuse-running` skips all of this and uses what is already running.
2. **Seed** (`seed.mts`), signed in as the local owner (`demo@test.com`) through the Shell, with a fresh gateway
   context per owner call and each owner's generated `execute…WithAuthorization` client. Every candidate is first
   decoded through the owner's own payload schema; a candidate the owner would refuse is never sent
   (`PayloadRefused`). Idempotency keys are run-stable. The run seeds:
   - parties: two organizations and two persons (Party Registry);
   - categories: a three-level chain (Catalog);
   - realistic products with long localized facts in `cs-CZ`, `en-GB`, `de-DE` and a category each;
   - the **worst case**: one Product with 1,000 Variants (`--worst-case-members`), each with long names and
     descriptions in three locales and four codes (an SKU renamed once and a GTIN corrected once: current and
     historical of each), so the Product carries 4,000 codes;
   - projects, published content (article, Czech variant, revision, publication);
   - a payment term, a price group, a tax rule and a market.
     Every searchable title carries a run-unique word (`alfa<token><n>`), so a run only ever asks for its own records.
3. **Access** (`staff-access.mts`), through the Shell's access administration: one role per scope shape (tenant,
   company, team) over every governed read of the current catalog snapshot, assigned to the staff accounts named in
   `--staff-accounts`; the `none` account keeps no role.
4. **Staff search** (`staff-checks.mts`): for every seeded record and every role, visible or not visible through
   `POST /shell-super-app-api/shell/search`; then **update in the same commit**: each record whose owner publishes a
   rename is renamed to `omega<token><n>` and searched at once (new title found, old title gone), and the tenant
   role's assignment is revoked and its search repeated at once (record gone). There is no polling: a corpus that
   catches up later fails. Finally the owner's staff search is timed.
5. **Storefront** (`storefront-checks.mts`): a Storefront Client token from the Shell's OAuth 2.0 endpoint, then the
   first listing that returns the run's Products (freshness from the end of seeding), the worst-case Product found by
   its current and historical SKU and GTIN, and timed listing (with facets and by worst-case code), full search and
   suggestions, each decoded with the public schemas of `@app/commerce-storefront-api-contracts/search`.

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

## Timings

`timing.mts` issues N sequential requests per class (`--samples`, default 20), each after the previous answer, with
no retries; an error counts against the class and its time is kept. Each `Timing` outcome reports `p50Ms`, `maxMs`,
`errors` and `withinBudget` against the uncached budgets of `rulings-perf.md`: listing and full search 800 ms,
suggestions 300 ms. The sequential max is a local smoke signal, not the p99 proof at 50 in flight (that is the
capacity job, P-8).

## Staff accounts file

Until Core publishes a development entrypoint that creates staff people, the accounts must already exist as members
of the Local Tenant. The file is JSON, kept outside the repository:

```json
{
  "accounts": [
    { "role": "tenant", "email": "search-tenant@test.com", "password": "…" },
    {
      "role": "company",
      "email": "search-company@test.com",
      "password": "…",
      "legalEntityId": "71000000-0000-4000-8000-000000000010"
    },
    { "role": "team", "email": "search-team@test.com", "password": "…" },
    { "role": "none", "email": "search-none@test.com", "password": "…" }
  ]
}
```

Without the file the access and role checks end in `CapabilityMissing` / `Blocked`; the owner checks still run.

## Storefront edge

The edge handlers for `search.list`, `search.full` and `search.suggestions` exist but no public route is mounted yet,
so the paths are flags: `--storefront-list-path`, `--storefront-full-path`, `--storefront-suggestions-path`
(all three), with `--storefront-origin` when the edge is not served through the Shell origin. The client is a
registered Storefront Client (`pnpm storefront:client register …`): `--storefront-client-id` and the secret in
`SEARCH_LOCAL_STOREFRONT_CLIENT_SECRET`.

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

## Owner capabilities this harness depends on that main does not publish yet

`capabilities.mts` is the single list; each step that needs one ends in `CapabilityMissing` with its key.

| Key                     | Owner                                    | Needed                                                                                                                                              |
| ----------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `freshTenant`           | core-runtime (install)                   | A development entrypoint that provisions a new Tenant with Legal Entity and owner; `local:initialize` only reconciles the fixed Local Tenant.       |
| `moduleActivation`      | core-runtime (modules) + shell-super-app | A governed route for `core.modules.change-tenant-module-state`; `local:initialize` activates only party-registry, market catalog, customer context. |
| `staffUserProvisioning` | core-runtime (identity) + shell auth     | A governed development entrypoint that creates further staff humans in a Tenant.                                                                    |
| `secondLegalEntity`     | core-runtime (identity)                  | A governed way to add a second Legal Entity, for the company-scoped "other company is not visible" checks.                                          |
| `teamCreation`          | core-runtime (access) + access admin     | A governed way to create an access Team (only membership of existing Teams is published).                                                           |
| `storefrontApplication` | storefront-registry                      | A published action client for `register-storefront-application` (the Action is registered; no client).                                              |
| `assortmentPublication` | assortment + catalog                     | A drivable way to put the seeded Products on the storefront for the market (rule + applicability over a published Catalog selection).               |
| `storefrontSearchEdge`  | commerce-storefront-api                  | A mounted public route group for `search.list` / `search.full` / `search.suggestions`.                                                              |

Present and used: `local:initialize`, Shell sign-in / composition / gateway context / staff search / access
administration, Party Registry create and update, Catalog product / variant / localized facts / SKU / GTIN /
category, Projects, Content, Payment Term Catalog, Price Group Catalog, Tax, Market Catalog, the Commerce Search
worker, and the Shell's Storefront Client token endpoint.

## Known run-time assumptions

These are owner behaviours the harness assumes and reports as `OwnerRefused` if they do not hold: a new Party is at
revision 1; a new Price Group is created against Catalog fence revision 0 (true for the first Price Group of a
Tenant, so a second run in the same Tenant is refused until `freshTenant` exists); setting localized facts does not
advance a Product's revision; publishing content does not advance its rename version.
