# D26/D autocomplete implementation review and single-backlog reconciliation

Written reconciliation and implementation-review record for D5
([#1648](https://github.com/TechsioCZ/ontos/issues/1648)) under the single feature root
[#1309](https://github.com/TechsioCZ/ontos/issues/1309) and its children
[#1644](https://github.com/TechsioCZ/ontos/issues/1644), [#1645](https://github.com/TechsioCZ/ontos/issues/1645),
[#1646](https://github.com/TechsioCZ/ontos/issues/1646) and [#1647](https://github.com/TechsioCZ/ontos/issues/1647).
The handoff itself is [Commerce autocomplete handoff](../../architecture/search/AUTOCOMPLETE_HANDOFF.md). This record
is a written review, not a run and not a new backend.

## Business GOLD is not implementation proof

GOLD readiness of #1309 and its five children is business and domain readiness: the scope, groups, limits 5/2/2 and
owner boundaries are decided. GOLD is not code, runtime or E2E proof and is never a production PASS. D26/A–C
contracts are reused; Full Search 1C and the suggestion groups are not rebuilt per child.

The four proof boundaries in [search-evidence schema](../../../scripts/search-evidence/schema.mts) are
`UNIT_REFERENCE`, `POSTGRESQL`, `NATIVE_COMPOSITION` and `CAPACITY`; a D25 browser journey is reported inside
`NATIVE_COMPOSITION`.

The evidence levels stay separate. A passing test at one level never stands in for another level:

| Evidence level                 | What it proves                                                                                                                                 | Evidence in this tree                                                                                                                                                                                                                                                                                                                     | State                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Business GOLD                  | Scope, ownership, groups and limits are agreed                                                                                                 | #1309 and children #1644–#1648; [handoff ownership map](../../architecture/search/AUTOCOMPLETE_HANDOFF.md#ownership)                                                                                                                                                                                                                      | Decided; never runtime proof                                                                 |
| Code and unit reference        | The contract, matching, ranking, disclosure and projection logic behave as specified in one process                                            | `verticals/commerce-search/tests/unit/query-groups.test.ts` (including `keeps 5/2/2 autocomplete quotas separate from Full Search settings`), `verticals/commerce-storefront-api/tests/unit/search-routes.test.ts` (including `projects suggestions of every group field by field`), `scripts/tests/search-autocomplete-handoff.test.mts` | Built; CI runs it                                                                            |
| PostgreSQL                     | Owner SQL reads, row-level security, fences and schema contracts hold in a real database                                                       | `verticals/catalog/tests/integration/catalog-search-source-postgres.test.ts`, `verticals/content/tests/integration/published-queries.test.ts`, `verticals/commerce-search/tests/integration/storefront-recovery-postgres.test.ts`                                                                                                         | Written for CI PostgreSQL; local runs need a database                                        |
| Native composition and runtime | Real child processes (Shell, edge, Search, owners and indexes) answer Guest, Retail and B2B questions and recover                              | `scripts/integration/commerce-search-discovery.test.mts` (`H1–H6`), `scripts/integration/commerce-search-b2b-discovery.test.mts` (`B1/B2/H2`); `scripts/search-evidence/inventory-h.mts`                                                                                                                                                  | Partial: several owner combinations and browser-dependent rows are `BLOCKED` on their owners |
| Browser E2E                    | A real storefront panel shows the D25 states and rejects late answers after query, language, login, Company or effective-configuration changes | D25 browser rows in `scripts/search-evidence/inventory-h.mts` and `scripts/tests/search-acceptance.test.mts`                                                                                                                                                                                                                              | Not proven; D25 rows are `BLOCKED` on #1575 and the customer UI is not built                 |
| Capacity and performance       | Launch-scale latency and load stay within the published budgets                                                                                | #1708 capacity work; `scripts/bench/search-foundation/`                                                                                                                                                                                                                                                                                   | Not proven at launch scale                                                                   |
| Demo preview                   | A demo or DEV inspection shows a feature works in one environment                                                                              | Backlog evidence and DEV probes                                                                                                                                                                                                                                                                                                           | Not production PASS; it does not replace the levels above                                    |

## Review rules

- Each acceptance row must name its proof level, the named test or run, the commit and the result. A GOLD comment,
  a specification, a screenshot or a demo preview is never a row's runtime or E2E proof.
- A unit test proves the code level only. PostgreSQL evidence needs a CI database run; native evidence needs the real
  owner processes; browser evidence needs a real browser trace; capacity evidence needs a measured run.
- An unavailable or blocked level is reported as `BLOCKED`, `NOT RUN` or `NOT VERIFIED`, never as `PASS` and never as
  an empty result. The search-evidence vocabulary is in `scripts/search-evidence/schema.mts`.
- The demo application is not production PASS. Demo routes, demo fixtures and a demo preview do not prove Commerce
  Search wiring, owner disclosure, stale-answer rejection or production deployment.

## Reconciliation

- The application tree has one Core Search engine with two consumers, one edge question for storefront suggestions and
  one Commerce Search suggestions pipeline. The only existing typeahead UI is the staff Shell bar; it is not the D25
  customer UI and its query-only guard is not the customer stale-response proof.
- The reference storefront has no search or suggestion UI yet, and this checkout has no separate storefront-local
  suggestion matcher. D25 must add the customer UI over the edge through its storefront-local BFF, and must not build
  a second matcher, ranking or address authority.
- D-SUGGEST/B 5/2/2 is carried in all five child specifications and asserted at the code level as separate from Full
  Search settings. Full Search 1C keeps its three groups, order and settings.
- Handoff coverage for data, public safe read, D25 UI, current URL, reload/race, errors, rebuild and E2E is recorded
  in the [handoff map](../../architecture/search/AUTOCOMPLETE_HANDOFF.md#handoff-map).

## Open before a production claim

- D25 customer suggestion UI, storefront-local BFF call, request identity and browser tests (#1647).
- Native and browser E2E proof for D26/H (#1704, #1705, #1707) and capacity proof (#1708).
- Any owner combination or browser row still `BLOCKED` in `scripts/search-evidence/inventory-h.mts` and
  `scripts/tests/search-acceptance.test.mts`.

## Sign-off

Business GOLD of #1309 and its children is recorded in the issue backlog. Implementation sign-off is still open
until the code, runtime, browser E2E and capacity levels above have their own named evidence; a demo preview is not
production PASS.
