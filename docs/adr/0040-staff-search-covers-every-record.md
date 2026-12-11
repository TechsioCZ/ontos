---
status: accepted
---

# ADR-0040: Staff search covers every record a staff member may open

> **Status, 11 December 2026.** `accepted` (owner decision, issue #1599). Changes the staff adoption rule of
> [OntOS Search](../../app/docs/architecture/search/OVERVIEW.md#adoption); supersedes no ADR.

## Context

OntOS staff search indexed a unit only when Core Access could evaluate its whole visibility in SQL and the owner bound
a LIST read. Everything else was `exact-lookup-only` or `blocked`: Inventory Reservations (their records name no
company), Stock Locations (no staff read at all), Source Conflicts and Customer Groups (no LIST read), and Customer
Context Saved Addresses and profiles (visible only through the owner's own Counterparty and Retail Portal grants). A
staff member could open such a record but never find it.

## Decision

1. **Every searchable record is indexed.** Owners write entries from their business writes, never from a list read.
   A unit the owner lists nowhere is decided under its governed **detail** read: the read that opens one record is
   the authority that decides whether the record may be found. A unit without any governed staff read gets a minimal
   one (Inventory's `stock-location-detail`).
2. **Core prefilters what it can evaluate.** Tenant, module state, the governed read's grant in its company context,
   the legal entity where an entry records one, the row predicate and hidden field classes stay in Core's SQL, so the
   candidate set stays small. A read decided in the selected company over records that name none
   (`unrecorded-legal-entity`) admits those entries on the company question.
3. **The owner decides what Core cannot.** A unit whose visibility depends on owner facts Core Access does not
   evaluate binds the owner's **published staff visibility function** (`ownerVisibility: { sqlFunction }`, an
   owner-published read function, [DATABASE_TRUST_BOUNDARIES](../../app/docs/architecture/DATABASE_TRUST_BOUNDARIES.md))
   and is *owner-checked*: `<schema>.<name>(principal uuid) returns setof text`, STABLE and read-only, granted to
   `ontos_runtime`, answering the record ids the principal may see in the session's Tenant and company by the same rule
   as the owner's detail read. Core adds one conjunct per owner-checked unit to its page statement, so the owner's rule
   runs in the page's own snapshot. SpiceDB answers where it is the authority (Core's grant check above); the owner's
   own state answers the rest. (Amended 12 December 2026: this replaced the per-page batched owner visibility read over
   HTTP, its three candidate pages and its missing `total`.)
4. **Nothing hidden leaves the server.** A record the owner's function does not name never leaves PostgreSQL: no
   title, count or snippet of it is returned, and `total` is exact again.

## Consequences

- Indexed, each written in the transaction of its business write and filled by a first build: Inventory Reservations
  (the reservation create worker writes the entry in the finalizer's transaction), Stock Locations and Source
  Conflicts; Customer Context Saved Addresses (owner-checked) and Customer Groups; Catalog Brands (current-state read,
  `unrecorded-legal-entity`), Product Units, Attribute Definitions, Controlled Attribute Values and Product Types (each
  under a new tenant detail read); Content revisions (preview read, variant as record key); committed Commerce Orders
  (under the new staff read `commerce.order.order.read` in the selling Legal Entity: number as title and code, state,
  total and storefront, postal addresses; the commit writes the entry, the approval consumption updates its state);
  Assortment Rules and Rule Revisions (Tenant records, `unrecorded-legal-entity`; a retired Rule stays findable) and
  Applicability Bindings and Closed Assortment Boundaries (owner-checked by `assortment.staff_search_visible_*`,
  scheduled, current or ended alike: dates are shown, never a visibility rule), each under a new staff
  detail read `commerce.assortment.<record>.read`; records written before are filled by the first build the migrator's
  release step runs as the `assortment_worker` login, as Assortment has no worker process of its own; Symmy
  jobs and synchronous admissions (new staff detail reads `integration.symmy.import-job.read` and
  `integration.symmy.sync-admission.read`; every execution transition and retention purge rewrites the entry).
- Every deploy provisions the staff units of the release it deploys: the migrator's release step
  (`app/scripts/release-staff-search.mts`, after every migration) reconciles every active Tenant's staff corpus with the
  staff search composition that release ships (`app/topology/staff-search-composition.json`, generated from the owners'
  manifests by `pnpm staff-search:composition` and checked in CI), then runs the first build of an owner that has no worker process of its own
  (Assortment, as `assortment_worker`). It is idempotent, prints one line per Tenant and fails the deploy on a Tenant
  it could not reconcile or build; no per-Tenant step is left to an operator.
- Tax finalization is found through its Order: its only searchable fact, the tax total, is in the Order's entry, and
  its own read stays the Order's actor read.
- An entry may name related entries of other owners' units its registration declares (`relations`): it also matches
  what an admitted related entry matches, decided in the same page statement under the related unit's own grants and
  field gates, so nothing is found or counted through text the caller could not find on the related entry. A related
  entry may be named by an alias key its owner writes (`core.search_structured_staff_alias`): an Order names its
  buyer's Counterparty, which Party Registry writes as an alias of the Counterparty's Party when the Counterparty is
  created (and moves on a merge, and fills once per unit incarnation). Staff with the Order read and the Party name
  find the Order by the buyer's name, and a rename is searched in the Party's own commit; the name is never copied.
- Not yet indexed, with the reason: the Customer Context profiles (no text of their own; their name is the Party's,
  which is indexed).
- An owner-checked unit needs no extra grant: its governed detail read is still decided by Core, and the owner's
  function narrows it. The owner keeps one PostgreSQL test proving its function answers what its detail read's owner
  rule answers (Saved Address: `saved-address-staff-visibility-postgres.test.ts`).
- Latency: an owner-checked unit costs no round trip of its own; a staff search is one Core page. With the staff
  search fast path (OVERVIEW, "One discovery request") a caller's next search also skips the access engine.
