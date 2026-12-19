# Commerce Application Boundaries

This document is the authoritative app-local implementation boundary for OntOS Commerce application surfaces. It applies with [MicroVertical Architecture](./MICROVERTICALS.md), [OntOS Module Manifests](./MODULE_MANIFESTS.md), [Module Entrypoints](./MODULE_ENTRYPOINTS.md), [Action Execution](./ACTIONS.md), [Outbox Workers](./OUTBOX_WORKERS.md), and [Deployment](./DEPLOYMENT.md).

The accepted product decision is [ADR-0017](../../../docs/adr/0017-commerce-application-boundaries.md). Canonical vocabulary is defined in [`docs/contexts/ontos/CONTEXT.md`](../../../docs/contexts/ontos/CONTEXT.md) and [`docs/contexts/commerce/CONTEXT.md`](../../../docs/contexts/commerce/CONTEXT.md).

[ADR-0038](../../../docs/adr/0038-storefront-registry-owns-public-addresses.md) assigns hosts,
languages, address reservations and history to Storefront Registry. Each independently deployed
storefront reads current public routes via D24 and owns presentation. Search and Channel Publication
require separately authorized Registry Reads and current disclosure checks.

## Application inventory

This inventory describes channel and application edges; it is not a list of every business
MicroVertical. `commerce.market-catalog` remains a separate MicroVertical because it owns canonical
Commerce Market identity, lifecycle, Storefront associations, persistence, governed entrypoints,
and completeness evidence. `commerce.customer-context` consumes that owner only through its
published client. The deployment `appId` names the topology unit and gateway audience, while the
`moduleId` names the stable semantic owner. This boundary follows accepted ownership and the V0
one-business-module-per-deployment contract, not the fact that the work originated in a separate
planning issue.

| Application/edge               | Deployment and ownership                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Storefront Application**     | External to the standard OntOS Shell deployment. Owns framework, routes, rendering, layout, interaction, branding, assets, and SEO. A customer may have separate B2C/B2B storefronts.                       |
| **Storefront-local BFF/proxy** | Deployed with one storefront. Holds its Storefront Client credential server-side, provides a same-origin browser edge, and performs presentation-oriented request shaping/aggregation.                      |
| **Commerce Storefront API**    | Thin OntOS channel edge over public Commerce module contracts. Authenticates, resolves trusted Commerce Purchasing Context, authorizes, translates, aggregates bounded reads, and invokes governed Actions. |
| **Commerce Operations**        | Staff workflows in the existing OntOS Admin over published MicroVertical clients and governed entrypoints. Uses staff authentication and owns no canonical commerce facts.                                  |
| **Agentic Shopping Adapter**   | Future peer channel adapter over native Commerce contracts, for example MCP or UCP. It is not implemented by this decision.                                                                                 |

Shell/Core remains business-neutral. Do not add commerce orchestration, Commerce Portal Account lifecycle, Storefront rendering, provider mapping, or Commerce Operations workflows to Shell/Core merely because several modules or channels need them.

## Storefront request boundary

Every Storefront Application receives a distinct tenant-bound Storefront Client service Principal and rotatable credential. The credential stays in the storefront-local BFF/proxy and never enters a browser bundle. A Storefront Client identifies the application only; it never grants customer access.

The Commerce Storefront API independently validates:

1. the Storefront Client and its Tenant/Channel Permissions; and
2. either a Commerce Portal Account session/token resolving to the required Retail Portal Principal or B2B Principal, or a bounded Guest Purchase Context.

A Tenant, Storefront Client, Commerce Portal Account, Party Relationship, selected context, Commerce Customer Profile, or Counterparty ResourceRef alone is not authorization. B2B requests require the exact current Principal-to-Counterparty Commerce Access Permission. Guest Purchase Context cannot read durable portal history or Counterparty-specific commercial facts.

The Commerce Storefront API may:

- resolve trusted Tenant, application, Commerce Purchasing Context or Guest Purchase Context, Channel, locale, market, and correlation context;
- authorize each requested governed read or Action against its exact Principal, subject, Permission, and scope;
- translate a public Channel contract;
- aggregate bounded public reads while retaining provenance and typed partial degradation; and
- invoke Actions only through the same generated/gateway path used by other callers.

It must not:

- own canonical commerce tables or a duplicate read/write model presented as truth;
- import owner registrations, repositories, handlers, migrations, private services, or private schemas;
- execute shared cross-module database transactions or synchronous dual writes;
- own durable workflow, retry, reconciliation, or provider state;
- infer customer identity or Permission from Contact Points, Party Relationships, selected context, or account state; or
- become a universal BFF for staff, integrations, or future agents.

## Payment Term consumer boundary

`payment.term-catalog` owns Payment Term semantics, lifecycle and revision identity. Commerce
Customer Context imports the published owner snapshot schema and calls the published Current client;
it owns customer entitlements and preferences. Canonical version 2 terms describe `IMMEDIATE` as
no deferred net-days term and `NET_DAYS` as invoice issue DATE plus calendar days. Billing owns
concrete due dates. Retained version 1 snapshots preserve their exact history and are unsupported
for new Current Commerce selection.

