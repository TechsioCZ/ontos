# Development

## Branches

`main` is the canonical development branch and pull-request target; do not start new work from `develop`. Promote releases from `main` to the protected `stage` branch.

## Locki

[Locki](https://github.com/JanPokorny/locki) creates isolated development sandboxes backed by Git worktrees and containers: each feature gets its own branch, dependencies, services, database, and AI session.

```sh
uv tool install locki
locki setup
```

During setup, do not copy the entire `~/.codex` directory; it can contain large Codex worktrees.

## Feature sandbox workflow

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

Start the Shell and Party Registry processes before exercising engagement-profile writes.

Sandbox preparation (`local:initialize`) gives the local owner a Role covering every capability of the pinned access catalog. If a valid owner mutation is `DENIED`, preparation failed: rerun `mise exec -- pnpm local:initialize` (it is idempotent) and never write SpiceDB relationships or blanket grants by hand. `UNAVAILABLE` is not a denial: check that the authorization engine is reachable and the session and catalog are current. A capability added after the Role was compiled stays denied until it is adopted through Access administration (Novinky). See [Granular Authorization](docs/architecture/AUTHORIZATION.md).

Preparation does not enrol the `core.media.integrity` system Principal. With the applications running and an active Application Composition source configured, run `mise exec -- pnpm local:enrol-integrity` once; see [Core Media](docs/architecture/CORE_MEDIA.md).

Stage accounts are bootstrapped only as an authorized operator action, never during startup, migration, sandbox preparation or automatic deployment; follow [Stage accounts bootstrap](docs/architecture/DEPLOYMENT.md#stage-accounts-bootstrap).

Remove a sandbox when it is no longer needed (Locki refuses while uncommitted changes exist). Delete the shared Locki VM only when its containers, images, volumes, and caches are no longer needed:

```sh
locki rm --match 1aixi9oo --branches
locki vm delete
```

## Prepared environment

- Login: `demo@test.com`
- Password: `password1234`
- Tenant: `Local Tenant`
- Legal entity: `Local Legal Entity`
