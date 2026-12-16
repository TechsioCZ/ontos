# OntOS context map

This file selects product context; it is not a default reading list. Open only rows whose trigger
materially matches the task. Most tasks need one context, while a cross-domain decision may need
more than one. Stop when the required product meaning is resolved.

| Context                                       | Read when the task concerns                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [OntOS](docs/contexts/ontos/CONTEXT.md)       | Core, modules, identity, shared business semantics, integrations, deployment, evidence, shared Search foundations, OntOS Search, typed Search plans, document provenance, complete owner reads, or authorized business relationship traversal                  |
| [Projects](docs/contexts/projects/CONTEXT.md) | Tasks, collections, properties, views, access, search, sorting, or change history                          |
| [Commerce](docs/contexts/commerce/CONTEXT.md) | B2C/B2B channels, catalog, customers, ordering, Delivery Offers, Shipping charges, pickup, carrier services, payments, fulfillment, storefronts, commerce operations, Channel Publication targets/items/revisions, sitemap and product-feed public representation, or Commerce Search membership, hybrid semantics, facets, autocomplete and configuration |
| [Promotion](docs/contexts/promotion/GLOSSARY.md) | Promotion versus Voucher/Code/Application, Purchase Demand Occurrence targets, eligible basis versus complete purchase, selection priority versus product-before-cart order, permitted product/cart combinations, Merchandise Monetary Proof before Shipping eligibility, exact applied benefits and allocations versus published merchandise values and Pricing rounding adjustments, free-shipping entitlement/minimum, or shared Pricing/Payment/Tax terminology |
| [Tax](docs/contexts/tax/CONTEXT.md) | Launch Tax coverage, Tax Classification/Rules/Outcomes, Tax Decision/Result, taxable basis, Tax Evidence/currentness/materiality, Tax-Relevant/Evaluation Time, commitment-time Tax Decision/Result, Tax Fact Authority/source assertions, tax rounding, pre-Tax source normalization, or Accepted Tax Terms |
| [Inventory](docs/contexts/inventory/CONTEXT.md) | Catalog-to-Stock Binding, Stock Items, Stock Locations/Positions, Quantity/Unit semantics, Stock Requirements/Allocations, physical stock evidence, Reservations, Commitment Protection, obligations, or Inventory migration |
| [Availability](docs/contexts/availability/CONTEXT.md) | Availability decisions/outcomes, promise policy, stock-evidence interpretation, Currentness, informational projections, delivery boundary, or consumer handoff |
| [Assortment](docs/contexts/assortment/CONTEXT.md) | Assortment purposes/outcomes, selectors, subject targeting, rule lifecycle/resolution, evidence/currentness, administration, migration, or cutover |
| [Consent + Privacy](docs/contexts/privacy/CONTEXT.md) | personal data, privacy responsibility/applicability, processing purposes, legal basis, notices, Consent, Processing Eligibility, DSR, retention/disposition, Legal Hold, or privacy owner contracts |
| [Communications](docs/contexts/communications/CONTEXT.md) | D21/D22 transactional communication, owner request/decision, intent and attempt identity, original bindings, protected preparation and release, provider submission/acceptance/evidence, reconciliation, or resend |

Contexts own canonical product semantics and vocabulary, not storage, file layout, transport, or
other implementation mechanics. Accepted durable architecture lives in
[ADRs](docs/adr/README.md); current implementation rules live under [`app/docs/`](app/docs/). Keep
unsettled terms in the relevant GitHub issue until agreed.

