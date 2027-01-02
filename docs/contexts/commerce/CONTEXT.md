# Commerce language

Commerce is a reusable B2C/B2B Application Composition. Customer deployments provide evidence and
configuration; they do not create separate products or hidden forks. This context owns accepted
Commerce semantics and vocabulary, not storage or transport mechanics. It extends
`../ontos/CONTEXT.md`; when the two contexts conflict, the OntOS context and accepted ADRs govern.

## Language rules and shared purchase context

**Qualified customer terminology** — `Customer` is never a standalone identity type or aggregate.
Always qualify the meaning: Customer Configuration, Retail Customer, Commerce Retail Customer
Profile, Commerce Counterparty Purchasing Profile, Commerce Customer Group, Customer Archive, or
another explicit context. Avoid unqualified `customer`, `customer record`, `customer ID`, and
`B2B Customer` when the intended subject is a Party, Counterparty, Principal, account, role, or
profile.

**Current** — Evaluated from authoritative facts, Permissions, Business Policies, and Effective
Periods valid at the trusted operation time. A value retained by a Cart, client, cache, proposal, or
previous evaluation is not Current merely because it still exists.

**Effective** — Valid at a stated instant under an explicit Effective Period. Unless an owning
capability says otherwise, `effective_from` is inclusive and `effective_to` is exclusive.

**Accepted** — Definitively used by a committed Order or another successful historical transition.
Accepted commercial terms are durable historical facts and are not recalculated from Current
profiles, policies, definitions, Permissions, or exchange rates.

**Snapshot** — Immutable historical representation of Accepted values and safe source references
needed to explain a committed business result. A Snapshot does not acquire ownership of the Current
source fact. An immutable prospective representation, such as a Purchase Proposal Revision, is not
an Accepted Order Snapshot.

**Monetary Amount** — Exact decimal amount paired with an explicit currency and supported precision.
Binary floating-point values and currency-less amounts are forbidden at business boundaries. The
owning capability defines permitted sign and rounding; Purchase Value and Purchase Limit are
non-negative.

**Selling Legal Entity** — Managed Legal Entity making the commercial offer, accepting the Order, and
acting as seller/invoice issuer for one Commerce Purchasing Context. It is explicit and is not
inferred from Tenant, Storefront hostname, or the Counterparty's Party.

**Commerce Market** — Stable declarative commercial/legal selling context for exactly one Selling
Legal Entity inside a Tenant. It may correspond to a country or region but is not a Tenant,
Environment, Deployment Topology, Storefront, currency, or fact owner; one Storefront may serve
several Markets and one Market may be served by several Storefronts. A different Selling Legal
Entity requires a different Commerce Market identity rather than reusing the same Market label.

**Commerce Market Resolution** — Current decision establishing one exact eligible Selling Legal
Entity + Commerce Market + Channel tuple for purchase-ready use. It validates explicit/default
selection against Market lifecycle and Storefront associations without inferring authority from
hostname, locale, IP, shipping address, currency, or technical ordering. When eligibility is a set
claim, the result uses the shared OntOS Owner-Verifiable Set Completeness Evidence contract.

**Purchasing Subject** — Commercial subject whose Commerce profile and settings apply to one
purchase: either a Retail Customer in relation to a Selling Legal Entity, or one Counterparty. The
Purchasing Subject is distinct from the acting Principal or Guest.

**Commerce Customer Context** — Planning umbrella for Commerce-owned profiles, commercial settings,
Counterparty access, customer-facing history, and their relationships. It is not itself a Module
Contract Identity, database aggregate, Party type, Permission, or per-purchase context.

**Commerce Purchasing Context** — Trusted context for one Current purchase. It identifies Tenant,
Selling Legal Entity, Channel, Storefront, Commerce Market, the **Purchasing Subject** and acting
Principal or the **Guest Purchase Context** and acting **Guest**, the proposed purchase or existing
**Cart**, locale, choices and operation time needed by the decision. It is resolved per operation
and is not a durable profile or authorization grant. Client-supplied identifiers are
requests to resolve context, never trusted authority. Storefront may be present for routing,
presentation, audit, security, or Market resolution, but it is not a Pricing monetary selector.

The **Inventory-qualified Commerce Purchasing Context** is the narrower owner-verified view required by a particular Inventory operation, as defined in the [Inventory context](../inventory/CONTEXT.md). It does not replace the full Commerce Purchasing Context or turn Stock Sharing Eligibility into the acting Principal's Permission or a Reservation guarantee.

## Delivery and applications

**Commerce Application Composition** — Shared dependency-closed set of Commerce modules used by
permitted Customer Configurations.

**Production Deployment Snapshot** — Captured deployed package proving what code and Connector seams
existed at capture time. It does not prove activation, traffic, or business necessity.

**Deployed Capability** — Behavior present in a deployment whose Current activation or use has not
been established.

**Active Behavior** — Behavior confirmed by observation, runtime evidence, or an operator. It is
input to a cutline, not an automatic requirement.

**Production-complete Launch** — Point at which a replacement can safely take over every Accepted
launch Channel and required end-to-end outcome. It does not mean parity with all legacy behavior.

**Launch Capability** — Capability required for launch because it is active, revenue-critical,
operationally necessary, legally required, or explicitly promised.

**Later Capability** — Useful capability deliberately deferred because launch does not depend on it.

**Archived Capability** — Historical behavior or data retained read-only for service, audit,
accounting, or legal obligations.

**Retired Capability** — Behavior deliberately absent because it is unused, obsolete, unsafe, or
unvalidated legacy breadth.

**Storefront Application** — Independently deployed customer-facing Channel Application outside the
standard Shell. It owns presentation, routing, branding, interaction, and SEO, not canonical
Commerce facts. Storefront identity, hostname, route, locale, or branding never select Price,
Quantity Tier, Pricing-owned Discount, Pricing Commercial Fee, ZERO_FLOOR Authorization, or another
canonical Pricing monetary result.
_Avoid_: Storefront price list, Storefront price override, frontend-owned monetary calculation.

**Storefront Client** — Tenant-bound service Principal identifying the backend of one Storefront
Application. Its own rotatable credentials authenticate the application. A protected customer
operation separately establishes the acting Principal, the target and the required Current
Permissions.

**Storefront Client Binding** — Authorized association of a **Storefront Client** with one
**Storefront Application** in the same **Tenant** and an explicitly permitted set of **Selling Legal
Entities**. It is distinct from a **Storefront Host Binding** and grants no visitor **Permission**.
_Avoid_: host binding for a client association, customer binding, client credentials as customer
authority.

**Commerce Storefront API** — Native server-to-server Channel edge for the backend of a Storefront
Application. It verifies the Storefront Client, establishes the acting Principal or Guest context
required by the operation, resolves trusted Commerce Purchasing Context, and exposes explicitly
approved public owner reads and Actions. The Storefront Application owns its browser-facing boundary.
Each owner retains its canonical facts and business effects. The edge owns no durable business workflows.

**Medusa Store Compatibility Facade** — Historical term. A legacy translation surface ADR-0017 once
permitted and [ADR-0034](../../adr/0034-commerce-storefront-api-edge.md) excludes: no OntOS surface
offers it. The **Commerce Storefront API** has native OntOS operations only.
_Avoid_: compatibility route, Medusa-shaped contract as a current option.

**Commerce Operations** — Commerce-specific staff capabilities presented in the existing OntOS
Admin over public owner contracts. They retain the existing staff authentication and authorization
boundary, remain distinct from Shell/Core platform responsibilities and **Storefront Applications**,
and own neither canonical business facts nor a second administration system.
_Avoid_: separate Commerce Operations application or MicroVertical, central Commerce workflow owner.

**Commerce Portal Account** — Commerce-governed authentication account represented by one stable
Commerce Portal Account Subject in the dedicated Commerce Authentication Namespace. It is not
Tenant-scoped; each Tenant uses a separate Principal Auth Binding to map the same account subject to
one Tenant-scoped Principal. The authentication provider owns credentials, Authentication
Identifiers and sessions; the account is not Party identity, Principal, profile access, or purchasing
authority.
_Avoid_: email/telephone as account identity, Tenant as part of the account identity, provider
technology name without realm/namespace qualification, Portal Account used as Purchasing Subject.

**Commerce Portal Account Subject** — Exact external authentication subject representing one
Commerce Portal Account: `(Authentication Namespace, subjectType=user, providerSubjectId)`.
`providerSubjectId` is the provider's stable opaque user-subject identifier; `subjectType=user` is an
explicit Commerce Launch invariant, not an omitted identity dimension. The subject is cross-Tenant;
Tenant belongs to the separate Core Principal Auth Binding key, not to account-subject identity. It
is not an Authentication Identifier, Session, Principal, Party, profile, or Permission.
_Avoid_: `(Tenant, providerSubjectId)` as account identity, email/telephone as subject, provider
technology name as namespace, provider-local ID without namespace/subject type.

**Authentication Identifier** — Provider-owned login or recovery identifier for a Commerce Portal
Account, such as email, telephone, or provider login handle. It is not a Party Registry Contact Point
merely because the literal value is equal, and proving control of it does not prove Party/profile or
Counterparty authority.

**Commerce Portal Session** — Provider-owned session proving authentication of one exact Commerce
Portal Account Subject. It is not a Tenant selection, Principal Auth Binding, Retail Portal Profile
Binding, Counterparty access, or Permission.

**Commerce Portal Enrollment Attempt** — Commerce-owned durable correlation and recovery anchor for
one exact portal enrollment intent across separately owned account, Core identity, Party/profile, and
access transitions. Once known, it correlates the exact Commerce Portal Account Subject without
becoming owner of that subject or pretending downstream facts share one business transaction.

**Account Recovery** — Authentication flow restoring access to the same exact Commerce Portal
Account Subject under approved recovery evidence. It does not silently reactivate a Principal Auth
Binding, Retail Portal Profile Binding or Permission Grant, Counterparty Permission, or Guest Order
visibility.

## Storefront routing and public presentation

**Storefront Host Binding** — Authorized association of a public hostname with one **Storefront
Application** and its **Tenant**, with at most one Current binding for that hostname in the
governed public host space. It identifies presentation scope, not Commerce Market, Selling Legal
Entity, Price or a visitor's Permission.
_Avoid_: Storefront Client Binding, hostname as Market or customer authority.

**Storefront Route Target** — Explicit typed subject of a Storefront page: a Product, Product
Category, Content with its approved page use and exact **Content Scope**, or the Storefront's
own homepage root. Its identity persists when Current public use is unavailable; a Variant
is a choice within a Product page, and the homepage is not a Catalog or Content Resource.
_Avoid_: slug as Resource identity, unqualified Category, implicit Content use.

**Storefront Address Assignment** — Durable, authorized association of a public address with an
exact **Storefront Route Target**, **Storefront Application** and actual language, owned by
Storefront Registry. Its existence is not evidence that the target is Current or publicly disclosable.
_Avoid_: URL cache, slug as Resource identity, address assignment as a disclosure grant.

**Canonical Storefront URL** — The preferred public address of an exact **Storefront Route Target**
in one **Storefront Application** and actual language, on that language's explicitly preferred host;
a Product has at most one indexable canonical address in that scope. It neither grants public
visibility nor changes with a visitor's purchasing context, Product Category ordering or Variant choice.
_Avoid_: first Product Category URL, Variant canonical, Storefront URL as Catalog Selection.

**Storefront Deep Link** — An address of a Product detail that denotes an exact supported choice of
**Catalog Selection Target** within that Product, with any further explicitly supported selection
parameters. It is not a second **Canonical Storefront URL**, a purchase-ready Catalog Selection,
a price or an availability guarantee.
_Avoid_: Variant canonical, guessed offer URL, optional navigation hint as an exact deep link.

**Storefront Navigation Hint** — An optional requested preselection of an exact **Catalog
Selection Target** accompanying an independently requested Product navigation; the hint may be
explicitly unapplied without invalidating that Product navigation. It is not a required
**Storefront Deep Link**, **Catalog Selection** or purchase authority.
_Avoid_: exact deep link with silent fallback, inferred default Variant.

**Storefront URL Alias** — An alternative or historical public address reserved for its original target and
Storefront scope after an authorized URL change. It preserves address continuity without transferring
Resource identity or granting permission to disclose the destination.
_Avoid_: Resource Alias used for a URL change, reusable slug, automatic alias expiry.

**Storefront URL Retirement** — Authorized permanent end of public use of an address without an
approved usable replacement. It preserves the historical address reservation and is distinct from
Content Withdrawal, missing translation, denied visibility or an owner outage.

**Storefront URL Resolution** — Current, purpose-scoped result establishing whether an exact
**Storefront Route Target** has a safely usable address for the requested **Storefront
Application**, actual language and authorized disclosure context, including commercial context
where material. Each Content language representation requires its own explicit **Content
Variant Selection** for the approved page use and exact **Content Scope**, without automatic
substitution by language or scope.

**Storefront Site Scope** — An explicitly approved public host and applicable path boundary of one
**Storefront Application**, within which eligible public representations in their actual languages
are determined. It remains distinguishable when no representation is currently eligible; it is
not the eligible set, a Commerce Market or a separate application identity.
_Avoid_: whole Tenant as site, all hosts of an application as one implicit publication scope.

**Storefront Address Inventory** — Registry-governed set of **Storefront Address Assignments** and
their relevant address dispositions in an explicitly authorized scope. Completeness of this set
does not by itself prove completeness of currently disclosable, indexable or purchasable targets.
_Avoid_: Product listing as complete URL inventory, public eligible set as the durable address state.

## Channel Publication

**Channel Publication** — Commerce capability that derives and issues public machine-readable
representations from the authoritative facts and public-use decisions of their owners. It owns
the output and its issuance while each source retains authority over its facts and their use.
_Avoid_: Content Publication, a second source of commercial truth.

**Publication Target** — Stable identity of one output for a **Tenant**, purpose,
**Publication Recipient** and **Publication Context**. An ordinary configuration change preserves
the target, while a materially different recipient or context requires a distinct target.
_Avoid_: a separate target for each language or file of one sitemap.

**Publication Recipient** — Intended consumer or class of consumers of a **Publication Target**.
Its rules determine how an offer is identified and which set of entries a replacement covers.
_Avoid_: recipient as a B2C or B2B Channel, recipient account as a disclosure grant.

**Publication Context** — Exact public scope within one **Tenant**. A product feed has one
**Storefront Application**, actual language, **Channel**, **Commerce Market**, **Selling Legal Entity**,
currency, purpose and public audience, while a sitemap covers one **Storefront Site Scope** across
all its eligible actual languages, even when none currently qualify.
_Avoid_: Commerce Purchasing Context, worker permission, Storefront as a price selector.

**Publication Configuration** — Governed settings of a **Publication Target** within its approved
**Publication Context**, including format, mappings, exclusions, explicitly selected product
configurations, compatible recipient registration and update settings. The settings are distinct
from the intent to issue the output and confer no **Publication Eligibility**.