A material semantic replacement receives a different immutable `PaymentTermRef`. Source code reuse,
successors and alias resolution must never rewrite customer assignments or returned snapshot
identity. Missing references, retired definitions, incompatible revisions, broken references and
unsupported semantics remain explicit fail-closed distinctions; a rejected reference cannot become
an absent candidate that silently permits policy fallback. The existing CCC-to-Payment client
direction introduces no upstream runtime or package dependency.

## Native contracts and Medusa compatibility

Native module-owned Commerce contracts are authoritative. A temporary Medusa Store Compatibility Facade may translate only the Store API routes/shapes required by existing `new-engine` hooks.

For every compatibility route, record:

- the native read/Action contracts it invokes;
- supported request/response fields and deliberate semantic differences;
- authentication and error mapping;
- cache and idempotency behavior;
- telemetry identifying compatibility traffic; and
- retirement criteria and the native replacement.

The facade cannot introduce a Medusa runtime, database schema, workflow engine, package/source derivative, administration component, or owner-specific business rule. New native Storefront or Agentic Shopping clients must target native contracts unless a reviewed delivery exception says otherwise.

## Separate BetterAuth realms

Shell owns the staff BetterAuth realm described in [MicroVertical Architecture](./MICROVERTICALS.md): staff accounts, cookies, sessions, Tenant/Legal Entity selection, staff API keys, gateway assertions, and support impersonation.

Commerce owns a separate BetterAuth realm for Commerce Portal Account registration and authentication. It has separate configuration, schema/migrations, cookies, session namespace, signing/secrets, origin, rate limits, account verification/recovery, and lifecycle. Commerce Portal Accounts never enter the staff Auth schema or receive staff session semantics.

Commerce maps a Commerce Portal Account through owner-local bindings to a tenant-scoped Principal and stable Party/Counterparty ResourceRefs. Retail persistent capabilities additionally require an explicit Retail Portal Profile Binding; B2B capabilities require explicit Principal-to-Counterparty Commerce Access. Party Registry remains the shared identity owner; Commerce owns portal enrollment and contextual Commerce profiles. Publish only non-secret lifecycle facts for authorized Contacts, support/ticketing, and analytics projections. Never emit credentials, tokens, cookies, password material, claim secrets, or unrestricted identity payloads.

Registration, matching Contact Points, Party correction/merge, account ownership, or selected context must never silently create a Retail Portal Profile Binding, claim a guest Order, or grant Counterparty Commerce Permission.

## Commerce Operations

