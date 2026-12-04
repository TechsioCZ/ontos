# OntOS application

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

## Public URLs

| Variable                          | Role                                         |
| --------------------------------- | -------------------------------------------- |
| `MODERN_PUBLIC_SITE_URL`          | Canonical origin for public SEO output       |
| `MODERN_ASSET_PREFIX`             | Preferred JS, CSS, and static-asset prefix   |
| `ULTRAMODERN_ASSET_PREFIX`        | Compatibility asset prefix                   |
| `ULTRAMODERN_PUBLIC_URL_<APP_ID>` | Per-app deployment, proof, and remote origin |

Local checks do not prove live Worker access; the live proof does:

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

## Local feature sandbox

[Locki](https://github.com/JanPokorny/locki) creates isolated development sandboxes backed by Git worktrees and containers: each feature gets its own branch, dependencies, services, database, and AI session.

```sh
uv tool install locki
locki setup
```

During setup, do not copy the entire `~/.codex` directory; it can contain large Codex worktrees.

From the primary `app/` directory, create and prepare a sandbox from `main`, then record the printed sandbox ID:

```sh
mise exec -- pnpm sandbox:new -- customer-search
```

Forward application ports from macOS, then enter the sandbox and run OntOS in another terminal (replace `1aixi9oo` with the sandbox ID):

```sh
locki pf --match 1aixi9oo 3020 4102
locki x --match 1aixi9oo
cd app
mise exec -- pnpm dev
```

Sandbox preparation (`local:initialize`) gives the local owner a Role covering every capability of the pinned access catalog. If a valid owner mutation is `DENIED`, preparation failed: rerun `mise exec -- pnpm local:initialize` (it is idempotent) and never write SpiceDB relationships or blanket grants by hand. `UNAVAILABLE` is not a denial: check that the authorization engine is reachable and the session and catalog are current. A capability added after the Role was compiled stays denied until it is adopted through Access administration (Novinky).

Preparation does not enrol the `core.media.integrity` system Principal. With the applications running and an active Application Composition source configured, run `mise exec -- pnpm local:enrol-integrity` once.

Remove a sandbox when it is no longer needed (Locki refuses while uncommitted changes exist). Delete the shared Locki VM only when its containers, images, volumes, and caches are no longer needed:

```sh
locki rm --match 1aixi9oo --branches
locki vm delete
```

Prepared environment:

- Login: `demo@test.com`
- Password: `password1234`
- Tenant: `Local Tenant`
- Legal entity: `Local Legal Entity`
