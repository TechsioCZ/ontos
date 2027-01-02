# OntOS application

> [!IMPORTANT] Read [Development](./DEVELOPMENT.md) before feature work. Use an isolated Locki sandbox and treat `app/` as the application root.

## Read by trigger

Read this guide, then only the rows that govern the task.

| Concern                                               | Current authority                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| MicroVertical seams, BFFs, and staff identity         | [MicroVertical Architecture](docs/architecture/MICROVERTICALS.md)                                                   |
| State-changing operations                             | [Action Execution](docs/architecture/ACTIONS.md)                                                                    |
| Typed failures and HTTP responses                     | [Effect Error and HTTP Contracts](docs/architecture/ERRORS.md)                                                      |
| Access declarations, roles, approvals, and agents     | [Granular Authorization](docs/architecture/AUTHORIZATION.md)                                                        |
| PostgreSQL ownership and governed access              | [Database Architecture](docs/architecture/DATABASE.md) and [Governed Data Access](docs/architecture/DATA_ACCESS.md) |
| Security alert rules, delivery and dry run            | [Security Alerts](docs/architecture/SECURITY_ALERTS.md)                                                             |
| Drizzle cohort, migration layout, and re-proof steps  | [Drizzle v1 Upgrade](docs/architecture/DRIZZLE_V1_UPGRADE.md)                                                       |
| Asynchronous consumers                                | [Outbox Worker Architecture](docs/architecture/OUTBOX_WORKERS.md)                                                   |
| Email transport and the Communications handoff to it  | [Messaging Adapter](docs/architecture/MESSAGING_ADAPTER.md)                                                         |
| Pages, APIs, components, search, reports, and workers | [Module Entrypoints](docs/architecture/MODULE_ENTRYPOINTS.md)                                                       |
| Tracing, request events, metrics and Maple            | [Effect telemetry and Maple](docs/architecture/OBSERVABILITY.md)                                                    |
| Deployment contracts and module identity              | [Module Manifests](docs/architecture/MODULE_MANIFESTS.md)                                                           |
| Commerce surfaces                                     | [Commerce Application Boundaries](docs/architecture/COMMERCE_APPLICATIONS.md)                                       |
| Storefront API edge, inbound OAuth2, customer handoff | [Commerce Storefront API](docs/architecture/COMMERCE_STOREFRONT_API.md)                                             |
| Calling the Storefront API from a storefront backend  | [Commerce Storefront API for storefront backends](docs/architecture/COMMERCE_STOREFRONT_API_CONSUMER.md)            |
| Commerce autocomplete handoff to D25 and D26/H        | [Commerce autocomplete handoff](docs/architecture/search/AUTOCOMPLETE_HANDOFF.md)                                   |
| Shared Party identity and operational boundaries      | [Party Registry](docs/architecture/PARTY_REGISTRY.md)                                                               |
| Entities versus value objects                         | [Value Objects](docs/architecture/VALUE_OBJECTS.md)                                                                 |
| Deployment and release work                           | [Deployment Playbook](docs/architecture/DEPLOYMENT.md)                                                              |
| Core Media files, byte transfer and Current V1        | [Core Media](docs/architecture/CORE_MEDIA.md)                                                                       |
| Content texts, publication, selection and signals     | [Content](docs/architecture/CONTENT.md)                                                                             |
| Content readiness of other owners, per operation      | [Content readiness matrix](docs/architecture/CONTENT_READINESS.md)                                                  |
| Content gaps, owners, decisions and approvals         | [Content gap register](docs/architecture/CONTENT_GAPS.md)                                                           |
| Content consumers D24 to D28                          | [Content handoff](docs/architecture/CONTENT_HANDOFF.md)                                                             |
| Channel Publication documents and public serving      | [Channel Publication](docs/architecture/CHANNEL_PUBLICATION.md)                                                     |
| Channel Publication open items and owner contracts    | [Channel Publication gap register](docs/architecture/CHANNEL_PUBLICATION_GAPS.md)                                   |
| Channel Publication operator operations               | [Channel Publication backend handoff](docs/architecture/CHANNEL_PUBLICATION_HANDOFF.md)                             |
| Channel Publication launch and migration facts        | [Channel Publication migration handoff](docs/architecture/CHANNEL_PUBLICATION_MIGRATION_HANDOFF.md)                 |
| Channel Publication after a database restore          | [Channel Publication restore runbook](../docs/runbooks/channel-publication-restore.md)                              |
| Frontend work, including Figma                        | [Frontend Architecture](docs/frontend/FRONTEND.md)                                                                  |
| ARES provider lookup and Party application            | [ARES reference](docs/integrations/ares.md) and [Party Registry](docs/architecture/PARTY_REGISTRY.md)               |
| Symmy ERP sender API for Akros (`/api/symmy/v1/docs`) | [Symmy Akros operator steps](docs/integrations/symmy-akros-operator.md)                                             |
| Resend capability limits and unresolved sends         | [Resend](docs/integrations/resend.md)                                                                               |

