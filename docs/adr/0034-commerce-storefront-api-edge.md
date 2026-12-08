---
status: partially superseded
superseded_by: ADR-0037
---

# ADR-0034: Commerce Storefront API is a stateless channel ingress

Status: Partially superseded by [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md): its
rule that a dedicated channel-ingress generator is the only way to add a public route. Routes are defined only
in Effect HttpApi as standard REST; the rest of this ADR stays current.

Accepted on 2 December 2026 by the user as Product Owner (source: chat instruction in the implementing
session; nothing is posted on GitHub) for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412) and
[roadmap #253, step 24](https://github.com/TechsioCZ/ontos/issues/253#issuecomment-5661414584). The
approval covers the issuer below, a token endpoint in Shell over managed API keys, with its audience and
credential lifecycle. It does not settle the [open domain decisions](#open-domain-decisions).
Refines [ADR-0017](0017-commerce-application-boundaries.md) and supersedes only its Medusa Store
Compatibility Facade. This branch leaves ADR-0017, `COMMERCE_APPLICATIONS.md`, the Commerce `CONTEXT.md` and
the ADR index as they are on `main`, as #1415 asks; the rewrite that states the supersession in those files
belongs to the next owner scope ([follow-up](#follow-up-outside-this-issue)). Mechanics:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md).

## Context

Storefront backends need a native, server-to-server HTTP surface over several owner modules. Two
identities are involved in one request: the storefront application and, for protected operations,
the customer. OntOS already issues short-lived signed assertions, delegates them between
deployments, and admits Commerce Portal subjects. It had no inbound OAuth 2.0 and no approved kind
of deployment or generator for an external channel.

## Decision

- **One headless deployment, no data of its own.** `commerce-storefront-api` is an api-only
  MicroVertical with a module contract and no tables, Actions, Reads, outbox or workflow. It has a
  Core database connection only for the module-state server gate that Module Entrypoints requires;
  no rule is excepted. A dedicated channel-ingress generator is the only way to add a public route;
  there is no generic operation or Action proxy.
- **Native contracts only.** The public surface is versioned OntOS REST/JSON. The product owner
  excluded MedusaJS, Medusa Store compatibility routes and a compatibility facade
  ([#1415](https://github.com/TechsioCZ/ontos/issues/1415)), so the facade ADR-0017 permitted is
  superseded: neither this edge nor another OntOS surface offers it. Owner and edge contracts are
  consumed from `packages/*-contracts`; the edge adds no module-to-module dependency.
- **Shell issues the storefront token.** Approved by the user as Product Owner on 2 December 2026, as
  the issuer, its audience and its credential lifecycle (rotation and revocation end the old secret in
  the Core transaction that installs the new one). OAuth 2.0 Client Credentials is a protocol face on the
  existing managed API key and service Principal lifecycle. The access token is an audience-bound
  gateway assertion marked as token-endpoint issued, so no second signing key, credential store or
  revocation list exists. Currentness is re-established on every exchange, never from the token
  alone.
- **Storefront Registry owns the client binding.** Which Principal is which Storefront Application, and for
  which Selling Legal Entities, is a Registry record with revisions and a final revocation; its Actions record
  the authenticated operator Principal, never free text, and fence on the observed revision (product owner
  decision of 2 December 2026, source: chat instruction in the implementing session; it supersedes the
  Shell-configuration interim and rejected option 5 below). Only Shell asserts the trusted Storefront, from the
  record it reads from Registry on every token request and every exchange; it keeps no copy. A storefront client
  credential never regains direct use when the binding ends. Core keeps the client's workload bindings, which
  are Core's own table: they are written by the operator command after, and from, the Registry record, and one
  of them is the Core addition this needed: `commerce.storefront-registry.storefront-client`, the workload with
  which a client reads its own binding at Registry. The `core.identity-provider` workload, which Shell needs to
  admit a signed-in customer, stays a Core binding of the client.
- **Two access paths, never merged.** Public operations reach owners as the storefront workload
  acting through the edge. Protected operations reach owners as the customer Principal, under that
  customer's own grants. An application identity never stands in for a customer.
- **A session reference is not proof.** A Commerce-namespace assertion is issued, to any caller,
  only after the Commerce authentication owner verifies possession of the session credential. A
  presented session that fails is refused; the request never continues as a Guest.
- **Missing owners stay missing.** A route is published when its owner capability is real. The edge
  does not compute, cache or substitute owner facts, and it holds no authorization cache.

## Amendment, 8 December 2026: a customer with no portal role may accept an invitation

Product owner decision of 8 December 2026 (chat instruction to the implementing session, lane srest-09 of
[ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)): a signed-in Commerce Portal customer who holds
no portal role in the selling company yet may accept a Counterparty access invitation. Before it, Shell issued a
customer assertion for the token's company only to a person who may select that company, so such a person was
refused (`403`) before Customer Context was asked.

- **One owner operation.** The edge may ask Shell for a customer context restricted to
  `commerce.customer-context.accept-counterparty-access-invitation`. Shell accepts that request only through a
  storefront channel client, for the `commerce-customer-context` audience, for a Commerce Portal session of a user
  subject. Everything else naming an operation is refused as invalid.
- **What is not asked.** For that request alone, Shell checks only that the company is an active one of the Tenant,
  not that the person may select it. The session, the binding, the storefront client and the trusted Storefront are
  verified exactly as before. Impersonation is never restricted this way.
- **Signed and narrow.** The version 2 assertion carries `operation`. It requires a session principal with a company
  and a trusted Storefront, no route scope and no storefront token use, and no other issuance path can set it.
- **Refused everywhere else.** Every receiving verifier refuses an assertion with `operation`, before it is trusted
  or redeemed, unless the route names that operation. Only Customer Context's acceptance route does. Shell never
  takes it as a delegation subject ([ADR-0035](0035-delegation-for-signed-in-shop-customers.md)).
- **The owner still decides.** The invitation secret and the match of the customer's verified email with the
  invited address decide the acceptance. Only after it is the customer admitted as the invitee and claims the
  invitation, which gives the company access as it does for an enrolling invitee.

Residual risk: a person with no role in the company can now make Customer Context redeem a secret for them. The
redemption is throttled per customer (five wrong secrets end in `429`), and every invitation the secret does not
open is one neutral `404`. **Security sign-off:** signed off by the Product Owner on 8 December 2026 (chat approval
in the implementing session: "ok, I approve"). This is a Product Owner sign-off, not an independent security audit;
the lane's change was reviewed by agents.

## Settled by the product owner

- **Anonymous visibility.** Anonymous visitors see Products: a public B2C Product read needs no
  customer account or session.

[#1422](https://github.com/TechsioCZ/ontos/issues/1422) also requires that the list publishes no
number of omitted Products. How a request is served without an account (Assortment issues its own
Guest browse context from owner-verified facts, the edge creates and forwards no Guest evidence) is
the implementation of that decision, not a further one by the product owner.

## Open domain decisions

The routes that depend on these stay unmounted, or keep the stated limitation, until the owner
decides.

1. **Customer-specific visibility.** A public route refuses a presented customer session; whether and
   how a signed-in customer browses is not decided.
2. **Customer consent across modules (implemented, decided 8 December 2026).** On 3 December 2026 the Product
   Owner put the customer's own Consent out of D24's scope. On 8 December 2026 the Product Owner ordered it
   built. The routes `GET /storefront/v1/retail-profiles/{profileId}/consents` and
   `PUT /storefront/v1/retail-profiles/{profileId}/consents/{consentId}` are published, and Privacy owns both
   ([#332](https://github.com/TechsioCZ/ontos/issues/332), `retail.consent.manage`). The list is Privacy's
   own-Consent Read. A give or withdrawal is Privacy's Consent Self-Service Action, in its own-profile form, against
   the revision in `If-Match`. The edge forwards, projects only allowlisted fields and implements no Consent rule.
   Privacy asks Customer Context about the customer's binding through the Shell pair of the
   [ADR-0035 amendment](0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-privacy-to-customer-context).
   Mechanics: [Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md).
3. **Anonymous list page filling (implemented, settled by default).** The implementer's design, changed on
   2 December 2026 by decision AD-5 (a default of the remediation, not asked of the Product Owner): a page lists
   up to `limit` visible Products and is complete, or the whole request is a declared retryable 503
   `PRODUCT_DATA_UNAVAILABLE` when one request's candidate scan ends first. No short page carries a cursor and
   no bound of omitted candidates is disclosed. Whether a request completes, and its response time, still vary
   with the hidden candidates. To confirm: whether a different mechanism is wanted, such as an owner's
   visibility-filtered page
   ([mechanics](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)).
4. **Counterparties a customer may act for (implemented, pending confirmation).** The implementer's
   design: any Current grant lists the Counterparty with the customer's own permissions, because an
   access administrator holds no `counterparty.profile.read`; the profile state needs that
   permission; and one profile under reconciliation withholds the whole list, as for Retail
   ([mechanics](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#counterparty-routes)).

## Consequences

- The edge scales and rolls back without data migration, and cannot become a second system of record.
  It does need a Core database credential and fails closed when module state cannot be read.
- Each owner must admit the edge explicitly on every public-path operation it serves, so that
  surface is reviewable in owner descriptors.
- Residual risk: a customer assertion names no channel actor. Owners cannot tell that a protected
  call came through the edge or limit it to the edge's routes.
- A Principal bound as storefront client can no longer call owner Actions directly with its key,
  including enrollment Actions the edge does not yet publish.
- Public traffic depends on Shell for token issuance and per-call delegation. Shell availability
  and latency bound the edge.
- Tokens and module credential bindings are release-bound. A release that does not update them stops
  public traffic, which is fail-closed but operationally visible.
- Changing a client binding is a Registry Action, not a deployment change, and Shell asks Registry once per token
  request and per exchange, so Registry's availability also bounds the edge. A client registered before the
  lookup workload existed needs `pnpm storefront:client register` repeated once. Revoking a credential, ending a
  binding or suspending an application is immediate.

## Considered options

1. **Host the routes in Shell.** Rejected: Shell stays business-neutral.
2. **A full business module with its own governed Reads and tables.** Rejected: it duplicates owner
   authorization and evidence and invites copied facts.
3. **A separate authorization server or token format.** Rejected: it adds a second credential and
   revocation authority for the same identities.
4. **Opaque tokens with introspection.** Rejected: downstream delegation already rechecks the
   credential, so introspection would add a call without adding authority.
5. **Store the client binding in Storefront Registry.** Rejected for Launch (Shell would need a
   business-module dependency to issue a token), then taken by the product owner on 2 December 2026: the
   dependency is one Read, relayed to the approved Registry release as the client Principal, and it leaves no
   second registry of identities.

## Follow-up outside this issue

[#1415](https://github.com/TechsioCZ/ontos/issues/1415) says ADR-0017, `COMMERCE_APPLICATIONS.md` and the
Commerce `CONTEXT.md` are not rewritten in this issue. They stay as on `main`: ADR-0017 still permits a
temporary Medusa Store Compatibility Facade, the application guide still describes it and the Commerce
glossary still has its entry. This ADR is the decision record that supersedes that part. The owner scope that
rewrites those files states the supersession there, sets ADR-0017's status to "Partially superseded by
ADR-0034" and updates the ADR index entry; D24 does not.
