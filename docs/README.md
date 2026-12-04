# OntOS documentation

Follow the shortest route that answers the task; do not load the documentation tree by default.

## Authority by question

| Question                                      | Canonical owner                                                                                                      |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| What is the product shape or boundary?        | [Product](PRODUCT.md)                                                                                                |
| What does a domain term or invariant mean?    | The matching focused [context](../CONTEXT-MAP.md)                                                                    |
| Why is a durable architecture choice accepted? | The relevant accepted [ADR](adr/README.md)                                                                           |
| How must the current application implement it? | The matching current document under [`app/docs/`](../app/docs/)                                                      |
| What exactly must this scoped change deliver? | The specification named by the task or GitHub issue                                                                  |
| What is implemented now?                       | Code, generated contracts, configuration, and tests                                                                  |

A specification cannot silently override accepted product semantics, an ADR, or current
application guardrails. Disagreement between code and accepted guidance is a defect, unfinished
work, or a decision that still needs to be recorded.

## Reading routes

- Product scope: [Product](PRODUCT.md), then every matching context row.
- Product language or invariants: [Context map](../CONTEXT-MAP.md), then the matching context.
- Architectural rationale: [ADR index](adr/README.md), then the relevant ADR.
- Application work: the matching [application document](#application-documents).
- Operating a deployed capability (rotation, fresh deployment, rollback): the matching
  [runbook](runbooks/).

Delivery dates, sequencing, open alternatives, and prioritization belong in GitHub issues.

## Canonical decision clusters

| Concern                                     | Durable decision                                                                                                                                                                                      | Next focused source                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| MicroVertical ownership and deployment seam | [ADR-0016](adr/0016-independently-deployable-microverticals.md)                                                                                                                                       |  |
| Module identity, contracts, and entrypoints | [ADR-0016](adr/0016-independently-deployable-microverticals.md)                                                                                                                                       | [Manifests](../app/docs/architecture/MODULE_MANIFESTS.md) and [entrypoints](../app/docs/architecture/MODULE_ENTRYPOINTS.md) |
| State changes and side effects              | [ADR-0003](adr/0003-action-driven-core-evented-side-effects.md)                                                                                                                                       | [`app/packages/core-runtime/src/actions/`](../app/packages/core-runtime/src/actions/) |
| Authentication, authorization, and policy   | [ADR-0005](adr/0005-betterauth-spicedb-policy-layer.md), [ADR-0014](adr/0014-authenticated-principal-session.md), and [ADR-0030](adr/0030-granular-authorization.md)                          | [Authorization](../app/docs/architecture/AUTHORIZATION.md) |
| Data ownership and cross-module references  | [ADR-0004](adr/0004-postgres-canonical-neo4j-projection.md), [ADR-0006](adr/0006-explicit-domain-tables-plus-resource-ref.md), and [ADR-0010](adr/0010-separate-business-ontology-and-authz-graph.md) |  |
| Asynchronous delivery                       | [ADR-0009](adr/0009-postgres-outbox-idempotent-workers.md) and [ADR-0013](adr/0013-broadcast-outbox-deliveries.md)                                                                                    | [Outbox workers](../app/docs/architecture/OUTBOX_WORKERS.md)                                                                |
| Shared Party identity                       | [ADR-0015](adr/0015-party-registry-owns-shared-identity.md) and [ADR-0018](adr/0018-party-registry-operational-boundaries.md)                                                                         | [Party Registry](../app/docs/architecture/PARTY_REGISTRY.md) and [OntOS context](contexts/ontos/CONTEXT.md)                |
| Commerce applications                       | [ADR-0017](adr/0017-commerce-application-boundaries.md)                                                                                                                                               | [Commerce context](contexts/commerce/CONTEXT.md) and [application boundaries](../app/docs/architecture/COMMERCE_APPLICATIONS.md) |
| Inventory stock identity and reservation safety | [ADR-0023](adr/0023-inventory-reservation-authority-and-commitment-fence.md), [ADR-0024](adr/0024-inventory-demand-before-stock-allocation.md), and [ADR-0026](adr/0026-single-inventory-backend-and-reservation.md)                                                               | [Inventory context](contexts/inventory/CONTEXT.md)                                                                            |
| Consent and privacy semantics               | Current product decisions in the #509 planning/specification tree, constrained by accepted cross-module, authorization, evidence, and MicroVertical ADRs                                              | [Consent + Privacy context](contexts/privacy/CONTEXT.md)                                                                    |

## Application documents

- [Authorization](../app/docs/architecture/AUTHORIZATION.md)
- [Commerce application boundaries](../app/docs/architecture/COMMERCE_APPLICATIONS.md)
- [Core Media](../app/docs/architecture/CORE_MEDIA.md)
- [Database trust boundaries](../app/docs/architecture/DATABASE_TRUST_BOUNDARIES.md)
- [Deployment playbook](../app/docs/architecture/DEPLOYMENT.md)
- [MicroVertical seams](../app/docs/architecture/MICROVERTICALS.md)
- [Module entrypoints](../app/docs/architecture/MODULE_ENTRYPOINTS.md)
- [Module manifests](../app/docs/architecture/MODULE_MANIFESTS.md)
- [Outbox workers](../app/docs/architecture/OUTBOX_WORKERS.md)
- [Party Registry](../app/docs/architecture/PARTY_REGISTRY.md)
- [Frontend](../app/docs/frontend/FRONTEND.md)
- [ARES integration](../app/docs/integrations/ares.md)
- [Payment gateways](../app/docs/integrations/payment-gateways.md)

## Supporting diagrams

Diagrams explain authoritative prose but never override it.

- [System context](diagrams/c4-L1-context.md)
- [Runtime containers](diagrams/c4-L2-containers.md)
- [MicroVertical structure](diagrams/c4-L3-microvertical.md)
- [Resource references](diagrams/entity-model.md)
- [Party Registry boundaries](diagrams/party-registry-boundaries.md)
- [Module lifecycle](diagrams/module-lifecycle.md)
- [Action flow](diagrams/runtime-action-flow.md)

## Documentation maintenance

- Give each rule one owner; link to it instead of paraphrasing it.
- Label accepted target architecture separately from the currently implemented contract.
- Do not cache versions, scripts, package inventory, topology, generated fields, measurements or
  delivery history in prose.
- Retain superseded ADRs and point to the replacement.
- Keep only linked Mermaid sources for diagrams.
- Before deleting documentation, map every unique current decision or term to its surviving owner.