Read a specification only when the task or GitHub issue names it. A specification with `status: done`, `status: complete`, or `status: superseded` is historical implementation evidence, not current guidance. Do not browse `specs/` for background.

## Non-negotiable rules

- Use Effect for application behavior, I/O, resource management, concurrency, dependencies, BFF contracts and clients, schemas, and expected failures. Pure synchronous transformations and reusable presentation may stay plain TypeScript or React.
- Model expected failures as tagged Effect errors. Do not throw, reject a Promise, return an untyped error object, or collapse an expected failure into a string.
- Preserve strict independently deployable MicroVertical seams. Never import another deployment's private manifest, registration, table, handler, repository, route, migration, fixture, or test.
- Frontends call only the owning MicroVertical's generated Effect BFF client. Run an Effect at the framework edge without erasing its typed failure channel.
- All public writes and governed reads pass through Core-owned operation lifecycles. Tenant/system entrypoint scope and legal-entity scope are independent; invalid or indeterminate context fails closed before private code resolves.
- Prefer direct values and typed references over stringly typed metadata. Reuse existing concepts and files; add an abstraction only for a concrete reuse case.
- Business handlers receive owner-local transaction-scoped services, never a raw database executor.
- Start supported business artifacts with Codesmith. If a category has no approved generator or gateway, extend or approve that boundary before creating the artifact.
- Infrastructure and architecture files may be created directly when no generator applies.
- Keep third-party HTTP adapters private to their owner. Define provider schemas, typed failures, request construction, resilience, diagnostics, and business mapping; use the generated Effect `HttpClient` service as the test seam.
- Run pnpm commands from `app/` through `mise exec -- pnpm`. Install dependencies with `mise run deps`; this task caps pnpm importer workers to reduce APFS clone contention without limiting lint or build concurrency.

## Codesmith

`package.json#scripts` is the command source of truth. Inspect supported flags with `mise exec -- pnpm <script> -- --help` before planning or generating.

```sh
mise exec -- pnpm run
mise exec -- pnpm <scaffold-script> -- --help
```

Create a new full-stack MicroVertical with the workspace-pinned `@modern-js/create` binary:

```sh
mise exec -- pnpm exec modern-js-create <vertical> --vertical
```

Then generate its MicroVertical module contract before its business artifacts. Generated files and registration slots are the required starting point and may then be adapted. The same rule applies to delegated work. Do not replace the pinned binary with an unversioned `pnpm dlx` invocation.

## Sources of truth

| Fact                                    | Source                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Workspace packages and scripts          | `package.json`, `pnpm-workspace.yaml`                                                          |
| Node and pnpm versions                  | `.mise.toml`, `package.json#packageManager`                                                    |
| Framework release and package aliases   | `pnpm-workspace.yaml#catalogs.ultramodern` and the installed generator's `release-cohort.json` |
| Deployments, remotes, ports, and owners | `topology/` and generated ownership metadata                                                   |
| Agent skill sources and install target  | `.agents/skills-lock.json` and its bootstrap script                                            |
| CI gates                                | `../.github/workflows/ultramodern-workspace-gates.yml`                                         |
| Stage delivery                          | `../.github/workflows/zerops-stage.yml` and `topology/stage-edge.json`                         |
| Local database defaults                 | `.env.example`, Compose configuration, and database scripts                                    |

