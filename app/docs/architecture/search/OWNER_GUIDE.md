# Contributing a MicroVertical to OntOS Search

This guide is for the owner of a MicroVertical whose records staff should find in OntOS Search. It covers:

1. deciding how the module takes part;
2. generating the contribution;
3. binding the LIST read;
4. writing entries inside business transactions;
5. rebuilding;
6. testing.

The model behind it is in [OVERVIEW.md](OVERVIEW.md).

Terms:

- A **unit** is one resource type of your module: (your module, resource type, your module as writer).
- An **entry** is one record of a unit in the tenant's staff corpus.

## 1. Decide how each resource type takes part

Every resource type your module declares takes part in exactly one way, and you declare it in
`vertical.manifest.ts` under `publicSurface.staffSearch`. A module with no resource type declares an empty list,
with a comment saying why. `scripts/tests/ontos-search-adoption-registry.test.mts` fails if a vertical declares
nothing or omits a resource type.

| Adoption            | When                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `indexed`           | Everything below holds.                                                                                             |
| `exact-lookup-only` | Some condition below fails, and you serve a governed exact lookup of one record. Core gives the reason.             |
| `blocked`           | Some condition below fails, and you serve no exact lookup. Core gives the reason.                                   |
| `nothing-to-search` | The resource type has no text of its own worth finding (it is a fact of another record, found through that record). |

A unit can be indexed only if all of these hold:

1. **Visibility Core can evaluate.** The unit's complete staff visibility depends only on the dimensions Core
   Access evaluates: `legal-entity`, `record-key`, `amount`, `assigned`, `entrusted`, `team`. If visibility also
   depends on anything else, for example an effective period, the currentness of another owner, or a condition
   local to the owner, then the unit is not indexed. Core never indexes a unit as visible to everyone.
2. **Field grants Core can represent.** A caller's denied field must hide exactly the title and whole weight
   classes. All fields of one role are gated alike, and no identifier code is gated. If not, set
   `--field-grants-inexpressible true`.
3. **A governed LIST read.** Your records are listed under one of your own governed reads, and that read has a
   declared `legalEntityScope`. A grant to read one record by id is not permission to enumerate. Detail or history
   authority counts only if you establish equivalent list visibility.
4. **A writer in every business transaction** that changes an indexed field or the record's visibility (section
   4). If some path cannot write, the unit is `exact-lookup-only` or `blocked`.

Do not index a fact that becomes true or false over time without a write. Examples are a contact or identifier
with a future start or a scheduled end. A stored entry cannot follow such a fact. Leave it to your governed reads,
which decide it at the instant asked.

### Where a hit opens

A hit opens where its resource type says: `recordPage` on the resource type descriptor names the module's own page
contribution that shows one record and how that page takes the record's ID, in its route
(`{ page, parameter: { in: 'path', name: 'orderId' } }` for `/prodej/objednavky/:orderId`) or in its query
(`{ in: 'query', name: 'documentId' }`). An ID stored as `<company>.<id>` adds `recordId: 'company-prefixed'`.

A type without a page of its own opens in the Shell's record view. The module contributes it in
`shellContributions.resourceDetails` with `shellRecordViewContribution(<its detail read>, '<resource type>', view)`:
the Shell asks that read through the module's BFF as the caller, so the read's own access declaration and field read
groups decide what the page shows, and its 403 and 404 are the page's. `view.request` names the read's input: `'ref'`
or `'id'` (or `'refs'`/`'ids'` for a one-item list) for the record, `'now'` for the current instant, `{ value }` for a
fixed value. `view.record` is the dotted path of the record in the answer (`0`/`last` pick a list item) and
`view.title` its title field; the page shows every other plain field the read returned. Declaring a view whose input
the read does not accept fails when the module is defined.

A type whose owner has no read of the record alone declares `{ none: '<why>' }` and its hits show without a link. The
module manifest rejects a page that is not the module's own or whose route does not take exactly that parameter, and
`scripts/staff-search-record-pages.test.mts` fails for a searchable unit that opens nowhere without saying why.

## 2. Generate the contribution

```sh
pnpm scaffold:staff-index -- \
  --vertical <vertical> --name <name> --resource <resource> \
  --title <field> \
  --legal-entity-scope <required|optional|forbidden> \
  --exact-lookup <true|false> \
  --field-grants-inexpressible <true|false> \
  [--identifiers <fields>] [--secondary <fields>] [--body <fields>] [--repeated <fields>] \
  [--list-access <amount,assigned,entrusted,team>] [--other-dimensions <dimensions>]
```