**Publication Item** — One entry of a **Publication Target** representing either an exact
**Storefront Route Target** in its actual language or an offered **Catalog Selection** with the
relevant **Quantity** and **Unit**. Its identity survives temporary ineligibility or a change of
address for the same subject and remains distinct from the recipient's key.
_Avoid_: URL, Product, SKU, GTIN or a target-local identifier as an automatic recipient key.

**Publication Eligibility** — Current suitability of a **Publication Item** or **Publication Target**
for its exact representation under the required owner decisions and recipient rules. A target
also needs evidence of the required coverage and compatibility of the output as a whole, even
when every included item qualifies.
_Avoid_: a second Assortment decision, permission to read a source, unknown as confirmed absence.

**Publication Generation Attempt** — One attempt to construct an output for a **Publication Target**
and **Publication Configuration**. Its outcome is distinct from creation, issuance or receipt of a
**Publication Revision**.

**Publication Revision** — Completed, immutable representation for one **Publication Target** with
its **Publication Context**, **Publication Configuration** and distinguishable supporting evidence.
A sitemap index and all its parts belong to one revision.
_Avoid_: file contents alone as revision identity, historical evidence as continuing permission.

**Published Revision** — The **Publication Revision** currently issued at the entry point of a
**Publication Target** under valid intent, **Publication Eligibility** and required owner evidence.
The target can exist without a Published Revision.
_Avoid_: a completed attempt, access to an earlier part, or a retrieval as proof of current issuance.

**Publication Withdrawal** — Authorized end of issuance of a **Publication Target** until a new
authorized intent and Current evidence permit issuance again. It is distinct from loss of an item's
**Publication Eligibility**, temporary unavailability, **Content Withdrawal**, **Storefront URL
Retirement** and physical disposition.
_Avoid_: guaranteed deletion of a recipient's copy.

**Publication Reconciliation** — Re-establishment of agreement between a derived output, the
verified intent and **Publication Configuration** of its target, and the Current facts and complete
relevant scope of its owners. Source facts alone cannot restore an earlier publication decision.

**Recipient Acknowledgement** — Evidence from a **Publication Recipient** identifying the stage of
receipt or acceptance of a particular **Publication Revision**. Issuance or retrieval alone does
not establish remote import, indexing or removal.

## Commerce Search

This section records accepted target semantics. Shared planning, representation, evidence and
internal search terms belong to the [OntOS context](../ontos/CONTEXT.md); these definitions do not
assert that every supported capability is implemented or active.

**Commerce Search** — Module owning customer-facing discovery of **Products**, **Product Categories**
and Current published **Content**, including explicit category/filter-only browsing. It owns commerce
query, match, relevance, facet, result-group and configuration meaning and uses the shared
**OntOS Core Search** capability through public owner contracts. It is separate from **OntOS Search**,
which owns internal consumer semantics and has its own configuration and authorized scope. Sharing
infrastructure does not share grants or transfer source-owner facts. The D26 work-tree name does not
select the Module's technical identity or deployment topology.
_Avoid_: second Catalog, staff search as customer discovery, shared engine as shared Permission.

**Search Result Group** — Separate set of safely disclosable hits for one supported owner Resource
type, with its own ordering and continuation. A group disabled by **Effective Commerce Search Configuration**
is distinct from an evaluated empty group or an unavailable group; groups do not share a relevance score.
An internal Document or relationship result does not create an additional customer-facing group.

**Product Search Hit** — One safely disclosable **Product** ResourceRef returned by **Commerce Search**,
retaining distinct safe **Search Match Reasons** for the Product and its actual **Variants** or packaging.
Multiple retrieval routes and representations do not create multiple hits for that Product. It is
neither a complete **Catalog Selection** nor an **Assortment Visibility Evaluation**, **Assortment
Purchase Evaluation** or Permission.
_Avoid_: Variant as a duplicate Product hit, matched packaging as an inferred Package Option.

**Commerce Search Match Set** — The declared safely disclosable set satisfying the request's effective
matching policy and all mandatory typed predicates in its exact trusted context. An unambiguous
required natural-language condition must be validated as such a predicate; a preference is a ranking
signal. Ambiguity about a mandatory condition does not authorize silently weakening it. Facets,
counts and global ordering use the corresponding declared set; a bounded candidate sample does not
prove the whole set or a complete canonical owner listing.
_Avoid_: top-k as complete filter universe, semantic similarity as proof of a mandatory Price filter.

**Commerce Search Semantic Policy** — The governed membership meaning of semantic retrieval in
**Commerce Search Configuration**. Under **RANK_ONLY**, semantic evidence may affect the order of
lexically eligible hits but cannot add a semantic-only hit. Under **EXPAND**, relevant semantic-only
hits may join the **Commerce Search Match Set**. EXPAND is the supported default when the capability
is compatible and explicitly active. Lexical AND and approved alternatives remain the lexical
branch's contract in either policy; they do not impose lexical membership on an EXPAND semantic-only
hit. Both policies preserve mandatory typed predicates, exact owner identity, Current disclosure and
truthful evidence. Full Search and autocomplete share the effective policy, with their own bounds.
_Avoid_: EXPAND as an authorization bypass, RANK_ONLY as disabling semantic ranking, stored default as activation.

**Search Match Reason** — Evidence of why safely disclosable owner facts or representations support
a query result, distinguishing Current exact Catalog identifier attribution, **Historical SKU**,
direct text, Czech morphology, approved synonym, typo, semantic and visual matches. A semantic or
visual reason is not direct text, an approved Lexicon rule, exact Catalog identity or a confirmed
business fact. Evidence preserves the actual permitted owner source, basis and relevant location;
reranking does not invent a source or strengthen its authority. Distinct code and filter evidence
cannot imply one matching Variant.
_Avoid_: approximate code match as exact attribution, Match Reason as Permission, generated description as owner fact.

**Search Relevance** — Ordering of safely disclosable hits within one **Search Result Group** using
permitted match reasons and applicable **Search Merchandising Rules**, with protected Current exact
SKU/GTIN priority and stable tie-breaking. Commerce defaults place lexical matches above semantic-only
matches; governed ordinary priorities and field weights remain configurable. A valid explicit sort
takes precedence over the effective configured default sort, and relevance applies where that
resolved sort calls for it. Reranking cannot replace the meaning of an owner-backed sort metric or
use facts the request may not disclose.

**Search Language Policy** — The applicable governed lexical text-matching settings for one actual
language within **Effective Commerce Search Configuration**. It can configure supported prefix,
morphology, synonym and typo behavior without changing typed Catalog identifiers, required lexical
query slots or owner language facts. It is distinct from **Commerce Search Semantic Policy**; model
interpretation does not persistently edit this policy or the **Search Lexicon**.
_Avoid_: automatic translation, fuzzy SKU/GTIN, provider defaults as business authority.

**Search Lexicon** — The governed, Commerce Search-owned collection of language-specific
**Search Lexicon Rules** within Tenant and permitted Storefront scopes. Its effective rules are
resolved through the approved rule-level inheritance, addition, override and suppression semantics,
not from provider settings or generated query rewrites.

**Search Lexicon Rule** — A governed Tenant- and actual-language-scoped rule for a directional or
equivalent term/phrase alternative or an admitted typo exception, with an explicit Storefront scope
when applicable. It changes permitted lexical query interpretation, not the owner's text, Catalog
identity or disclosure authority. Semantic similarity does not create or activate a Rule.
_Avoid_: global synonym list, automatic translation, provider configuration as lexical truth.

**Search Lexicon Revision** — An identified revision of governed **Search Lexicon Rule** meaning used
by a Search evaluation. Provider or index settings derived from it are not a second authoritative
lexicon.

**Search Facet** — A typed, explicitly admitted filtering dimension over safely disclosable owner
facts, preserving the identity, value type, Unit and Product or Variant scope of those facts.
An admitted descriptive Catalog attribute does not become a **Variant Axis** by being used as a facet.
Model descriptions and extracted document content do not become confirmed Catalog facet facts.

**Search Facet Count** — The number of distinct safely disclosable **Products** that would satisfy
the current query and filters after adding one facet option under the effective configuration,
**Commerce Search Semantic Policy** and declared combination rules. It uses the corresponding safe
match set, not just a retrieved candidate sample. It is neither a raw index-document or Variant count
nor proof that all canonically visible Products were indexed.
_Avoid_: bucket frequency or top-k frequency presented as prospective result count.

**Product Search Price Metric** — Derived comparison value for a **Product Search Hit**, using the
minimum Current, authorized and comparable Pricing values from the proven complete relevant set of
exact **Catalog Selections** under the effective matching-selection or Product-level policy and a
common Quantity, Unit, Currency and Tax basis. It is neither a canonical **Price** nor a purchase
guarantee; an unknown value is not zero or proof of a price-range match.
_Avoid_: cheapest known subset presented as proven minimum, Price for a different Variant.

**Commerce Search Configuration** — The Commerce Search-owned declarative part of **Customer
Configuration** governing permitted Search behavior for a Tenant, its **Storefront Applications**
and actual languages, including **Commerce Search Semantic Policy**. It controls only supported
capabilities and permitted bounds. It cannot change source-owner facts, disclosure or Permission,
select a software Build Revision or create a tenant-specific code fork. It does not configure or
grant access to **OntOS Search**.
_Avoid_: Storefront Price override, category-specific configuration implied by a category filter.

**Commerce Search Configuration Revision** — An identified version of the governed
**Commerce Search Configuration** meaning for its declared scope. A saved or validated revision
does not by itself establish active use; readiness and explicit authorized activation are separate.
Readiness covers the supported operations and compatible representations needed for the chosen
behavior. Historically active revisions retain their meaning. A rollback is a newly authorized and
validated activation of earlier settings, not a rollback of Current source facts or permissions.

**Effective Commerce Search Configuration** — The unambiguously resolved active **Commerce Search Configuration**
for one exact Tenant, Storefront and actual language, with provenance of applicable activated
values, inherited defaults and overrides. Storefronts inherit activated parent values where they
have no explicit override. A new Tenant receives supported business defaults; an existing Tenant
retains its adopted version until it explicitly adopts another. This does not freeze mandatory
platform safety or compatibility rules. The query and its representations must be compatible with
that meaning. It is not a draft, Permission, provider setting or index generation. A fallback is
permitted only when it preserves mandatory predicates, safety and the consumer's truthful result
meaning; otherwise the operation must report its actual inability to satisfy the request.
_Avoid_: latest saved configuration as active, absent override as explicit false or zero, silent EXPAND-to-lexical membership change.

**Search Merchandising Rule** — A governed, scoped Boost, Bury or Pin preference in
**Commerce Search Configuration**, affecting the relevance order of already matching and safely
disclosable Product hits, including semantic-only hits admitted by the effective policy. It cannot
create membership, override the protected Current exact-code tier or replace an effective
non-relevance sort.
_Avoid_: pin as permission to expose a Product, Bury as removal from results.

**Search Configuration Preview** — An authorized test of a proposed **Commerce Search Configuration Revision**
in a permitted Guest or test Retail/B2B context without changing the active configuration or assuming
a real visitor's identity. It uses the same validated matching, predicate and evidence meaning as
the tested consumer operation. It is not a grant, activation or proof of the complete production
Search path. Preview is optional; mandatory validation and readiness remain distinct.

## Customers, profiles, and channels

**B2C Channel** — Retail Channel in which a visitor may browse and purchase as a Guest or an
authenticated Retail Portal Principal.

**B2B Channel** — Trade Channel where public information may be visible, but Counterparty-specific
Assortment, Pricing, Availability, ordering, approval, and history require explicit Current
Permissions.

**Guest** — Visitor acting without authentication to a Commerce Portal Account. Public B2C browsing
can start without a pre-existing Guest session. Product disclosure still requires Assortment
authority for the applicable context.

**Guest session** — Technical continuity for an unauthenticated visit. A purchasing capability can
require Current, owner-verifiable evidence of this continuity for a particular operation. It confers
no Commerce Portal identity, Retail Portal Permission Grant or Counterparty Commerce Permission.

**Guest Purchase Context** — Bounded anonymous B2C commercial context for a specific browse or
purchase operation. The owner determines which facts it must verify, including Guest session
evidence where applicable. It is distinct from the acting Guest and the Commerce Portal Session and
confers no profile binding, Counterparty access or history entitlement.

**Guest Checkout** — B2C purchase through to an Accepted Order without requiring registration or
sign-in to a Commerce Portal Account. At acceptance the purchase is attributable to a Party, which
may still be sparse or Unresolved under Party Registry rules, and to the applicable Commerce Retail
Customer Profile and Selling Legal Entity. The purchase grants no automatic profile access, order
history or Guest Order Claim.

**Retail Customer** — Party buying or considering a purchase through a B2C Channel. It is not a
profile, account, Principal, or `B2C/B2B` discriminator.

**Commerce Retail Customer Profile** — Commerce-owned persistent retail purchasing profile for one
Retail Customer and one Selling Legal Entity. Its stable business key is the pair of Retail Customer
Party ResourceRef and Selling Legal Entity. It stores only Commerce-owned state and references;
Party Registry retains shared identity ownership.

**Commerce Counterparty Purchasing Profile** — Commerce-owned persistent purchasing profile for one
Counterparty. Its stable subject is the Counterparty ResourceRef, which already identifies the Party
and managed Legal Entity relationship. Every authorized Principal acting for that Counterparty uses
the same profile.

**Commerce Customer Profile** — Qualified umbrella for a Commerce Retail Customer Profile or a
Commerce Counterparty Purchasing Profile. Every operation still carries the concrete profile kind
and stable subject.

**Commerce Customer Profile State** — Commerce relationship lifecycle with `ACTIVE`, `SUSPENDED`,
and `ARCHIVED` states. `SUSPENDED` and `ARCHIVED` prevent acceptance of a new Order for that profile;
neither deletes identity, Permissions, history, profile, or separately owned settings. Reactivation
uses the same profile and lets each owning capability determine which facts remain Current; it does
not reinstate expired assignments or revoked Permissions.

**Commerce Customer Profile Reconciliation Case** — Durable workflow created when Party Registry
correction, alias, merge, or import correlation causes several Commerce Customer Profiles to resolve
to one canonical business key. It preserves original ResourceRefs, blocks ambiguous writes, assigns
each conflicting fact to its owner, and never silently unions Permissions, claims Guest Orders, or
rewrites historical Resources.

**Retail Portal Profile Binding** — Explicit Commerce-owned relation connecting one Tenant-scoped
Principal to one Commerce Retail Customer Profile. It identifies the profile relation only;
registration, Authentication Identifier/Contact Point equality, Party correction/merge, account
ownership, or knowledge of the profile do not create or move it or grant Permission.

**Retail Portal Permission Catalog** — Versioned contract defining stable atomic Retail Portal
Permission meanings and reviewed authority-group membership. It does not itself grant a Permission;
individual Current grants are separately owned through the Retail Portal Profile Binding capability.