Do not cache current versions, vertical inventory, generated fields, or package-source strategy in prose. Where source files describe the same contract, they must agree; a mismatch is a generator or validation defect, not a choice for documentation to resolve. Standalone Node scripts and shared build configuration have their own TypeScript projects (`scripts/tsconfig.json` and `packages/shared-contracts/tooling/tsconfig.json`), so framework application globals cannot contaminate their HTTP or environment types. Use the mise-managed toolchain; do not reintroduce Corepack or alternate pnpm aliases. Run `mise exec -- pnpm typecheck` for the Effect-patched tsrs build. For a single project, use `mise exec -- pnpm exec ultramodern-create ultramodern typecheck --project <tsconfig>`. `mise exec -- pnpm lint` runs Oxlint’s type-aware rules on tsrs, then runs the five project-scoped Effect diagnostic checks through the same Rust binary’s native diagnostics protocol and runs UltraModern semantic lint. Effect warnings and errors both fail these project checks.

`mise exec -- pnpm typecheck:repo --base <full-commit-sha>` checks every tracked TypeScript and JavaScript input, including tests, tools, unowned files and lint fixtures, using the project references and an isolated incremental cache. CI supplies the planner’s exact base: reviewed correctness failures block anywhere in live code, and TypeScript errors and selected Effect diagnostics also block on added lines. Omitting `--base` runs only the global policy. This is additional to the release build and lint gates, not a replacement for them.

`mise exec -- pnpm typecheck:audit` runs every non-deprecated Effect rule and checks library declarations separately. Findings are advisory; compiler crashes, missing projects and failed TypeScript or Effect controls invalidate the run. Both commands publish the inventory, diagnostic counts and complete compiler log under `.codex/reports/typecheck-{focused,maximum}/`. Deliberately invalid lint examples and dependencies are counted separately from live code.

The `typescript` dependency in the root and delivery units is not a second typecheck command: the installed `@modern-js/ultramodern-app-tools` declares it as an exact peer, and `rsbuild-plugin-dts` resolves its version from the build project. Fresh UltraModern scaffolds additionally use `@typescript/native/{ast,sync}` in the generator’s architecture validation. tsrs exposes `tsrs/{ast,sync}`, not those package identities; do not alias the peer or remove the scaffold validation.

## Private-first routes and public output

Generated routes are private and non-indexable by default. Colocated `src/routes/**/route.meta.ts` files own route metadata; `ultramodern-create ultramodern routes-generate` derives `src/routes/ultramodern-route-metadata.ts` from them, and the build derives public output. A route emits discovery output only when metadata explicitly marks it `public && indexable`. JSON-LD is explicit, never inferred, and uses the generated helpers for supported schema types. Dynamic public routes may provide a Node-safe `route.sitemap.mjs`. Generated public files belong in `dist/public` and `.output/public`, not hand-authored source directories.

Use [Frontend Architecture](docs/frontend/FRONTEND.md) for user-facing behavior and [Module Entrypoints](docs/architecture/MODULE_ENTRYPOINTS.md) for governed page resolution, dynamic parameters, and lazy remote loading.

## Local database

`.env.example`, Compose, Drizzle journals, and database scripts own local role and connection details. Never read `.env`. For an existing volume, set the required URLs outside source control, then run:

```sh
mise exec -- pnpm db:bootstrap-runtime-role
mise exec -- pnpm db:migrate
mise exec -- pnpm db:verify
```

Party Registry, Assortment and the Shell gateway issuer connect with their own PostgreSQL roles. More keys sit next to `DATABASE_URL`: `SHELL_GATEWAY_ISSUER_DATABASE_URL`, `PARTY_REGISTRY_DATABASE_URL`, `PARTY_REGISTRY_WORKER_DATABASE_URL`, `ASSORTMENT_DATABASE_URL` and `ASSORTMENT_WORKER_DATABASE_URL`. `mise exec -- pnpm env:local:ensure` adds any missing ones from a loopback `DATABASE_URL`, with user and password equal to the role name, and never overwrites a value. `db:migrate` creates the roles. To check every identity against the checked-in grant manifest, run `mise exec -- pnpm database-trust:audit`.

Each owner keeps its own schema, migration journal, and verifier. See [Database Architecture](docs/architecture/DATABASE.md) and [Database Trust Boundaries](docs/architecture/DATABASE_TRUST_BOUNDARIES.md).

## Public URLs