Commerce Operations uses the existing OntOS Admin navigation, layout and staff authentication boundary described in [ADR-0017](../../../docs/adr/0017-commerce-application-boundaries.md#application-surfaces). Commerce modules provide their approved screens and compose workflows through published typed clients and governed entrypoints. Storefront Applications remain external. A backend operation alone does not establish that an Admin screen exists or that a staff session may invoke it.

It must preserve owner-local validation, Permission, Business Policy, Action, audit, evidence, and failure semantics. It cannot directly edit module tables, import private implementation, bypass module state/dependency closure, silently impersonate a Commerce Portal Account or customer Principal, or become a second orchestration/fact owner.

## Customer Configuration and implementations

This section defines accepted target selection semantics. Current V0 supports one implicit `standard` implementation per `moduleId`; it does not yet serialize or select `implementationId`.

- `moduleId` is the Module Contract Identity and owns public capability semantics.
- `implementationId` identifies one catalogued executable implementation, for example `standard` or `tenant-a`.
- `appId` remains the independently deployable topology identity and exact gateway audience.

Once that target contract exists, two implementations may share `moduleId` only while public semantics and compatibility remain the same. Different semantics require a different `moduleId`. Each implementation records immutable build revision/digest, public-contract hash/version, migration set, owner, health, and readiness; the catalog rejects missing, duplicate, ambiguous, incompatible, or invisible implementation identities. Implement the target only by extending Codesmith, Effect Schemas, serialized contracts, topology/allowlist validation, Customer Configuration resolution, and tests together. Do not hand-author fields or customer branches as a substitute.

Prefer shared behavior plus Business Policy. Add an implementation alternative only when an ordinary reusable capability cannot express the required behavior without distorting its contract. Never patch an implementation per customer under the same identity, and never move the exception into Shell/Core.

## Delivery and external systems

Customers do not pin whole-product release lines. OntOS controls continuous mainline promotion of immutable artifacts. Contract compatibility, expand/deploy/contract sequencing, Tenant/client canaries, exact revision evidence, and rollback remain mandatory.

For each External Business System and fact family, configure exactly one Integration Route: One-time Migration, Symmy Route, or Direct Provider Route. Symmy is preferred where it supplies the required business-system integration; owner-local Direct Provider Adapters cover provider families outside Symmy or missing routes. Module-owned workers retain durable delivery, mapping, retry, reconciliation, and evidence. No route becomes a universal gateway or fact owner.

Symmy routes carry each fact family in one direction. The ERP is the master of products, stock, prices, price lists and customers; OntOS is the master of orders. An import names its records only by ERP keys, never by an OntOS id: `sku` is the ERP stock card code and names a Variant (the cards of one Product arrive together as its variants), a price list is named by its `code`, and a customer by the ERP `customerId`. Values the ERP cannot know (unit, channel, market, selling Legal Entity, the Product Categories of imported products) come from the route enrollment. One request holds at most `SYMMY_BATCH_MAX_PLAN_ITEMS` plan items (`@app/shared-contracts/symmy`).

A repeated import is meant as an upsert: what is missing is created, what differs is updated, what is identical changes nothing, and what one run left unfinished the next completes. Where an owner offers the integration no read or no write for that, the item is reported as not accepted or unsupported instead of being guessed. Today these are the exceptions:

- Products: a localized text of a Variant Catalog already holds cannot be compared or changed (no read returns it or its revision), so it is written only while it is missing and otherwise ends `stale`. A base price (one outside a price list) cannot be read, so a re-sent one is refused and a changed one is not written; prices of a price list are revised, and one sent unchanged is kept while the revision it was compared with is still current (otherwise it is a conflict to send again); a change of the same price still waiting in an earlier job that runs after the kept one is not noticed. A changed GTIN is confirmed without retiring the previous one. A Product Catalog already holds and that is not active is not taken through the readiness steps again, so Catalog may refuse to activate it; its prices and GTIN are still sent and answered by their own owners. The route's Categories are assigned on every import, so an assignment removed by hand in OntOS comes back.
- Price lists and prices: a changed purpose or start of an existing list cannot be revised; a changed `businessCode` of an existing `code` is a conflict. A new amount dated in the future for an existing price is not implemented and is reported as unsupported. A price whose current revision was not written by the source (changed by hand in OntOS) is not overwritten. Pricing has no read of one price by its identity, so every request that names an existing list reads all source prices of that list first; the cost grows with the size of the list.
- Stock: a row whose stock card is not provisioned yet, has no position at the warehouse, or is retired is refused alone with the same answer, so the ERP cannot tell a row to send again after its product from one that will never apply.
- Customers: a changed official identifier (CZ_DIC) cannot be written. While a Party duplicate case is unresolved, every import of that customer opens another case; a resolved case is matched on the next import. Contacts and addresses the ERP no longer sends are not removed. A saved address the source already bound is answered as no change without reading its current state.
- Price lists: a list sent unchanged is answered from what was read when the request arrived, so a change of the same list still waiting in an earlier job is not noticed.
- Price list customers: the owner answers only an identical period as unchanged and offers no read of the current assignment, so a re-sent assignment replaces the previous one.
- Deletions in the ERP are not carried by any route.

`GET /admin/orders` and `PUT /invoices/batch` have their public contract but no owner yet: the first answers an empty page, the second reports every invoice as not accepted and never as stored.

Symmy product imports attach a GTIN only when `variants[].gtin` names its exact trade-item Variant. The body has no Product-level `gtin`: Catalog has no Product GTIN target and the integration must not infer one even when the body has one Variant. A GTIN requires an active Product and Variant, a company-enrolled route for the current-attribution read, and the Catalog confirmation, current-read, and recovery workloads. The code must be a valid GTIN-8, -12, -13 or -14 with a valid check digit. An already-confirmed code for the same Variant is unchanged; another target or attribution state is not silently corrected. Importing a GTIN does not activate a Draft Product. Existing routes need governed re-enrollment for these operations; retain their source identity and do not disturb jobs already in flight.

## Required proof

Before production activation, prove:

- Storefront Client credentials are server-held, rotatable, Tenant-bound, and isolated per frontend;
- application identity and Commerce Portal Account/Guest identity are independently validated and audited;
- staff and Commerce Portal Account realms cannot share accounts, cookies, sessions, origins, or bindings accidentally;
- Retail Portal Profile Binding and Principal-to-Counterparty Commerce Access cannot be inferred from registration, Contact Points, Party Relationships, or selected context;
- Guest Order visibility cannot be claimed automatically by registration or identity similarity;
- Guest, B2C, Counterparty Buyer/Approver/Access Administrator, narrower Counterparty Permissions, and Assisted Support checks fail closed;
- Purchase Approval Requests require both current Counterparty Approver Permission and current Approval Route eligibility;
- approved Purchase Proposal Revisions cannot bypass Approval Revalidation or Order Commitment Gate;
- the Medusa facade matches its declared subset and native clients do not depend on it accidentally;
- dependency failures produce typed partial degradation without unrelated outage;
- once explicit alternatives exist, Customer Configuration resolves one permitted, healthy implementation for every selected contract;
- contract/build skew is rejected and canary/rollback identifies exact artifacts;
- Party/Counterparty linking and lifecycle events contain no credentials or cross-Tenant leakage; and
- every Integration Route demonstrates idempotency, retry, reconciliation, observability, and recovery.