**Retail Portal Permission Grant** — Explicit Commerce-owned Current grant of one atomic Retail
Portal Permission through one Retail Portal Profile Binding. Binding existence or authority-group
membership alone is not a grant, and Account Recovery does not silently recreate a revoked grant.

**Retail Portal Principal** — Principal with a Current Retail Portal Profile Binding and every exact
Retail Portal Permission Grant required for the operation. It is optional for Guest Checkout and
remains distinct from the Commerce Portal Account used to authenticate it.

## Segmentation and customer commercial settings

**Commerce Customer Group** — Commerce-owned named business segment applied to Commerce Customer
Profiles, for example `DEALERS` or `STRATEGIC_CUSTOMERS`. It is not a Price Group, Party
Relationship, Principal Permission, Counterparty Role, benefit, or universal rules engine. A
material change of membership criteria creates a new group instead of redefining historical
meaning.

**Commerce Customer Group Membership** — Time-bounded relation between one Commerce Customer Profile
and one Commerce Customer Group. Multiple concurrent memberships are allowed. Membership is global
within the profile and has no implicit Commerce Market, Storefront, Price Group, Permission,
benefit, or priority; each consuming capability owns its own interpretation and conflict resolution.

**Price Group** — Pricing-owned reusable classification used as an explicit Pricing input. It is not
a price list, price amount, discount, Commerce Customer Group, Permission, or customer assignment;
Pricing owns its stable meaning, lifecycle, compatibility and interpretation while customer profiles
may only reference it through Customer Price Group Assignment. A Price Group may distinguish one
exact group-specific Price from the corresponding exact no-group Price; it never broadens Variant,
Selling Legal Entity, Channel, Commerce Market, currency, or pricing-basis matching.

**Price Group Compatibility Evidence** — Pricing-owner evidence that one exact Price Group
definition is usable under one required compatibility contract at a trusted operation time. It may
identify definition, contract and catalog/evaluation revisions, but that revision tuple is evidence,
not another Price Group identity and not a requirement that all revision numbers be equal.
_Avoid_: Price Group Compatibility Identity, revision tuple as classification identity, catalog
revision equality as definition of compatibility.

**Customer Price Group Assignment** — Commerce-owned time-bounded reference from one Commerce
Customer Profile to one Price Group. At most one assignment may be Current for a profile. Commerce
Market is resolved separately as part of the purchase-ready commercial context; Storefront is not a
Pricing monetary input and neither Market nor Storefront is an assignment scope.

**Customer Price Group Resolution** — Current typed decision returning one usable assigned Price
Group, legitimate absence of a customer Price Group, or explicit broken/inconsistent configuration.
Missing assignment may proceed to Pricing's own fallback; a dangling, incompatible, or unusable
explicit assignment must not be silently treated as absence. `ASSIGNED`, `NONE`, and
`INCONSISTENT` cardinality claims require owner-verifiable completeness of the relevant Current
assignment set; individual returned assignments alone do not prove that set complete.

From that complete relevant Current assignment set, zero assignments can establish `NONE`, one
requires the Pricing owner's Current compatibility evidence, and multiple assignments are
inconsistent. An unavailable provider or incomplete assignment evidence cannot establish `NONE`.
This requirement belongs to the applicable resolution branch and does not make every local Commerce
operation depend on the Price Group Catalog.

**Customer Currency Preference** — Optional `0..1` long-lived preferred purchase currency on one
Commerce Customer Profile. It is a preference, not transaction currency, Price, or FX rule.

**Explicit Purchase Currency Choice** — Currency deliberately selected for one Current purchase. It
has precedence over Customer Currency Preference and does not update that preference by itself.

**Purchase Currency Resolution** — Deterministic Current decision with precedence: valid Explicit
Purchase Currency Choice, valid Customer Currency Preference, then one unambiguous default from
Customer Commerce Policy. An invalid explicit choice requires a new explicit decision; an invalid
preference may fall back without changing the stored preference. No usable unambiguous currency
means the purchase cannot be Accepted.

**Payment Term** — Payment-owned reusable credit-term definition, separate from a Payment
transaction, receivable, invoice, customer entitlement, and Principal authorization. Canonical
`IMMEDIATE` means no deferred net-days term; canonical `NET_DAYS` means the invoice issue DATE plus
calendar days. Billing owns concrete due-date calculation; a Payment Term defines neither a
collection instant nor a timezone rule. Payment publishes the semantic snapshot and lifecycle
contract; Commerce consumes that contract rather than redefining its meaning.

A `PaymentTermRef` identifies immutable meaning. A material semantic change creates a different
Ref; neither a successor nor an external code reuse silently remaps existing assignments or
Accepted Order snapshots. Exact retained legacy snapshots remain historical evidence and are not
reinterpreted as canonical Current terms. An External Business System contributes source evidence
only through its explicitly qualified namespace, Integration Route and Payment Term fact family;
source authority does not follow from a caller-supplied flag or code alone.

**Customer Payment Term Entitlement** — Time-bounded Commerce-owned assignment making one Payment
Term commercially available to one Commerce Customer Profile. A profile may have `0..N` Current
entitlements. Entitlement never grants a Principal Permission to act for the customer.

**Customer Payment Term Preference** — Optional `0..1` preferred Payment Term among a profile's
Current entitlements. Preference is not guaranteed use and may be absent even when several terms are
available.

**Explicit Purchase Payment Term Choice** — Payment Term deliberately chosen for one Current
purchase. It has precedence over preference only when Current entitlement or Customer Commerce
Policy permits it. An invalid explicit choice must not silently fall back.

**Payment Terms Resolution** — Current typed decision with precedence: valid Explicit Purchase
Payment Term Choice, valid preferred Current entitlement, then one applicable Customer Commerce
Policy fallback. Every candidate must be usable in the Current Commerce Purchasing Context. Broken
explicit entitlements are not absence. If no term is usable, the purchase cannot be Accepted. Order
Snapshots the Accepted Payment Term values and references.

## Addresses and destinations

**Commerce Address Book** — Commerce-owned reusable address collection scoped to one Commerce
Customer Profile. Retail and Counterparty address books never mix automatically; a Counterparty
address book is shared by its authorized Principals.

**Commerce Saved Address** — Reusable address-book entry used as a candidate for a future purchase.
It is either a Party-backed Saved Address or a Commerce-only Saved Address. It is not an Order
Snapshot and does not by itself prove identity, tax status, authority, billing eligibility, or
deliverability.

**Party-backed Saved Address** — Commerce reference to a Party Registry postal Contact Point. Party
Registry owns canonical address content, provenance, correction, and merge lifecycle; Commerce owns
only the reusable address-book relation and Commerce-specific label or purpose.

**Commerce-only Saved Address** — Commerce-owned reusable postal destination whose meaning is limited
to purchase use and which is not represented as a shared Party Contact Point. It must never be
presented as canonical Party identity or silently promoted to Party Registry.

**Invoice Recipient** — Party or Counterparty identity, Official Identifiers where required, and
billing address Accepted for one purchase. Shared identity comes from Party Registry; Order or the
billing document Snapshots the Accepted values. Default Billing Address is only a selection
preference and is not the complete Invoice Recipient.

**Default Billing Address** — Optional `0..1` persistent pointer from a Commerce Customer Profile to
an eligible Commerce Saved Address used to preselect the address component of an Invoice Recipient.
It is not the only permitted address and never rewrites Accepted Orders or billing documents.

**Delivery Destination** — Postal or pickup destination selected for one purchase and validated by
Current delivery rules. It may originate from a Commerce Saved Address or be a permitted one-time
choice. An **Order** retains the Accepted destination when delivery applies. An explicit decision
that delivery is unnecessary is distinct from a missing destination or a zero Shipping charge.

**Default Delivery Destination** — Optional `0..1` persistent pointer from a Commerce Customer
Profile to a reusable Delivery Destination candidate. It is a preference, not a guarantee that the
destination is usable for every Product, Cart, carrier, Commerce Market, or Storefront.

## Counterparty access and authorization

**Principal-to-Counterparty Commerce Access** — Set of Current explicit Counterparty Commerce
Permissions held by one Principal for one Counterparty. An empty relation grants nothing. Selected
Counterparty context, Party Relationship, employment, job title, email domain, Commerce Customer
Profile, or Commerce Portal Account never create access.

**Counterparty Permission Catalog** — Versioned contract listing every atomic Counterparty Commerce
Permission, owning capability, protected Actions/reads, supported scope, delegation metadata,
evidence sensitivity, and membership in named authority groups. Adding a new Permission to an
existing group is a security-relevant compatibility change and cannot happen silently.

**Counterparty Commerce Permission** — Atomic Permission allowing one Principal to perform one
declared Commerce Action or governed read for one Counterparty, optionally within a Storefront
scope. Capabilities declare exact Permissions for profile read, purchase preparation/submission,
approval decision, access administration, customer-settings management, address-book use/management,
Purchase Limit management, Approval Hierarchy management, and `OWN_ORDERS` or
`ALL_COUNTERPARTY_ORDERS` history.

**Counterparty Authority Group** — Reviewed bundle of atomic Counterparty Commerce Permissions, such
as Counterparty Buyer, Counterparty Approver, or Counterparty Access Administrator. It is not an
alternate authorization system. V1 group contents are explicit in the Counterparty Permission
Catalog; changing them requires security review and migration/rollout evidence.

**Counterparty Buyer** — Principal whose Counterparty Buyer authority group permits profile read,
purchase preparation/submission, and use of permitted address-book candidates in the exact
Counterparty/Storefront scope. It does not imply history, settings management, access administration,
Purchase Limit management, Approval Hierarchy management, or approval decision. In the deferred
approval path, `Approval Required` does not remove the right to submit the exact proposal into
Purchasing Approval.

**Counterparty Approver** — Principal whose Counterparty Approver authority group permits bounded
request/proposal read and approval decision when the Purchase Approval Request's Current Approval
Route also makes the Principal eligible. Permission alone does not assign a request; hierarchy alone
is not authorization.

**Counterparty Access Administrator** — Principal whose Counterparty Access Administrator authority
group permits reading and managing delegable Counterparty Commerce Permissions within an explicit
administrative scope. It manages authorization, not Party identity, Party Relationships, Commerce
Portal Account lifecycle, customer business facts, or Approval Hierarchy. Holding it does not
automatically grant the Permissions being administered.

**Storefront-scoped Permission** — Counterparty Commerce Permission constrained to a trusted resolved
Storefront context. The Storefront Application neither owns nor grants the Permission.

**Positive-grant scope union** — V1 effective Permission is the union of Current positive grants for
the exact Permission code whose scopes contain the trusted request. Counterparty-wide scope covers
all otherwise permitted Storefront contexts; a Storefront grant covers only that Storefront. A
narrower grant never denies a wider grant. V1 has no implicit negative/deny override.

**Counterparty Access Grant** — Audited Action granting one declared Counterparty Commerce Permission
to an existing Principal for one Counterparty and optional Storefront scope. V1 grants are immediate;
no other Permission is implied.

**Counterparty Access Revoke** — Audited Action removing one declared Counterparty Commerce
Permission from a Principal for one Counterparty and optional Storefront scope. V1 revocation is
immediate for new operations and does not erase historical attribution or unrelated Permissions.

**Counterparty Access Invitation** — Time-limited (at most 7 days from its creation; a resend keeps
its expiry), one-time, revocable invitation to complete Commerce Portal Account/Principal enrollment
and then invoke explicit Counterparty Access Grants.
The invitation is not a Permission or Current access. Delivery endpoint, email domain, Party
Relationship, account existence, or invitation delivery alone never grant authority.

**Counterparty Access Invitation acceptance** — A customer already signed in to the Commerce
Portal accepts an invitation without enrolling again: with the invitation secret, and only when the
customer's own verified email address, normalised, is the address the invitation was released to.
The secret is checked first: an unknown, revoked, already used or wrongly stated invitation is one
neutral answer, and only the holder of the secret learns that it expired or was sent to another
address. A Counterparty-wide invitation is accepted on any Storefront of the inviting Selling Legal
Entity, a Storefront invitation only on its own Storefront. Accepting grants only the missing
invited Permissions, leaves every other grant and any Retail profile unchanged, and repeating it is
the same acceptance. A customer cannot recover an invitation; the inviter sends a new one.

## Catalog language and exact selection

Catalog terms describe shared Commerce semantics, not customer-specific implementations. Product,
Variant and definition identities are Tenant-scoped. A ResourceRef names its owning Resource; an
immutable value or source revision must not acquire a fabricated Resource identity merely because a
consumer needs to retain it. A planning branch is not automatically a separate deployable module.

**Product** — Tenant-scoped Catalog Resource representing one good or service with stable commercial
identity. Channel, Selling Legal Entity, name, SKU, Price, Assortment, Inventory, Availability, or
presentation do not by themselves create another Product. A materially different real-world thing
must not silently replace the meaning of an existing selection.

**Variant** — Catalog Resource identifying one predefined independently distinguishable realization
of exactly one Product. Every Product has `1..N` Variants; a Product with only one realization still
has one explicit Variant rather than a Product-only selectable target. A draft Variant may be
incomplete and is not thereby a validated selection. A material change of an atomic realization
requires a different Variant; a Set Variant uses the explicitly versioned succession semantics of Set
Composition Revision. Variant is not SKU, Quantity, stock, Price, or an Assortment decision.
_Avoid_: implicit/default/fallback Variant chosen by Pricing when an exact Variant is missing.

**Catalog Selection Target** — Stable predefined target before purchase Quantity is applied: exactly
one Variant, or a Package Option belonging to that Variant. Product alone is not an exact target.
Product Configuration refines a target but is not another predefined target. A target reference alone
does not replace required configuration, package-content or set-composition revisions.

**Catalog Revision Reference** — Owner-qualified reference to one immutable version of a Catalog
fact or definition, identifying its source Resource and exact revision. It is not a bare revision
number, edit timestamp, ResourceRef with an implicit latest value, or necessarily a separate Resource.
It preserves the version used without claiming that this version remains Current.

**Catalog Selection** — Canonical immutable business value describing exactly what a prospective
line requests before purchase Quantity and non-Catalog commercial decisions. It contains Product and
Variant ResourceRefs, optional Package Option reference with exact Package Content Revision,
optional complete Product Configuration, and exact Set Composition Revision when the Variant is a
Set, including a packaged Set. It never contains a moving latest-composition reference. Cart and all
purchase consumers use this same meaning rather than reconstructing identity from SKU or display.

**Catalog Selection Evidence** — Catalog-issued validation result for one exact selection at trusted
operation time. It preserves relevant lifecycle, definition, inherited-value, component, unit and
other source revisions, applicable validity, and material facts needed to detect stale meaning.
Indirect changes can invalidate it without editing the selected Variant. It contains no Price,
Assortment, Inventory, Availability, Permission, approval, Payment or Order decision. A timestamp or
hash alone is not an owner guarantee of validity through a later commitment window.

