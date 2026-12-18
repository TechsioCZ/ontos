# D27 integration with merged D25

Status: in progress, 2026-12-17. Base: `main` at `3501eef8d23e8f3107ca614a0be582fd34de55f3`.

This continuation supersedes the blanket statement in the 2026-12-15 evidence that Registry address Reads are absent. It does not regrade any row to an integrated PASS.

## Delivered adapter work

- D27 calls the OntOS Registry's governed `storefront-addresses` Read for profile, target and inventory. The address-reader workload and a live application-specific PUBLICATION grant are both required.
- Language and scope confirmation use live profile facts. Canonical and inventory answers reject foreign identity, changed profile/address revision, unclaimed hosts and malformed or foreign continuation positions. Confirmed zero requires a complete stable traversal; failure cannot certify zero.
- The profile-poll position binds Tenant, application and Channel. A changed revision invalidates the whole application; lost positions request reconciliation. Silence is never public eligibility evidence.
- Registry inventory is a reservation inventory. Public eligibility remains the separate decision of Content and Assortment.
- Local initialization now includes Channel Publication in its activated contracts, so its permissions are present in the initial catalog.

## ADR-0041

The merge retains main's localized page/resource operations. D27's public B2B price and availability operations compose their owner calls in `commerce-storefront-api/api/application/read-products.ts`; HTTP handlers dispatch and map their responses. An independently requested quote or availability remains one operation. This does not certify the old reference Storefront flow as a completed exact-offer page operation.

## Remaining acceptance work

1. Exact offer URLs: the published Registry contract supports Product and Variant destinations, but does not state the complete offer intent (quantity, Unit, package revision, Market and seller). The reference Storefront supports Variant deep links and obtains a changed quantity through a purchase request header; a bare anonymous page defaults to one. `SiteScopesPort.offerAddress` therefore remains unavailable rather than inventing parameters. The owner contract and rendering operation must be extended together and verified with anonymous page agreement.
2. Joint real-owner sitemap/feed publication, host/language withdrawal and restore evidence has not been produced. Adapter unit tests and PostgreSQL lifecycle tests are not substitutes for this acceptance.
3. Approved retention rule versions and Controller decisions are operational prerequisites. Test values must not be presented as approved production rules.

The current operation-by-operation status is in [the contract matrix](../../architecture/CHANNEL_PUBLICATION_GAPS.md#owner-contract-matrix-1722). No issue is closed by this continuation.

## Validation in the Locki sandbox

- Workspace typecheck: passed after the final adapter and dependency changes.
- D27 unit suite: 764 tests passed. Registry unit suite: 99 passed. Storefront API focused localized-resource and public B2B route tests: 40 passed. Storefront API contract package: 236 passed. Local initialization: 10 passed.
- D27 integration in an owned empty database: 229/230 passed. The recipient-key collision scenario returned no stored collision reason. Its 11-test file passed on a focused rerun with a stronger assertion requiring the collision outcome; the initial intermittent failure is not considered resolved by that rerun.
- Focused lint, i18n boundaries, repository policy, API boundaries, module contract validation, module-entrypoint boundaries, current authorization-catalog verification and formatting passed. The final dependency audit reports zero findings.
- The complete gate did not pass: full lint and API checking crashed with exit code 139, while some checks and Lefthook could not execute the Git forms excluded by Locki's Git proxy. Three lint-rule tests also require `/usr/bin/git`, which is absent in the sandbox.
- D27 compilation and generated contract succeeded; the release-envelope step refused the sandbox's `workspace` source revision. No release or deployment was produced.
- Locki hook compatibility was repaired with read-only Git forms, indexed-file-only formatter staging and container-local tool/cache paths. The normal commit passed all enabled pre-commit hooks: format, lint (883 files, zero findings), semantic lint (884 files across 44 projects, zero findings). No hook was disabled. The pull request remains unmerged; its checks are the current CI acceptance record.
