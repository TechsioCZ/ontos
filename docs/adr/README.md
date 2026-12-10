# Architecture decision records

ADRs preserve durable decisions and their rationale. Read this index, then only the decision
relevant to the task. An accepted ADR remains current unless a later ADR explicitly supersedes it.

| ADR                                                                   | Decision                                                                     | Status                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------- |
| [0001](0001-microverticals-are-unified-vertical-slices.md)            | MicroVerticals are unified vertical slices                                   | Superseded by 0016                     |
| [0002](0002-modular-monolith-for-v0.md)                               | V0 uses a modular monolith                                                   | Superseded by 0016                     |
| [0003](0003-action-driven-core-evented-side-effects.md)               | Actions own state changes; events/outbox own side effects                    | Accepted                               |
| [0004](0004-postgres-canonical-neo4j-projection.md)                   | PostgreSQL is canonical; Neo4j is optional projection                        | Partially superseded by 0032           |
| [0005](0005-betterauth-spicedb-policy-layer.md)                       | Separate authentication, authorization, and policy                           | Accepted                               |
| [0006](0006-explicit-domain-tables-plus-resource-ref.md)              | Explicit domain tables plus ResourceRef                                      | Accepted                               |
| [0007](0007-no-product-ai-in-v0.md)                                   | Product AI is outside the initial product boundary                           | Accepted                               |
| [0008](0008-module-activation-state-model.md)                         | Module activation and state model                                            | Partially superseded by 0016           |
| [0009](0009-postgres-outbox-idempotent-workers.md)                    | PostgreSQL outbox and idempotent workers                                     | Accepted                               |
| [0010](0010-separate-business-ontology-and-authz-graph.md)            | Separate business and authorization graphs                                   | Accepted                               |
| [0011](0011-internal-dogfood-early.md)                                | Historical product sequencing                                                | Historical planning record             |
| [0012](0012-pulsar-for-machine-prediction.md)                         | Integrate specialist machine prediction                                      | Proposed                               |
| [0013](0013-broadcast-outbox-deliveries.md)                           | Broadcast outbox deliveries                                                  | Accepted                               |
| [0014](0014-authenticated-principal-session.md)                       | Authenticated Principal Session                                              | Partially superseded by 0032           |
| [0015](0015-party-registry-owns-shared-identity.md)                   | Party Registry owns shared identity                                          | Accepted                               |
| [0016](0016-independently-deployable-microverticals.md)               | Independent MicroVertical deployment seams                                   | Accepted                               |
| [0017](0017-commerce-application-boundaries.md)                       | Commerce application boundaries                                              | Partially superseded by 0032, 0033     |
| [0018](0018-party-registry-operational-boundaries.md)                 | Party Registry operational boundaries                                        | Accepted                               |
| [0019](0019-explicit-action-authorization.md)                         | Explicit fail-closed Action authorization                                    | Superseded by 0030                     |
| [0020](0020-governed-application-composition.md)                      | Governed runtime Application Composition                                     | Partially superseded by 0033           |
| [0021](0021-attempt-bound-proofs-outside-order-acceptance-bundle.md)  | Attempt-bound proofs stay outside the Order Acceptance Bundle                | Accepted                               |
| [0022](0022-optional-provider-neutral-email-delivery.md)              | Optional provider-neutral email delivery capability                          | Accepted                               |
| [0023](0023-inventory-reservation-authority-and-commitment-fence.md)  | Inventory reservation authority and commitment fence                         | Accepted                               |
| [0024](0024-inventory-demand-before-stock-allocation.md)              | Exact Catalog Selection binds to Stock Item before allocation                | Accepted                               |
| [0025](0025-multiple-authority-homogeneous-inventory-reservations.md) | One Attempt may use multiple authority-homogeneous Reservations              | Superseded by 0026                     |
| [0026](0026-single-inventory-backend-and-reservation.md)              | One configured Inventory Backend and one Reservation per Attempt             | Accepted                               |
| [0027](0027-launch-order-tax-fixed-at-commitment-time.md)             | Launch Order Tax is fixed at one Order Commitment Time                       | Accepted                               |
| [0028](0028-stage-accounts-from-operator-data.md)                     | Stage accounts and their rights come from operator data                      | Accepted                               |
| [0029](0029-tax-launch-seller-regime-and-shipping-basis.md)           | TAX Launch seller regime and shipping basis                                  | Accepted                               |
| [0030](0030-granular-authorization.md)                                | Granular authorization behind simple product layers                          | Accepted                               |
| [0031](0031-core-media-launch-single-version-current.md)              | Core Media Launch: one Current V1 per Media Asset                            | Accepted                               |
| [0032](0032-one-coresdk-for-platform-and-tenant-modules.md)           | One CoreSDK for Platform and Tenant Modules                                  | Accepted                               |
| [0033](0033-release-channels-and-version-transitions.md)              | Release Channels and version transitions                                     | Accepted                               |
| [0034](0034-commerce-storefront-api-edge.md)                          | Commerce Storefront API is a stateless channel ingress                       | Partially superseded by 0037           |
| [0035](0035-delegation-for-signed-in-shop-customers.md)               | Shell may delegate a signed-in shop customer once, over reviewed owner pairs | Accepted                               |
| [0036](0036-display-price-before-a-cart.md)                           | A price may be shown before a Cart exists                                    | Accepted                               |
| [0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)      | The Storefront API is standard REST defined by Effect HttpApi                | Accepted; amendment Questions proposed |
| [0038](0038-storefront-applications-own-public-addresses.md)          | Storefront Applications own their public addresses                           | Accepted                               |

## Status meanings

- **Proposed** — preserved proposal; do not implement it as an accepted rule.
- **Accepted** — current durable decision.
- **Partially superseded** — named parts remain current; the ADR body identifies what a later ADR
  replaced.
- **Superseded** — retained history; follow the named replacement without presenting
  superseded details as current.
- **Historical planning record** — preserved delivery rationale, not current architecture or
  sequencing guidance; current work belongs in GitHub.

Dates and delivery sequencing are not ADR status. Git history records when a decision changed;
GitHub issues own current delivery order.