**Catalog-ready** — Current condition that the concrete selection and its Product satisfy all
applicable Catalog-owned minimum rules. Readiness is assessed for the required use and realization;
it is not merely a manually set flag and is not Assortment, Price, stock, Availability, publication,
or Permission. Draft, retirement and incomplete data are distinct from this derived condition.

**Catalog Correction** — Evidence-backed correction of an incorrectly recorded Catalog fact about
the same real-world subject. It may preserve stable identity while changing the meaning of an open
selection, which then needs revalidation. It never rewrites retained prior evidence or Accepted Order
values. An unclassified material change is not presumed to be a correction.

**SKU** — Internal commercial code for one Catalog Selection Target. One target has `0..1` primary
Current SKU, unique within its Tenant; quantity is separate. Comparison ignores outer whitespace and
letter case, not inner characters or leading zeroes. The original presentation is retained. SKU is
not Product identity and is not universally required merely for Product existence.

**Historical SKU** — Previously used internal SKU preserved against its original target. A
legitimately used code is not reassigned to another target, including after retirement. Correction
of a proven mistaken assignment retains the old attribution and ambiguity rather than pretending
all historical occurrences identified the corrected target. Lookup does not grant new sellability.

**GTIN/EAN** — Standard trade-item identifier for a predefined item or identified packaging level.
It is not internal SKU, serial identity of one physical instance, Product identity or external record
ID. Format validity and correct attribution are separate facts. Packaging-level identification does
not by itself make that level a separately selectable Package Option.

**Product Type** — Catalog Resource defining structured-data requirements for a kind of Product.
One Product has `0..1` Current Product Type; a draft may have none. A type declares its allowed
Attribute Definitions and required subset. Required/optional belongs to that use, not globally to
the attribute. Product Type is not Category, identity, Set marker, packaging marker or selling policy.
Absence of a type does not permit arbitrary undeclared structured attributes.

**Attribute Definition** — Stable Catalog Resource defining one structured Product/Variant fact,
its business meaning, value kind, applicable subject levels, canonical measurement unit where
relevant, range/precision and single/multiple multiplicity. Similar names do not establish equal
meaning. Materially changing what is measured or described requires a distinct definition.

**Attribute Value** — Concrete value of one Attribute Definition for a Product or Variant, not a
copy of the definition. Missing is not automatically zero, empty text, unknown or not applicable.
Every value follows its definition and the Product Type allowed set; measured values preserve exact
business meaning under permitted unit conversions.

**Variant Attribute Override** — Explicit Variant-level value taking precedence over an inherited
Product value where that attribute applies. Product edits do not overwrite it. Removing it restores
inheritance; an explicitly allowed unknown/not-applicable value is a different state and must not
silently fall back. Inheritance cannot silently change the identity of an existing Variant.

**Variant Axis** — Product-specific role of an existing Attribute Definition distinguishing its
predefined Variants. Complete axis combinations distinguish Current Variants within one Product;
SKU cannot substitute for a missing distinguishing axis. An axis copies neither definitions nor
controlled values. Individual allowed values never create a Cartesian product of existing Variants.
A single-Variant Product may have no axes.

**Controlled Attribute Value** — Stable Catalog-owned value in a governed vocabulary for an
Attribute Definition. Rename preserves identity only when meaning is unchanged. Retirement prevents
new assignment while retaining existing references and their explanation; it is not automatically
Product retirement. Reactivation preserves the same identity. Color and Size are specialized values.

**Color** — Shared Catalog-owned controlled identity of a color meaning, separate from its name,
general color group or visual preview. Same name or HEX/RGB does not prove the same actual color;
an authoritative swatch system may provide evidence, not replace Catalog identity. Product/Variant
uses the shared value without copying it.

**Color Preview** — Illustrative display representation of a Color, for example a swatch or
HEX/RGB value. It is not proof of physical shade, material, finish, compatibility or identity.

**Size** — Shared Catalog-owned controlled value such as S, M, L or 80, without a mandatory separate
Size System identity scope. Products using the same Size may have different physical dimensions.
Order belongs to the concrete usage list, not a universal Size ordering. Equivalence or conversion
requires scoped evidence; a numeric Size label is not a measured value with an inferred unit.

**Product Category** — Stable Catalog classification Resource with `0..1` direct parent; multiple
roots are allowed. Rename preserves identity only for unchanged classification meaning. Hierarchy
is acyclic. No shared primary/main Product Category exists in the Current model. Category is not
Product Type, navigation, publication, Assortment or Permission.

**Direct Category Assignment** — Explicit Product-to-Product Category relation. A Product has
`0..N` such assignments; removing one preserves independent others. A Variant uses the classification
of its Product, not an implicit second category taxonomy.

**Ancestor Classification** — Broader classification derived from the current ancestors of a direct
Product Category. It is not another direct assignment. A consumer explicitly chooses direct or
ancestor-inclusive meaning; moving a category can change its result even if direct assignment stays.

**Brand** — Stable Catalog-owned identity of the commercial designation under which a Product is
presented, with `0..1` Current Brand per Product in the base model. Missing Brand differs from
confirmed unbranded; neither requires a pseudo-Brand. Variants normally use their Product's Brand;
a different Brand requires an identity-boundary review, not an ordinary attribute override.
Brand is not Party, Manufacturer, Supplier, Product identity or marketing Content.

**Manufacturer** — The real-world subject that manufactures a Product or Variant, not a Brand,
Supplier, Counterparty Role or acting Principal. It may be an external person/organization Party or
a managed Legal Entity; the latter must not be mirrored as a Party to fill a manufacturer field.

**Manufacturer Relation** — Catalog-owned Product/Variant fact pointing to the Manufacturer's typed
Party ResourceRef or managed Legal Entity ResourceRef. Catalog owns applicability and provenance,
never the referenced identity. Base scope has at most one resolved Current Manufacturer for an
exact realization. Unknown/ambiguous evidence is not a guessed relation. Identity correction or
alias resolution remains with the respective identity owner and does not automatically prove a
product relation or grant Permission.

**Supplier** — Commercial sourcing meaning describing from whom a managed Legal Entity obtains or
may obtain a Product. Shared external identity and Counterparty Role truth belong to Party Registry.
Product-specific sourcing requires an explicit procurement owner; a Supplier role alone does not
prove supply of a particular Product and is never inferred into Manufacturer semantics.

**Unit** — Explicit Catalog-governed unit meaning used by Quantity or measurement. A label alone is
not a unit identity or conversion rule. Compatible measurement conversion preserves the same
quantity kind; product attributes and purchase Quantity retain their different purposes.

**Quantity** — Exact amount paired with an explicit Unit and target meaning. Purchase Quantity is
separate from dimensions of one item. Accepted Quantity preserves the unit and any package-content
basis used; a count of packages is not a count of their contained pieces.

**Quantity Step** — Smallest permitted purchase-quantity increment declared for a Unit in the
Tenant's Catalog, together with deterministic rounding semantics. Target divisibility is a separate
Catalog fact. This unit-level rule does not impose purchase rounding on measured Attribute Values or
Product Configuration choices; stricter commercial multiples belong to Commerce Quantity Rules.

**Quantity Normalization** — Catalog-governed interpretation of a requested purchase Quantity under
its unit step and target divisibility. A meaningful off-step divisible amount may be automatically
rounded under the explicit unit rule, retaining and reporting requested and resulting values.
A nonsensical fractional indivisible item is rejected, not legalized by rounding. A changed amount
must belong to the explicitly presented prospective purchase representation before Pricing, approval
and final acceptance; normalization never silently modifies an already approved or committing
purchase representation.

**Package Definition** — Catalog Resource describing a required homogeneous packaging level for
exactly one Variant. Its content and conversions are versioned. A higher level may refer to a
precisely versioned lower level of the same Variant, with finite acyclic contents. A packaging level
used only to explain a quantity is not automatically independently selectable or separately stocked.

**Package Option** — Independently selectable role of a Package Definition whose packaging itself
is part of a legitimately different requested item. It uses that definition's stable Resource
identity, not a parallel duplicate record. The option belongs to exactly one Variant and may have
its own SKU/GTIN. Same quantity, different Price, package name or commercial multiple alone does not
establish this role; replacing it with loose pieces requires an explicit changed selection.

**Package Content Revision** — Immutable, owner-qualified revision of a Package Definition's exact
homogeneous contents, quantities, units and lower-level revision references. A material change always
creates a distinguishable revision, not automatically another Product or SKU. Successive contents
may retain the packaging identity; concurrently independently selected different packages require
distinct Package Options. An exact package selection pins its revision, never latest contents.

**Product Configuration Definition** — Product-level Catalog Resource defining supported individual
choices and constraints. Variant rules can refine applicability without copying the definition.
Launch scope supports Single Choice and Measured Value, not an unrestricted expression engine,
free-text configurator, multi-choice tree or buyer-configurable Set composition.

**Configuration Choice** — Stably distinguished question within a Product Configuration Definition,
with explicit meaning, required/optional status and allowed kind. Its display label is not its
identity. An optional omitted choice is distinct from a missing definition or required value.

**Single Choice** — One chosen value from an explicitly defined set for a Configuration Choice.
A binary choice can use two named alternatives without a separate Boolean type. Selection does not
create a new predefined Variant or SKU.

**Measured Value** — One exact numeric configuration value with an explicit compatible Unit,
applicable bounds, boundary inclusion and step/origin when constrained. No minimum, maximum,
inclusion or step is inferred from absence. Confirmed lack of a constraint differs from unknown.

**Product Configuration Definition Revision** — Immutable semantic revision with explicit
`effective_from` and unambiguous Current applicability. It is separate from the selected values.
A materially affected prospective selection requires Current revalidation; an old Cart has no
implicit entitlement to obsolete rules. Equivalence across revisions is confirmed by Catalog only
for the actual target, meaning and admissibility being evaluated.

**Product Configuration** — Immutable value refining an exact Catalog Selection Target with its
complete business-significant choices, values and units. Product/Variant/Package target is part of
its meaning; display labels and presentation order are not. It is not a required new Resource,
Product, Variant, Package Option or SKU. Its definition revision is retained as validation evidence,
not confused with the identity of the chosen physical meaning.

**Product Configuration Validation** — Catalog decision returning VALID for a fully admissible
selection, INVALID with a known violated rule, or INDETERMINATE when decisive facts cannot be
established. Validation never silently rounds a Measured Value or substitutes another choice.
Permission denial, dependency outage and an uncertain write outcome are not fabricated product rules.

**Set Product** — Ordinary Product representing a multi-component whole, not another top-level
identity registry. Set is the short Catalog alias for Set Product. Its independently selectable
whole is a Variant; the exact selected content additionally requires Set Composition Revision.
Launch Sets are fixed and flat: no buyer component alternatives, optional extras inside composition,
or nested Set component, including nesting hidden through a Package Option.

**Set Composition Revision** — Immutable Catalog-owned revision of one Set Variant's exact fixed
components, component Catalog Selections, quantities and units. Every material content change has a
different revision. A successor of the same stable Set may retain Product/Variant identity; two
concurrently or independently selected different wholes need distinct Variants, and different stable
product families need distinct Products. This explicit Set succession rule does not permit in-place
replacement of an atomic Variant. Existing selections retain their exact revision, not the successor.

**Product Relationship Type** — Governed meaning of a product relation. Supported semantics are
ACCESSORY_FOR (doložené příslušenství pro), RELATED_PRODUCT (související produkt without implied
technical compatibility) and SUCCESSOR (nástupce for a new explicit selection). These names are
semantic identifiers, not a prescribed wire encoding. OTHER plus arbitrary text is not a new type.

**Product Relationship** — Explicit directional Catalog relation with Product or Variant endpoints
and evidence for the entire stated scope. Reverse lookup preserves meaning. Multiplicity is `0..N`
unless a supported type explicitly narrows it; successor is not implicitly singular. Effective Period
is used where known/needed, without inventing historical dates. Retirement of an endpoint does not
automatically erase a still-meaningful relation. Relations never define Set contents or authorize
silent substitution.

**Catalog Descriptive Fact** — Catalog-owned factual name or description of a Product, distinct from
Content-owned marketing copy. A completed Product has at least one nonempty catalog name; a general
long description is not universally required. A display text never overrides an authoritative
structured fact merely because it is newer or more prominent.

**Catalog Localized Value** — Language representation of the same Catalog fact, not another Product
or another fact owner. A missing requested locale is explicit; Storefront presentation fallback does
not create the absent translation.

**Catalog Document Reference** — Catalog-owned relation that identifies which document applies to a
Product or Variant. At Launch the referenced Resource is a Core Media Asset. Live use follows the
same Resource's owner-issued Current, subject to applicability and Permission. A compatible revision
requires no new Catalog approval. Using a different Resource requires an explicit change to the
Catalog relation. Evidence for an Accepted result pins the exact revision and content used. The file
stays with its owner.

**Catalog Media Assignment** — Catalog-owned relation recording media Resource, Product/Variant
applicability, purpose and explicit order. Variant media takes precedence; absent Variant media uses
the Product media set. Main medium means the first item, including after removal, regardless of
purpose. A fallback depicting another realization is illustrative, not proof of the selected Color
or dimensions. Presentation must preserve this distinction. For a Core Media Asset, Core Media
governs access to the file and owns its bytes.

**Catalog Permission** — Atomic OntOS Permission for a declared Catalog Action or governed read in
an explicit Resource/Tenant scope. Purchasing access, job title, identity relations, client identity
or commercial eligibility do not create it. Its enforcement uses existing Core authorization.

**Catalog Authority Bundle** — Reviewed named grouping of Catalog Permissions, not another role or
authorization engine. Catalog Reader groups bounded reads; Product Editor groups ordinary product
editing; Catalog Definition Manager groups shared-definition changes; Catalog Lifecycle Manager
groups high-impact lifecycle changes. These bundles do not imply one another or grant newly added
Actions without explicit permission-catalog review.

**Catalog Source Assertion** — Provenance-backed claim received about a Catalog fact, retaining
issuing source, source record, source revision/validity, recorded time and acceptance outcome.
Received is not automatically Current. Fact-specific authority, exact target resolution and Catalog
invariants govern adoption; later delivery, omission or duplicate delivery is not a new authority.

**Catalog Local Override** — Explicit governed Catalog decision changing Current resolution of one
Catalog-owned fact/scope over an accepted authoritative external base assertion. It retains actor,
reason, scope and lifecycle without changing the source System of Record. New source assertions
continue to be retained as base evidence. Release resolves the newest usable authoritative base;
a conflict or absent base is explicit, not a fallback to stale data. Override is not an identity,
Permission, price or stock override.

**Catalog Policy Scope** — Typed selector through which a consuming Business Policy refers to
Catalog identities. Supported selector kinds and precedence must be declared by that policy family;
there is no implicit SKU/name matching, arbitrary Catalog query or automatic category inheritance.
A declared selector does not transfer Catalog facts to the consumer.