| Flag                           | Meaning                                                                                                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--resource`                   | A resource type your module already declares (`./shared/resources/<resource>.ts` registered in the resource slot, or one inline declaration). Anything else is refused. |
| `--title`                      | The field whose text is the title (weight A). The hit title is a separate text you authorize, never copied from a field value.                                          |
| `--secondary`, `--body`        | Text fields of weight B and C.                                                                                                                                          |
| `--identifiers`                | Identifier codes. Each field key is the code kind. A code is matched whole, or by its start while it is typed (`KVX20` finds `KVX2025-0001`); never as text.            |
| `--repeated`                   | Text fields a record lists several values of. Each value is its own occurrence with its own revision and owner identity, never joined with another.                     |
| `--legal-entity-scope`         | The `legalEntityScope` of your staff LIST read (see the table below).                                                                                                   |
| `--list-access`                | The list-access columns your own LIST is decided on, besides the record key, which is always present.                                                                   |
| `--other-dimensions`           | Visibility dimensions Core Access does not evaluate. Naming any makes the unit `exact-lookup-only` or `blocked`, and no writer is generated.                            |
| `--exact-lookup`               | Whether you serve a governed exact lookup of one record.                                                                                                                |
| `--field-grants-inexpressible` | Whether your field grants vary by caller beyond hiding the title and whole roles.                                                                                       |

The generator writes:

- **The registration** in `src/staff-search.registrations.ts`, inside `// <generated-staff-search-registrations>`. It
  holds the unit, the declaration (dimensions, company scope, exact lookup, field grants) and the field roles. The
  module imports no UI: `vertical.manifest.ts` spreads its registrations into `publicSurface.staffSearch`, and your
  API and worker hosts bind `CoreSearchStaffWritersLive` to its `<module>StaffSearchDeployment` export. A host never
  imports `vertical.manifest.ts`. Running the generator again with the same flags changes nothing. Another
  registration of the same resource type is reported as drift.
- **For an indexed unit only, `src/search/<name>.staff-index.ts`.** It holds the typed entry of one record and the
  operations on the Core staff writer:
  - `upsert<Name>StaffIndexEntry` and `tombstone<Name>StaffIndexEntry` (a tombstone names the record's last legal
    entity as the company scope admits);
  - `begin<Name>StaffIndexRebuild`;
  - `backfill<Name>StaffIndexEntry`;
  - `flip<Name>StaffIndexRebuild`.

  Do not edit this file by hand. Run the generator again.

A registration that is not indexed may be written by hand in the manifest's `staffSearch`, when several resource types
share one declaration helper (for example in `verticals/commerce-order` and `verticals/assortment`).

### Company scope

The scope is the `legalEntityScope` of your staff LIST read.

| Scope       | An entry names a legal entity           | Typical record                                 |
| ----------- | --------------------------------------- | ---------------------------------------------- |
| `required`  | always, exactly one                     | a record of one company                        |
| `optional`  | when the record has one; otherwise none | a tenant record read under a company selection |
| `forbidden` | never                                   | a tenant-scoped record                         |

Core's definer routine refuses an entry whose legal entity contradicts the scope. The scope is fixed for a unit
epoch. Changing it creates a new incarnation of the unit (section 6).

## 3. Bind the LIST read

An indexed unit needs `listRead` next to its registration:

```ts
listRead: {
  read: partiesRead, // your governed LIST read registration itself, never a copied declaration
  fieldGates: [
    { field: 'display-name', gates: ['party.registry.party-search-identity.read'] },
    { field: 'alias-name', gates: ['party.registry.party-search-identity.read'] },
  ],
},
```

- `defineOntosModuleManifest` resolves `read` against its registered descriptor. It publishes the read key, the
  access declaration and the field read groups (`projectOntosStaffSearchRegistrations`).
- `fieldGates` names every mapped field exactly once. Use only field read groups of that read. An empty list
  attests that no further gate applies.
- Decoding refuses an incoherent binding as a contract error, never a weaker admission. Examples: a read of another
  module, a gate that is not a field read group of the read, a field missing or listed twice.
- If the binding is absent, the unit is `exact-lookup-only` or `blocked`.

The generator does not emit `listRead` yet, so add it by hand next to the generated registration. Until a unit's
binding is in its manifest, Core admits that unit as `exact-lookup-only` or `blocked`, even if everything else
qualifies.

## 4. Write the entry in the business transaction

The entry must change in the same commit as the facts it is built from. A revoked, reassigned, renamed or archived
record then changes in the corpus at the same instant.

1. **Composition.** Provide `CoreSearchStaffWritersLive(<unit>.writerModuleKey)` (from
   `@app/core-runtime/search/structured/persistence-write`) in your API composition layers, and in your worker
   composition if a worker changes indexed facts. `verticals/projects/api/index.ts` shows it.
2. **Bind the writer to the transaction.** In the owner transaction, get the writer from
   `CoreSearchStaffWriters.forTransaction(transaction)`. The transaction only invokes the granted Core definer
   routines. Do not add table grants so that a writer works.
3. **Write on every path.** Every Action or worker step that changes an indexed field, the title or a visibility
   column calls `upsert…` for the record. A record that is deleted, archived, revoked or no longer listed gets
   `tombstone…`. Paths that change none of these write nothing. Say which paths those are in the service's header
   comment (see `projects/src/services/project-staff-index.service.ts`).
4. **Version.** Give each write a positive `bigint` version that grows with every change of the record. Use the
   owner revision when you have one, and allocate it under the record's row lock. Do not use wall-clock time
   (`party-staff-index.service.ts` shows why and how).
   - A write at or below the stored version is a replay, and must carry the same content, or it is invalid.
   - Codes and team ids are written in one canonical order, so an equal-version replay is the same content.
