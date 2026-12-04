# Environment roles after the decision reversal

Project IDs, not historical display names or GitHub environment names, determine deployment targets.

| Role                                | Zerops project ID        | Current display name | Shell origin                            |
| ----------------------------------- | ------------------------ | -------------------- | --------------------------------------- |
| Stable, preserve current runtime    | `t1ljmn3DRDafgi8AuPvhdQ` | OntOS - STABLE       | `https://ontos-stage.web-revolution.cz` |
| Dev/demo, automatic delivery target | `TMULOfPyTFWAKabzFcvANQ` | OntOS - DEV          | `https://ontos.web-revolution.cz`       |

**Live project renames are DONE and verified via the Zerops API**, as confirmed in the operator handoff. This was a metadata role reversal, not permission to recreate services, reset data, rotate credentials or redeploy preserved stable. Rename verification does not prove workflow activation.

## Delivery decision and pending implementation

- Agents handle merges and pushes to `demo/sales-crm`; no new candidate/promotion orchestration is required.
- The user explicitly authorized removing the demo branch update freeze. Effective GitHub rules were read back: updates are allowed; deletion and non-fast-forward protections remain. No bypass is needed for normal pushes.
- The pending, untracked `.github/workflows/zerops-dev.yml` is intended to build and install every `demo/sales-crm` push into **OntOS - DEV**. It reuses the existing DEV config, token and bootstrap bundle in GitHub environment `sales-stable`; those legacy names do not identify the preserved stable runtime. Do not extract secrets.
- The dev config guard must allow only `TMULOfPyTFWAKabzFcvANQ` and reject the preserved stable project and `ontos-stage` origins.
- `.github/workflows/zerops-stage.yml` targets **OntOS - STABLE**. Its edited source is dispatch-only with a fixed stable target guard; the deployed workflow is disabled until that source lands. No stable dispatch has been requested or run.
- The old `.github/workflows/zerops-stable.yml` targets the project now called DEV. Retire or clearly relabel that confusing manual dispatch path; it is not the preserved stable release path.
- Dev releases retain immutable `sales-stable/` artifact tags because the existing release tools require that format. Artifact names do not determine runtime roles.

**Automatic DEV delivery and dispatch-only STABLE delivery are not yet claimed active.** Local workflow files or renamed projects alone are insufficient evidence.

## Activation acceptance

1. Land the workflow changes, remove the authorized update freeze, and verify the effective branch/workflow settings.
2. Verify stage has no push trigger and the old stable dispatch is retired or unambiguously relabeled.
3. Observe a `demo/sales-crm` push delivering to DEV; confirm the deployed revision matches the pushed SHA and public services answer.
4. Confirm preserved STABLE's services and deployed revision did not change. Names alone do not prove target isolation.

See the [tooling README](README.md) for legacy service and mail evidence boundaries.