**Commerce Quantity Rule** — Customer Commerce Policy-owned typed, versioned commercial rule for
purchase quantities, packaging multiples or minimum-order conditions. Its exact commercial context,
Catalog Policy Scope, unit/basis and fallback or non-relaxable-constraint meaning are explicit. It
consumes Catalog quantity facts without redefining divisibility, content, Price or physical identity.

**Customer Quantity Rule Assignment** — Explicit, effective Customer Commerce Policy-owned binding
of a Commerce Quantity Rule to one concrete Commerce Customer Profile. It is the bounded
quantity-specific assignment, not ownership of the profile, Party or other customer settings.
An assignment cannot relax Catalog validity or a non-relaxable commercial constraint and cannot be
inferred from Principal identity, group membership or a missing rule.

**Commerce Quantity Resolution** — Current policy-owned result for exact Catalog Selection and
Quantity in a trusted Commerce Purchasing Context, retaining rule/assignment revisions and Catalog
basis. It distinguishes permitted quantity, known violated commercial conditions and explicit
missing/conflicting/unverifiable inputs. It never silently changes the requested Quantity or creates
Permission, Price, Availability or an Order.
Within a **Cart**, the rule applies to the total of Catalog-prepared quantities for selections
whose equivalence and quantity basis **Catalog** confirms, preserving each independent
**Purchase Demand Occurrence**.

**Public Minimum Quantity** — The smallest Quantity of one exact offer that anyone may buy in one
selling scope, stated by Customer Commerce Policy from the SHARED Commerce Quantity Rules alone,
with the Catalog Unit's step and divisibility. A Customer Quantity Rule Assignment never answers
it. Missing, inconsistent or unverifiable rules mean no permitted Quantity; one is never assumed.

## Editorial Content

**Content** — Tenant-scoped editorial material such as a page, article, banner, buying guide or
marketing copy. A change to its title, public URL or translation preserves its identity. Catalog
owns the Product's descriptive facts and classification.

**Content Variant** — One expression of Content in its actual language, shared within the Tenant
or intended for a stated Channel or Storefront. A missing translation stays missing.

**Content Revision** — The exact wording, block order, editorial metadata and owner-qualified
references of a Content Variant at one point in its editorial history. A later edit produces a
distinguishable revision. A reference preserves the target's identity while its owner governs
Current facts and Permission at use.

**Content Block** — An editorial unit such as a paragraph, comparison table or ordered procedure.
Its position and the relationships that give it meaning, such as which Product and unit belong to a
comparison value, are part of the Content Revision. A separately selected block has its own variant
and revision.

**Content Scope** — The Tenant, a specified Channel in that Tenant, or a specified **Storefront
Application** in a Channel within that Tenant, identifying a variant's intended applicability
or a selection's exact target. A scope is not a Commerce Market, language, hostname or permission.
_Avoid_: implicit scope precedence, host as scope authority, scope as publication or access grant.

**Content Variant Selection** — The Tenant's explicit choice of one Content Variant, or none, for a
particular use, actual language and exact target **Content Scope**. Several uses may select the
same shared variant; an absent or unusable selection authorizes no substitution by language,
scope or publication date.

**Content Publication** — The authorized release of one exact Content Revision for its variant.
At most one revision is published as Current per variant. A new draft leaves that revision in place. Public use also requires a matching Content Variant Selection.

**Content Withdrawal** — The authorized end of public use of a variant's Current published
revision. The earlier selection and historical revisions remain distinguishable within applicable
retention rules. Reusing another revision or variant requires an explicit authorized choice.

**Content Collection** — An editorially ordered list of independently referenced targets. Its order
is part of the Content Revision. Customer-facing inclusion of a Product follows Assortment for the
exact request context.

**Content Media Reference** — The link from an editorial placement to a specific Media Asset,
together with the placement's purpose and any Tenant-supplied alternative text or caption. Core
Media governs access to the bytes. Catalog owns its separate Catalog Media Assignments.

**Content Change Signal** — A notice that Content Publication, Content Withdrawal, a selection or
another Content-owned change may affect a consumer's copy. The consumer establishes the Current
result through an authorized read for the affected use and scope.

## Purchasing limits and approval

**Purchase Payable Amount** — Commerce-owned derived Monetary Amount for one exact purchase in one
explicit currency. Checkout composes each authoritative owner-issued monetary amount once in its
actual NET/GROSS basis: the complete Pricing NET/pre-Tax total and separately owner-issued commercial
components not already included there, such as Delivery's customer-charged Shipping amount and basis.
It adds only the VAT attributable to NET-basis amounts; VAT already included in a GROSS amount is
never added again. Source amounts and their bases, derived taxable bases, exact Tax components,
published Purchase Tax Total and final payable are distinct values with retained owner provenance.
Under [ADR-0029](../../adr/0029-tax-launch-seller-regime-and-shipping-basis.md) revision 2,
TAX rounds goods VAT per Taxable Supply Unit and Shipping VAT separately per rate, HALF_UP to
0.01 CZK. Checkout composes the payable and Order checks it using the same published amounts.
For NET Shipping add the Purchase Tax Total. For GROSS Shipping deduct the published Shipping
VAT from that total before adding it. Exact contributions remain evidence for verification.
The displayed basis never changes the source calculation. Free Shipping leaves merchandise VAT
unchanged. Retained orders preserve the calculation in force at acceptance.

The accepted examples use two NET lines, 100.00 @ 21% and 100.00 @ 12%: Shipping 99.00 NET gives
`200.00 + 99.00 + 49.51 = 348.51`, using published Tax rather than exact `49.507…`; Shipping 99.00
GROSS gives `200.00 + 99.00 + 33.00 = 332.00`, never `346.02` with Shipping VAT counted twice.
For a NON_PAYER, `1,000.00 + 99.00 + 0.00 = 1,099.00`; zero Tax does not remove the Shipping charge.
Purchase Payable Amount does not transfer Pricing, Delivery or TAX ownership, is not Purchase
Value, and is not a Payment authorization/settlement fact.
_Avoid_: adding a component already included in Pricing's total, using carrier cost as the Shipping
charge, adding the entire Purchase Tax Total to GROSS Shipping, Purchase Value including VAT, Pricing
owning Tax, TAX owning the commercial total, Payment recalculating Price/Tax, Storefront locally
adding Price + Shipping + Tax.

**Purchase Value** — Non-negative Monetary Amount used for amount-based **Permission** checks.
The deferred **Purchase Limit Evaluation**, **Purchasing Approval** and **Approval Hierarchy**
use the same amount when applicable.
For Launch, Purchase Value is Pricing's authoritative `pricing_net_commercial_total`, which already
includes Pricing-owned Commercial Fees and Discounts, Promotion allocations, governed ZERO_FLOOR
adjustments and Pricing line rounding. Retain its currency, source and rounding rule revision. A
Pricing Fee breakdown must never be added again.

Purchase Value excludes Shipping charges, VAT and other taxes regardless of the buyer's VAT status
or the NET or GROSS basis of the charge.
In both two-line examples above, Purchase Value is 200.00 CZK. Checkout includes the Shipping charge
once in the **Purchase Payable Amount**.

Purchase Value carries the source evidence required by its owners and does not transfer Pricing or
FX ownership. An amount-based **Permission** check on the same value does not determine the
**Purchase Limit Evaluation** or the **Purchase Payable Amount**.

**Launch scope** — An authorized **Counterparty Buyer** submits a purchase directly for the
selected Counterparty. Verify the active purchasing profile, Storefront scope and current
Permission to submit. Personal and company purchase limits and the approval workflow are deferred.
Direct purchases do not require a limit configuration, evaluation, proposal, request or approval,
including any independent approval trigger. Do not synthesize `UNLIMITED` or a Within Limit outcome.
Retain the original evidence for previously approved purchases. The definitions below describe those
records and the deferred workflow.

**Purchase Limit Policy** — Explicit Current amount-driven purchasing policy for a Counterparty or a
Principal + Counterparty pair. It is either `MONETARY_LIMIT(non-negative amount, currency)` or
`UNLIMITED`. Missing configuration is neither variant and must not be interpreted as unlimited
authority.

**Purchase Limit** — Non-negative Monetary Amount representing the boundary of independent
purchasing authority for one Current B2B purchase under a `MONETARY_LIMIT` policy. A zero limit
means every positive Purchase Value is Approval Required. `Purchase Value <= Effective Purchase
Limit` is Within Limit; a greater value is Approval Required. It is not a period budget, cumulative
spend, credit exposure, accounting balance, or hard financial maximum.

**Unlimited Purchase Limit Policy** — Explicit Purchase Limit Policy stating that amount alone does
not require Purchasing Approval for the scoped Principal/Counterparty. It is not missing data and
does not bypass other Permissions, approval rules, or commercial checks.

**Counterparty Purchase Limit** — Current default Purchase Limit Policy for one Counterparty.

**Principal Purchase Limit Override** — Optional Current Purchase Limit Policy for one Principal and
one Counterparty. When present it fully replaces the Counterparty Purchase Limit and may lower,
raise, set zero, or explicitly remove the monetary boundary through `UNLIMITED`.

**Effective Purchase Limit Policy** — Current Principal Purchase Limit Override when one exists;
otherwise the Current Counterparty Purchase Limit. A missing or inconsistent policy is a typed
configuration result, not silent fallback.

**Effective Purchase Limit** — Monetary Amount inside an Effective Purchase Limit Policy of kind
`MONETARY_LIMIT`. Cross-currency evaluation requires an authoritative comparable Purchase Value in
the limit currency, with source revision and rounding already decided by the authoritative source.

**Purchase Limit Evaluation** — Current deterministic evaluation of Purchase Value and Effective
Purchase Limit Policy. Its amount-driven business outcomes are Within Limit and Approval Required;
missing/inconsistent policy, unavailable comparable value, and stale input are separate typed
configuration results. It does not authorize, approve, reject, or create an Order.

**Within Limit** — Purchase Limit Evaluation outcome permitting the Counterparty Buyer to proceed
without amount-triggered Purchasing Approval. It also applies to explicit `UNLIMITED`. Other
Permissions, commercial checks, and independent approval policies still apply.

**Approval Required** — Purchase Limit Evaluation outcome produced when Purchase Value is greater
than the Effective Purchase Limit. It requires a Purchase Approval Request and is not rejection,
blocking, approval, or an Order.

**Purchase Approval Trigger** — Amount-driven transition from **Approval Required** into
**Purchasing Approval** when the policy applies. The trigger uses the **Effective Purchase Limit**
without a second stored threshold amount or currency. Launch purchases skip this evaluation.
_Avoid_: Approval Threshold, treating Within Limit as an exemption from every approval policy.

**Purchase Demand Occurrence** — Stable immutable value identity for one independent demand occurrence in one exact prospective purchase, carrying one exact Catalog Selection and requested Quantity + Unit. The same occurrence identity is preserved into the Order Acceptance Decision Bundle and is the upstream identity consumed by Pricing and Inventory; equal-valued occurrences remain distinct.
_Avoid_: array position as identity, assuming Cart line identity is automatically equivalent, Pricing Line owning the occurrence identity, or merging equal Catalog Selection + Quantity values.
**Purchase Proposal Revision** — Immutable prospective representation of one submitted Cart revision
that can be reviewed and approved. It contains exact Purchasing Subject, acting Buyer, Purchase Demand Occurrences with their exact
Catalog Selections + Quantities + Units, Purchase Value, currency, resolved commercial terms, Invoice Recipient,
Delivery Destination and source revisions needed to identify what was approved. It is not an
Accepted Order Snapshot and does not reserve stock, guarantee price or authorize Payment unless a
separate owner-issued reservation/quotation/Payment contract explicitly says so.

**Purchase Approval Request** — Purchasing Approval-owned workflow for one Purchase Proposal
Revision. Its lifecycle is `PENDING`, `RETURNED`, `APPROVED`, `REJECTED`, `CANCELLED`, `EXPIRED`, or
`SUPERSEDED`. Approval is always tied to the exact revision.

**Approval Hierarchy** — Explicit, versioned Counterparty purchasing-policy structure describing
ordered approval levels and eligible Principals or pools, optionally scoped by Storefront or value
range. It is not inferred from Party Relationship, employment, job title, email domain, Commerce
Portal Account, or Access Administrator Permission.

**Approval Route** — Current resolved ordered set of approval levels and eligible Principals for one
Purchase Approval Request. Every decision still requires Current Counterparty Approver Permission.
If no valid route exists, submission returns an explicit configuration result and the Cart/proposal
remains available.

**Approval Decision** — Audited `approve`, `return`, or `reject` Action against one Current Purchase
Approval Request and exact Purchase Proposal Revision. `return` requests a new Buyer revision;
`reject` terminates the Current request. Self-approval is denied unless an explicit Purchasing
Approval Business Policy allows it.

**Purchasing Approval** — Domain owning Purchase Approval Requests, Approval Hierarchies, Approval
Routes, levels, assignments, decisions, expiry, supersession, and revalidation. It does not own
Counterparty Approver Permission, Purchase Limits, Cart, Pricing, or Order. An approved request
authorizes only the exact proposal revision to attempt final Order acceptance.

**Approval Revalidation** — Check that an approved Purchase Proposal Revision still matches the Cart
and Current acceptance inputs. A change to the Shipping price alone does not change Purchase Value
or trigger a new amount-based request. Check the actual Delivery terms and any required Buyer
reconfirmation separately. A material change to Purchasing Subject, Buyer, Catalog Selection,
Quantity, proposed price/discount/fee/tax, currency, Payment Term, Invoice Recipient, Delivery
Destination, Purchase Value or applicable approval policy supersedes approval and requires a new
revision and route. Owner-attested non-material source changes may retain approval, not fabricate
unchanged evidence hashes. When produced for one exact Order Commitment Attempt, the revalidation is
an attempt-bound proof in that Attempt's Order Commitment Proof Set rather than part of the Bundle
hash that identified the Attempt.

## Order acceptance and recovery

**Reservation Confirmation** — Inventory-owned Attempt-bound proof issued by the selected Reservation Authority through Inventory's public boundary that one exact Inventory Reservation is provisionally guaranteed within its declared validity interval. Commerce consumes this proof in the Order Commitment Proof Set; its cardinality, health, renewal and recovery semantics remain owned by Inventory.
_Avoid_: Availability as issuer, treating the proof as an Order or Availability promise, or redefining Inventory proof lifecycle in Commerce.

**Payment Method** — Business way an exact purchase is paid: online gateway, advance bank transfer,
Cash on Delivery, deferred invoice under an accepted Payment Term, or pay-on-pickup/on-site. A gateway
name is execution routing, not the Payment Method. QR is an instruction/presentation for bank transfer,
not proof of collection.
_Avoid_: Stripe/GoPay/Comgate as the business method, QR-created = paid, carrier delivery = paid.

**Payment Gateway** — External payment-provider family used to execute the online-gateway Payment
Method, such as GoPay, Stripe or Comgate. It identifies the provider family, not a particular merchant
account.
_Avoid_: provider family as Payment Method, merchant account as Payment Gateway, Core OperationGateway.

