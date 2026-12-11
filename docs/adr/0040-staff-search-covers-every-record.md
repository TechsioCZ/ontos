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
   evaluate binds the owner's **batched staff visibility read** (`ownerVisibility`) and is *owner-checked*: Core's page
   is a candidate set, and the Shell asks each owning module once per page, as the searching staff member, which of
   its candidates that caller may see, by the same rule as the owner's detail read. SpiceDB answers where it is the
   authority (Core's grant check above); the owner's own state answers the rest.
4. **Nothing hidden leaves the server.** A candidate the owner does not admit is dropped before the answer is built:
   no title, count or snippet of it is returned. A population with an owner-checked unit answers no `total`; the page
   reads at most three Core pages to fill itself and otherwise returns the visible hits with the continuation, so more
   may follow. An owner that cannot answer makes the discovery unavailable, never a wider page.

## Consequences

- Inventory Reservations, Stock Locations and Source Conflicts, and Customer Context Saved Addresses are indexed. The
  Customer Context profiles and Customer Groups, and units outside `staff-search.registrations.ts` (Assortment,
  Commerce Order, Symmy, Tax finalization, Content revisions, the remaining Catalog units), follow the same rule as
  their owners add a governed read, a writer and, where needed, a visibility read.
- An owner visibility read is a governed read with its own declaration; roles that search owner-checked units need
  its grant.
- Latency of a page with owner-checked hits includes one owner round trip per owning module per Core page.