5. **Grants.** Give every value your own MATCH and DISPLAY grants.
   - A value denied MATCH is not indexed.
   - DISPLAY never follows from MATCH.
   - Identical strings of different facts are separate occurrences, each with its own fact, locus and revision.
     Do not deduplicate by value.
   - A long text is one value. Do not split it into several facts.
   - If a record lists one identifier with contradictory grants, the write is refused before Core is called.
6. **Failures fail the change.**
   - `CoreSearchStaffNotProvisioned` means Core has not provisioned the tenant's corpus or this unit. Surface it to
     the operator as unavailable persistence with that reason. Never skip it.
   - A provisioned unit with no epoch answers `applied: false`. That is normal: the rebuild Core scheduled will read
     your record.

A live write goes to the serving epoch and, when a rebuild is open, to the building epoch too. A tombstone reaches
the building epoch even before the rebuild has written that record.

## 5. Rebuild

Core records rebuild work whenever an admitted unit has no serving epoch:

- first activation;
- a new or changed registration;
- a new corpus generation.

The work is keyed by (tenant, generation, unit, registration fingerprint). Your module runs it:

1. **Begin.** `begin…Rebuild` commits a new building epoch. Use the returned epoch; never compute one.
2. **Backfill.** Read your records in keyset pages, for example by id ascending with a bounded page size. Each page
   is a fresh read in its own short owner transaction, and each record goes through `backfill…Entry` with the
   epoch.
   - Do not lock whole pages for share, and do not bump versions while backfilling.
   - A backfill never replaces an equal or newer live write.
3. **Flip.** After the last page, call `flip…Rebuild` with the serving epoch you expect and the building epoch. It
   is a compare-and-set. If it fails, another rebuild began; stop.

Duplicates and retries are safe. A `begin` abandons any open building epoch, and an epoch that is not the building
one is refused. An incomplete or superseded epoch is never served.

Enumerating a whole tenant is rebuild authority, not an ordinary request. If your persistence is behind definer
routines:

- expose a paged routine with a pinned search path and positive bounded page sizes;
- revoke `PUBLIC`;
- grant EXECUTE only to the rebuild identity.

`commerce-market-catalog` and `commerce-customer-context` show the pattern.

Mount the rebuild as an owner-governed handler. It authorizes tenant, module and unit, then runs the three steps
above. Also mount a repair trigger an operator can use. Core never scans your tables.

## 6. Changing or removing a unit

The registration fingerprint covers the unit, the declaration (including the company scope), the field mapping and
the bound LIST read. If any of these changes, the next reconciliation (at release, after the migration) withdraws
the unit with its entries. A new incarnation without an epoch replaces it and serves nothing until your rebuild
flips. The unit is then reported as unavailable, not missing. Ship the change together with the rebuild work that
will run after it.

To stop contributing, change the adoption or remove the registration. The unit is withdrawn in the reconciliation
and is neither written nor served from that commit on. Remove the generated writer file and its calls in the same
change.

## 7. Tests

Use the existing units as templates: `party-registry`, `projects`, `catalog`, `commerce-market-catalog`,
`payment-term-catalog`.

| Test                                                    | What it proves                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/unit/staff-search-adoption.test.ts`              | The unit decoded from the real manifest gets the expected adoption. Its fingerprint and binding equal your read descriptor. Writes through your real services land in Core's in-memory staff corpus (the oracle). Denied rows and fields do not change the answer. |
| `tests/unit/<name>-staff-index.test.ts`                 | Mapping: roles, grants, occurrences, canonical order, hit title, equal-version replay, contradictory grants refused.                                                                                                                                               |
| `tests/integration/<name>-staff-index-postgres.test.ts` | On migrated PostgreSQL under production roles: create, change and archive through your owner persistence; rebuild of existing rows; a live write during a paused backfill; flip; served hits.                                                                      |
| `scripts/tests/ontos-search-adoption-registry.test.mts` | Your module declares every resource type, once, as its own. Runs for every vertical automatically.                                                                                                                                                                 |

Do not seed serving epochs in a test that claims readiness: activation and the rebuild must produce them.

## Checklist

- [ ] Every resource type of the module has a declared adoption. Every non-indexed one has a reason.
- [ ] Every indexed resource type declares its `recordPage`, or `{ none }` with the reason it has no page.
- [ ] `pnpm scaffold:staff-index` was run for each indexed unit. The generated file is not hand-edited.
- [ ] `listRead` binds your own governed LIST read, and every mapped field has its gates.
- [ ] `CoreSearchStaffWritersLive` is provided where indexed facts change.
- [ ] Every path that changes an indexed field or visibility writes or tombstones in its own transaction.
- [ ] Versions grow monotonically under the record lock, and no clock is used.
- [ ] `CoreSearchStaffNotProvisioned` fails the change and reaches the operator.
- [ ] A rebuild handler and a repair trigger are mounted, and the rebuild routine has minimum grants.
- [ ] Unit, mapping, PostgreSQL and adoption tests are present.