**Gateway Enablement** — Current declarative configuration allowing one Payment Gateway family to be
offered when selecting a gateway for a new Payment intent in an exact Customer Configuration + Selling
Legal Entity scope. It is separate from the Principal Permission to administer that configuration.
_Avoid_: administration Permission as enablement, Storefront as gateway-configuration owner, new
Payment Operation as a new Payment intent.

**Provider Account Binding** — Stable reference to one external merchant account/configuration,
qualified by Payment Gateway, Tenant, Selling Legal Entity and provider environment. Replacing the
account creates a different binding; rotating its credentials preserves the binding.
_Avoid_: unqualified merchant account, provider-local account ID as globally unique identity,
credential revision as account identity.

**Payment** — Payment-owned canonical intent for one exact non-split purchase payment meaning, exact
Monetary Amount + currency, selected Payment Method and resolved Payment Term. It owns its logical
Payment Operations and derived monetary outcomes. At most one collection lineage may be live or
proven for that Payment; a different operation key never authorizes a second concurrent/full
collection. It is not an accounting receivable, bank transaction, runtime task or Order.
_Avoid_: provider PaymentIntent/session as canonical Payment, invoice as Payment, Payment state as Order state.

**Payment Operation** — One immutable logical operation to cause or control one Payment monetary effect:
`COLLECT`, `CANCEL_OR_VOID` or `REFUND`. Safe transport/provider retry retains that identity; a change to
its amount, currency, method or any applicable Operation Binding, Refund Basis or refundable-item set
is not the same operation.
_Avoid_: HTTP request as operation identity, new idempotency key as timeout recovery, Order Commitment
Attempt, provider retrieval/verification or settlement observation as another monetary operation kind.

**Operation Binding** — Immutable association of one provider-executed Payment Operation with the exact
Provider Account Binding and provider environment used when it started. A refund of an original gateway
collection retains that collection's binding even when Current Gateway Enablement or account selection
has changed.
_Avoid_: Current account as the automatic refund/recovery destination, credential rotation as rebinding.

**Payment Observation** — Immutable qualified evidence from a gateway, bank/accounting source, carrier
or explicitly authorized local/POS source about one Payment operation or monetary fact. An observation
is evidence to interpret and reconcile, not automatically a new monetary effect.
_Avoid_: webhook name as canonical state, arrival order as authority, same amount/reference as sufficient dedupe.

**Source correction** — Qualified statement by the source authority that issued an earlier Payment
Observation, disproving or amending that statement or its interpretation. It may reduce or reopen the
Current Payment coverage of the corrected collection, but it is not a new monetary movement: no
refund or reversal is invented, and the original observation and its acceptance audit remain
immutable. A later real return of money is a separate Payment Refund.
_Avoid_: correction as refund, deleting or overwriting the corrected observation, correction by a
different source authority.

**Payment Collection** — Proven receipt/collection of customer funds for one Payment according to the
selected method. For COD, customer collection is distinct from later carrier remittance to the merchant.
_Avoid_: authorization, redirect success, QR generation, invoice existence, merchant settlement.

**Payment Refund** — Separate monetary effect returning previously collected funds. Ordinary business
refunds are item-atomic: partial means partial relative to the whole Order by selecting complete
authoritative refundable items. When collection occurred but commitment authoritatively proves no
Order was created and the predecessor is closed against late commit, the same Refund capability may
instead compensate the exact remaining unrefunded collection without fabricating Order items.
_Avoid_: refund request/provider acceptance as completed refund, timeout as compensation authority,
refund erasing original collection.

**Refund Basis** — Sole immutable authoritative business justification and scope of one `REFUND` Payment Operation:
complete authoritative refundable items (`REFUNDABLE_ITEMS`), or the exact remaining unrefunded
collection after authoritative proof that no Order was created for the exact purchase and that the
corresponding predecessor is closed against late commit (`FAILED_COMMITMENT_COMPENSATION`). Both
require Current refundable coverage that is safe to return.
_Avoid_: requested amount as refund authority, timeout as compensation authority, mixed or changed
basis, fabricated Order items for compensation.

**Payment Settlement / Remittance** — Evidence that already-collected funds were subsequently settled
or remitted to the merchant. Launch preserves authoritative settlement/remittance observations when
available but does not require active merchant-payout matching.
_Avoid_: customer collection as proof of merchant settlement.

**Payment Authorization** — Payment-owned proof that the **Payment Method**,
**Purchase Payable Amount** and currency are authorized for one exact **Order Commitment Attempt**
under the resolved **Payment Term**. For prepaid methods the exact required Payment coverage must
be Current. A pending or confirmed refund, reversal or compensation affecting that coverage makes
the proof unusable until the owner again proves sufficient Current coverage. For accepted deferred
or handover methods the exact method condition may satisfy the proof without pre-collection.
It is distinct from provider preauthorization, collection, settlement, refund, Principal
authorization, and Order. It has explicit
Payment/evidence correlation, idempotency, Current status, and validity; secrets or payment instruments
never enter Commerce business payloads.

**Payment coverage** — Payment-owned Current sufficiency of the exact required prepaid funds: the
authoritatively established collection minus confirmed returns, pending or unknown returns and
accepted source corrections. Unresolved or conflicting evidence holds coverage rather than counting
it. Any change to these inputs supersedes earlier coverage, so a prepaid Payment Authorization issued
against it stops being Current. A zero payable Payment needs no collected coverage.
_Avoid_: historical collection existence as Current coverage, counting the same economic effect twice.

**Payment reconciliation debt** — Explicit unresolved or conflicting Payment effect or evidence
obligation: an operation whose outcome is unknown or contradictory, or a held/unassignable observation
under governed reconciliation. A PENDING operation awaiting qualified evidence is business waiting,
not debt. A reconciliation decision may attach qualified evidence, classify a conflict or close a
settled case; it never creates money, a monetary operation or proof of non-execution.
_Avoid_: debt as proof of non-execution, closing a case to discard unresolved accepted work, operator
assertion as monetary evidence.

**Order Commitment Time** — Trusted server-side business instant T captured once when the final
Checkout submission freezes one exact purchase candidate for commitment. T identifies that frozen
purchase and its final TAX business instant. If commitment succeeds, T is preserved as the Accepted Order's business acceptance time. The same candidate/Bundle
retains that T and immutable final Tax Decision/Tax Result through retry and recovery; actual-time
checks do not refresh TAX or introduce a TAX TTL.

