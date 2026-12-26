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
| **Commerce Operations**        | Purpose-built staff application over published MicroVertical clients and governed entrypoints. Uses staff authentication; owns no canonical commerce facts.                                                 |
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

Commerce Operations is separate from Shell navigation/layout and from external Storefront Applications, but it uses the staff authentication boundary. It composes focused Order, Purchasing Approval, Fulfillment, Claim, reconciliation, recovery, and Assisted Support workflows through published typed clients and governed entrypoints.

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

Symmy routes carry each fact family in one direction. The ERP is the master of products, categories, stock, prices, price lists and customers; OntOS is the master of orders. An import names its records only by ERP keys, never by an OntOS id: `sku` is the ERP stock card code and names a Variant (the cards of one Product arrive together as its variants), a category is named by the ERP category id, a price list by its `code`, a customer by the ERP `customerId`, an invoice by the OntOS order number and the invoice number. Values the ERP cannot know (channel, market, selling Legal Entity, the default unit, the tax category of a VAT rate, the scope of an e-shop code, the URL prefixes images may come from) are stated in the route enrollment. One request holds at most `SYMMY_BATCH_MAX_PLAN_ITEMS` plan items (`@app/shared-contracts/symmy`).

An import is an upsert of whole objects: what is missing is created, what differs is overwritten (also a value somebody changed by hand in OntOS), what is identical changes nothing and is answered as such, and what one run left unfinished the next completes. A field or a list entry the ERP no longer sends is cleared, ended, removed or retired, but only where the same source record wrote it: a contact, an address, a DIC, an ICO, a GTIN, a Variant or a visibility rule that somebody else added is left alone. Every outcome states what holds afterwards; a row that cannot be applied is refused alone with a reason, never reported as accepted.

- Products (`POST /products/batch`): texts of the Product and of each Variant, short and internal description, warranty months, volume unit, the measure unit by its ERP code (created when new), the VAT rate as the tax category the route maps it to, the categories by ERP id, the GTIN, images by URL and the e-shops the Product is visible in. A Product without a stated lifecycle is active; every Variant becomes active in the import that creates it. Catalog allows one active Variant per attribute combination, and ERP Products have no variant axes, so the combination of a Variant a source created includes its source record (the SKU). A card the row no longer lists is retired; a retired Product, Variant or category the ERP sends again is reactivated.
- Categories (`POST /categories/batch`): the tree by ERP category id with name, position and hidden flag; parents are created before their children, a changed parent is a move, a row whose parent is unknown is refused alone. A hidden category and its subtree are not returned by customer-facing reads.
- Images: the worker fetches an image only from a configured `https` prefix, from a public address, without following redirects, up to 10 MB and only JPEG, PNG, WebP or GIF, and uploads it through the Shell (`PUT /core/media/module-assets`); the Product's gallery is made equal to the list. A changed picture is a new URL.
- Visibility: for each e-shop code the route configures, Assortment holds a source rule that allows the Product where the row lists it and denies it where it does not. Hand-written rules are not touched and a narrower one can still override the ERP's list.
- Prices and price lists: the current price of every row is read by its identity, so a base price and a price changed by hand are overwritten like any other; a future-dated amount is scheduled, corrected or, for a new price, defined ahead; a price with nothing in force gets its amount from the stated instant; a row may carry its amount with VAT, which Pricing keeps as the source's original assertion beside the pre-tax amount. A price list is corrected whole, including purpose and business code; its start cannot move before the operation time once it has started.
- Stock (`PUT /inventory/stock/batch`): a row that cannot be applied says whether to send it again after the product import (`StockProvisioningHint`) or that it will never apply as sent (`StockTargetHint`). A row without an observation time that states what the position already holds from this source changes nothing. An import records an observation; the reporting system owns the stock, so an accepted observation, or a repeat of it, also replaces an on-hand figure a stock correction set in OntOS.
- Customers (`POST /customers/batch`): names, DIC, ICO, note, contacts (a phone says whether it is a mobile, a landline or a fax) and addresses with recipient, company and phone. For each `ORGANIZATION`, send ABRA `vatpayor` as `customers[].vatPayer` (JSON `true` or `false`). Omission preserves the current value. The API rejects null, strings and the field on `PERSON`. Contacts and addresses have a record id that does not depend on their value, so a changed one is updated in place. While a Party duplicate case of a source record is open, a repeated import attaches to that case; matching itself is unchanged. An operator who holds `party.registry.duplicate-candidate.resolve-match` or `.resolve-create` decides the case, and the decision holds for the next import of that record. Passwords, bank accounts, loyalty points and usernames are refused by the contract.
- Price list customers (`PUT /price-lists/{code}/customers/batch`): an assignment that already holds is left as it is.
- Orders (`GET /admin/orders`): accepted orders with the order number Commerce Order assigns, paged by `afterOrderNumber`, with the buyer's ERP `customerId` and ICO when the buyer is an ERP customer, totals, payment term, the delivery method as the carrier, and lines with `sku`, name, quantity, unit price and the VAT rate of the accepted Tax decision. A checkout states both addresses as structured postal addresses (`addressLine1`, `city`, `postalCode`, `countryCode`) and the invoice address also with an `email` and a `recipientName` or `companyName`, otherwise the purchase proposal is refused; the ERP finds or creates the company from these, by ICO and then e-mail, and its branch office from the delivery address. The buyer's own order number, the deliver-only-complete wish and the note (`orderInstructions` of the proposal) are exported as `customerOrderNumber`, `completeDeliveryOnly` and `note`.
- Invoices (`PUT /invoices/batch`): stored in Commerce Order by order number and invoice number as records received from the ERP, which stays their issuer; an unknown order number is refused for that row. A signed-in buyer lists the invoices of the orders they placed (`GET /storefront/v1/me/invoices`).

Not carried by any route: records the ERP deletes (a category or a Product it stops sending stays), order cancellation, shipment tracking, payments and order status.

Symmy product imports attach a GTIN only when `variants[].gtin` names its exact trade-item Variant. The body has no Product-level `gtin`: Catalog has no Product GTIN target and the integration must not infer one even when the body has one Variant. A GTIN requires an active Product and Variant, a company-enrolled route for the current-attribution read, and the Catalog confirmation, current-read, and recovery workloads. The code must be a valid GTIN-8, -12, -13 or -14 with a valid check digit. An already-confirmed code for the same Variant is unchanged; a code this Product's import confirmed and the row no longer states is retired, a retired one sent again is confirmed again, a code the ERP moves to another card of the request is released there first, and a Variant the import retires releases the codes it confirmed on it. A code confirmed on a Variant this source does not own stays a conflict. Existing routes need governed re-enrollment for these operations; retain their source identity and do not disturb jobs already in flight.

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
