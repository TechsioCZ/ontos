# Commerce Search operations: what is stored and for how long

D26 / H6 ([#1709](https://github.com/TechsioCZ/ontos/issues/1709)). The Product Owner chose H-QUERY-RETENTION A:
Commerce Search stores no customer search query, no query history and no hash or other stand-in for one. A query is
used only while its request runs. Operational metadata that Search does keep follows the
[Privacy contract](../../../../docs/contexts/privacy/CONTEXT.md#retention-and-disposition). Privacy sets a Retention
Rule for one exact Record Content Scope and purpose, and "no generic module/table/Tenant/whole-person retention period
is inferred". So this page lists what is kept, for which purpose and whose data it is. It does not invent retention
periods.

`tests/unit/query-retention.test.ts` checks this page against the code. Every `commerce_search` table must be listed
below, and no Commerce Search read or action may record a query hash.

## Where a customer query goes

| Place                                          | What happens to the query                                                                                                                                                                                                                                                        | Proof                                                                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storefront edge to Search                      | The query is sent only in the JSON body, never in a URL, header, correlation ID or log ([OVERVIEW](../../../docs/architecture/search/OVERVIEW.md)).                                                                                                                              | ADR-0034                                                                                                                                          |
| Core read evidence (`core.data_access_events`) | The storefront reads (`storefront-product-search`, `storefront-search`, `storefront-search-suggestions`) and `guest-preview` have evidence capture `none`, so no row is written, not even a `query_hash`. No Commerce Search read or action uses `hash_only`.                    | `module-foundation.test.ts`, `query-retention.test.ts`, `scripts/tests/commerce-search-discovery-no-history.test.mts`, H6-01 integration scenario |
| Commerce Search tables                         | The query path reads, never writes. No table has a column for query text, terms, hashes or history.                                                                                                                                                                              | `database-schema-contract.test.ts` ("does not define retention columns for queries…"), table list below                                           |
| Core search corpus                             | Holds only indexed owner content. A query is planned and run in one snapshot, and nothing about it is written.                                                                                                                                                                   | Core `search/query-runtime.ts`                                                                                                                    |
| Continuation cursor                            | Kept by the caller, not by Search. It is encrypted and HMAC-bound, carries an encrypted request digest (never the text), and expires after at most 5 minutes (`MAX_DISCOVERY_CURSOR_AGE_MS`).                                                                                    | `query-cursor.test.ts`                                                                                                                            |
| Process memory                                 | The fast-path memo is keyed by Tenant, seller, storefront, channel, language, market, company and registration. It never uses the query, and an admission is reused for at most 60 s. Search answers are never cached.                                                           | `src/query/fast-path.ts`                                                                                                                          |
| Logs                                           | One `Commerce Search guest timing` line per verified storefront relay, holding correlation ID, operation, per-phase milliseconds and call counts. Each `storefront-read-failure <correlationId> <stage>` warning holds only those two values. Neither has query text or results. | `guest-timing.test.ts`                                                                                                                            |

A query a staff member types into the preview (`guest-preview`) is handled the same way. It is a test input, not
customer history, and is not stored either.

## What Search stores

Every Commerce Search table, the data in it, and how long it is kept. "Staff actor" means the `principal_id` of the
staff member or workload that ran a governed action. It is pseudonymous personal data of staff, never of shoppers. No
table holds a shopper's identity, query or session.

| Table                                           | What it holds                                                                                                            | Purpose                                                          | Kept for                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `commerce_search.gateway_assertion_redemptions` | Issuer, audience, assertion ID and expiry of a redeemed gateway assertion. No Tenant, person or query.                   | Replay protection                                                | Deleted by the sweep once `expires_at` + 30 s clock skew + 5 s redemption timeout has passed. It runs every minute in batches of 1,000. |
| `commerce_search.configuration_heads`           | One row per Tenant with the draft and active generation counters.                                                        | Compare-and-set of configuration                                 | As long as the Tenant exists.                                                                                                           |
| `commerce_search.configuration_sections`        | Option, Lexicon and Merchandising bodies that staff entered. Admin input, not customer queries.                          | Configuration content                                            | Immutable and never deleted. Rollback and retired-rule protection depend on it.                                                         |
| `commerce_search.configuration_revisions`       | Section fingerprints, edited target and section, staff actor, invocation and time.                                       | Configuration history                                            | Immutable and never deleted.                                                                                                            |
| `commerce_search.configuration_validations`     | Outcome, problems and warnings about the configuration, its basis, staff actor and time.                                 | Configuration history                                            | Immutable and never deleted.                                                                                                            |
| `commerce_search.configuration_activations`     | Generation chain: operation, revision, validation, source, staff actor and time.                                         | Configuration history and rollback                               | Immutable and never deleted.                                                                                                            |
| `commerce_search.lexicon_rule_retirements`      | Retired Lexicon rule ID, the activation that retired it, staff actor and time.                                           | Retired rules never come back after rollback or recovery (#1703) | Immutable and must never be deleted.                                                                                                    |
| `commerce_search.discovery_slices`              | Tenant, seller, storefront, channel, language, market, subject class and the B2B company (`counterparty_id`) of a slice. | Projection scope                                                 | Retired in place (`retired_at`) and never deleted.                                                                                      |
| `commerce_search.slice_lanes`                   | Lane state, Catalog and policy basis, coverage digests, Core revisions and validity times.                               | Projection serving and recovery                                  | Retired in place and never deleted.                                                                                                     |
| `commerce_search.slice_runs`                    | Rebuild runs: lease, owner cursor, counts, status and times.                                                             | Diagnostics and resumable rebuild                                | Never deleted.                                                                                                                          |
| `commerce_search.slice_run_pages`               | Staged rebuild pages: index, document count, fingerprint and owner cursor.                                               | Resumable rebuild                                                | Never deleted.                                                                                                                          |
| `commerce_search.discovery_group_units`         | Category and Content group units: profile, analyzer, covered owner position and build checkpoint.                        | Projection serving                                               | Retired in place and never deleted.                                                                                                     |
| `commerce_search.projection_runners`            | Per-seller runner lease, heartbeat, enrolled tuples, requested work and reconcile pass.                                  | Projection orchestration                                         | Never deleted.                                                                                                                          |

Search also writes these rows through Core. Core owns them and Core retains them:

| Core store                                               | Written for                                                                        | Holds                                                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `core.data_access_events`                                | Staff configuration reads and `search-projection-status` (capture `metadata_only`) | Staff actor, auth method, policy key, outcome, result count and time. No query hash, payload or fingerprint. |
| `core.action_invocations` and the action access evidence | Staff configuration actions and `request-search-projection-work`                   | Staff actor, action key, request hash of the staff action, status and committed reply.                       |
| Core search corpus (`core.search_*`)                     | The projection                                                                     | Indexed owner content only. Abandoned epochs are deleted in bounded batches.                                 |

## Compared with the Privacy contract

- **No customer query is kept (H6-F01): met.** The only places a query could persist are Core read evidence, a Search
  table or a log line. The tests above check all three.
- **No invented retention periods (H6-F02): met.** The one time-bounded store is the replay ledger. It is a technical
  nonce with no personal data, and its limit comes from the assertion lifetime, not from a privacy rule.
- **Retention Rules for the metadata that is kept: still missing, Privacy owner to decide.** Staff actor IDs in
  configuration history and in Core evidence rows are personal data of staff. No Retention Rule or Record Content Scope
  covers them yet, and Privacy does not yet know Commerce Search as an owner. They are kept until the Privacy owner
  decides. Search does not choose a period itself. Some of this history must stay as long as the configuration it
  explains: Lexicon retirements, and the activations that rollback reads. Those are the inputs the Privacy owner needs.
  Run history (`slice_runs`, `slice_run_pages`) holds no personal data. It has no disposition yet, and that is
  storage growth, not a privacy gap.