Current Permissions, profile/request lifecycle, proof issuance/expiry/use, Payment and Inventory
protection follow each owner's actual trusted operation/use boundary. Actual issuance, check, use
and Order recording/commit times remain separate from T. A proof issued at 10:00:02 after T=10:00:00
may be valid at its actual use at 10:00:03; a later retry cannot revive an expired proof or revoked
Permission by checking against T. For a simple expiring proof, `issued_at <= actual_use < expires_at`
illustrates the boundary; it does not replace stronger owner guarantees through commit, Inventory
Attempt-bound Commitment Protection, the non-renewable Launch Reservation Confirmation or
unknown-commit recovery. See the owner handoffs
[#329](https://github.com/TechsioCZ/ontos/issues/329),
[#330](https://github.com/TechsioCZ/ontos/issues/330) and
[#331](https://github.com/TechsioCZ/ontos/issues/331), constrained by
[ADR-0027](../../adr/0027-launch-order-tax-fixed-at-commitment-time.md) and
[ADR-0026](../../adr/0026-single-inventory-backend-and-reservation.md).
_Avoid_: browser/client click timestamp as authority, database commit timestamp as the business
acceptance time, backdating owner checks or rewriting actual recorded instants to T, inferring a
universal proof renewal permission.

**Order Acceptance Decision Bundle** — Immutable, versioned, canonical-hashable **pre-attempt**
representation of one exact final purchase candidate and the owner-issued decisions/evidence that
define that purchase meaning at one **Order Commitment Time**. It preserves the trusted
**Commerce Purchasing Context**, including the **Purchasing Subject** and acting Principal or the
**Guest Purchase Context** and acting **Guest**. It identifies the source **Cart Revision**,
each **Purchase Demand Occurrence** with its **Catalog Selection**, **Quantity** and **Unit**, Pricing,
currency, the final Tax Decision and Tax Result for that instant, **Purchase Payable Amount**,
**Payment Method**, **Payment Term**, **Invoice Recipient**, applicable delivery terms and
destination, **Purchase Value**, Assortment and other prospective evidence. Retain applicable
limit and approval decisions for previously approved purchases. Proofs requiring an
**Order Commitment Attempt** belong to its **Order Commitment Proof Set**. An edit before acceptance
requires a new confirmed purchase candidate, Bundle and commitment. The original Bundle remains
immutable.
_Avoid_: attempt-bound Confirmation inside the Bundle hash, recomputing Tax for an unchanged Bundle,
Bundle mutated after Attempt creation, generic `Decision Bundle` when this exact cross-owner purchase
representation is intended.

**Order Commitment Attempt** — Durable idempotency and recovery anchor bound permanently to one exact
Order Acceptance Decision Bundle hash/version and used to attempt at most one Order. It tracks
preparation correlations, Current attempt-bound proof state, commit proof, compensation/reconciliation
state and conflicts. A different Bundle cannot reuse the same Attempt identity. One confirmed
submission can produce at most one **Order**, even across retries with different callers or keys.
Separate confirmed purchases with identical contents retain separate identities.

**Order Commitment Proof Set** — Exact set of owner-issued validations/confirmations used to prove one
Order Commitment Attempt + its exact Bundle through the commitment boundary. It may include Approval
Revalidation, Assortment Commitment Confirmation, the Reservation Confirmation and Commitment
Protection for the Attempt's one Inventory Reservation, Payment Authorization or analogous
attempt-bound proofs. Where the owning contract supports renewal, legitimate renewal may replace an
expired proof for the same unchanged Attempt + Bundle without changing the Bundle hash. Inventory
Reservation Confirmation is an explicit Launch exception: its owning contract does not support
renewal or successor Confirmation after pre-Protection expiry or definitive revocation.
_Avoid_: Proof Set as prospective purchase identity, proofs from different Attempts unioned together,
proof renewal used to smuggle changed Bundle meaning into the same Attempt.

**Order Commitment Gate** — Final consistency boundary that resolves one Order Commitment Attempt,
validates its exact Order Acceptance Decision Bundle and required attempt-bound owner proofs, validates
any approved proposal revision, and commits exactly one Order. It coordinates public contracts and
never opens a shared cross-module business transaction, silently modifies customer choices, or
recomputes the Bundle's commitment-time Tax Decision/Result; an edited purchase uses a new Bundle and
new commitment.

**Order Commitment Reconciliation** — Owner-governed recovery of one confirmed purchase that first
establishes whether Order acceptance has occurred. Before an **Order Commitment Attempt** exists,
recovery follows the original **Final Cart Candidate**, its submission identity and **Order Commitment
Time**, preserving the original confirmed terms and any finalized Tax result. Definitive closure of
that submission before its first Attempt and creation of that Attempt are mutually exclusive. If
closure succeeds, late work cannot create an Attempt for that submission. If Attempt creation
succeeds, recovery follows its permanent **Order Acceptance Decision Bundle** binding.

Recovery converges the original preparation state and provisional reservation/Payment effects
without duplicating Orders or provider operations. Definite pre-commit failure permits compensation
or replacement only once the absence of an **Order** is proven and late commitment of the original
submission or Attempt is ruled out. Replacement also requires safe reconciliation of blocking
owner effects. A timeout or the absence of an observable Attempt alone proves neither absence of an
Order nor definitive closure. A proven committed **Order** survives recovery. Where the issuing
owner permits renewal, a renewed proof preserves the Attempt's Bundle identity. The Inventory
**Reservation Confirmation** cannot be renewed in Launch.
_Avoid_: creating an Attempt merely to recover a submission, treating Cart closure as proof of
non-commit, or using a new request key to bypass an unresolved or definitively closed submission.

## History, archive, and repeat purchase

**Customer-facing Record Visibility** — Owning capability's Current decision that one retained record
or field may be exposed to one Retail Customer or Counterparty context. It is separate from
retention, authorship, profile/account binding, and broad history Permission. A retained record may
be non-customer-facing; current access cannot override owner-level restriction.

**Retail Customer Order History** — Authorized read-only view over customer-facing Orders visible to
one Commerce Retail Customer Profile. It requires Current Retail Portal Profile Binding, concrete
history Permission, and Order-level Customer-facing Record Visibility. It creates no Order copy.

**Guest Order Claim** — Explicit verified Action that may make an eligible Guest Order visible in one
Retail Customer Order History. Registration, matching Contact Points, Retail Portal Profile Binding,
Party matching/correction/merge, or account ownership alone never perform the claim. Automatic Guest
Order claiming is not part of the Current Launch Capability unless separately accepted.

**Counterparty Order History** — Authorized read-only view over customer-facing Orders of one
Counterparty. Current Principal-to-Counterparty Commerce Access is required together with explicit
history scope `OWN_ORDERS` or `ALL_COUNTERPARTY_ORDERS`, plus each record's Customer-facing Record
Visibility. Buyer, Approver, or Access Administrator Permission alone does not imply all-Order
visibility.

**Customer Archive** — Authorized read-only access to retained Orders, documents, and Claims. It is
not the statutory accounting or tax archive, retention owner, duplicate record store, or the
`ARCHIVED` state of a Commerce Customer Profile.

**Repeat Order** — Authorized Action constructing a new Cart from historical Order-line Catalog
Selections on a best-effort basis. Every line is resolved and revalidated as a new Current Catalog
Selection; no historical SKU, successor relation, Set component, Package Content Revision or Product
Configuration rule silently substitutes a Current alternative. Current Permissions, Assortment,
Quantities, Pricing, Availability, currency, Invoice Recipient, Delivery Destination and Payment
Terms apply. A repeat purchase follows the same direct Launch path and inherits no past authority.
Replacing any open **Cart**, even an empty one, requires explicit confirmation of that exact
**Cart Revision**. Only successful creation with at least one admitted line closes the previous
**Cart** as part of the same change.

**Assisted Support** — Audited staff capability exposing customer context without silently assuming
customer identity. Customer-affecting Actions remain explicit and attributed to the operator.

## Pre-order delivery

**Delivery** — Commerce capability owning **Delivery Methods**, **Delivery Offers**, service
eligibility for an exact purchase and the customer-charged **Shipping charge**. **Availability**
establishes the general purchase promise. **Checkout** coordinates final **Delivery Destination** resolution, selection,
confirmation and revalidation.

**Carrier Service** — A specific contracted service of a carrier, qualified by its actual source,
account and environment. The carrier name alone establishes neither service eligibility nor support
for **Cash on Delivery**.

**Delivery Method** — Reusable merchant choice of one **Carrier Service** or collection at one
merchant location. Replacing the carrier, service or merchant location changes the method identity.
Changing a name or tariff preserves identity. An enabled method still requires permission in the
selling scope and eligibility for the purchase.
_Avoid_: carrier name as method, method reference as offer.

**Pickup Destination** — Identifiable carrier point, locker or merchant location where goods can
be collected. A stable place reference is separate from its Current address, status, suitability
for a service and support for payment there. A selected and validated place can serve as the
**Delivery Destination** of one purchase.

**Delivery Offer** — Revisioned terms issued by **Delivery** for one **Delivery Method**, the
exact purchase in its **Commerce Purchasing Context** and the applicable destination. The purchase
preserves every **Purchase Demand Occurrence**, including independently equal selections. Where
delivery is required, **Checkout** selects one eligible offer covering the entire purchase.
_Avoid_: a Cart preference, a general price indication, proof of shipment.

**Delivery Offer Discovery** — Evaluation of permitted choices and completeness for a prospective
purchase. A proven restriction, missing purchase input and unavailable evidence have different
meanings. An incomplete result can still contain independently verified choices.

**Delivery Offer Verification** — Current assessment of the selected **Delivery Offer** and its
revision against the same purchase, destination and applicable terms. A material change, including
a price change in either direction, requires renewed confirmation or selection. Expired evidence
cannot establish unchanged terms. **Accepted** terms survive later changes.

**Shipping Tariff** — Merchant-approved fixed price or price per applicable weight band for a
**Delivery Method** and destination country in the selling scope. The shared tariff is the
default. A manually configured B2B tariff takes precedence for matching purchases in the
**B2B Channel**. It cannot authorize an ineligible service.

For a carrier's weight-based method, the **Carrier Service** determines the applicable band,
including its exact boundaries, and service eligibility. The merchant sets the customer price
for that band. Tariff weight is the sum of each selection's shipping weight times the requested
quantity in compatible units, without an extra packaging allowance. It does not establish
the packed dimensions or actual parcel weight required by the service.

**Carrier Cost** — Merchant expense for a **Carrier Service**, separate from the customer price.

**Carrier Quote** — Prospective price quoted by the carrier to the merchant. It does not set the
**Shipping charge** under the merchant tariff.

**Shipping charge** — **Monetary Amount** issued by **Delivery** for the selected **Delivery Offer**
with its own currency, explicit [Shipping amount basis](../tax/CONTEXT.md), revision and
affected **Purchase Demand Occurrences**. The applicable tariff precedes any
[Free-shipping Entitlement](../promotion/GLOSSARY.md). Applying the entitlement preserves its
exact offer target and separately identifies the resulting amount. Customer-facing Delivery Offer
and Checkout recap present Shipping on the same NET/GROSS basis as the merchandise. For a VAT-payer
seller this is GROSS for B2C and non-VAT-payer B2B buyers, and NET for VAT-payer B2B buyers.
A non-VAT-payer seller adds no VAT. This presentation preserves the owner-issued monetary facts:
Checkout composes the Shipping charge in its actual NET or GROSS source basis under
[ADR-0029](../../adr/0029-tax-launch-seller-regime-and-shipping-basis.md) and the **Purchase Payable
Amount** definition. Internal Pricing remains NET, and TAX supplies the actual tax components.
A proven zero, a missing amount and a purchase requiring no delivery are distinct.
_Avoid_: **Carrier Cost**, **Pricing Commercial Fee**, a second merchandise discount.

**Cash on Delivery** — **Payment Method** for collection by a carrier. Payment at a merchant pickup
location is pay-on-pickup/on-site. **Delivery** supplies support for the exact offer, place,
collection modality, **Purchase Payable Amount** and currency. The **Payment domain family** decides applicability
and owns authorization and collection evidence.

**Shipping Adapter** — Boundary translating service, pickup and collection facts from the
configured **Integration Route** while preserving source, scope and validity. A provider outage
does not establish ineligibility or authorize a different route.

**Shipment** — Physical dispatch under **Fulfillment** after **Order** acceptance. A pre-order
**Delivery Offer** does not establish shipment, stock protection or payment.

## Commerce domains

**Catalog** — Domain owning Product, Variant, Product Type, Attribute Definition/Value, Brand,
Manufacturer Relation, Product Category, Package Definition/Option, Product Configuration meaning,
Set Composition, Product Relationship, product identifiers, descriptive facts, media/document
reference semantics and Current Catalog Selection validation. It provides Catalog Selection Evidence
but owns no Price, Assortment, Inventory, Availability, Permission, approval, Payment or Accepted Order.

**Assortment** — Commerce Business Policy domain determining typed `VISIBILITY` or `PURCHASE`
eligibility under the canonical contract in `../assortment/CONTEXT.md`. `VISIBILITY` is Product-level.
The unit of one independent `PURCHASE` evaluation is an `Assortment Purchase Constituent`: exactly
one exact Catalog Selection in the trusted Commerce Purchasing Context for a Guest Purchase Context
or Purchasing Subject. Non-Set purchase has one constituent; Set purchase composes the top-level Set
constituent with every required exact non-set component constituent from the pinned Set Composition
Revision. `Assortment Purchase Constituent` is distinct from `Assortment Candidate`, which is a
Binding+Revision resolver participant inside one constituent. Guest is not a Purchasing Subject. An
Assortment result never creates Permission, Price, Availability, publication, or Order acceptance,
and Product-level `VISIBILITY` is not proof that any Variant or Package Option is `PURCHASE` eligible.

**Pricing** — Domain determining the canonical pre-Tax commercial value of one exact whole purchase
candidate. One Pricing Decision evaluates `1..N stable Pricing Lines`; each line uses the upstream
Purchase Demand Occurrence identity and its exact Catalog Selection, resulting Quantity and Unit.
Pricing owns Price, Price Revision, Quantity Tier, Pricing-owned Discount, Pricing Commercial Fee,
Pricing Result, Pricing Quotation, Pricing Commitment Confirmation, ZERO_FLOOR Authorization, and
Price Group interpretation. Pricing does not create, merge, or split purchase occurrences. Product
alone is never a Pricing target, and Storefront never determines canonical monetary truth.

**Pricing Commercial Scope** — Exact Selling Legal Entity + Channel + Commerce Market used by
Pricing. All three are required for authoritative Pricing; missing Market is not a wildcard and
Channel alone is not a complete Pricing scope. Storefront is outside this scope and cannot narrow,
override, or otherwise select a monetary result.

**Pricing Decision** — Pricing-owned Current commercial decision for one exact whole purchase
candidate with `1..N stable Pricing Lines` in one explicit currency, trusted Commerce Purchasing
Context, and trusted operation time. A single-line candidate uses the same model as a multi-line
candidate. PRICE_RESOLVED means the complete authoritative pre-Tax Pricing Result, not merely that a
base Price was found.

**Pricing Line** — Pricing view of one Purchase Demand Occurrence in one exact purchase candidate.
Its identity is the upstream occurrence identity and it carries that occurrence's exact Catalog
Selection, resulting Quantity and Unit. Pricing does not create, merge, or split occurrence
identities, and Pricing Line does not define Cart or Order line lifecycle.

**Price** — Pricing-owned reusable non-negative pre-Tax commercial fact for one exact priced meaning.
Its stable identity binds one exact Catalog Selection meaning containing a concrete Variant, one
Pricing Commercial Scope, currency, pricing Unit/basis, and an explicit Price Group selector or its
absence. Product alone, Storefront, Cart, Order, Purchase Demand Occurrence, Quantity, source row ID,
or write time are not Price identity dimensions. An exact Price is looked up by its complete key;
there is no Product-to-Variant, Channel-only, Storefront, or multi-axis specificity inheritance.
_Avoid_: Product Price, Storefront Price, broad runtime Price rule, cheapest/latest Price winner.

**Display Price** — Informational **Pricing** result for browsing before a **Cart**, for one exact
**Catalog Selection** with requested **Quantity** and **Unit**, within an explicit **Pricing
Commercial Scope** and currency. Its amount is the total before **Tax** for that quantity, not a
reusable **Price** fact, a **Pricing Quotation**, a **Reservation** or a purchase commitment.
_Avoid_: Storefront Price, quoted price, guaranteed price, unit price for a quantity total.

**Display Price Context** — Bounded commercial context issued by the owner of customer commercial
context solely for a **Display Price** before a **Cart**, bound to the trusted **Tenant**,
**Selling Legal Entity**, **Channel** and **Storefront Application**, with an owner-resolved
**Commerce Market** and purchase currency. It is not a **Guest session** or proof of a
**Guest Purchase Context**, and grants no authority for a **Cart**, **Pricing Quotation** or **Order**.
_Avoid_: Guest session, Guest purchase evidence, Cart context, purchasing authority.

**Price Revision** — Immutable version of one Price when amount, effectivity, or provenance changes
without changing the Price identity. Changing the exact Variant/selection meaning, Selling Legal
Entity, Channel, Commerce Market, currency, pricing Unit/basis, or Price Group selector creates a
different Price rather than moving the existing identity.

**Pricing Revision Schedule** — Effective-time sequence of non-overlapping revisions for one
revisioned Pricing meaning, including any explicitly retained gaps; it is not the Quantity Tier
threshold set or a new Resource. A value-only Current edit preserves the existing interval end,
gaps and future revisions; changing their effectivity, cancelling or rescheduling them requires
explicit intent rather than an automatic extension to the next future start.

**Pricing Schedule Acknowledgement** — Operator's explicit acknowledgement of the already scheduled
future changes that a Current edit will preserve, required before that edit is committed. It applies
only to the schedule state presented to the operator, requires renewed acknowledgement if that state
changes, and does not authorize altering the future revisions.
_Avoid_: informational toast as consent, acknowledgement as permission to cancel future changes.

**Pricing Currency Support** — One Pricing-owned Tenant-level capability with immutable revisions
and Effective Periods defining the enabled purchase currencies within the actually supported
capability. The Pricing architecture and contracts remain currency-aware, including existing
EUR-aware supported-currency infrastructure, while Launch enabled support is exactly `{CZK}`.
It is not a per-Cart, subject, Selling Legal Entity, Channel, Market or Storefront setting,
purchase-currency preference or choice, and is not expanded by imported Price rows or inferred FX.
Preserving generalized currency-bearing contracts does not itself activate an additional currency.

**Additional Currency Activation** — Explicit product/release decision that enables one additional
currency, for example EUR, for authoritative selling after its required native Pricing facts,
monetary precision/publication behavior and activated downstream consumer path are proven. This is
distinct from the already-current currency-aware architecture and from FX conversion.
_Avoid_: treating EUR-aware contracts as production EUR activation; hardcoding current Pricing to CZK
because Launch enables only CZK; treating native EUR Price as an FX-derived CZK Price.

**Quantity Tier** — Pricing-owned threshold rule belonging to exactly one Price identity. The highest
reached inclusive positive Quantity threshold supplies one resulting non-negative pre-Tax Unit Price
for the whole relevant aggregated Quantity. A Tier never participates in choosing a different Price,
and purpose-specific Tier aggregation never changes the underlying Pricing Line identities.

**Pricing-owned Discount** — Pricing-owned pre-Tax reduction fact with distinct family, audience,
target scope and effect meanings. Launch supports line-scoped CATALOG_DISCOUNT and manually managed
CONTRACTUAL_DISCOUNT in its explicitly supported line or whole-purchase combinations; Product-level
administration only expands explicit Variant facts and never creates inheritance for future Variants.
_Avoid_: fixed amount as a synonym for line scope, Counterparty replacing Price Group.

**Contractual Discount** — Manually managed CONTRACTUAL_DISCOUNT fact for a Price Group or one exact
Counterparty, not an automatically earned level, campaign, voucher or loyalty status. Applicable
Price Group and Counterparty benefits are independent and stack with each other and with any
Group-specific base Price; the base-Price lookup does not remove the actual contractual audience.

**Individual line discount** — In the [#2482 scope](https://github.com/TechsioCZ/ontos/issues/2482#issuecomment-8305681196),
a Pricing-owned reduction for a particular buyer on one eligible Pricing Line. Its monetary amount
is determined from the line including VAT after Price and Quantity Tier selection. It precedes
[Promotion](../promotion/GLOSSARY.md#monetary-meaning). A Price Group can select a Price without
granting such a reduction. The ordinary pre-Tax **Discountable Line Basis** remains the rule
outside this scope.
_Avoid_: per-piece saving, whole-purchase allocation, Product Voucher, price-list selection as a discount.

**Final gross line amount** — The amount the buyer owes for one Purchase Demand Occurrence including
goods VAT after all applicable reductions and its share of any cart benefit. Shipping is separate.
The reduction seen by the buyer is the difference between the original and final gross amounts.
A change in the pre-Tax Line Commercial Value alone does not measure that saving.
_Avoid_: amount payable for the entire purchase, additional Pricing total, displayed unit price after discounts.

**Pricing Discount Scope** — Declared application scope: VARIANT_LINE applies to an eligible original
Variant-based Pricing Line, while WHOLE_PURCHASE applies once to the whole Pricing Decision. Launch
permits Price Group or Counterparty VARIANT_LINE percentage/fixed effects, and only exact Counterparty
WHOLE_PURCHASE fixed effects; an allocation onto lines does not change the fact's scope.

**Pricing Discount Effect** — PERCENTAGE with a level from 0 to 100 percent, or FIXED_MONETARY_AMOUNT
with an explicit non-negative amount and currency. The effect describes the reduction, not its
application count: fixed VARIANT_LINE is once per applicable line, fixed WHOLE_PURCHASE once per
applicable Pricing Decision, and fixed-per-unit Discount is outside Launch.

**Pricing Discount Revision** — Immutable effective version of one logical Discount, with at most one
effective revision of the same logical key at a trusted instant. Value/level changes retain that
identity, while changes of family, audience, scope, Variant/commercial scope, effect kind or other
identity-defining currency/basis meaning create a different logical Discount rather than rewriting
its history.

**Pricing Discount Contribution** — Non-positive applied pre-Tax reduction produced from one
applicable Discount revision for its declared scope. It is distinct from the configured non-negative
Discount level and from any per-line allocation of a whole-purchase contribution.

**Whole-purchase Contractual Discount** — Exact Counterparty WHOLE_PURCHASE fixed benefit applicable
once per Pricing Decision only when the Whole-purchase Contractual Eligible Basis is strictly greater
than its fixed amount. At or below that amount it does not apply or allocate; the amount itself is
the activation threshold, with no separate minimum-purchase parameter or carried-over credit.

**Whole-purchase Contractual Eligible Basis** — Sum of strictly positive merchandise line values after
Price/Tier, Fees and every line-scoped Pricing-owned Discount, but before the whole-purchase
contribution and Promotion. The **Shipping charge** and non-positive lines are excluded from allocation;
these intermediate values are not the final published Line Commercial Values.

**Whole-purchase Contractual Allocation** — Deterministic proportional distribution of one applicable
whole-purchase contractual contribution over its eligible original lines, preserving the full
contribution and never allocating a reduction greater than a recipient's eligible value. Allocation
precision and remainder preserve both properties before final-line rounding, without new Discount
facts or ZERO_FLOOR used to repair allocation-induced negatives.

**Pricing Commercial Fee** — Pricing-owned non-negative pre-Tax charge applied at runtime to one
concrete Variant-based Pricing Line. Launch families are RECYCLING_FEE and COPYRIGHT_FEE, with
FIXED_PER_LINE or FIXED_PER_UNIT basis. Product-level administration is only bulk expansion to
explicit Variant Fee facts; Product is not a runtime Fee target. Competing Current Fees of the same
family and exact meaning are a configuration conflict; different Fee families may both contribute.

**Discountable Line Basis** — Exact pre-Tax basis equal to Base Line Value plus all applicable Pricing
Commercial Fees before line-scoped Pricing-owned Discounts. Every applicable percentage contribution,
including the independent Price Group and Counterparty contractual layers, uses this same basis
rather than compounding sequentially.

**Line Commercial Value** — Authoritative non-negative pre-Tax value of one stable Pricing Line after
Price/Tier, Pricing Commercial Fees, Pricing-owned Discounts, owner-issued Promotion allocation,
any governed ZERO_FLOOR adjustment, and the one final Pricing line rounding boundary.

**Pricing Result** — Complete authoritative pre-Tax result for one exact whole purchase candidate. It
preserves the exact candidate/line bindings, one actually used Price/Price Revision per line,
applicable Tier and contribution breakdown, final Line Commercial Values, Pricing total, and material
owner evidence. It contains no Tax amount and is complete without a Tax Decision.

**Pricing Quotation** — Pricing-owned immutable guarantee of exact pre-Tax terms for one exact whole
purchase candidate and binding context during its half-open validity interval. A matching unexpired
Quotation is not repriced or revoked by ordinary Current Price changes, is not transferable merely
through possession of its reference, and is distinct from a retained read, Approval or commitment proof.

**Pricing Commitment Confirmation** — Pricing-owned immutable guarantee for one exact Order Commitment
Attempt and its unchanged Order Acceptance Decision Bundle, issued through the Current-backed or
Quotation-backed path. It belongs to the Order Commitment Proof Set rather than the Bundle, lasts at
most 30 seconds, and is not revoked by ordinary source changes during its valid exact binding.

**Current-backed Pricing Confirmation** — Pricing Commitment Confirmation issued from a fresh complete
Current PRICE_RESOLVED evaluation with required final fact and set validation. It guarantees the
resulting terms for its own exact Attempt, unchanged Bundle and bounded interval, not for another
purchase or a later reprice.

**Quotation-backed Pricing Confirmation** — Pricing Commitment Confirmation issued after current
verification of a still-valid exact Pricing Quotation's authenticity, interval and candidate/context
binding, preserving the quoted terms even when ordinary Current Prices differ. Its expiry is no later
than either 30 seconds after issuance or the source Quotation's expiry, and it bypasses no independent
commitment gate.

**Pricing Confirmation Renewal** — Issuance of a new Pricing Commitment Confirmation instance, never
an in-place extension, for the same Attempt only while the Bundle and purchase meaning remain
unchanged. The Current-backed path requires fresh complete Current evaluation; the Quotation-backed
path requires renewed verification of the still-valid exact Quotation and retains its expiry cap,
with Accepted history preserving the actual Quotation/Confirmation lineage used.

**ZERO_FLOOR Authorization** — Pricing-owned reusable versioned governance permitting raw-negative
line arithmetic to be explicitly adjusted to zero only within its covered business scope, bounded
economic coverage and Effective Period, with governance/audit evidence. Without applicable coverage
the raw-negative calculation fails; the authorization is not a per-Order approval, Storefront
exception, Tenant-wide clamp, Discount, Fee, Promotion, Tax adjustment or rounding rule.

**ZERO_FLOOR Economic Coverage** — Explicit approved bounds on the floor-relevant economic meaning
covered by one ZERO_FLOOR Authorization. Changes within those bounds and the same business scope may
reuse the authorization after current verification, while exceeding the bounds or expanding scope
requires a new/successor authorization and never rewrites Accepted evidence.
_Avoid_: unbounded enabled flag, revision tuple as economic coverage, automatic coverage expansion.

**Pricing Line Rounding Adjustment** — Signed difference between the authoritative published final
Line Commercial Value and the exact post-guard pre-round value. Each Pricing Line has one ordinary
final monetary rounding boundary; Pricing total is the exact sum of those already rounded final line
values, not a separately rounded candidate total.

**Price Reconfirmation** — Explicit confirmation by the purchasing user/Buyer of changed proposed
prices, required for both increases and decreases before proceeding under those changed terms. A
lower price is not automatic consent, and an unchanged valid Quotation-backed price is not repriced
merely because ordinary Current Prices moved.

**Inventory** — Domain owning Stock Items, Stock Locations/Positions, Catalog-to-Stock Binding, Stock Requirements/Allocations, stock evidence, and Inventory-recognized obligations. It consumes Purchase Demand Occurrence identity without changing its exact Catalog Selection, Quantity or Unit; Reservation and authority lifecycle semantics are owned by the Inventory context and accepted ADRs.

**Availability** — Domain owning the Current prospective promise for one exact Catalog Selection and
requested Quantity + Unit in one trusted Commerce Purchasing Context. Launch stock-dependent evidence
is consumed through the Inventory public boundary; direct External Business System Availability and
automatic backend fallback are not Launch modes. Catalog-ready or Assortment-eligible does not mean
Available, and Availability does not own Inventory Reservation guarantees, exact Delivery
Destination/carrier/method decisions, or Order acceptance. Detailed canonical language lives in
[Availability](../availability/CONTEXT.md).

**Cart** — Mutable prospective purchase holding **Purchase Demand Occurrences** and explicit
choices in one **Cart Scope**. The first successful addition, **Repeat Order** or a transfer
without an existing target opens a Cart. Removing the last line leaves it open and closure is final.
_Avoid_: **Order**, **Pricing Quotation**, **Reservation Confirmation**, approval, saved list.

**Cart Scope** — Stable combination of Tenant, **Selling Legal Entity**, Channel, Storefront,
**Commerce Market** and either the exact **Purchasing Subject** and acting Principal or the
**Guest** with verified continuity. At most one customer Cart is open per scope, even across
devices, and each operation requires a fresh **Commerce Purchasing Context** and authority.
_Avoid_: shared Counterparty basket, locale or price as Cart identity, possession as permission.

**Cart Draft** — Working representation of the same **Cart**, including retained preparation
that may be incomplete or no longer valid. A new addition requires an exact **Catalog Selection**,
valid **Quantity** and **Unit**, affirmative **Assortment** purchase eligibility and **Availability**
for the demand, and verified **Pricing** for the resulting purchase.

**Cart Revision** — Immutable state of a **Cart** after one successful change of intent or lifecycle.
A read, a fresh commercial evaluation or recovery of the same change creates no new revision.

**Cart Line** — Presentation of a requested selection and quantity in a **Cart**. A material change
to the selection, requested **Quantity** or **Unit** creates a new **Purchase Demand Occurrence**
while unchanged and independently equal occurrences retain their distinct identities.
_Avoid_: row position, SKU or **Pricing Line** as demand identity.

**Cart Readiness** — Current decision on entering **Checkout** with one authorized, non-empty,
open **Cart Revision**. It requires valid selections and quantities, purchase eligibility,
**Availability**, applicable whole-purchase **Pricing** or a matching valid **Pricing Quotation**,
verified prospective merchandise tax, usable currency, and resolved required choices and
**Price Reconfirmation**. An unchosen **Payment Term** is required here only if a necessary
commercial decision depends on it. Shipping and final **Payment Method** selection belong to
**Checkout**.
_Avoid_: a durable status, final **Purchase Payable Amount**, permission to submit, stock protection.

**Cart Expiration** — Final closure at the inactivity limit measured from the last successful
change of purchase intent. **Guest session** expiry ends access through that session independently,
and closure makes content subject to retention review without implying immediate erasure.

**Guest-to-Retail Cart Transfer** — Authorized transfer of a **Guest** purchase intent into the
**Cart Scope** of a **Retail Customer** after validation there, closing the source only on success.
If both Carts contain lines, the user chooses one set of contents, without an automatic merge
or transfer of authority, prices or identity.
_Avoid_: **Guest Order Claim**, account linking, replacing a Cart merely on sign-in.

**Preapproval Cart Observation** — Evidence of an exact open **Cart Revision** and acting
**Counterparty Buyer** for preparing a **Purchase Proposal Revision**. It neither freezes
the Cart nor grants approval.

**Final Cart Candidate** — Frozen representation of one confirmed purchase and its exact source
**Cart Revision**, retained with its submission identity and **Order Commitment Time**. The direct
Launch path requires no approved **Purchase Proposal Revision**. On the existing approved
Counterparty path, the candidate also retains the approved revision and the Cart is closed
atomically when the candidate is created. Recovery preserves the original candidate and time.
_Avoid_: general Cart read, submission by every channel, proof of Order acceptance.

**Checkout** — Process coordinating **Current** validation, choices, **Cart** submission and the
handoff to the **Order Commitment Gate**. Entry leaves the Cart editable. Submission requires the
exact confirmed revision and revalidation of affected choices.

At Launch a first-time **Guest** can buy one in-stock item at its Current Price without a login,
customer account, existing customer profile, **Pricing Quotation**, discount or Promotion.
The Guest selects delivery and confirms the full **Purchase Payable Amount**. The ordinary price
uses a **Current-backed Pricing Confirmation**. Verify online card collection and Payment coverage
for the full payable and protect the stock reservation through commitment. Return the
**Order Number** only after acceptance to the verified Guest bound to the original submission.
Retrying or recovering the same submission returns the same result without a second collection
or Order. Registered retail customers and authorized Counterparty Buyers use the same direct path.

**Order** — Durable purchase created by successful commitment. It remains the System of Record for
the Accepted purchase, independently of subsequent Payment, Fulfillment and Billing outcomes.
The successful Order write establishes acceptance for every purchasing path. Consumption of a
legacy purchasing approval alone does not establish a completed, paid or fulfilled Order. Staff
detail, list and search use acceptance consistently.

**Order Number** — Permanent customer-facing number assigned at acceptance from one increasing
digits-only sequence per **Selling Legal Entity** within a Tenant, across all channels. Gaps are
allowed. The sequence never resets and cancellation never frees a number for reuse. Where a valid
legacy Order has no assigned number, retain that absence without deriving a number from its identity.
_Avoid_: internal ResourceRef, buyer's purchase order reference, invoice number, proof of access.

**Order Line** — One Accepted **Purchase Demand Occurrence** within a specific **Order**. It retains
the Accepted **Catalog Selection**, **Quantity**, **Unit** and their source revisions. Equal
occurrences stay distinct. Product Configuration, Package Content Revision and Set Composition
Revision describe the purchased whole without creating additional commercial lines. Partial
shipment or cancellation retains the original Order and Order Line identities and Accepted Quantity.

**Accepted Order Snapshot** — The immutable **Snapshot** of the seller, purchase attribution,
each **Order Line**, commercial terms and evidence actually used at commitment. It preserves the exact
**Order Acceptance Decision Bundle** and the **Order Commitment Proof Set** used with it. An
approved **Purchase Proposal Revision** alone describes a prospective purchase.

For a Counterparty, preserve the **Counterparty Buyer** and the shared
**Commerce Counterparty Purchasing Profile**. For authenticated retail, preserve the
**Retail Portal Principal** and **Commerce Retail Customer Profile**. For **Guest Checkout**,
preserve the acting **Guest**, the original **Guest Purchase Context**, the attributed Party and
the **Commerce Retail Customer Profile** for the seller. This attribution grants no access to
**Retail Customer Order History**. The Principal invoking a technical operation and any
**Counterparty Approver** retain their own roles.

**Partial Order cancellation** — An Order-owned change after acceptance recorded manually by a staff
Principal with explicit Current Permission in the relevant Tenant, seller and Order scope. The
staff member chooses the line, quantity and reason and confirms the change. Cancellation applies
only to the quantity still available for cancellation in the original Unit, after subtracting
shipped and previously cancelled quantities. Fulfillment supplies authoritative dispatch facts.
Missing or changed facts and concurrent dispatch prevent cancellation until the remaining quantity
can be safely established and confirmed. For an Order Line of ten units with four shipped, six may
be cancelled, leaving zero outstanding. Retain one Order and Order Number, its original line of
ten, original commercial terms, and the attributed cancellation record. A repeated action creates
no second cancellation. Order records the commercial change; Fulfillment, Inventory, Payment and
Billing retain their own execution authority. Cancellation by itself releases no stock, issues no
refund (including Shipping) and makes no billing correction. The manual change is independent of Checkout,
purchase approval and failed-attempt compensation.

**Payment domain family** — Owns reusable Payment Term definitions plus canonical Payment intents,
Payment Operations, Payment Observations, collection/refund outcomes, settlement/remittance
observations, authorization proofs and Payment reconciliation. Customer entitlement/preference,
purchase selection, Billing receivable/documents, Fulfillment and Order Snapshot remain separate
owner facts.

**Fulfillment** — Domain for preparation, handoff, delivery, tracking, partial fulfillment and
delivery exceptions. It acts on Accepted line and component meaning; current Catalog revisions do
not silently replace the items to be fulfilled.

**Aftercare** — Customer and operator work coordinated over Order, Payment, Fulfillment, Billing
Documents, and Claim lifecycles without replacing their ownership.

**Claim** — Governed request concerning durable Order lines, with its own evidence, communication,
deadlines, state, and resolution history.

**Customer Commerce Policy** — Declarative typed Business Policy family configured by one Customer
Configuration for shared Channel, Selling Legal Entity, Commerce Market, Storefront, purchasing,
quantity, currency, Payment Term, approval, delivery, visibility and legal defaults/constraints. It
is part of Customer Configuration rather than a synonym for the whole configuration; replaceable
defaults and independently applicable non-relaxable constraints have explicit composition, scope,
absence and conflict semantics. The bounded Commerce Quantity Rule family also owns explicit Customer
Quantity Rule Assignments; profiles, customer settings and other domain facts retain their owners.

**Customer Commerce Policy Field** — One closed, versioned typed semantic contract inside the
Customer Commerce Policy family. It declares one field/purpose's meaning, allowed scope/selectors,
composition, legitimate absence, conflict, Currentness/materiality, owner and consumer boundaries; it
is not a generic mutable policy record or customer-defined executable rule language.

**Customer Commerce Policy Resolution** — Current typed result for one declared policy field/purpose,
retaining the chosen replacement/default, every applicable non-relaxable constraint, relevant rule
or assignment revisions, trusted context and owner-issued validity evidence. When another Current
policy fact could change winner, absence, conflict or applicable constraints, the resolution uses
Owner-Verifiable Set Completeness Evidence; a winning rule alone is not proof of complete state.