| Variable                          | Role                                       |
| --------------------------------- | ------------------------------------------ |
| `MODERN_PUBLIC_SITE_URL`          | Canonical origin for public SEO output     |
| `MODERN_ASSET_PREFIX`             | Preferred JS, CSS, and static-asset prefix |
| `ULTRAMODERN_ASSET_PREFIX`        | Compatibility asset prefix                 |
| `ULTRAMODERN_PUBLIC_URL_<APP_ID>` | Per-app deployment and remote origin       |

Do not bake absolute localhost URLs into production asset configuration. Shell assets resolve `MODERN_ASSET_PREFIX`, then `ULTRAMODERN_ASSET_PREFIX`, then origin-relative `/`. Module Federation remotes use the same prefix precedence, then their configured per-app origin. `MODERN_PUBLIC_SITE_URL` is SEO-only and never an asset-prefix fallback. When it is unset, local and preview output remains non-public. App-specific public URL keys are generated from topology; hyphens become underscores and letters become uppercase.

Stage runs on Zerops through `../.github/workflows/zerops-stage.yml`; the Cloudflare Worker release
pipeline has been removed. See [Deployment](docs/architecture/DEPLOYMENT.md#stage-on-zerops) for stage
builds, delivery, live verification, and rollback gates. Local checks do not prove live deployment access.

## Strict Effect API

Generated HTTP APIs use one direct topology:

- contract: `shared/api.ts`;
- runtime entry: `api/index.ts`;
- browser clients: `src/api/*-client.ts`;
- Modern configuration: Effect runtime with `strictEffectApproach: true`.

Codesmith-generated module API, search-provider, and report clients construct their typed clients through `makeGovernedEffectBffClient` from `@app/shared-contracts/client-runtime`. The generated owner wrapper still imports its owner-local API contract, acquires a fresh audience-scoped assertion from its owner-local operation gateway for every attempt, and supplies the bearer authorization and correlation headers explicitly. If validation reports a governed client-runtime failure, restore that shared factory import and rerun the governing scaffold instead of recreating low-level framework client or HTTP request transforms.

A MicroVertical's own API client (`src/api/*-client.ts`) calls the native `makeEffectHttpApiClient(<owner contract>Api, options)` directly, because `api:check` proves only native factory calls on the owner's own contract. Build its options with `makeEffectBffClientOptions` from `@app/shared-contracts/client-runtime`, which carries the owner prefix, operation context, locale, traceparent, and transport headers; do not wrap the native factory.

Generated report descriptor `label`, `dimensions` and `accessFiltering` are owner-adaptable presentation and report shape metadata. Reruns preserve these adaptations but keep the generated descriptor identity, owning module, and resource types fixed.

Client `baseUrl` overrides are trusted application/test transport configuration, never request, form, query-string, or tenant-controlled input. Callers supplying an override are responsible for selecting the owning BFF destination; payload data must not choose where an assertion is sent.

Do not add legacy nested API paths, Hono server imports, raw handlers, manual body parsing, manual `Response` construction, or generic JSON schemas in API modules. `api:check`, type checking, and linting enforce the boundary. Staff authentication and service identity remain Shell/Core capabilities; use [MicroVertical Architecture](docs/architecture/MICROVERTICALS.md) rather than duplicating those contracts here.

Prepare an existing MicroVertical once before its BFF accepts Shell-user Action calls:

```sh
mise exec -- pnpm scaffold:microvertical-action-boundary -- --vertical <vertical>
```

For an older generated workspace, inspect and run the repository-owned migration wrapper, then validate the API and workspace contracts:

```sh
mise exec -- pnpm migrate:strict-effect -- --help
mise exec -- pnpm migrate:strict-effect -- <supported-arguments>
mise exec -- pnpm api:check
mise exec -- pnpm contract:check
```

Do not copy a generator release into prose or add compatibility shims around source that still needs migration.

## Protected-entrypoint authorization

Codesmith-generated entrypoint descriptors carry exactly one authorization classification for Actions, reads, pages, public components, APIs, search providers, reports, and Workers. Repository checks reject a missing or invalid classification and a protected entrypoint without an `accessDeclaration` or `accessWorkload`. Every protected surface asks the same Core gate (`AccessDecisionService`); do not add an unconfigured allow path or a second permission check. The focused contracts live in [Granular Authorization](docs/architecture/AUTHORIZATION.md), [Actions](docs/architecture/ACTIONS.md), and [Module Entrypoints](docs/architecture/MODULE_ENTRYPOINTS.md).

Use the source-owned catalog commands:

```sh
mise exec -- pnpm authorization:inventory:check
mise exec -- pnpm authorization:catalog:report
mise exec -- pnpm test:scripts
```

The catalog report is a review artifact, not runtime policy. It lists every declaration, field group and review finding the installed modules carry; a missing or invalid declaration fails the check.

## Validation

For quality reports and their explicit blocking/advisory policy, see [Quality audits](docs/quality-audit.md). Run `mise exec -- pnpm quality:check` from this directory to produce a fresh full report and enforce the gate. `quality:audit` alone produces reports without rejecting Knip findings; `quality:audit:gate` applies the blocking checks to that report. All code-quality findings are advisory; missing, malformed, or incomplete reports still fail report validation. The separate Quality Audit workflow owns this analysis; `pnpm check` does not rerun it. Upstream Effect TSGo, Ultracite, and custom Oxlint enforcement are unchanged.

Use the explicit local feedback scopes instead of repeatedly running the aggregate gate while editing:

```sh
mise exec -- pnpm check:local --scope quality
mise exec -- pnpm check:local --scope scripts
mise exec -- pnpm check:local --scope generation
mise exec -- pnpm check:local --scope tooling
mise exec -- pnpm check:local --scope lint-rules
mise exec -- pnpm check:local --scope unit
mise exec -- pnpm check:local --dry-run
```

Scopes run existing package scripts; they do not infer impacted packages or replace the full gate.
No scope means `full`, which runs `pnpm check`; an unknown scope fails rather than silently skipping
validation. `pnpm check` runs module contract generation first, then the remaining lanes with at most
four steps running at once by default. It prints each step's output when it finishes. A failed step stops its lane,
but the other lanes continue, and the summary names each failed step. On a machine with less than 32 GB
of memory, run `mise exec -- pnpm check --concurrency 2`.

`pnpm check` does not run CI's Repository Tooling gate; `--scope tooling` runs its exact commands
(`test:scripts`, `module-entrypoints:check`, `test:generation`). Use existing
package-filtered tests for more focused application feedback. `--dry-run` prints the selected commands and the CI gates
the full scope leaves out without running anything; it is not validation.

Installation bootstraps agent skills but does not format source. Format deliberately with
`mise exec -- pnpm exec oxfmt <edited-files>` or `mise exec -- pnpm format`; CI and the full gate
use `format:check`. Do not disable lifecycle scripts globally as a substitute for this separation.

The finance-billing POHODA export tests validate their generated documents against the official
STORMWARE dataPack 2.0 schemas, which the repository does not redistribute. Provision the pinned copy
once with `mise exec -- pnpm provision:pohoda-xsd`; the tests read
`app/node_modules/.cache/pohoda-xsd/version_2` (or `POHODA_XSD_DIR`) and fail, never skip, when it is
absent.

Run focused tests first. Before completion, run the required task commands and the repository gate:

```sh
# In each fresh worktree, from app/ (including before the first commit):
mise run deps
mise exec -- pnpm check
```

Run `mise exec -- pnpm build` when build output, routes, public surfaces, Module Federation, deployment artifacts, or runtime bundling changed.

## Troubleshooting

| Symptom                      | First source or check                                                           |
| ---------------------------- | ------------------------------------------------------------------------------- |
| Toolchain mismatch           | `.mise.toml`, `package.json#packageManager`, then `mise install`                |
| Package cohort mismatch      | `pnpm-workspace.yaml`, installed generator cohort, then a frozen install        |
| Old API path                 | `mise exec -- pnpm api:check`                                                   |
| Type, lint, or contract fail | Run the matching primitive script from `package.json` before the aggregate gate |
| Missing public URL           | The app key in `topology/reference-topology.json`                               |
| Asset or CSS 404             | Rebuild and inspect emitted asset paths; do not hardcode URLs                   |
| Federation failure           | Build host and remote, then verify each configured `mf-manifest.json`           |
| Deployment or rollback issue | [Deployment Playbook](docs/architecture/DEPLOYMENT.md)                          |
