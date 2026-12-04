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
| Asynchronous consumers                                | [Outbox Worker Architecture](docs/architecture/OUTBOX_WORKERS.md)                                                   |
| Pages, APIs, components, search, reports, and workers | [Module Entrypoints](docs/architecture/MODULE_ENTRYPOINTS.md)                                                       |
| Deployment contracts and module identity              | [Module Manifests](docs/architecture/MODULE_MANIFESTS.md)                                                           |
| Commerce surfaces                                     | [Commerce Application Boundaries](docs/architecture/COMMERCE_APPLICATIONS.md)                                       |
| Shared Party identity and operational boundaries      | [Party Registry](docs/architecture/PARTY_REGISTRY.md)                                                               |
| Entities versus value objects                         | [Value Objects](docs/architecture/VALUE_OBJECTS.md)                                                                 |
| Deployment and release work                           | [Deployment Playbook](docs/architecture/DEPLOYMENT.md)                                                              |
| Core Media files, byte transfer and Current V1        | [Core Media](docs/architecture/CORE_MEDIA.md)                                                                       |
| Frontend work, including Figma                        | [Frontend Architecture](docs/frontend/FRONTEND.md)                                                                  |
| ARES provider lookup and Party application            | [ARES reference](docs/integrations/ares.md) and [Party Registry](docs/architecture/PARTY_REGISTRY.md)               |
| Quality reports and their blocking policy             | [Quality audits](docs/quality-audit.md)                                                                             |

## Rules

- Use Effect for application behavior, I/O, resource management, concurrency, dependencies, BFF contracts and clients, schemas, and expected failures. Pure synchronous transformations and reusable presentation may stay plain TypeScript or React.
- Model expected failures as tagged Effect errors; never collapse one into a string.
- Frontends call only the owning MicroVertical's generated Effect BFF client. Run an Effect at the framework edge without erasing its typed failure channel.
- Prefer direct values and typed references over stringly typed metadata. Reuse existing concepts and files; add an abstraction only for a concrete reuse case.
- Infrastructure and architecture files may be created directly when no generator applies.
- Keep third-party HTTP adapters private to their owner, with provider schemas, typed failures and business mapping; use the generated Effect `HttpClient` service as the test seam.
- Every protected surface asks the one Core gate (`AccessDecisionService`); do not add an unconfigured allow path or a second permission check.
- Client `baseUrl` overrides are trusted application or test configuration, never request, form, query-string or tenant-controlled input: payload data must not choose where an assertion is sent.
- Use the mise-managed toolchain; do not reintroduce Corepack or alternate pnpm aliases. The exact `typescript` peer and the scaffold's `@typescript/native` validation are required by the UltraModern tools; do not alias or remove them.

## Codesmith

`package.json#scripts` is the command source of truth. Inspect flags with `mise exec -- pnpm <script> -- --help` before generating.

Create a new full-stack MicroVertical with the workspace-pinned binary (never an unversioned `pnpm dlx`), then generate its module contract before its business artifacts:

```sh
mise exec -- pnpm exec modern-js-create <vertical> --vertical
```

Prepare an existing MicroVertical once before its BFF accepts Shell-user Action calls:

```sh
mise exec -- pnpm scaffold:microvertical-action-boundary -- --vertical <vertical>
```

Generated files and registration slots are the starting point and may then be adapted.

## Sources of truth

| Fact                                    | Source                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Workspace packages and scripts          | `package.json`, `pnpm-workspace.yaml`                                                          |
| Node and pnpm versions                  | `.mise.toml`, `package.json#packageManager`                                                    |
| Framework release and package aliases   | `pnpm-workspace.yaml#catalogs.ultramodern` and the installed generator's `release-cohort.json` |
| Deployments, remotes, ports, and owners | `topology/` and generated ownership metadata                                                   |
| Agent skill sources and install target  | `.agents/skills-lock.json` and its bootstrap script                                            |
| CI and artifact proof                   | `../.github/workflows/ultramodern-workspace-gates.yml`                                         |
| Local database defaults                 | `.env.example`, Compose configuration, and database scripts                                    |

Where source files describe the same contract they must agree; a mismatch is a generator or validation defect.

## Public output

Routes are private and non-indexable unless their colocated `route.meta.ts` marks them `public && indexable`. JSON-LD is explicit, never inferred. Generated public files belong in `dist/public` and `.output/public`, not in hand-authored source directories.

| Variable                          | Role                                         |
| --------------------------------- | -------------------------------------------- |
| `MODERN_PUBLIC_SITE_URL`          | Canonical origin for public SEO output       |
| `MODERN_ASSET_PREFIX`             | Preferred JS, CSS, and static-asset prefix   |
| `ULTRAMODERN_ASSET_PREFIX`        | Compatibility asset prefix                   |
| `ULTRAMODERN_PUBLIC_URL_<APP_ID>` | Per-app deployment, proof, and remote origin |

Do not bake absolute localhost URLs into production asset configuration. `MODERN_PUBLIC_SITE_URL` is SEO-only, never an asset-prefix fallback; when it is unset, output stays non-public. Local checks do not prove live Worker access; the live proof does:

```sh
ULTRAMODERN_PUBLIC_URL_SHELL_SUPER_APP=https://shell-super-app.example.workers.dev \
  mise exec -- pnpm cloudflare:proof --require-public-urls
```

## Local database

`.env.example`, Compose, Drizzle journals, and database scripts own local role and connection details. For an existing volume, set the required URLs outside source control, then run:

```sh
mise exec -- pnpm env:local:ensure
mise exec -- pnpm db:migrate
mise exec -- pnpm db:verify
```

`env:local:ensure` adds the missing per-role database URLs (Shell gateway issuer, Party Registry and its worker) from a loopback `DATABASE_URL` and never overwrites a value; `db:migrate` creates the roles.

## Validation

While editing, use `mise exec -- pnpm check:local --scope <scope>` (`--dry-run` lists the scopes' commands). Focused success is not completion evidence: before completion run the task's tests and

```sh
mise install
mise exec -- pnpm install
mise exec -- pnpm check
```

On a machine with less than 32 GB of memory, run `mise exec -- pnpm check --concurrency 2`. Run `mise exec -- pnpm build` when build output, routes, public surfaces, Module Federation, deployment artifacts, or runtime bundling changed. Installation does not format source; run `mise exec -- pnpm exec oxfmt <edited-files>`, and do not disable lifecycle scripts globally.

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
