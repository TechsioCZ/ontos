---
status: accepted
---

# ADR-0031: Core Media Launch uses one Current V1 per Media Asset

Accepted by the Product Owner for [D20 / #1428](https://github.com/TechsioCZ/ontos/issues/1428) and
the [roadmap #253, step 20](https://github.com/TechsioCZ/ontos/issues/253#issuecomment-5661414584).

[ADR-0042](0042-core-media-content-disposal.md) supersedes this record on deletion only: Core Media can
erase the content of an asset and keeps its row as a tombstone.

## Context

OntOS needs a small Core-owned capability to persist and govern access to files. The existing Core
Media Asset is the durable identity of one file intake. Catalog already relies on an owner-issued
Current revision through `CatalogDocumentOwnerRevision`; removing that contract would change an
accepted downstream domain boundary. Implementing an independent Documents owner, stable
multi-version Document aggregate, and revision publication lifecycle would expand D20 beyond
the approved Launch scope.

The considered Launch alternatives were a full versioned Documents model, changing the existing
Catalog Current contract to remove revisions, and preserving that contract with a single
logical revision per Media Asset. The Product Owner chose the last option.

## Decision

For Launch, each independently ingested file is represented by a distinct Core-owned Media Asset,
including when another independent upload has identical bytes. A retry of the same operation
preserves its original committed effect, rather than creating another intended asset.

Every **confirmed, usable** Media Asset has **exactly one logical owner-issued V1** that is
automatically **Current**, with `revision = 1`, for its exact owner-qualified `ResourceRef`.
The Current revision is derived from the authoritative Media Asset; there is no separate
`DocumentVersion` store, persistent Current pointer, revision-publishing operation, V2+, or
replace-in-place for Launch. The provider's object-version reference is technical content
identity, not a business revision or invented `revisionId`.

A Current revision is not Permission or proof of present availability. The owner must not claim
`AVAILABLE` for unconfirmed, corrupt, forbidden, or unavailable content. Governed operations
continue to use the existing Core authorization model in [ADR-0030](0030-granular-authorization.md).

Catalog owns Product/Variant assignments, business purpose, ordering, and their historical
Accepted facts; Core Media owns file content and its identity. A new set of bytes creates
a **new Media Asset**. Using it in place of an earlier asset requires an **explicit business-owner
assignment change**, and does not rewrite historical references. A Core Media Link is not a
transfer of the consuming module's ownership or an authorization grant; this preserves
[ADR-0006](0006-explicit-domain-tables-plus-resource-ref.md).

## Consequences

- The existing Catalog owner-issued Current/revision contract remains compatible at Launch
  without a multi-version Documents domain. The minimal Core owner Current read and its
  production Catalog binding belong to [#1443](https://github.com/TechsioCZ/ontos/issues/1443),
  with actual end-to-end proof in [#1446](https://github.com/TechsioCZ/ontos/issues/1446).
- Core Media stays a Core-owned system capability, not a tenant-optional MicroVertical,
  second canonical Document store, or independent permission system.
- Launch does not support a stable logical document identity spanning multiple Media Assets
  or version switching. Any future V2+ design needs a separately accepted decision on
  document identity, historic `ResourceRef` compatibility, and version lifecycle. It must not
  silently rewrite existing Accepted facts.
- The absence of new Evidence, Retention, Privacy, or physical DELETE workflows does not
  remove pre-existing obligations. Their applicability is assessed by their respective owners.

The closed `not_planned` issues [#1431](https://github.com/TechsioCZ/ontos/issues/1431)
and [#1444](https://github.com/TechsioCZ/ontos/issues/1444) record rejected earlier scope;
they do not supersede this accepted Launch decision and remain closed.

## Accepted amendment: explicit public use of one image

**Accepted by the Product Owner, 19 December 2026 (proposed 13 December 2026).** The Launch decisions above stand unchanged. This amendment covers [D27 #1710](https://github.com/TechsioCZ/ontos/issues/1710) (#1722, #1730) and D24/D25 public Content images (#2293). It adopts the existing Core public-use contract and requires an explicit audience choice by an authorized Principal.

- **A grant, not a property.** Core owns a revocable public-use grant for an exact, confirmed, ready Media Asset of a supported raster type (JPEG, PNG, GIF, WebP). Nothing is public by default; no upload, assignment, Content Publication or Withdrawal implicitly grants or revokes use. A grant changes neither the asset, its Current V1, business assignments nor any Permission.
- **Two explicit audiences.** An authorized user can choose **all Storefront Applications of this Tenant** (omit `storefrontApplicationId`, covering existing and future eligible applications) or **a specific Storefront Application** (its exact registration UUID from Storefront Registry, belonging to that Tenant; not a presentation key, host or language). Tenant-wide and separate application-specific grants may coexist, including grants to multiple individual applications. The management surface must expose both choices through the existing governed Core Actions, with the trusted Tenant and valid Registry identity verified at grant admission by the appropriate owner boundary. Revocation of an existing grant must remain possible if its application is no longer eligible. Use the existing Registry contract for application selection. Authority comes from [ADR-0030](0030-granular-authorization.md), not the audience choice or an administrator title. Its 19 December Full access amendment supersedes any assumption of mandatory manual Adoption for unchanged Full access. Automatic acquisition of a Permission never makes an image public; the authorized grant Action and explicit audience choice remain required.
- **Identity and selection.** Each distinct grant scope has its own opaque public id. Granting the same active scope again preserves its id. After revocation, a new grant requires a fresh intent and receives a new id. A retry of a committed request can return its original reply. It neither restores a revoked grant nor proves that the id still works. For a known application Core returns its current grant first. The only fallback is a current Tenant-wide grant. A lookup without an application ID considers only the Tenant-wide grant. The consuming owner still decides which Content, Products, assortment or links it may disclose.
- **Revocation is explicit.** Revoking with an application ID ends that grant alone. If a Tenant-wide grant remains, the application may still receive the Tenant-wide id; an application grant is not a negative override. Revoking without an application ID ends **all grants for that asset**, including individual ones. The current contract cannot revoke only the Tenant-wide grant while retaining individual grants. To restrict an already Tenant-wide image to selected applications, explicitly revoke all and grant the chosen applications again; no implicit change or atomic batch is claimed. The management surface must explain the affected audience before executing the governed revoke.
- **One anonymous route.** `GET` and `HEAD /core/media/public/:publicId` accept only the opaque grant id without credentials, rechecking the live grant and the confirmed object on each request. The application-specific audience limits issuance of a public id to the right consumer; it is not confidentiality, a caller/host allow-list, or authentication of the recipient. Anyone holding a valid id may fetch its bytes while the grant is current. Revocation cannot recall copies already fetched. No second public CMS route, staff-download credential, raw provider address, or new media version is introduced.

[ADR-0038](0038-storefront-registry-owns-public-addresses.md) defines the owner and composition boundary; [Core Media implementation](../../app/docs/architecture/CORE_MEDIA.md#public-use-and-the-anonymous-route) records the current mechanics. The existing grant/read/revoke storage and delivery semantics support both audiences. The accepted choice is not evidence that the authorized management UI, trusted Registry membership validation at grant admission, or reference Storefront composition is already delivered; these gaps are tracked in #1866 and #2293. Reuse existing owner contracts; introduce only a proven missing integration.
