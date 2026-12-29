# Search

This document describes how search works in OntOS ([#1599](https://github.com/TechsioCZ/ontos/issues/1599)). One Core
Search engine serves two consumers:

- **OntOS Search**: staff search across MicroVerticals, inside the Shell.
- **Commerce Search**: storefront search for Guests, through the Commerce Storefront API.

How a MicroVertical contributes to staff search is in [OWNER_GUIDE.md](OWNER_GUIDE.md). Which owner provides each
fact Commerce Search shows or decides on, and through which contract, is in
[COMMERCE_OWNER_INPUTS.md](COMMERCE_OWNER_INPUTS.md). What customer autocomplete hands to D24, D25 and D26/H is in
[AUTOCOMPLETE_HANDOFF.md](AUTOCOMPLETE_HANDOFF.md).

## One engine

Core runs the structured store in `packages/core-runtime/src/search/structured/live.ts`. The shared contract is
`packages/core-runtime/src/search/foundation/contracts.ts`. External search engines are non-binding references.
A concrete provider is chosen only after a Czech and English (CS/EN) benchmark and a domain security review, in a Core
Search architecture decision ([#1639](https://github.com/TechsioCZ/ontos/issues/1639)).

**Bounds.** One logical document has at most 1,000 members (for example a Product's Variants) and 4,000 codes.
Inside these bounds nothing legal is refused, cut or degraded. This includes more than 64 values in one facet, more
than eight text fields per member, deep category ancestry and long text. Storage splits facet values, field slots
and position vectors into bounded physical segments. Each segment keeps the logical slot, position and phrase
identity, so evaluating the segments gives the same result as evaluating the logical document.

**Codes.** A code probe is the whole query. It finds a code equal to it (the protected current-code and the
historical-code tiers), and, with `codes.prefix`, the codes it starts while they are typed: `KVX20` finds
`KVX2025-0001`, `859400` a GTIN starting with it. The prefix compares ASCII letters case-insensitively, keeps every
other character (a dash is part of the code, as in exact lookup) and needs two characters. It is one range per probe
on the btree index `core_search_structured_codes_prefix_idx` over the folded value, so its cost does not depend on
how many codes a Product has. A hit found only by a prefix lists the least code it starts (`codePrefix`), is never
protected and ranks after every tiered hit; Commerce Search records it as `code-prefix` evidence and gives it no
public match reason. Code: `search/structured/code-prefix.ts`.

**Evidence.** Every indexed value or code is an occurrence with these fields:

- entry and member range;
- field slot and positions, or the code target;
- the owner fact and its revision;
- locale and locus;
- the owner's MATCH and DISPLAY grants.

A value whose owner denies MATCH is not indexed. DISPLAY never follows from MATCH. Evidence is read only for the rows
of the page being answered. Ambiguity is decided over all qualifying occurrences and is never truncated to a byte
target. An ambiguous decision carries the first occurrence of every distinct reason, never a bounded sample: only the
consumer knows which of them its caller may see, and it sets the others aside before it names any.

**Execution is entry-first.** The engine works in this order:

1. GIN and btree indexes give a candidate superset.
2. The engine decides at entry level only where the entry's summary proves that a key has the same effective
   values on every member path.
3. Every other entry is evaluated on its member paths. All conditions must hold on one path: "red" on member A and
   size M on member B is not a hit for red and M.
4. Members and evidence are read only for page rows.

Exact totals and facet counts cover the complete authorized population. A cursor never narrows them.

**Oracle.** `structured/evaluate.ts` and `structured/in-memory.ts` are the reference evaluator. The SQL path must
give the same answers (`tests/integration/search-structured-differential.test.ts`).

## The two consumers

|               | OntOS Search                                                                                         | Commerce Search                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Who asks      | Staff signed in to the Shell                                                                         | A storefront backend, on behalf of a Guest                                                          |
| Entry point   | `POST /shell/search` and `/shell/search-suggestions`, Shell read `core.shell.search` (role `search`) | `POST /storefront/v1/{product-searches,searches,search-suggestions}` on the Commerce Storefront API |
| Module        | `apps/shell-super-app/api/ontos-search/` (its own consumer module, run in-process by the Shell API)  | `verticals/commerce-search`                                                                         |
| Corpus        | One unified staff corpus per tenant                                                                  | One sealed public slice per storefront, market, language and seller                                 |
| Who writes    | Each owner MicroVertical writes its own entries in its own business transaction                      | The Commerce Search runner builds and catches up the slices from owner reads                        |
| Freshness     | Same commit as the owner's change                                                                    | Owner commit, then a runner wake and seal; measured to the last affected serving lane               |
| Visibility    | The caller's Core Access list decision, applied before matching                                      | Owner-sealed Guest visibility, verified again at release                                            |
| What a hit is | A resource reference; opening it is a separate governed owner read                                   | A projected public answer: Products, Categories, Content                                            |

The staff corpus and the public corpora never share a scope, dictionary, typo statistic, configuration or
permission. Code: `search/foundation/staff-corpus.ts` pins the staff deployment, i.e. module `ontos-search`,
generation `staff-corpus-2` and the neutral profile.

## OntOS Search

### The staff corpus

There is one corpus scope per (tenant, `ontos-search`, corpus generation). It holds the entries of every
contributing MicroVertical.

- A **unit** is one resource type of one owner: (module, resource type, writer module). The writer module is always
  the owner itself.
- An **entry** is identified by (unit, resource id). Each entry carries:
  - the unit epoch;
  - the legal entity, or none;
  - the list-access columns the owner's own LIST is decided on: `recordKey` always, plus `amount`, `assigned`,
    `entrusted` and `teamIds` where the unit's visibility depends on them;
  - a title, and the facts in the neutral profile's roles: title (weight A), secondary (B), body (C) and exact
    identifier codes.

### Adoption

Every MicroVertical declares in its manifest (`publicSurface.staffSearch`) how each of its resource types takes part.
There are four kinds:

- `indexed`
- `exact-lookup-only` (with a reason)
- `nothing-to-search`
- `blocked` (with a reason)

A missing declaration is never an allow. `scripts/tests/ontos-search-adoption-registry.test.mts` checks every
vertical.

Staff search covers every record a staff member may open ([ADR-0040](../../../../docs/adr/0040-staff-search-covers-every-record.md)).
A searchable unit is indexed when:

- it binds the governed staff read its visibility is decided under (`listRead`): the owner's LIST read, or, for a
  unit the owner lists nowhere, its governed **detail** read; with its access declaration and the field read gates of
  every mapped field (a mapped field the read does not return as a path must be gated by every field read group);
- the owner has a real writer in every business transaction that changes an indexed field or the record's
  visibility (writers come from business writes, never from list reads);
- its visibility is expressible in the dimensions Core Access evaluates (`legal-entity`, `record-key`, `amount`,
  `assigned`, `entrusted`, `team`, `unrecorded-legal-entity`), **or** it binds the owner's published staff visibility
  function (`ownerVisibility: { sqlFunction }`) and is **owner-checked**.

`unrecorded-legal-entity` names a unit whose read is decided in the selected company while its records name none
(Inventory Reservations): its entries are `forbidden`-scoped and the read's company question admits them.

An owner-checked unit is prefiltered by Core like any other (tenant, module state, the governed read's grant, the
legal entity where recorded, row predicate, hidden field classes) and, in the same page statement, admitted only where
its owner's function names the record: `<schema>.<name>(principal uuid) returns setof text`, an owner-published read
function (STABLE, read-only, granted to `ontos_runtime`, scoped to the session's Tenant and company), asked once per
statement for the caller. The owner's rule runs in the page's own snapshot, so a hidden record never leaves
PostgreSQL, `total` is exact and no owner is called. The owner keeps one PostgreSQL test that its function answers
what its detail read's owner rule answers.

A unit that meets none of these is `exact-lookup-only` when the owner serves a governed exact lookup, otherwise
`blocked`, with the reason; it is never indexed as visible to everyone. The one admission decision is
`admitCoreSearchStaffRegistration`. Provisioning and the Shell's adoption registry (`ontos-search/adoption.ts`) both
use it.

### Company scope (F-8)

A unit carries the `legalEntityScope` of its owner's staff LIST read, as Core Access declares it for that
entrypoint.

| Unit scope  | Entries are written                          | A caller sees an entry when                                                  |
| ----------- | -------------------------------------------- | ---------------------------------------------------------------------------- |
| `required`  | always with one canonical legal entity       | the caller's LIST decision covers that legal entity                          |
| `forbidden` | never with a legal entity (tenant-scoped)    | the caller's LIST decision for the unit admits the tenant-wide context       |
| `optional`  | with the record's legal entity, or with none | a company entry follows `required`; an entry without one follows `forbidden` |

A request with a selected company A sees:

- company-A entries of `required` and `optional` units;
- entries without a company of units whose LIST decision is tenant-wide.

It never sees another company's entries.

The scope belongs to the registration and to the Core unit row, and it is fixed for a unit epoch. The definer
routine refuses an entry whose legal-entity presence contradicts its unit.

### Visibility before matching

The caller's authorized unit set, company coverage, row predicates and hidden field parts are applied before
matching. They are also applied before typo top-K, ordering, counting and limiting. Typo and suggestion statistics
come only from the population the caller can see. A non-inference suite adds arbitrarily strong hidden matches,
including tenant-scoped and mixed-company cases, and requires identical output: hits, totals, continuation and
coverage reports.

### One discovery request

`POST /shell/search` with body `{ compositionRevision, query, cursor?, includeArchived?, role? }` runs as two
sequential phases (`ontos-search/module.ts`):

1. **Admission**, in one governed READ COMMITTED transaction:
   - read the tenant's module states in one statement;
   - make one batched access decision (`listMany`) for every unit;
   - use the post-wait trusted time.

   This phase returns only immutable admitted data and then ends. A blank query, no active unit or no authorized
   unit answers here. A continuation in one of those cases is refused as `cursor`.

2. **Page**: one Core page (`CoreSearchStaffCorpusService.queryPage`) in its own REPEATABLE READ READ ONLY
   snapshot. The read's evidence is then settled in one set-based write under the admitted revision, before any
   answer is released. A failed settlement releases nothing.

**Fast path** (`ontos-search/fast-path.ts`). The query-independent half of the admission, the _caller admission_
(authorized units, row predicates, companies, hidden text and reports), is kept in the Shell process, keyed by the
whole trusted principal context and the composition revision, with the **staff access fence** observed before it was
decided (`core-runtime/search/foundation/staff-access-fence.ts`). The fence is one statement: the tenant's access
intent generation (`core.access_intent_generations`, advanced by a statement trigger on every access intent table in
the writer's own transaction), the revision and state of every access scope fence, the tenant's module states and
legal entities, and the principal with its auth bindings, as one digest, plus the tenant's next time-bounded access
edge. The caller's next request is answered from the kept admission: the one Core page, then one governed evidence
transaction (fence, authority, scope install, read-back with the trusted time, the fence statement, the evidence row)
that commits only while the digest is unchanged, every scope fence is Ready and the trusted time is before the memo's
end (15 minutes or the next edge). Otherwise nothing is released or written, the memo is dropped and the request runs
the governed read again, so revocation lag is zero. A warm request costs 2 transactions and no access engine call,
mint or owner call (the hop gate in `search-hop-gates.test.ts` pins it within P-8's 23 round trips); concurrent first
requests of one caller wait for one cold admission.

The answer is `{ results, total, next?, reports, partial }`:

- `results` are resource references with an optional title.
- `total` covers the whole authorized population.
- When `next` is absent, the result is complete.
- `reports` and `partial` name only units the caller has visibility of.
- A stale continuation is a `422` with reason `cursor`: restart from the first page.

### Typeahead suggestions

The Shell search bar asks `POST /shell/search-suggestions` with body
`{ compositionRevision, purpose: 'suggestions', query }` while the user types. It is the same governed read
`core.shell.search` with the same admission: the same module states, the same one batched access decision and the
same authorized population, applied before prefix and typo matching, ordering and limiting. Its one Core page asks
at most 8 hits without a total, so it does no exact count. The answer is `{ suggestions }`: resource references
with an optional title, without `total`, `next` or `reports`. It has no continuation, so every refusal is a `422`.
The budget is 300 ms p99 uncached (capacity class `staff.suggestions`).

Opening a hit is a separate, freshly authorized governed owner read, and so are complete owner reads and relation
traversal. Each must finish in under one second. Discovery itself makes no owner call.

### Provisioning

Core creates the tenant's corpus scope and a contributing module's unit rows. It never does this on a business
write. It runs in the module's activation transaction, at a fresh or repeated install, and in the release step after
a migration for modules that are already active. The calls are `reconcileTenantStaffSearch` and
`provisionOntosSearchStaffCorpus` in `packages/core-runtime/src/modules/tenant-module-state-service.ts` and
`search/foundation/staff-provisioning.ts`.

Reconciliation is idempotent per (tenant, module) and makes the module's unit rows exactly its admitted
registrations:

- **Same registration fingerprint** (`coreSearchStaffRegistrationFingerprint`): the unit keeps its epochs and
  entries.
- **Changed mapping, company scope or LIST authority**: a new incarnation replaces the unit. The new incarnation has
  no epoch and serves nothing until its owner rebuilds it.
- **No longer admitted, or the module is inactive**: the unit is withdrawn and is neither written nor served from
  that commit on.

Reconciliation returns every admitted unit without a serving epoch as rebuild work. The work is recorded durably in
the same transaction and is idempotent on (tenant, generation, unit, fingerprint). Only the flip of a rebuilt epoch
makes a unit ready. Until then the unit appears in the page's `unavailableUnits`.

An owner write before provisioning fails with the typed refusal `CoreSearchStaffNotProvisioned`. The owner surfaces
it to the operator. It is never a silent skip, and never an applied write.

### Owner writers

Each owner writes its own entries (upsert or tombstone, visibility columns included) through one Core definer
routine, inside the business transaction that changes the record. A revoked, reassigned, renamed or archived record
therefore changes in the corpus in the same commit. Dedicated owner logins execute only the granted definer
routines. They get no table SELECT grant.

A rebuild of one unit works like this:

1. `begin` opens a new unit epoch.
2. The owner backfills it from fresh owner reads in short transactions. Live writes reach both the serving and the
   building epoch.
3. `flip` makes the new epoch serving by compare-and-set.

An abandoned or flipped-away epoch is gone logically at that commit. Its rows are deleted later in bounded batches.
The write rules (versions, replays, backfill precedence) are in `CoreSearchStaffEntryWriteSchema` and
[OWNER_GUIDE.md](OWNER_GUIDE.md).

## Commerce Search

### Slices, lanes and runs

- A **slice** is one discovery population. Its key is: tenant, selling legal entity, storefront application, Market,
  exact language tag, and either channel `B2C` with subject class `GUEST`, or channel `B2B` with subject class
  `COUNTERPARTY` and the company's counterparty id. Code: `src/projection/slice/identity.ts`.
- The **planner** (`src/projection/slice/planner.ts`) decides what each enrolled tuple means:
  - an eligible Customer Context build basis keeps a slice or plans a new one, even before anyone has searched;
  - `NOT_APPLICABLE` retires the slice;
  - `UNAVAILABLE` changes nothing.

  Slice states are `PLANNED`, `BUILDING`, `ACTIVE` and `RETIRED`.

- A **lane** is one built, sealed index of a slice. Its states are `REQUESTED`, `VERIFIED`, `SERVING` and
  `RETIRED`. A sealed lane row keeps:
  - the Assortment seal and its validity interval, exactly as issued;
  - the Catalog basis;
  - the Core revisions the seal covers (`core_active_revision`, `core_invalidation_revision`);
  - a separate `release_deadline`: the earliest other time edge, e.g. a merchandising schedule or the end of the
    material basis.
- One **runner** per (tenant, selling legal entity) holds a lease and claims **runs**. This is the D26/G #1675 implementation: the single worker `commerce.search.run-search-projection-work` builds every lane; the `commerce.search.observe-*` workers only record a notice or wake and never build (test: `d26-g-link.test.ts`).
  - Publication order is always: Core commit first, then `seal_lane`. Never the reverse. Before the Core commit the
    runner stages the exact seal it will write as the lane's `successor` (same lease, run and seal-revision fence as
    `seal_lane`). A storefront read that finds Core already at the successor's generation and revisions serves the
    successor, so no read falls between the Core commit and the seal.
  - A **rebuild** builds a new Core generation from fresh owner reads, activates it, seals and promotes the lane.
    While a rebuild cannot finish, an operator reading `search-projection-status` sees its current stall on the
    RUNNING run as `failure`: the owner whose call failed (`catalog`, `assortment` or `commerce-customer-context`;
    none when the failure is Search's own), the class of that owner's declared failure (`UNAVAILABLE`, `TIMEOUT`,
    `REFUSED`, `INVALID`, `NOT_FOUND`, `CONFLICT`, `INTERNAL`, or `UNKNOWN`), the failed attempts since the run last
    staged a page, the time of the last one and the pages the run keeps. It never carries the owner's text. The stall
    lives in its own `slice_runs` columns, written only by the run's live lease owner: the next staged page clears it
    and the count starts again with the next stall; activation or abandonment removes it. A stall that cannot be
    recorded is logged as a warning and never changes the attempt's own failure. This is staff evidence only: no
    storefront read (Guest, company or Retail) selects it, so it never affects what is served, and a rebuild that
    recovers serves exactly as one that never stalled.
  - A **catch-up** applies one Catalog impact set of at most 1,000 Products as one Core covered change: one change
    key, one coverage proof, one owner checkpoint and one transaction. A larger set is a rebuild.
  - **Retirement** activates an empty generation under a retirement proof (no owner seal is needed or accepted),
    then cleans up.
  - **RECOVER** after a restore bumps the seller's recovery epoch. This takes every lane of that seller out of
    service and abandons its running runs in one transaction. A run of an older epoch cannot seal or promote.
    Recovery then rebuilds every tuple of that seller from the root. Other sellers are untouched.
- **Freshness**: an owner commit wakes the runner through a Core outbox primitive. Freshness is measured from the
  owner commit to the last affected serving lane. For up to five minutes after the oldest Catalog change the lane has
  not applied (Catalog dates each impact in its ledger, so the age of the seal does not matter), a Catalog-only
  change with a complete, keyed impact suffix can serve unaffected hits while the runner catches up, without
  publishing stale totals, facets, or complete-set evidence. Every impact of the suffix must name a Product or a
  shared Category, Brand or Attribute Definition (Catalog records that key on the shared marker; the tenant-wide
  classification counters move only beside such a change and drop nothing). Catalog's Guest fence answers which
  presented Products any of them touches: the Product itself, a Product assigned anywhere in a changed Category's
  subtree, assigned to a changed Brand, or with values of a changed Attribute Definition. Those are dropped; the
  sealed classification stands for the rest. A read refused because its publication moved runs again against the
  new one. An Assortment policy write (a rule or Binding, such as the pair that publishes a Product) moves the
  tenant's decision-set generation; while the runner reseals, Assortment decides every presented Product again under
  the live policy and drops the ones it does not admit now (a Product a Category rule could decide is dropped, since
  this decision reads no Catalog classification). A newly published Product appears once the runner indexes it.
  Unkeyed shared impacts (field grants, labels, unit bindings, product types, units), freshness gaps, or changed
  admission evidence still require a fresh seal. Bulk changes above 1,000 ledger impacts use the
  rebuild until an owner-certified bulk protocol exists.

Configuration (merchandising, lexicon, facets) has revisions with explicit draft, active and pin states, changed by
compare-and-set. A preview of a proposed revision runs through the same pipeline as live search (see below).

Every configuration starts from a versioned set of business defaults (`src/configuration/policy/defaults.ts`). v1
searches no Content text; v2 searches the published Content's SEO summary and description (`CONTENT_TEXT`). Catalog
has no public Category description, so neither version searches one. A Tenant runs on the version its configuration
head was created on until it adopts a newer one: a new Tenant starts on the current version, and a Tenant that
existed before a newer version shipped keeps its own. Adoption is a Tenant options save with `adoptDefaults` (the
Tenant settings save key); it keeps every Tenant and Storefront layer as it was, so an override stays an override
even where it equals an old default. Only the current version can be adopted, and only by a draft on an older one.
The adoption takes effect after its own validation and an `ADOPT_DEFAULTS` activation. Validation requests the group
units and lanes whose profile the new defaults change; the old ones keep answering until the new ones serve.

Search settings are granted per shop. Each settings change has a Tenant key and a Storefront key, and a Storefront
key is granted for named Storefronts. The Tenant layer, Tenant validation and Tenant activation need Tenant keys.
History and activation status show a Storefront-only holder only their Storefronts' rows; Tenant rows need the
read's scope-wide grant. Preview is granted per Storefront in company roles. Existing roles carry their grants into
both halves when the split is adopted in Novinky.

### Deployment notes

- **Content pages per storefront page choice (B4).** Commerce Search migration `20261220062657_content_page_choice`
  adds two nullable columns and a check to `discovery_group_units` and replaces the changed runner and configuration
  routines (`commerce_search_request_group_unit` and `commerce_search_configuration_group_units` change their
  parameters or result, so they are dropped and recreated with their grants); nothing stored is dropped or rewritten.
  Content's migration `20261220052341_published-search-scope` only adds overloads; the Tenant reads stay. Nothing is
  run by hand:
  - Every Content unit built before has no page choice, so no configuration wants it any more: it reads nothing,
    catches up nothing and retires once no slice points at it.
  - Each slice gets its registration at the seller's next reconciliation pass (at most 15 minutes, at once after a
    Storefront Registry notice) or plan; the runner then requests, builds and points the slice at its storefront's
    Content unit as for a profile change below. Until then each storefront's Full Search and suggestions answer
    `SEARCH_UNAVAILABLE`; Product listings keep serving. The window is accepted for this delivery because Search has
    not served anywhere yet.
  - The same window opens whenever a storefront is registered again (a new registration UUID): from the moment the
    Shell verifies its client for the new registration, its Full Search and suggestions answer `SEARCH_UNAVAILABLE`
    until the unit of the new registration serves, that is the pass the Storefront Registry notice triggers, or at most
    15 minutes without one, plus the unit's build. The earlier registration's unit never answers for the new one.
  - Cost: a Tenant with N storefronts on one channel has N Content units per language and profile, as before (they were
    already per storefront); a storefront serving both B2C Guests and B2B companies has one per channel, and a
    storefront registered again has one more until the earlier one retires. Category units are unchanged. Each
    catch-up turn reads Content's change feed once per page choice (N reads instead of one); a page change of one
    storefront is re-read only by that storefront's units, a Tenant or channel page change by the units of every
    storefront that shows it.
  - During the deploy the old runner's call of the dropped `request_group_unit` signature fails and is retried at its
    next wake; group work only, Products are unaffected.

- **Content pages that name Products (`requiresPageEntries`).** The Content group profile gains `requiresPageEntries`,
  so its fingerprint changes and every Content unit built before is of an older profile. Nothing is run by hand:
  - Each seller's runner, at its next wake (at most 30 s), finds the wanted Content unit of the new profile missing,
    requests it, builds it in its rebuild slot and points the slices at it once it serves (`attach_group_units`); the
    old unit then retires. Core's migration `20261220034257_search-required-page-entries` only adds the nullable
    `required_resource_ids` column.
  - Until a slice points at the new unit, a Full Search or suggestion read that asks the Content group answers
    `SEARCH_UNAVAILABLE`, as for a slice without a Content unit: the query reads a group only from a unit of the
    profile the configuration wants (`wantedGroupPointers` in `query/group-readers.ts`). The whole answer is
    unavailable, Products and Categories included: the Storefront contract has no unavailable state for one group, and
    #1609 allows a group-degraded answer only under an explicit D24 contract. A Product listing asks no group and keeps
    serving. A configuration's readiness shows `GROUP_GENERATION_REQUIRED` for the storefront until then.
  - A runner that cannot build the new unit retries at each wake (`commerce-search.group-build-deferred` or
    `group-build-restarted` in its log) and the shop's Full Search and suggestions stay unavailable meanwhile; the
    projection status read shows the new Content unit `REQUESTED` and the slice's `contentUnitId` still on the old one.
  - This window is accepted for this delivery because Search has never been installed anywhere yet, so no
    environment holds a Content unit of the earlier profile; a later profile change of an installed Search meets the
    same window again.

- **Per-Product classification digest (`commerce.classification.v3.digest`).** Each Product document is stamped with
  the digest of its own public classification instead of the tenant-wide classification counters (`v2`). The release
  does not raise the facet format binding (`documentFormat` in `src/facets/evidence.ts`): that would withhold facets
  on every serving generation until its rebuild finished.
  - After this release every lane is rebuilt once, within one reconcile interval (15 minutes). Catalog's document
    digest changed with the source vector, so the periodic reconcile pass finds every served document's
    `sourceRevision` different from Catalog's `docDigest` at an unchanged basis. That is drift, and the pass requests
    a rebuild (`src/projection/runner/reconcile.ts`). The old generation keeps serving until the new one is promoted.
  - Until then a generation can hold documents of both layouts (a fill that was running at deploy finishes on the new
    code). No reader depends on the stamp: listing, facets, Full Search, suggestions, company listing and staff preview
    never read it, and the only reader of the stamp, the classification relation, answers unavailable for an
    old-layout document instead of reading it.

- **Business defaults v2 (`initial_defaults_version`).** The migration gives every existing configuration head v1,
  the version it ran on, and the runner and the first save create new heads on the current version. A Tenant with a
  head serves exactly what it served before: same options, profile fingerprints and active generation, and nothing is
  rebuilt. Search Content text appears for such a Tenant (the DEV Demo Tenant among them) only after it adopts v2.
  While the previous release still runs, its runner cannot decode the new lane work read and its lane builds pause
  until it stops; queries keep answering from the serving generations.

### Storefront lanes and the edge

The storefront reaches Search only through the Commerce Storefront API, never directly:

- The edge defines one HttpApi group `search` with three questions:
  - `search.list`: `POST /storefront/v1/product-searches`
  - `search.full`: `POST /storefront/v1/searches`
  - `search.suggestions`: `POST /storefront/v1/search-suggestions`
- The whole question is the JSON body. It never appears in a URL, a header, a correlation id or a log. This form
  needs the ADR-0037 "Questions" amendment, which is proposed in the #1599 PR and in effect only once the owner of
  ADR-0037 accepts it.
- Search is called with the ordinary storefront carrier:
  - actor: the edge (`commerce-storefront-api`);
  - subject: the storefront client principal;
  - subject workloads: `['commerce.storefront-client']`;
  - required seller scope.

  There is no separate Guest enrollment or workload.

- The edge owns its public schemas. It projects Search answers field by field and depends only on the published
  Commerce Search contracts, never on the vertical's runtime.
- Problem codes: `SEARCH_UNAVAILABLE` (`503`, retryable) and `SEARCH_RESTART_REQUIRED` (`409`, a stale
  continuation).

### Filters and ordering (D26/E5)

Commerce Search reuses the Core structured store for membership, counts and neutral ordering; it keeps no second index
or rank of its own. The reuse map, the OR/AND rule and the owner boundary are:

- **Core primitives reused.** A Product listing compiles its filters to `CoreSearchStructuredFilterSchema` (`terms` for
  Category, Brand, Variant Axis and opted-in descriptive values; `range` for measured values) and asks for exact
  prospective counts with `CoreSearchStructuredCountRequestSchema`. Core orders by relevance or by public title
  (`kind: 'name'`, `direction: 'asc' | 'desc'`, with `resource_id` as the stable tie-break). Customer price is never a
  Core metric: Core finds the complete answer, Pricing states the customer's prices, and the edge applies
  `orderRetailListingByPrice` / `retailPriceBounds` (`packages/commerce-search-contracts/src/domain/retail-price-order.ts`)
  to that complete answer. The Availability metric (`availability.listing-availability`) is not installed yet.
- **OR within one facet, AND across facets, without changing another Core consumer.** Core's filter contract is
  unchanged: filters are AND-ed, values inside one `terms` filter are OR-ed and distinct, and all member conditions
  must hold on one member path (`packages/core-runtime/src/search/structured/contracts.ts`). Commerce Search's
  adapter merges every selection of one facet into one `terms` filter and keeps different facets as separate filters
  (`facets/model.ts` `mergeFilters`; `query/listing-facets.ts` `filtersOf`). The shopper therefore gets OR inside a
  facet and AND across facets without a new Core operator and with no behaviour change for OntOS Search or another
  Core consumer.
- **Where D26 starts.** Core owns the scoped index, matching, prospective counts, neutral relevance/title order and
  tie-break, and cursor continuation. `verticals/commerce-search` owns what a storefront may ask and see: the facet
  selection and field policy (`configuration/policy/`), the FACET-granted facet dictionary (`facets/evidence.ts`),
  typed filter compilation against the admitted Tenant and exact Unit revision (`facets/model.ts`,
  `query/listing-facets.ts`), the public sort set (`configuration/policy/effective.ts`: only sorts with an installed
  owner metric are accepted; `NEWEST`, `BEST_SELLING`, `RATING`, `AVAILABLE_FIRST` and `DISCOUNT` are refused as
  `UNSUPPORTED_SORT`), price cohort selection from relevant Catalog selections (`query/listing.ts`
  `retailPriceCohorts`), and release (`query/discovery-pipeline.ts`). Pricing and Catalog own the price facts;
  `verticals/commerce-storefront-api` owns the public edge and applies the price metric to a complete priced answer
  (`api/ingress/retail-display-prices.ts`). Core never stores or compares a customer's price.
- **Price order and range at launch.** All matches visible to the customer before the price range must fit one
  page (at most 24 Products and 30 selections). Otherwise a priced listing answers HTTP 413 `REQUEST_TOO_LARGE`
  before Pricing; the shop then asks the shopper to narrow the search to sort or filter by price. An unpriced
  listing still pages normally and omits both price orders from `sorts`.
- **Counts under live filters.** A price range or stock filter narrows the complete answer after Core, so the edge
  counts each facet value from Search's hypothetical answer of that value added (`query/metric-facet-hypotheses.ts`:
  at most 24 Core reads per answer, same snapshot and access, Products of the page only) with the same filters as the
  answer (`api/ingress/listing-metric-facets.ts`). A group that could bring in Products outside the page, or does not
  fit the reads, is answered `uncounted`, never with a number from the page.

Tests: `facets.test.ts` (OR merge and exact Units), `core-query.test.ts` (sort precedence, price gated on priced
Retail and the Price facet), `retail-price-cohorts.test.ts` (relevant selections and Price facet offer),
`retail-listing.test.ts` (filters before paging, price order refused when not offered), `discovery-relevance.test.ts`
(relevance tiers and explicit title order), `verticals/commerce-storefront-api/tests/unit/retail-price-order.test.ts`
(same Product minimum for range and both price orders, unknown last), and
`verticals/commerce-storefront-api/tests/unit/retail-pricing-alternatives.test.ts` (priced complete answer and
declared too-large refusal).

### Release protocol (single-snapshot release of storefront reads)

Owner decision 2026-12-11 (storefront fast path). The three storefront reads (`product-searches`, `searches`,
`search-suggestions`) release a page from ONE snapshot taken after the page, not from owner calls
(`src/query/fast-path.ts`):

1. **Memo** (per Search process, per slice key and signed storefront registration): the Guest admission Customer Context answered, made after reading the
   Storefront Registry, Market Catalog and Customer Context generations; and the serving lane with its effective
   configuration. A missing or expired entry is made first: one Search transaction for the generations, the `guest`
   call (the only owner hop), one Search transaction for the lane and configuration.
2. **Core page** in its own snapshot, planned on the memoized lane. `page.basis` must equal the lane's Core revisions;
   otherwise the lane moved.
3. **One fence statement** in one governed Search transaction (owner-published SQL read functions, see
   [Database Trust Boundaries](../DATABASE_TRUST_BOUNDARIES.md#owner-published-read-functions)): the serving lane row
   with its staged successor and the configuration head, Core's live public generation and invalidation coverage
   pinned to the original page basis, `catalog.guest_search_fence_v2` for the page's Products,
   `assortment.decision_set_generation()` and the three admission generations.
4. **Verdict in process**, all at the fence instant:
   - the served lane (or the staged successor whose revisions the page carries) has the planned identity: lane, seal
     revision and digest, Catalog basis, slice basis key, profile, analyzer, configuration generation, Core revisions,
     release deadline, seal interval and policy epoch;
   - the admission stands: the three generations equal those it was made under, the clock is before its
     `nextApplicabilityBoundary` and material end and within 60 s of the admission, and its basis key is the lane's
     `sliceBasisKey`;
   - Assortment: the decision-set generation equals the seal's policy epoch. Members cannot change without a new
     seal, and the seal interval is the intersection of every member's interval;
   - Catalog: `guestSearchFenceVerdict` on the lane's Catalog basis, the same function and verdict Assortment's
     coverage verification observes. CURRENT with the sealed classification basis serves; STALE with a complete keyed
     suffix serves without the Products the suffix touches, for at most 5 minutes after its oldest impact.
5. **Release** as in step 5 below, with the coverage end = the earliest of the seal's `validUntil`, the admission's
   boundaries and the catch-up end.

A moved lane or admission drops that memo entry and runs the read again (at most twice, as below). A fence that
cannot decide (policy epoch moved past the seal, Catalog stale without a keyed suffix, an owner function
unavailable) runs the forward-proven protocol below for that request. A warm page without further owner contact
uses 1 hop (edge to Search), 0 mints, 2 transactions (Core page, fence) and no evidence row. The forward-proven protocol stays for that fallback,
the internal complete listing and the preview; storefront Guest reads write no read evidence.

**Storefront addresses.** Only verified, filtered hits can be sent for [Registry confirmation](../STOREFRONT_ADDRESS_CONSUMER_API.md).
The live adapter skips contact when it has no supported target, valid request or unique credential for this tenant.
Once it attempts confirmation, even a timeout or refusal requires a fresh governed release check after the call.
Search checks the original page and deadlines, including any Retail pricing, and re-reads disclosed Content.
If the checks fail, it withholds the whole response. An unavailable link is not proof that no request was sent.

### Release protocol (forward-proven read)

A page is released for the instant E2 of the live admission. The protocol proves two things: every owner holds at
E2, and the page read is exactly what the projection holds at E2. It does this by reading the lane row and the Core
revisions before the owner calls and reading them again after. Order comes from call causality, never from comparing
clocks of different hosts.

1. **Guest admission E1** (Customer Context): selection (market, language, material basis key) and hard ends. A
   blank query answers here. E1 may be skipped for an unambiguous lane, or for a lane-ambiguous request through an
   owner-sealed default-selection key that E2 confirms. Either skip is allowed only with an equivalence proof that
   every early return gives the same public answer as the admitted-first path. Without that proof E1 stays.
2. **Local read**: the serving lane row, the effective configuration, `readAt`, and a Core `queryPage`. Then check
   that `page.basis` revisions equal the lane's Core revisions. A mismatch is a retryable `unavailable`.
3. **Assortment coverage** at the fresh admission E2: classification fence, policy fence, and the seal and member
   join. Inside the same `OBSERVE_FENCE` call, Catalog observes the search-basis currentness against the exact basis
   presented with the seal. Search makes no separate currentness call, so there are two top-level owner calls
   instead of three. The Catalog observation still comes after E2.
4. **Recheck** in one Search transaction: re-read the lane row, the configuration and Core `readGeneration`. Lane
   id, seal revision and digest, Catalog basis, slice basis key, profile fingerprint, analyzer, configuration
   generation, Core revisions and release deadline must all be identical to step 2.
5. **Release**: sample `releasedAt` and seal the cursor. `releasedAt` must be before every hard end: coverage
   validity, material interval, the Guest's next applicability boundary, the seal's `validUntil` and the lane's
   `release_deadline`.

Any difference or owner failure withholds hits, total, counts, facets, next and cursor together. A successful
release also yields a request-local value that is never serialized: the verified release, its identity, the Core
hits with their sealed documents and the recheck. Match reasons (derived only from sealed evidence with both grants)
and the complete reader use this value. There is no second pipeline and no extra owner call. A preview binds a
proposed revision to a verified lane of the same Guest admission and runs the same bound pipeline without a
continuation.

**Preview, compare and explain (Guest, signed-in Retail shopper or business buyer).** A staff member with the preview grant
(`commerce.search.preview.authorize`) receives a single-use receipt bound to the exact request; a storefront backend
presents it with that request to the Commerce Storefront API (`POST /storefront/v1/search-previews`, route `search.preview`), which relays it in the read `guest-preview` on a fresh delegation. The receipt is sealed to the Tenant, selling company, release and request, not to a correlation id. For a signed-in preview the staff request names the `audience` (Channel, Market and Retail profile or company); the storefront sends that selection with the customer's own session, the edge has Customer Context prove it as for Full Search, and Search admits the fresh proof only for the sealed profile or company, so staff authority never stands in for the customer. Without `explain` the read compares the live and proposed first pages
(Product refs, totals and each side's own group order, so a draft order is visible). With `explain` naming one Product, the same read answers for each side `not_in_answer`, or
`in_answer` with the Product's position on that page, whether Core placed it by a merchandising pin, and each public
match reason of the hit with the query words Core matched by it (for a code, the whole typed input, which is what Core
probes codes with). Merchandising rules are named only to a staff member who holds the Tenant key
`commerce.search.tenant-search-merchandising-draft.save` (no read discloses the rules, so that right is the one that
covers their ids; a holder of only the Storefront key does not see them): the staff read asks the access gate whether
its caller holds it and seals the answer into the receipt; only `allowed` names them, while a denial or a right to
propose only leaves the answer exactly as without the feature, and a gate that cannot answer issues no receipt. For
such a staff member `in_answer` also carries `merchandising`: the ids of that
side's boost and bury rules that applied to the hit (`boosts`, `buries`: their selector matched it and Core summed
their amounts into its rank) and `clamped`, true when those amounts summed beyond plus or minus 1,000,000, the limit
Core ranks with, so some named rule did not change the rank. Applied is not moved: a pinned hit is ordered by its pin
whatever applied to it. Only that Explain read asks Core to attribute adjustments (`include.adjustments`): the page
statement is unchanged, and the details statement of the page rows also returns, per row, the indexes of the boosts
and buries whose selector holds by the rank's own predicates (a facet value on a matched Variant path, a Product on
the row; none for a protected current code, whose rank ignores them); the in-memory evaluator decides the same.
Commerce Search resolves each index to the rule the same compilation of the order took it from, and refuses the
answer when a hit lacks attribution or names an index that is no boost or bury of the order. Every other read,
shopper or preview, never asks, and runs the same statements, with the same text and parameters, as without the
feature.
Explain reads nothing beyond the two released pages,
so a hidden, foreign, unknown or lower-ranked Product all answer `not_in_answer` with the same statements. It does not
state scores, tiers, filters (preview takes none) or undisclosed matches. A field the query word only starts is stated
as `prefix`, as on the storefront: Core ranks it in the `direct` tier and names it in the slot evidence
(`prefixRoles`). A shop's tier order ranks but never changes a stated reason: Core states the most specific one that
holds, exact title, whole word, word start, morphology, synonym, typo, whatever tier ranked the hit, and on whichever
Variant the caller sees it holds, not only on the Variant the order ranked the hit by. A Variant's text states a reason
only through its fact sources, as every reason does. When several Variants match one field, the hit's `matchReasons`
name each Variant the shopper may see once, and none of them is an `exactTarget`; a Variant whose identity the shopper
may not see is set aside first, so the answer is the one it would be without that Variant (no name, count, gap or
order). A Variant matching one field by two sources, or a Product field among Variant reasons, names none
(`roleObservations` in `query/j-consumer/evidence.ts`). The public `matches` state each field and mechanism once,
never the Variant.

### Groups and live policy decisions on the fast path

- **Group order.** The effective `groupOrder` orders the suggestion groups and is stated as `groupOrder` on every
  Full Search `results` answer, from the same configuration the answer was computed under; it adds no read. Only
  `results` carries it: `empty_query`, `restart_required` and every refusal state no order.
- **Category and Content group pages from Core.** Full Search and suggestions read the Category and Content pages from
  the Core group units the slice points at (`discovery_slices.category_unit_id` and `content_unit_id`): Core's
  structured store reads up to two group units beside the Product page, in the page's own snapshot
  (`queryPage(request, scope, constraint, groups)`, `readGroupPages`): one
  statement for both units' fences, lexical-scope pins and scope rows, one typo lookup across both scopes only when a
  query token probes, and one statement of both pages, each with its own order and limit. A group has no cursor,
  total, counts, filters, rank adjustments or details statement; a closed or missing group unit fails the whole read.
  A published page whose title unit (the title's subjects, legal context and banners, as the storefront's withholding
  reads it) names a Product is a candidate of a read only while the audience's Product page holds every such Product:
  the Content unit's profile `requiresPageEntries`, each document carries the Products as `requiredResourceIds`, and
  Core's group read keeps only the documents whose required entries the page's scope holds (a Retail customer's
  approved entries under its read constraint), before the group's order and limit, so the next page takes a withheld
  page's slot (`requirementsHeldSql` in `sql/candidates.ts`, `readPublicPage` in `in-memory.ts`). Such a page enters no
  typo vocabulary of the unit, so no reader is corrected towards its words and none of them displaces another typo
  term; it is still found by its own words by an audience that may see it. Core reads such a unit only as a group.
  The named Products then pass the same coverage verification as Product hits, beside the page's own, one check per
  30 of them and none when no candidate names a Product. A Product the live decision withholds since the seal (a
  CATCHING_UP drop: Catalog lagging, Assortment withdrawing it from the Guest or a company live, a Guest policy decided
  live) is still in the audience's sealed Product page, so Core's read keeps its page and the check drops it after the
  read. When that read was full (Core returned the page size it was asked, so a later page may exist), Search reads the
  Content group again beside the same Product publication, naming every Product the check rejected so far in the group
  request's `withheld`: Core excludes the pages that name any of them before the group's order and limit, exactly as
  the sealed requirement does (`requirementsNotWithheldSql` in `sql/candidates.ts`, `readPublicPage` in
  `in-memory.ts`), and the new read is checked again (`admitContentReferences` in `query/group-readers.ts`). The group
  is then the group of an audience to which no page naming such a Product exists: same hits, order and count. A read
  that dropped nothing, or that was not full, costs no further read, so a query with nothing withdrawn makes exactly
  the one read it made before. At most two refill reads run (`LIVE_REFILL_READS`, the bound the Product refill shares)
  and Core withholds at most 30 Products in one read (`CORE_SEARCH_MAX_GROUP_WITHHELD`); a third read that would be
  needed, or a 31st rejected Product, is not made: the group keeps the verified prefix it has, and the whole answer is
  the catch-up outcome (no `total`, no next page, facets `unavailable`, a continuation restarts), as for Products the
  refills did not fill. Past that bound the group can lack its last hits compared with the answer without the
  withdrawn pages. That answer is the catch-up outcome too: the live state that withholds those Products keeps the
  seal catching up, and Assortment then answers CATCHING_UP for any page, even one naming none of them. So the two
  differ only by those last Content hits, inside an answer that claims no total, next page or facets; answering
  unavailable at the bound would make the whole answer differ instead. The final release check covers the kept hits of the last read together with the page's
  Products under the same pinned generation. A page whose title unit names a Variant is not indexed, because the
  storefront's page read refuses every such page. A page whose title unit names more than 30 Products is refused by
  Core's document check (a document requires at most 30 page entries) and is not indexed, so no Search audience finds
  it although the storefront may show it: its full requirement cannot be stated, and a page indexed with a part of it
  could be found by an audience that may not see the rest, so it fails closed. An seo summary or description naming a
  Product or Variant is not indexed; a Product written only in plain words is Content's published text and matches as
  such.
  A storefront's Content group holds exactly the pages that storefront shows (B4, #1674 F, #1694 F4). Its client
  reads three exact Content targets and nothing else: the Tenant, its channel, and its own Storefront for the Storefront
  Registry registration the Shell verified it for; no target stands in for another and none is ranked, so a use
  determined at two of them is two pages, each linked at its own target. Content hands them over through the
  storefront overloads of `published_search_documents`, `published_search_changes` and `published_page_hits`, which
  take the storefront id, channel and registration UUID and name each row's target; a Storefront determination made
  for another registration of the id is not read. A Content unit therefore belongs to one page choice (the storefront,
  its channel and that registration): its stored shape fingerprint is the Core profile's with the channel and
  registration, and its row records both (`channel`, `storefront_application_id`). The runner learns a slice's
  registration from the Customer Context basis it plans the slice from (Guest or B2B) and records it with the plan
  (`planned_from.storefrontApplicationId`) at every plan and every reconciliation pass, so a storefront registered
  again moves to the unit of its new registration in the pass a Storefront Registry notice triggers. A slice is
  pointed only at the unit of its own channel and recorded registration; a query wants the unit of the asking
  storefront's lane channel and the registration in its verified scope (`trustedStorefrontResourceId`), never a request
  parameter. Without a recorded or verified registration, or while a slice points at another unit, the Content group
  is not ready: Full Search and suggestions answer `SEARCH_UNAVAILABLE` as below, never with another storefront's pages
  or the Tenant's alone. Documents are keyed by target and use (`TENANT:about-us`), so a Tenant whose storefront shows
  only Tenant pages finds the same pages in the same order as before. Core asks each unit with its profile's own
  fingerprint; the typo vocabulary is the unit's own, so a word of another storefront's page is never a correction.
  The Category and Content group units (`commerce_search.discovery_group_units`, one Category unit per seller,
  storefront, language and group profile, one Content unit per seller, storefront page choice, language and group
  profile) are built and kept current by the seller's runner: in the rebuild slot after the
  Product lane builds, from the owner position read first, the inventory paged (Catalog 500, Content 100 uses a read)
  and staged at most 1,000 documents per Core page with a checkpoint after each, a bad row skipped alone; in the
  catch-up slot after the Product lanes, with one change read per owner (Content: per page choice, naming the changed
  pages of its three targets only), one keyed read per language and one Core covered change per unit, the covered position and instant stored per unit and the next Catalog edge as the runner's
  wake. The runner reads the owners through their tenant-first scoped routines. A slice's pointers
  (`category_unit_id`, `content_unit_id`) name only serving units and move only with their checks: a lane promotion
  (first or successor) waits until every unit the active configuration asks of its storefront and language serves and
  sets the pointers in the same statement; a configuration activation points every assessed slice at exactly the
  serving units its readiness named, in its own transaction, also when only a group profile changed; the runner's own
  pass (`attach_group_units`) fills, moves or clears a pointer only while the configuration generation it computed the
  wanted units from is still active, so it never undoes an activation, and it moves a pointer when a release changed a
  group profile or analyzer without a new lane (the old unit then retires). A configuration that answers a group is
  not READY for a storefront until that group's unit of its profile serves there (`GROUP_GENERATION_REQUIRED`);
  validation requests the missing units and holds every unit it needs for a day (`held_until`), so the runner builds
  them and does not retire them before activation. Storefront answers read the pointed units; an asked group without a
  pointer answers `SEARCH_UNAVAILABLE` (design `category-content-index`).
- **A group unit that does not serve yet.** A lane sealed while a unit it needs still builds (or keeps failing) waits
  VERIFIED: the runner's turn is not pending, a REBUILD of it is acknowledged, other slices and sellers are served as
  usual, and each ordinary wake (at most 30 s, the group build's own retry) tries the build and the promotion again;
  a seal that passes meanwhile is retired and rebuilt by the next claim. Staff see it in the projection status: the
  slice's VERIFIED lane beside a unit of its storefront and language that is REQUESTED or `rebuilding`. Shoppers see an
  honest "not available yet" only where nothing served before: a new storefront, language or company slice, and every
  slice after RECOVER, answer search unavailable (no serving lane) until the unit serves, then recover by themselves.
  A slice that already serves keeps its lane and its answers while its successor waits. A unit with nothing to index
  (no public Category, no published Content) serves empty. The group's owner capability is a host fact, the one the
  query path reads; a Tenant on which the Content module is not active needs no exception, because Content's runner
  reads answer the Tenant under its tenant RLS without a module check, so its Content unit serves what Content holds
  for it (nothing, if it never used the module) and product search is never held back by it.
- **Deploying the group unit gates** (migrations `20261217231458_group_unit_gates`, then
  `20261218005242_group_pointer_generation`). Between the migration and the new worker code, the old runner calls
  `promote_lane` and `attach_group_units` with their dropped signatures, so each such call fails (42883) and is retried
  at the idle wake: lanes sealed in that window do not promote yet, the group pointers are not attached, and nothing
  else changes. Serving lanes keep serving and keep resealing in place, and every storefront read is unchanged, because
  the readers do not use the pointers before step 8. The window is the length of one deployment; once the new code
  runs, the waiting lanes promote at its first turns. Restoring the old signatures for that window would be a
  compatibility routine that outlives the deploy, so none is kept.
- **Policy moved while the runner reseals.** When Assortment's decision-set generation is past the lane's policy epoch,
  Search asks Assortment `decide-guest-discovery-now` for the page's Products (at most 24, one hop on the request's
  read token) instead of taking the full path. Assortment takes the slice from its own stored build behind the seal
  and decides each Product with the same evaluator a coverage build seals by. A Product it does not admit is dropped;
  a decision at another generation than the one Search observed, or `UNVERIFIABLE`, sends the request to the full
  path. The release must end before the policy's next scheduled boundary.

### The storefront client (reference storefront)

The header and `GET /search` page ask only the storefront BFF. Its guard handles `POST /search` and calls the Commerce Storefront API.

Request identity includes the text, language, question kind, filters, sort, cursor, signed-in state, company and market. The client interrupts superseded requests. On arrival it checks both the request number and the identity echoed by the BFF. A mismatch cannot replace the current answer.

The client renders only the contract (#1685). It takes Products from `search.list` and Categories and Content from `search.full`. It never merges the two Product sets. It uses returned links as given and shows the reason for an unavailable link. It labels exact Variant and Package targets. Product hits stay at Product level.

For B2C with a known market, list searches request live stock. The listing shows the product stock state and in-stock facet count. It omits amounts because the listing contract supplies neither unit nor variant labels. The app refuses a stock filter combined with a cursor. An outage means unknown stock, not zero availability. B2B never requests stock.

See `apps/storefront-reference/src/search/` for the wire, state and views, and `apps/storefront-reference/src/bff/search-*.ts` for the audience, questions, responses and page loader.

### What each public surface may show

This is the one map of the storefront answers ([#1628](https://github.com/TechsioCZ/ontos/issues/1628)): every
field of `product-searches`, `searches` and `search-suggestions` (schemas in
`packages/commerce-storefront-api-contracts/src/search.ts`), the owner that decides it may be shown, and where
Search enforces that. A field that is not in this map is not part of a public answer; a new one gets its row here
first.

Three rules hold for every row:

1. **Filtering comes first.** A rebuild indexes only the Catalog candidates Assortment includes in the seal of the
   slice's own audience: the Guest of one B2C storefront, or one company on B2B (`includedProductRefs` in
   `projection/run/rebuild.ts`). Each indexed fact keeps only the uses Catalog granted it. Core matches, ranks,
   counts, builds facets and pages over that corpus alone, so no hidden Product or ungranted value reaches a match,
   an order, a total, a facet count or a cursor.
2. **A Product dropped at release takes the aggregates with it.** When the fence drops page Products (a Catalog
   catch-up suffix touches them, or Assortment's live decision no longer admits them), Search fills their slots
   from the following Core rows in order. First pages and Product suggestions recheck the retained hits and
   replacements together under one fence for up to two refill reads; a page those reads do not fill is answered
   short. A refill reads the first page's Core publication: if Core moved in between, the read restarts like any
   read whose publication moved. Category and Content groups check up to twice their limit (at most 24 candidates
   each) and stop at the requested number of released hits; a group can still be short when its candidates run
   out. A Content page dropped because a Product it names is withheld live is refilled by reading the group again
   with that Product withheld in Core (at most two such reads, see the group pages above); a group those reads do not
   complete makes the whole answer the catch-up outcome below. During Product catch-up the page is answered without `total`, `nextCursor` or counts, facets answer
   `unavailable`, and a continuation must restart (`runBoundDiscoveryQuery` and `filterReleasedPage` in
   `query/discovery-pipeline.ts`).
3. **What cannot be verified is withheld whole.** A failed fence, owner read or group read answers
   `SEARCH_UNAVAILABLE` for the whole request, never an empty group or a partial page (`query/outcome.ts`).

| Surface                                                 | What it may show                                                                                                                                                                                                                                                                                                                                         | Who decides                                                                          | Where Search enforces it                                                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product hit (`productId`)                               | A Product in the audience's current Assortment seal                                                                                                                                                                                                                                                                                                      | Assortment (Discovery Disclosure for the exact slice), Catalog (ACTIVE Product)      | Rebuild indexes seal members only; release fence (seal, policy epoch, Catalog fence) on every page                                                                        |
| Product `name`                                          | Catalog's approved title in exactly the request language                                                                                                                                                                                                                                                                                                 | Catalog (`CatalogSearchCandidateSchema`)                                             | Indexed document title (`projection/document/build.ts`)                                                                                                                   |
| Product `matches`                                       | Text: the public field and mechanism, never the attribute. Code: SKU or GTIN, `historical` for a former SKU. Filter: the filter's kind, never its value. A code a query only starts is never a reason                                                                                                                                                    | Catalog: MATCH and DISPLAY on every grant the source is read through                 | `publicReasons` in `query/listing.ts`, from the page's sealed evidence only                                                                                               |
| Product `exactTarget`                                   | One Variant, or one Variant's package, that a code matched. Match identity, never a URL or purchase grant                                                                                                                                                                                                                                                | Catalog (the code target's DISPLAY bit)                                              | `assembleProducts` in `query/listing.ts`: omitted when any match is undisclosed or another member competes                                                                |
| `prices` (Product listing)                              | Pre-tax one-unit display prices, only for a signed-in B2C request with `retail.pricing: "one_unit"`, only for a complete answer of 1 to 24 Products. Never for a Guest, never on B2B                                                                                                                                                                     | Customer Context (the customer's profile), Pricing (alternatives)                    | Edge `answerSearchList`: the listing is observed again after pricing and must be unchanged                                                                                |
| `link`                                                  | Registry links exact Variants directly and packages to the Product canonical (`navigationHint: not_applied`). `NO_ROUTE` removes Category and Content hits, not Products. `TEMPORARILY_UNAVAILABLE` keeps every hit.                                                                                                                                     | Storefront Registry                                                                  | `query/storefront-links.ts`: verified hits only; after a Registry call the release is checked again                                                                       |
| Category hit (`categoryId`, `name`)                     | An ACTIVE Category whose APPROVED label in the request language answers the query. Nothing about its Products                                                                                                                                                                                                                                            | Catalog: `CATEGORY_IDENTITY` DISPLAY and `CATEGORY_LABEL` DISPLAY and MATCH, now     | The pointed Core Category group unit; `catalog.public_category_hits` confirms each hit at release. The same public Categories answer on B2B                               |
| Content hit (`contentId`, `name`, `useKey`, `language`) | A page, article, service page or legal page whose use, determined at the Tenant, the storefront's channel or its own Storefront for its registration, names a PUBLISHED Variant in exactly the request language; its published title (and under defaults v2 its seo summary and description) is matched, the title shown                                 | Content (publication and use selection)                                              | The pointed Core Content unit of the asking storefront's page choice; `content.published_page_hits` confirms each hit at its target. B2B reads the storefront's B2B pages |
| Suggestions                                             | The same Product, Category and Content hits as above, deduplicated, without `total` or cursor. A group with limit 0 is omitted; suggestions turned off answer `disabled`                                                                                                                                                                                 | As the hits                                                                          | `query/suggestions.ts`: the Product suggestions go through the same release as a Full Search page                                                                         |
| `facets` values                                         | Only FACET-granted values of indexed Products: categories (direct and ancestors), brand, attribute and axis values the storefront's facet selection enables                                                                                                                                                                                              | Catalog (FACET grant; no label, code or identity grant stands in)                    | `mapAuthorizedFacetValues` in `facets/evidence.ts` builds the lane's facet dictionary                                                                                     |
| `facets` counts and ranges                              | Exact counts over the complete authorized population, never narrowed by the cursor; under a price range or a stock filter, each value's hypothetical answer under the same filters, or `uncounted`. `unavailable` when they cannot be exact (a dropped Product, more than 20 count targets, an ambiguous attribute role); an unknown count is never zero | Follows from the rows above                                                          | `query/listing-facets.ts`, `filterReleasedPage`                                                                                                                           |
| Filter on a value no visible Product carries            | A complete empty page, byte-identical for a value only hidden Products carry, a MATCH-only value and a value that does not exist                                                                                                                                                                                                                         | Follows from the facet dictionary                                                    | `filtersOf` in `query/listing-facets.ts`                                                                                                                                  |
| `total`                                                 | The exact number of authorized Products; present only when exact, so absent when page Products were dropped                                                                                                                                                                                                                                              | Follows from rule 1                                                                  | `publicProductPage` in `query/listing.ts`, `filterReleasedPage`                                                                                                           |
| Order (`sort`, rank)                                    | Relevance or title order over the authorized corpus; price order only with priced Retail                                                                                                                                                                                                                                                                 | Follows from rule 1; Pricing for price order                                         | Core page over the sealed lane                                                                                                                                            |
| `nextCursor`                                            | An encrypted token bound to the lane, the audience (Tenant, seller, storefront, Market, channel, customer claims), the request digest and the owner stamps; at most 5 minutes old. None when page Products were dropped                                                                                                                                  | Search                                                                               | `query/cursor.ts`: malformed, foreign, stale and expired tokens all answer the same `SEARCH_RESTART_REQUIRED`                                                             |
| `groupOrder`, `disabled`, `empty_query`                 | The configured group order, never derived from what a group holds. `disabled` only from an explicit Tenant or Storefront setting, never from readiness                                                                                                                                                                                                   | Search configuration                                                                 | `query/full-search.ts`, `query/outcome.ts`                                                                                                                                |
| Refusals                                                | A status and problem code only, never a reason: `SEARCH_UNAVAILABLE` (503), `SEARCH_RESTART_REQUIRED` (409), `PROFILE_ACCESS_DENIED` (a company selection refused or revoked; never a fallback to Guest), `REQUEST_TOO_LARGE` (a priced listing beyond one page)                                                                                         | Search, Customer Context                                                             | Edge `search-outcome-mapping.ts`                                                                                                                                          |
| Preview and explain (staff only)                        | The live and proposed first pages; for one named Product `in_answer` with position, pin and public reasons, otherwise `not_in_answer` with the same statements for hidden, foreign, unknown and lower-ranked Products                                                                                                                                    | Search (`commerce.search.preview.authorize`, granted per Storefront)                 | `query/preview.ts`: reads nothing beyond the two released pages                                                                                                           |
| Images, media, snippets                                 | None. The public answer has no such field                                                                                                                                                                                                                                                                                                                | Catalog Media Assignment and Core Media, or a published Content revision, when added | Not built                                                                                                                                                                 |

**Evidence.** Unit tests in `verticals/commerce-search/tests/unit/`: `discovery-hidden-pair.test.ts` (hidden matches
change no relevance, count, page boundary or error), `retail-listing.test.ts` (filters before paging, totals and
facets; discards hits, totals, facets and the cursor on refusal or a policy change), `company-serving.test.ts` (drops
the named Products and hides exact totals and facets while a company seal catches up), `module-foundation.test.ts`
(hidden-only, MATCH-only and unknown filter values answer byte-identical empty pages), `facets.test.ts`,
`query-groups.test.ts` and `foundation-contracts.test.ts`. The [owner inputs](COMMERCE_OWNER_INPUTS.md#evidence)
map PostgreSQL scenarios to the Guest, Retail and B2B discovery suites.
`scripts/search-dev-proof/leak.mts` checks the same surfaces end to end against DEV; it does not run in CI.

## Performance budgets

These are p99 budgets, uncached, at 50 requests in flight, with the worst case included (1,000 Variants and 4,000
codes per Product):

| Operation                                                                                                             | Uncached p99 |
| --------------------------------------------------------------------------------------------------------------------- | ------------ |
| Full search, filtered listing (storefront), staff discovery                                                           | ≤ 800 ms     |
| Suggestions                                                                                                           | ≤ 300 ms     |
| Every other user- or operator-facing operation (opening a hit, owner reads, configuration commands, rebuild requests) | < 1 s        |

Caches never hide cost. A cached tier (p99 of 400 ms for full search and 150 ms for suggestions) is optional and
never blocks delivery. The following are not delivery: a fast refusal, a benchmark-only binding, or a budget on
paper.

### How the budgets are enforced

PR gates are deterministic and use no timing:

- **Per-execution counts**, recorded where the SQL is dispatched: statements, transaction controls, commits, owner
  calls, mints, redemptions, evidence rows and connection depth per path. The recorder is
  `packages/core-runtime/tests/support/search-cost-recorder.ts`; examples are `governed-opener-cost.test.ts`,
  `read-settlement-cost.test.ts` and `gateway-delegation-issuer-cost.test.ts`. Each path has its own budget, not one
  per-hop number.
- **Storefront hop gate** (P-8 as amended 2026-12-11): a warm storefront read makes at most 1 owner hop (edge to
  Search), 0 mints, at most 18 statements in 2 transactions (Core page, fence) and writes no evidence row. Search's
  side (which calls and transactions a read opens, cold and warm) is gated in Commerce Search's
  `query-groups.test.ts`; the statements at the PostgreSQL wire in `search-hop-gates.test.ts`.
  **Open gap:** the two-transaction gate does not prove a read with Registry contact. That path adds a Shell
  assertion request, a Registry read with its own evidence and another Search fence. It exceeds P-8; the
  no-contact count must not be reported as the cost of a linked read.
- **Plan, row-work, heap-fetch and spill bounds** on real PostgreSQL, run as the runtime role. EXPLAIN ANALYZE
  timing is never a pass criterion.
- **The worst-case fixture** (G-BOUND, `packages/core-runtime/tests/support/search-worst-case-fixture.ts`): one
  deterministic owner-level dataset at the Core bounds. Core, Catalog, Commerce Search and OntOS Search each derive
  their own representation from it. Member-bitmap postings are built only if the row-work gate fails on this
  fixture.
- **Differential equality**: the SQL path against the reference evaluator.

For a verified Guest relay, the private `Commerce Search guest timing` log joins to the edge request by its
canonical v4 correlation ID. It measures the query inside the handler, not HTTP admission, encoding or transport.
`pageCalls` counts started Core pages; `pageMillis` and `releaseMillis` sum page and initial release work (including
group reads) across attempts. `linksMillis` covers address confirmation and `recheckMillis` the subsequent release
check, not the local guard. Only reached phases are recorded, including interrupted waits. These diagnostics do not
change the wire response or metric labels. They are not a capacity result; do not subtract times across hosts.

The p99 itself is proven only by the capacity job (G-CAPACITY) on DEV, against the exact integrated SHA:

- a fixed number of scheduled attempts per class and cohort;
- typed expected outcomes;
- no hidden retries;
- errors count against their class.

Running it at full scale needs the owner's budget approval. Without approval it is built and dry-run.

The call path is the same for both consumers:

- mint just in time;
- redeem once under each audience's own role, with a bounded background sweep;
- one opener per governed transaction, keeping the post-lock authority snapshot and the post-wait trusted time;
- one set-based evidence write per run (none for the storefront Guest reads);
- explicit pool sizing and one monotonic deadline;
- no connection held across owner transport.

## Code map

| Area                                   | Where                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Engine, oracle, SQL                    | `packages/core-runtime/src/search/structured/`                                                                          |
| Shared contract, staff corpus, writers | `packages/core-runtime/src/search/foundation/`                                                                          |
| Staff provisioning                     | `packages/core-runtime/src/modules/tenant-module-state-service.ts`, `search/foundation/staff-provisioning.ts`           |
| OntOS Search module                    | `apps/shell-super-app/api/ontos-search/`                                                                                |
| Staff contribution generator           | `scripts/scaffolding/governed-contribution/index-contribution.mts` (`pnpm scaffold:staff-index`)                        |
| Owner staff writers                    | `verticals/<owner>/src/search/*.staff-index.ts` (generated), `src/services/*-staff-index.service.ts`                    |
| Commerce Search                        | `verticals/commerce-search/src/{projection,query,configuration}/`                                                       |
| Storefront edge                        | `packages/commerce-storefront-api-contracts/src/search.ts`, `verticals/commerce-storefront-api/api/ingress/search-*.ts` |
| Cost recorder, worst-case fixture      | `packages/core-runtime/tests/support/search-cost-recorder.ts`, `search-worst-case-fixture.ts`                           |
