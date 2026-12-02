# Commerce Storefront API

Mechanics of the `commerce-storefront-api` channel edge. Boundaries are owned by
[Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md), rationale by
[ADR-0033](../../../docs/adr/0033-commerce-storefront-api-edge.md).

**Status: everything here is target design unless marked _Implemented_** (design accepted, open
domain decisions in ADR-0033). Published routes: `GET /storefront/v1/context`, the anonymous
[`GET /storefront/v1/products` and `/products/{productId}`](#anonymous-product-list-and-detail), and
for a signed-in Retail customer [`GET /storefront/v1/me`](#signed-in-customers-profiles) and the
profile, saved address reads and the seven saved address changes under
`/storefront/v1/retail-profiles/{profileId}`, and for a signed-in Counterparty representative
[the same under `/storefront/v1/counterparties/{counterpartyId}`](#counterparty-routes), with access
list, grant and revoke, besides [payment terms and the Retail preference](#payment-terms)
and a Retail customer's [own Consent](#own-consent). The versioned record of them is
`packages/commerce-storefront-api-contracts/src/route-inventory.ts`; what a storefront backend needs
is in [Commerce Storefront API for storefront backends](./COMMERCE_STOREFRONT_API_CONSUMER.md).
Shell's side of [Storefront Client identity](#storefront-client-identity) is _Implemented_.
`path:line` references point at the existing mechanism being reused, relative to `app/`, as of
revision `666edb33f7`.

## Deployment shape

_Implemented_: the unit as an api-only MicroVertical with its module contract and deployment
topology, the `packages/commerce-storefront-api-contracts` error catalogue, Problem Details, notices,
request headers and route inventory (`route-inventory.ts`), the ingress modules (`api/ingress/`), the
module-state gate and the published routes. The rest of this section is target design.

| Fact           | Value                                                                   |
| -------------- | ----------------------------------------------------------------------- |
| `appId`        | `commerce-storefront-api`                                               |
| `moduleId`     | `commerce.storefront-api`                                               |
| Scaffold       | `modern-js-create commerce-storefront-api --vertical --preset=api-only` |
| Public routes  | `/commerce-storefront-api-api/storefront/v1/...`                        |
| Public schemas | `packages/commerce-storefront-api-contracts`, plus OpenAPI              |
| Own data       | none: no schema, table, journal, outbox, worker, Action or Read         |
| Database       | Core connection, used only by the module-state gate                     |

The unit is headless and table-less.
The module is tenant-activated like any other, and its manifest declares only `api` entries, each
with its real access class (`read` or `write`).

### Module-state gate

[Module Entrypoints](./MODULE_ENTRYPOINTS.md) requires the server gate, so the edge evaluates each
admitted route against Current state of the token's Tenant. There is no rule exception.

_Implemented_: Shell also checks edge module state, requiring a state that allows `read`, at token
issuance and on every exchange that presents the access token, delegated or external. The token and
these exchanges name no operation, and the token covers public reads as well as customer changes, so
a `read_only` or `deprecated` edge still obtains tokens and serves reads. Shell applies an
operation's own access class only where an exchange names a published operation, as registered
workload delegation does.

_Implemented_: the write class is enforced where the operation is known. The ingress boundary check
(`scripts/channel-ingress-boundary.mts`) holds every change route to a `write` entrypoint, the edge's
server gate refuses it before the application or the customer is asked about, and the receiving
owner's Action checks and rechecks `write` of its own module. Shell does not repeat the edge's check:
the exchange would take the class from the same edge that runs the gate, and the issued assertion
would not be limited by it. Residual: edge state that changes after the gate passed does not stop
that admitted change.

### Contract prerequisites

The edge imports only `packages/*`, the gateway verifier, the Core gate and Effect.
`check-lean-core-dependencies` freezes module-to-module and package-to-module dependencies, so each
consumed contract must live in a package that the owner also imports, not re-export from a vertical.

| Contract                                        | Package                                          |
| ----------------------------------------------- | ------------------------------------------------ |
| Edge public requests, responses, problems       | new `packages/commerce-storefront-api-contracts` |
| Current Storefront application                  | existing `storefront-registry-contracts`         |
| Current Payment Terms                           | existing `payment-term-catalog-contracts`        |
| Customer Context Market bootstrap consumer view | `commerce-customer-context-contracts`            |
| Customer Context reads, Actions, session read   | `commerce-customer-context-contracts` views      |
| Customer Product list and detail                | `catalog-customer-product-contracts`             |
| Anonymous Assortment visibility                 | `assortment-storefront-contracts`                |
| Gateway, external identity, access-token claims | existing `shared-contracts`                      |

Owner base paths come from the gateway answer, never from request data.

## Channel-ingress generator

Raw `modern-js-create` output is not the unit. Strip its demo endpoints and clients, the Shell
dependency additions, the Shell route and composition files, and every unrelated rewrite of root
files before anything is committed.

`MODULE_ENTRYPOINTS.md` forbids ungenerated APIs. Any `shared/api.ts` with endpoints currently
needs the generated module-API seam (`scripts/check-module-entrypoint-boundaries.mts:4410`), which
produces owner Reads. A generated readiness-only API is exempt (_Implemented_, including for a
hyphenated slug).
`scaffold:channel-ingress --vertical <vertical> --route-group <slug> --channels <B2C[,B2B]>`
(_Implemented_: without an endpoint list one public read, `GET /storefront/v1/<slug>`; with
`--endpoints <name=METHOD:path[,..]>` customer reads (all `GET`) or customer changes (all `POST` and
`PUT`) behind the session handoff, one access class per group; with
`--public-endpoints <name=GET:path[,..]>` public reads with path and query selectors) produces:

- once per vertical, the gateway adapter `api/ingress/channel-gateway.ts`: limits, token
  verification, module gate, application admission, session handoff, owner credentials, problem
  mapping, correlation and redaction;
- per group, the HttpApi group and its public schemas in the edge contracts package, and
  `api/ingress/<slug>-ingress.ts` (handlers);
- atomic patches of `shared/api.ts`, `api/index.ts`, the manifest `api` slot, the registration and
  the entrypoint descriptor (role `api`, `read` or `write`, authorization
  `authenticated_principal`).

The ingress is its own governed seam: the boundary check must recognize its header, and the
authorization inventory must scan its entrypoints. A handler is exactly one of the adapter's three
forms (`publicRead`, `customerRead`, `customerAction`), each with a mandatory typed `channels`
declaration. The check admits the seam only when handlers use these forms, the path starts with
`/storefront/v<n>/`, and the unit imports no database table or client, owner private source, or Core
Action or Read runtime. Generator tests cover compile, overwrite, traversal and no partial write.
`authenticated_principal` is truthful: the edge decides no Permission; Shell delegation and the
receiving owner do.

The fourth gateway issuer (the token endpoint) is not generator work. _Implemented_: the inventory
check requires exactly the four issuers and that the token group is mounted with its boundary.

## Storefront Client identity

_Implemented_ in Shell (`apps/shell-super-app/api/auth/storefront-client/`). Operator steps:
[Storefront Client credentials](../../../docs/runbooks/commerce-storefront-client-credentials.md).

### Credential and binding

A Storefront Client is a Tenant-scoped `service` Principal with a managed API key, using the create,
issue, rotate and status operations of Shell identity. `client_id` is the Principal ID;
`client_secret` is the API key. Rotation changes the secret and keeps `client_id`.

Shell owns the binding, as required deployment configuration `ONTOS_STOREFRONT_CLIENT_BINDINGS`
(`[]` when none):

```text
{ tenantId, principalId, storefrontAppId, sellingLegalEntityIds: [..] }
```

Identifiers are canonical lower-case. Decoding rejects an unknown member and a repeated
`principalId` or `(tenantId, storefrontAppId)`. Allowed Channels, lifecycle and effective interval
are not copied: Storefront Registry answers them per request.

Each bound Principal also needs an active Core workload binding for the key
`commerce.storefront-client` (`packages/core-runtime/src/install/stage-accounts-file.ts:53`).

A storefront client's API key is accepted **only** by the token endpoint. The direct API-key gateway
(Symmy and Payment relays included), the delegated gateway caller and the external-identity routes
refuse it with 403, so the secret cannot reach an owner or mint a customer context around the edge.
This token-only status does not come from the removable configuration entry: it applies to any
Principal that holds, or ever held, a `commerce.storefront-client` workload binding. Binding rows
survive revocation, and Shell reads all of them for the Principal, as it already reads the registry
for registered-workload evidence; Core is unchanged. Such a Principal therefore also loses direct
calls to enrollment Actions. A failed read is 503, never an allow.

_Implemented_: outside the stage and local installers, an operator registers and revokes the
client's bindings with `pnpm storefront:client`
(`packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts`,
[runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md#register-and-revoke-the-workload-bindings)).
It needs the administrative database identity; no HTTP route offers it. One transaction decides from
Current facts, writes the bindings and records an audit event. It makes a client only of an active
`service` Principal that has no other workload, and binds the storefront workload only while that
Principal has no unrevoked API key: token-only status is permanent, and binding a revoked client
again must not revive an old secret.

Rotation installs the replacement binding and revokes the old one in one Core Action
(`core.identity.bind-managed-api-key` with `replaces`), so the old secret is refused from the
moment the new one exists, even if the provider key is still enabled. Rotation can answer
`cleanupPending: true` only for that provider key (`apps/shell-super-app/api/auth/identity-lifecycle.ts`);
a status read shows it disabled once the cleanup is done. A token the old secret obtained earlier
lives at most 300 s and stops on its next exchange, because its binding is revoked.

### Token endpoint

`POST /shell-super-app-api/auth/oauth2/token`, `application/x-www-form-urlencoded` declared on the
HttpApi payload (`packages/shared-contracts/src/storefront-client-token.ts`), `Cache-Control:
no-store`. Server-to-server only: Shell emits no CORS permission for it.

| Input                  | Rule                                                                    |
| ---------------------- | ----------------------------------------------------------------------- |
| `Authorization: Basic` | `client_id:client_secret`, form-encoded per RFC 6749 2.3.1; only method |
| `grant_type`           | `client_credentials`                                                    |
| `scope`                | not supported; present gives `invalid_scope`                            |
| `legal_entity_id`      | extension; must be in the binding. Optional only when it lists one      |
| `client_secret`        | refused (`invalid_request`); a `client_id` differing from Basic too     |
| other parameters       | ignored (RFC 6749 3.2); a repeated declared parameter is invalid        |

The endpoint is reachable without prior authentication and managed keys have no provider rate limit.
Required configuration `ONTOS_STOREFRONT_TOKEN_LIMITS`, with no unlimited default, bounds the body
before form decoding, the request rate per source and in total, and failed authentications per
source before key verification (an attempt takes its slot first and gives it back unless
authentication failed). The source is the hop the declared number of trusted proxies appended to
`x-forwarded-for`. At least one hop is required, because the server runtime gives Shell no peer
address; requests without that hop share a budget. Counters are per Shell instance.

The BFF framework reads a whole JSON body before any route middleware runs. A server pre-middleware
(`apps/shell-super-app/server/modern.server.ts`) therefore takes the body of anything but a form off
this path unread; the endpoint's boundary then counts and refuses the request as `invalid_request`.

Success: `{ "access_token", "token_type": "Bearer", "expires_in": 300 }`. No refresh token.

Failures carry both the RFC 6749 `error` member and Problem Details members, served as
`application/problem+json` per [Errors](./ERRORS.md):

| Status | `error`                   | Cause                                                                |
| ------ | ------------------------- | -------------------------------------------------------------------- |
| 400    | `invalid_request`         | malformed, oversized or wrong media type; company missing or unbound |
| 400    | `unsupported_grant_type`  | another grant                                                        |
| 400    | `invalid_scope`           | any `scope`                                                          |
| 400    | `unauthorized_client`     | authenticated, but not a Current bound client                        |
| 401    | `invalid_client`          | authentication failed; `WWW-Authenticate: Basic`                     |
| 429    | `temporarily_unavailable` | a limit; `Retry-After`                                               |
| 503    | `temporarily_unavailable` | an authority or configuration is unreadable, or a defect             |

A client that insists on `application/json` for OAuth errors needs adapting.

Issuance: verify the key and resolve its Principal binding; require `client_id` equal to that
Principal, not a module credential, principal kind `service`, one configuration entry, an active
`commerce.storefront-client` binding, a company that is in the entry and active in the Tenant, edge
module state allowing `read`, and an admitted Shell release containing the edge.
`validateAuthorizedLegalEntity` is not used: a workload on its own request selects no company
(`packages/core-runtime/src/access/enforcement/service.ts:1155`). Shell does not ask Storefront
Registry, so a suspended application still obtains tokens; the edge refuses its requests.

### Token format and validation

The token is the existing Ed25519 gateway assertion (version 2), audience
`commerce-storefront-api`, lifetime 300 s
(`packages/shared-contracts/src/gateway-context.ts`), pinned to the admitted Composition revision
and target build. Its principal carries `authMethod: api_key`, the staff namespace, `tenantId`,
`principalId`, `legalEntityId` and `trustedStorefrontId = storefrontAppId`.

Only Shell sets `trustedStorefrontId`: Core accepts it solely from a verified gateway assertion
(`packages/core-runtime/src/auth/system-principal-context-provenance.ts:679`) and requires a Legal
Entity with it (`packages/core-runtime/src/actions/principal-context.ts:79`). That is why every
token names one Selling Legal Entity. Core rules are unchanged.

A staff-namespace assertion for this audience could otherwise come from another issuance path.
Therefore, all _Implemented_:

- the version 2 claims carry `tokenUse: storefront_client_access`, set only by the token endpoint's
  private issuance wrapper; the schema admits it only with this audience, `api_key`, a company and a
  Storefront;
- Shell refuses audience `commerce-storefront-api` on every other issuance path;
- the shared verifier's non-consuming `verifyAssertionClaims`
  (`packages/gateway-principal-verifier/src/server.ts`) returns `tokenUse`, and its `verify` and
  `verifyAndRedeem` refuse an assertion that carries it;
- Shell applies the same requirement when the token arrives as `channelClient` or `Assertion`.

Target for the edge: verify signature, issuer, audience, expiry, build and revision without
redeeming, and require version 2, no `act`, the claim, `api_key`, `legalEntityId` and
`trustedStorefrontId`. Every downstream assertion is single-use and redeemed by its owner. An API
key presented to the edge is refused.

### Revocation on the next request

Every authenticated request makes at least one Shell exchange carrying the token. _Implemented_:
each exchange, delegated or external, rechecks the key's enabled state and expiry, the Principal
binding, the configured client binding (Principal, Tenant, `storefrontAppId`, company), the active
workload binding, the company and edge module state. A dead credential answers
`authentication_required` (401), every other refusal `forbidden` (403), an unreadable fact 503. On
the customer route a 403 that refuses the calling workload or its deployment carries
`refusal: "workload"`, and the edge answers it as `AUTHORIZATION_UNAVAILABLE`, never as a refusal of
the customer. The edge then reads Current registration. So key revocation or rotation, Principal
suspension, workload revocation, module deactivation, application suspension and Channel withdrawal
all stop the next request. Individual access tokens are not revocable; their credential is.

The full recheck applies to the exchange that presents the access token. A later owner-to-owner hop
relays the single-use delegated assertion and rechecks the credential only, as for any API-key
subject. A relayed customer is different: see
[Delegating a signed-in customer](#delegating-a-signed-in-customer).

## Request admission

_Implemented_: all steps. A public route refuses a presented customer session as
`CUSTOMER_SESSION_INVALID`; a customer route refuses a missing one.

1. Match a published route; anything else is 404 with no downstream call.
2. Enforce header and body size (the server drops, unread, every body but a bounded JSON one of a
   published change path and method), verify the token before decoding the body, take a slot of the
   verified client ([Limits](#limits)), then apply the module gate. A body that is not JSON is
   parsed with the payload, after admission, and answered `REQUEST_INVALID`: the edge passes a JSON
   body to HttpApi without its media type, because the platform would otherwise answer it first,
   outside the error contract.
3. Read `Ontos-Channel` (`B2C` or `B2B`). It selects; it grants nothing. It must be in the route's
   `channels`: Retail profile routes are B2C only and Counterparty routes B2B only. Customer
   assertions carry no Channel, so the adapter is where this is enforced.
4. Call Storefront Registry Current application as the storefront workload with the token's
   `storefrontAppId` and Tenant. `CURRENT` continues; `NOT_FOUND`, `NOT_CURRENT` and
   `CHANNEL_NOT_ALLOWED` are 403; `UNVERIFIABLE` and `UNAVAILABLE` are 503.
5. If `Ontos-Customer-Session` is present, verify it, whatever the route.

An expired session is `CUSTOMER_SESSION_INVALID` too. The portal realm's provider answers an expired
session like an unknown one and removes it, so the realm reports no session.
`CUSTOMER_SESSION_EXPIRED` is answered only when the realm itself refuses a session the provider still
returns as `session_expired`, which idle expiry never does. Telling idle expiry apart would need the
realm to keep evidence of a removed session; that is not implemented.

Tenant, Storefront and Selling Legal Entity come only from the token. Market, profile and
Counterparty identifiers from the client are selectors that the owner checks. A storefront serving
several Sellers holds one token per Seller. No default Market, Seller or profile is chosen by the
edge.

## Public access path

The edge calls `POST /auth/delegated/gateway-context` with its module credential
(`ONTOS_GATEWAY_MODULE_API_KEY`, enrolled in Shell's module bindings) and subject
`Assertion(access token)`. The resulting assertion names the storefront Principal as subject and
`commerce-storefront-api` as actor. `legalEntityScope` is `subject` for owners that require or
accept a company and `tenant` for owners whose descriptor forbids it. One assertion per owner HTTP
attempt.

The receiving owner admits it only when the exact Read declares the calling module in
`accessActor.callers` and `commerce.storefront-client` in `accessActor.subjectWorkloads`. This is the
_Implemented_ workload-subject rule: caller listed, key listed, active binding, no membership or
grant (`packages/core-runtime/src/access/enforcement/service.ts:342`). `subject` governs relayed
people only. Every owner-to-owner hop needs its own declaration.

| Read key                                                          | `callers`                      | `subject`     | Storefront equals trusted |
| ----------------------------------------------------------------- | ------------------------------ | ------------- | ------------------------- |
| `commerce.storefront-registry.api.current-storefront-application` | add `commerce-storefront-api`  | `identity`    | **to add**                |
| `commerce.customer-context.api.market-bootstrap-resolution`       | new: `commerce-storefront-api` | new: `rights` | _Implemented_             |
| `commerce.market-catalog.api.eligible-market-tuples`              | unchanged                      | `identity`    | _Implemented_             |
| `commerce.market-catalog.api.resolve-commerce-market`             | unchanged                      | `rights`      | _Implemented_             |
| `payment.term-catalog.api.current-payment-terms`                  | add `commerce-storefront-api`  | `identity`    | no Storefront input       |
| `commerce.assortment.api.storefront-product-listing`              | `commerce-storefront-api`      | `rights`      | takes no Storefront input |
| `commerce.assortment.api.storefront-product-visibility`           | `commerce-storefront-api`      | `rights`      | takes no Storefront input |
| `commerce.catalog.api.customer-product-page`                      | `commerce-storefront-api`      | `rights`      | takes no Storefront input |
| `commerce.catalog.api.customer-product-detail`                    | `commerce-storefront-api`      | `rights`      | takes no Storefront input |

All gain `subjectWorkloads: ['commerce.storefront-client']`. Wherever input names a Storefront, the
owner must require `storefrontAppId` to equal the trusted Storefront for this subject. The Current
application Read compares only the Tenant today
(`verticals/storefront-registry/src/api/current-storefront-application.read.ts:100`). These owners
already register the staff namespace used by this Principal.

## Protected access path

### Session handoff

_Implemented_. Operator configuration:
[Storefront Client credentials](../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-signed-in-customer-routes).

The storefront backend holds the Commerce Portal session cookie it obtained from Commerce Portal
Auth and sends it as `Ontos-Customer-Session: <cookie name>=<value>[; ..]`. The edge keeps only
cookies of the `commerce-portal` realm and treats the value as a secret. The session-read URL is
pinned in edge deployment configuration: it never comes from the request, the token or a gateway
answer, and redirects are not followed.

1. The edge calls the _Implemented_ `GET /api/portal-auth/get-session`
   (`verticals/commerce-customer-context/shared/portal-auth/session-api.ts:164`) with that cookie
   to learn `sessionRef` and `providerSubjectId`. `anonymous` or 401 refuses the request; 503 is
   unavailable.
2. For each owner call it requests `POST /auth/identity/external/gateway-context` with its module
   credential, the access token as `channelClient`, the cookie as `sessionCredential`, the subject,
   the token's `legalEntityId` and the owner audience.

_Implemented_ on that route
(`apps/shell-super-app/api/auth/external-identity/index.ts`,
`.../external-identity/channel-client.ts`):

- every Commerce-namespace gateway-context issuance requires a `sessionCredential`. It is forwarded
  to Commerce verification, which must resolve it to exactly the claimed session and subject, with
  or without `channelClient`. No production caller of the route was found in this repository;
- a Principal with the `commerce.storefront-client` workload reaches the route only as
  `channelClient`, and `legalEntityId` is then mandatory;
- with `channelClient`, the `x-api-key` must be the module credential of the token's audience. The
  token is admitted as `admitAssertionSubject` does
  (`apps/shell-super-app/api/auth/gateway-assertion-evidence.ts:65`) with the access-token
  requirements above, and Shell rechecks the client binding, active workload binding and edge module
  state. The token's Principal, without company or Storefront, becomes the workload that the
  existing per-Tenant grants are matched against. The Tenant of the application and of the customer
  are therefore the same, and the edge holds no per-Tenant secret;
- `legalEntityId` must equal the token's, and Shell copies the token's `trustedStorefrontId` onto
  the customer assertion;
- `channelClient` and `sessionCredential` are redacted schema fields, as `sourceAssertion` already
  is.

Core then maps the subject to a Current Principal Auth Binding in that Tenant, and Shell checks the
customer's access to the Selling Legal Entity. The customer assertion has no actor claim: the owner
applies the customer's own portal role and owner rule (Retail binding and grant, or Counterparty
access) exactly as for any direct call. There is no staff, workload or Guest fallback.

**Residual risk, no claim in v1.** The customer assertion cannot show that it came through the
channel, so owners cannot restrict it to the edge's routes: an edge holding a live session
credential can invoke whatever that customer may do on a granted audience. Per-issuance session
verification, per-Tenant audience grants and single-use short-lived assertions bound this. A
channel-actor claim would need a new assertion shape and owner admission and is not specified.

### Signed-in customer's profiles

_Implemented_. `GET /storefront/v1/me` (route `me.read`) is how a storefront learns whom its
signed-in customer may act for. It takes no selector. On `B2B` it answers
[Counterparties](#counterparty-routes). On `B2C` it answers
`{ "retailProfiles": [{ "profileId", "state" }] }` from one owner call,
`commerce.customer-context.api.portal-access-subjects`, which states nothing either: the customer
Principal, Tenant and Selling Legal Entity of the assertion decide. The edge chooses no default
among several, caches nothing and completes nothing.

The owner rule ([Retail catalog](../../verticals/commerce-customer-context/shared/domain/profile-contracts.ts)):

- the Retail portal role must open `commerce.customer-context.portal-access-subjects.read`;
- a profile is listed only with the Principal's own `ACTIVE` binding holding a Current
  `retail.profile.read` grant. A binding is not a grant (#325), and the same code already decides the
  reads that resolve one's own binding. A customer holding only other grants on a profile is not told
  its identifier here;
- `SUSPENDED` and `ARCHIVED` profiles are listed with that state, as the profile read answers them;
- while any `ACTIVE` binding of the Principal in that company points to a profile in an open
  reconciliation case, the whole answer is `PROFILE_RECONCILIATION_REQUIRED` (409): no other profile
  is offered in its place (#327, #1419). The per-profile routes refuse such a profile too, as
  `PROFILE_ACCESS_DENIED`, because the owner gate denies before their Read answers.

| Customer in the token's company                                 | Answer                      |
| --------------------------------------------------------------- | --------------------------- |
| Admitted by Shell, no profile that qualifies                    | 200 with an empty list      |
| Not admitted: no portal access there, or no Principal in Tenant | 403 `PROFILE_ACCESS_DENIED` |
| Admitted by Shell, portal role without the capability above     | 403 `PROFILE_ACCESS_DENIED` |
| Owner or an authority unreadable                                | 503, never an empty list    |

Shell admits a customer to a company only while the customer holds access there. Revoking the last
binding through the owner's Action ends that access, so the next answer is the 403, not an empty
list.

### Counterparty routes

_Implemented_, `B2B` only. They exist for
[Counterparty Commerce Access](../../verticals/commerce-customer-context/shared/domain/permission-catalog.ts)
(#328): the customer assertion carries no Counterparty, the path names one, and the owner decides it
from the customer's own `ACTIVE` grant of the exact Permission, Counterparty-wide or for the token's
Storefront.

`GET /storefront/v1/me` answers `{ "counterparties": [{ "counterpartyId", "profileId",
"permissions", "state"? }] }` from `commerce.customer-context.api.portal-counterparty-subjects`:

- the Counterparty portal role must open
  `commerce.customer-context.portal-counterparty-subjects.read`;
- a Counterparty is listed with any `ACTIVE` grant of the Principal in that company, Counterparty-wide
  or for the trusted Storefront, and `permissions` are exactly those. A grant for another Storefront
  neither lists nor adds;
- `state` of the purchasing profile is stated only with `counterparty.profile.read`;
- while any listed Counterparty profile is in an open reconciliation case, the whole answer is
  `PROFILE_RECONCILIATION_REQUIRED` (409), as for Retail profiles (#327).

Under `/storefront/v1/counterparties/{counterpartyId}`, with `{p}` for `profiles/{profileId}`:

| Route                                            | Owner operation                       | Permission                         |
| ------------------------------------------------ | ------------------------------------- | ---------------------------------- |
| `GET {p}`                                        | `customer-profile-read`               | `counterparty.profile.read`        |
| `GET {p}/addresses[/{addressId}]`                | `saved-address-list`, `-detail`       | `counterparty.address_book.use`    |
| `GET {p}/address-defaults`                       | `saved-address-defaults`              | `counterparty.address_book.use`    |
| `POST`, `PUT` under `{p}/addresses` and defaults | the seven saved address Actions       | `counterparty.address_book.manage` |
| `GET access`                                     | `counterparty-commerce-access-list`   | `counterparty.access.read`         |
| `POST access`                                    | `grant-counterparty-commerce-access`  | `counterparty.access.manage`       |
| `POST access/{grantId}/removal`                  | `revoke-counterparty-commerce-access` | `counterparty.access.manage`       |

- The owner checks that `{profileId}` is the purchasing profile of `{counterpartyId}`.
- Address changes keep the rules of the Retail ones: one owner Action, the storefront's
  `Idempotency-Key`, Commerce-only postal facts and an edge-fixed reason. `address_book.manage` is
  Counterparty-wide, belongs to no authority group and cannot be delegated by an access
  administrator.
- Access answers `{ "grantId", "principalId", "permission", "scope", "state" }`. `scope` is
  `COUNTERPARTY` or `STOREFRONT`, which is always the token's Storefront; the client names no other.
  The list is read in that Storefront's scope: Counterparty-wide grants and its own, active and
  revoked. No author, reason or audit fact is published, and no display name of a Principal exists
  to publish.
- Grant and revoke take `{ "principalId", "permission", "scope" }` and an edge-fixed reason. Only
  customer-delegable permissions pass. `outcome` is the owner's: `ALREADY_ACTIVE`,
  `ALREADY_REVOKED`, `LAST_ADMIN_PROTECTED` and `SCOPE_MISMATCH` change nothing and are 200.
  `SCOPE_MISMATCH` answers no grant. A `grantId` that names no grant of this Counterparty, unknown
  or another Counterparty's, is 403 `ACTION_PERMISSION_DENIED`.
- `principalId` of a new colleague has no source here: it comes from the access list or from
  outside. Inviting someone is [not published](#counterparty-invitations).

#### Counterparty invitations

Not published. Create and resend stage proof delivery through `CounterpartyInvitationProofDelivery`,
which production binds to its unavailable implementation
(`verticals/commerce-customer-context/api/commerce-customer-context-production-layers.ts`), so both
always fail (#326, #1405). Revoke, read and claim are left with them, as one lifecycle.

### Payment terms

_Implemented_. Route groups `retail-payment-terms` (`B2C`) and `counterparty-payment-terms` (`B2B`).

| Route                                                                    | Owner operation                          | Permission                  |
| ------------------------------------------------------------------------ | ---------------------------------------- | --------------------------- |
| `GET retail-profiles/{profileId}/payment-terms`                          | `customer-payment-term-entitlement-read` | `retail.profile.read`       |
| `GET counterparties/{counterpartyId}/profiles/{profileId}/payment-terms` | `customer-payment-term-entitlement-read` | `counterparty.profile.read` |

**Read.** Customer Context is asked first, as the customer, for the terms held now and the preference.
Payment Term Catalog is then asked, as the storefront workload
(`payment.term-catalog.api.current-payment-terms`, `identity`), for exactly the granted semantic
revision of each held term; it is not asked when none is held. The answer is
`{ "profileId", "revision", "preference"?, "terms": [{ "paymentTermId", "name", "kind", "days"?,
"state", "effectiveFrom", "effectiveTo"? }] }` (plus `counterpartyId` on `B2B`). `kind` is
`IMMEDIATE` or `NET_DAYS` (calendar days from the invoice issue date), and `state` is `RETIRED` for a
held term the catalog has retired. Nothing else the catalog answers is published. One held term the
catalog cannot name exactly, or in the current calculation rule, makes the whole answer
`CUSTOMER_DATA_UNAVAILABLE`. A missing profile, another Counterparty's profile and an inactive
profile are all `CUSTOMER_DATA_NOT_FOUND`. This is what the profile holds, not the Payment Terms
resolution of a purchase, which is not published.

**No change is published.** The read states the preference the owner holds; no route sets or clears
one.

### Delegating a signed-in customer

_Implemented in Shell, dormant_ ([ADR-0034](../../../docs/adr/0034-delegation-for-signed-in-shop-customers.md)).
No deployment grants it. Its published users are [own Consent](#own-consent) and the signed-in
[price](#price).

An owner that calls another owner while serving a customer relays the customer assertion through
`POST /auth/delegated/gateway-context`. For a Commerce-namespace session subject, `Assertion` only,
Shell (`api/auth/gateway-delegation-external-session.ts`) requires, in this order:

1. The caller's own version 2 assertion with no `act`, `authMethod: session`, a Commerce session
   reference, no impersonator, `legalEntityId` and `trustedStorefrontId`, and `legalEntityScope:
   "subject"`.
2. A reviewed pair: `privacy` to `commerce-customer-context` or to `party-registry`,
   `commerce-customer-context` to `payment-term-catalog`, or, for a [display price](#price), `pricing` to
   `commerce-customer-context`, `catalog` or `commerce-market-catalog`, in the admitted release.
3. Exactly one `delegation-revalidate` grant for that Tenant with `targetAudience` equal to the
   destination. For `pricing` it must also name `sourceAudience: "pricing"`; every other source uses a
   grant that names none, so neither admits the other
   ([operator step](../../../docs/runbooks/commerce-storefront-client-credentials.md#display-price-pricing-to-customer-context-catalog-and-market-catalog)).
4. The trusted Storefront still Current for the company: client binding, workload binding, company,
   edge module, an active key binding of its Principal, and its `gateway-context` grant for the
   calling module.
5. The provider subject of the Current Core binding named by the assertion.
6. A usable revalidation Principal (service Principal, active managed key, no other external identity
   grant, never a storefront client, not a module credential).
7. The authentication owner's answer that this session of this subject is live, asked by reference
   with no session credential.

Only then is the Commerce namespace registered, for that one scope resolution, with the calling module
as the only audience. The ordinary delegation rules follow: release, company access, module states,
one exchange per `exchangeId`, version 3 with `act` and the source validity window. A refused fact is
403, an unreadable one 503, and a stale release 409.

Every other customer delegation is refused, including `Originator`, registered evidence, and any owner
that is not in the list. Delegation is addressed to a module, not an operation: the destination decides
per operation through `accessActor`, and each destination pins the operations admitting its calling
module in a test. In Payment Term Catalog only the Current catalog read admits Customer Context, and the
catalog accepts the Commerce portal namespace for it.

### Own Consent

_Implemented_, owners and edge. A storefront customer views and
withdraws their own Consent. There is no grant path, no B2B Consent and no Consent for a customer who
did not sign in through a storefront. The wider `privacy.core.consent-self-service` Action stays
without an authority in production.

The edge publishes two Retail routes (`B2C`), each one Privacy call as the customer with audience
`privacy` (`api/ingress/retail-consent-owner.ts`):

| Route                                                    | Route key                 | Privacy operation      |
| -------------------------------------------------------- | ------------------------- | ---------------------- |
| `GET retail-profiles/{profileId}/consents[?scopeRef=..]` | `retail-consents.list`    | own Consent Read       |
| `POST retail-profiles/{profileId}/consents/withdrawal`   | `retail-consent.withdraw` | own Consent withdrawal |

`scopeRef` may repeat, at most 20 times. The withdrawal takes `Idempotency-Key` and
`{ scopeRef, expectedDecisionId }`. Public refusals are `PROFILE_ACCESS_DENIED` (read) and
`ACTION_PERMISSION_DENIED` (change) for 403, `CONSENT_UPDATE_REJECTED`, and for an unreadable
authority `CUSTOMER_DATA_UNAVAILABLE` or `ACTION_SERVICE_UNAVAILABLE`. The same key and body answer
the first reply again. The local deadline of the withdrawal is 30 s, since four relays happen inside
it; one composed measurement on a loaded developer machine took 0.8 s through the edge.

The composed proof is `apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts`.
Production Privacy mounts no Notice delivery or presentation authority, so a deployment cannot yet
record the proven Notice provision a granted decision needs; the proof writes that one row itself.

| Privacy operation                          | Run-mode capability                 | Request                                             | Answer                              |
| ------------------------------------------ | ----------------------------------- | --------------------------------------------------- | ----------------------------------- |
| Read `privacy.core.api.own-consents`       | `privacy.core.own-consent.read`     | `{ retailProfileId, scopeRefs? }`                   | `{ consents: [...] }`               |
| Action `privacy.core.own-consent-withdraw` | `privacy.core.own-consent.withdraw` | `{ retailProfileId, scopeRef, expectedDecisionId }` | `{ outcome: "WITHDRAWN", consent }` |

A Consent is `{ scopeRef, state, decisionId, effectiveAt, purposeMeaning, materialDimensions }` with
`state` `GRANTED`, `REFUSED` or `WITHDRAWN`, or `{ scopeRef, state: "UNRESOLVED" }` where the history
has no single Current decision. A caller imports both contracts and clients from
`@app/privacy-contracts/own-consent` and `@app/privacy-contracts/own-consent/client`, with the
customer's own assertion for audience `privacy`.

**Whose Consent.** Privacy asks Customer Context for the requester's `ACTIVE` binding to that profile
holding `retail.consent.manage`, which also answers the Party of the profile
(`retail-consent-binding`, delegated, `rights`). Only then does it ask Party Registry whether that
Party is a current person (`person-party-evidence`, delegated, `identity`). The customer's Consent is
every Consent scope, in the token's company, of the Data Subjects of that Party. The customer states no
Party, Subject, scope content, notice evidence or decision kind.

**Read.** One observation of each owner, binding first. `scopeRefs` (at most 100) narrows the answer:
a reference that is not the customer's own is left out exactly as an unknown one is. An owner that
cannot answer is 503, never an empty list.

**Withdrawal.** Only a Current `GRANTED` decision equal to `expectedDecisionId` can be withdrawn.
Privacy observes the binding, the Party and the retained decision, then the Party, the decision and
last the binding again, and records `WITHDRAWN` for exactly that scope, reusing the grant's notice
evidence. That is four relays inside the Action's transaction. No atomic snapshot across owners is
claimed. A decision effective in the future is not withdrawable.

| Privacy answer                                  | Meaning                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 403 (`privacy_own_consent_denied` on a change)  | No such profile of this customer, no Permission, ended session, or not a storefront login |
| 422 `privacy_action_rejected`                   | Foreign, unknown, changed or not withdrawable scope: one answer for all of them           |
| 503 `privacy_own_consent_unavailable` on change | An authority or the store could not be read or written; nothing was committed             |
| Core Action problems                            | As for every Action, including idempotency and an uncertain commit                        |

A relay that Shell refuses, which includes a missing `delegation-revalidate` grant, reads as 403.

**Portal role.** Privacy declares `privacy.core.consent-subject`
(`@app/privacy-contracts/portal-roles`). Customer Context assigns it with the Retail customer role
when a binding is activated and ends it with the activation. The Core portal-role rule is unchanged,
since the role holds only Privacy's own capabilities; that the module owning the binding assigns another
module's role has no architect sign-off yet. Where no published release carries
Privacy's capabilities, the customer is bound without it. Bindings activated earlier need the operator
backfill, `commerce.customer-context.assign-consent-portal-roles`
([runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md#own-consent-privacy-to-customer-context-and-party-registry)).

## Guest

A request without `Ontos-Customer-Session` is a Guest. Public routes need no Account, login or
Guest session. The edge creates, accepts and forwards no Guest session, cookie or evidence, and
creates no Guest Principal. Owner-protected anonymous operations stay unpublished until an
evidence owner exists.

Public product routes answer the public visibility context, stated as `visibilityContext: "PUBLIC"`.
Like every public route they refuse a presented customer session; customer-specific Assortment is not
published in v1.

### Anonymous Product list and detail

_Implemented_ (`api/ingress/products-ingress.ts`, `B2C` only, route keys `products.list` and
`products.detail`). Both answer with the storefront token alone: no Account, login, Guest session or
cookie, and none is created. Responses carry allowlisted identity, `name`, `description`, locale,
notices and, on detail, the identifiers of the recorded active Variants, each with the `unitId` its
quantity is stated in (absent where Catalog holds no Current one). They carry no content, the list
carries no price, and only a detail that asks about an exact purchase carries
[availability](#availability-on-product-detail) and a [display price](#price). A missing translation is
the `PRODUCT_TRANSLATION_MISSING` notice; no other language is substituted.

| Query                             | Route  | Meaning                                                             |
| --------------------------------- | ------ | ------------------------------------------------------------------- |
| `locale`                          | both   | required, matched exactly against stored Product texts              |
| `marketId`                        | both   | optional Market selector; Assortment and Market Catalog decide it   |
| `limit`                           | list   | the most Products a page lists, 1 to 50, default 24                 |
| `cursor`                          | list   | `nextCursor` of the previous page of the same request context       |
| `variantId`, `quantity`, `unitId` | detail | optional, all or none: asks availability and price of that purchase |

- **Identifiers.** `productId` and `marketId` are lower-case UUIDs with a UUID version and variant, as
  Catalog and Assortment define them. Anything else is 400 `REQUEST_INVALID` before any owner is
  asked about a Product.
- **List**: one candidate page is 50 Product ids from Catalog (`customer-product-page`, view
  `CANDIDATES`: ACTIVE Products, not yet assessed), one Assortment listing answer for all of them, and
  Catalog summaries (view `SUMMARIES`, which assesses and lists only Catalog-ready Products) of the ids
  Assortment names, and no others. The edge asks about them in multiples of 5, at most 25 per call and
  2 calls at a time,
  until the page holds one Product more than it lists or the candidate page has no disclosable id
  left. The candidate page size does not depend on `limit`. Assortment is asked even when Catalog has
  no candidate, so a refused Market or missing visibility configuration never depends on the page's
  content. All candidate pages of one request must be decided for one Market. A candidate id never
  leaves the edge unless it is listed.
- **Detail**: Assortment first (`storefront-product-visibility`), Catalog only for a disclosable
  Product. A hidden, absent, draft or retired Product answers the same 404
  `PRODUCT_NOT_FOUND_OR_VISIBLE`.
- **Page filling.** The edge's own design, pending product owner confirmation
  ([ADR-0033](../../../docs/adr/0033-commerce-storefront-api-edge.md#open-domain-decisions)). A page
  lists up to `limit` visible Products and carries `nextCursor` when the edge found at least one more;
  the next page starts after the last listed one. No `nextCursor` means no visible candidate was left
  at that read. Pages are separate Current reads, so a Product found behind a page may be gone when
  the next one is read, which then lists nothing.
- **No total and no completeness.** The list states `listing: "NOT_EXHAUSTIVE"` on every page and
  never a total or an omitted count.
- **Scan budget.** One request examines at most 4 candidate pages (200 candidates), and starts a
  further one only when a page lasting as long as the last would end within three quarters of the route
  deadline, counted from the start of the request. The first page is always examined, so a traversal
  moves on. A later page slower than predicted can still time out the request, and an owner failure on
  any examined page answers the whole request with that failure. Catalog may end a summary answer early
  when the call's assessment budget is spent (next item); the candidate page then ends at the last
  Product Catalog examined and counts as one. When the budget ends while Catalog still has candidates and
  no further Product to list was found, the page lists what it found, possibly nothing, and carries
  `nextCursor` after the last candidate examined; the next page may list nothing and end.
- **Assessment budget.** At most 200 Variant assessments count towards one Product's readiness, and each
  5 Products a summary call asks about, or part of 5, share a further 200, up to 1,000 for a call. So a
  call of 25 reaches as far as five calls of 5 would, and one request counts at most 2,000 assessments
  per candidate page, 8,000 in all. A Product that spends its own 200 undecided is left out and counts
  as examined. When the shared budget runs out, the answer ends before the Product it could not decide.
  Catalog assesses first Variants, and later ones up to five at a time, before their turn, so a call can
  also perform up to four assessments per Product asked about that count towards nothing. If such an
  early load fails unexpectedly, it is logged and dropped and each Variant is assessed on its own turn.
  An unreadable database still fails the call. A Catalog with many not-ready Variants has not been
  measured for duration.
- **Cost and deadline.** A candidate page costs one Catalog candidate read, one Assortment listing and
  one Catalog summary read per 25 disclosable Products asked about; `maxOwnerAttempts` of
  `products.list` must be at least 49 (the registry call, and 4 pages of 12 calls: a summary call may
  ask about as few as 5 Products). A default page over a mostly visible Catalog makes 4 calls. Most of
  a warm request is now the Assortment listing and the Shell delegation of each call. Figures and
  machine conditions are in the
  [D24 evidence](../evidence/1412/acceptance.md#set-based-catalog-assessment-30-november-2026). They
  are not load evidence, and concurrent visitors compete for the same processors and database
  connections.
- **How Catalog assesses many Products.** The selection rules ask the same questions for one Product
  as for many, and are answered from rows loaded in sets: about two dozen queries for each read of the
  source, however many Products the call assesses, and one more per Product for the locking read of its
  Variants. The source is still read twice per assessment and compared. A question the load is not
  complete for runs its own query. Every assessment in Catalog, not only the customer reads, goes
  through this loading. A selected Configuration or Set, and the Category classification of the
  purposes that need it, are still read row by row.
- **Locks of the Catalog reads.** The summary and detail reads hold shared row locks until they answer:
  on each assessed ACTIVE Product and, where it has one, its Product Type assignment, Type and Type
  revision, and on all Variants of a Product whose assessment gets as far as its Type requirements. A
  staff write to one of those rows waits for the read. These are the rows that one-row-at-a-time
  assessment locked, for each outcome. The Product, assignment, Type and revision rows of every Product
  of a call are now taken together at its start, and the whole read is shorter: on the machine measured
  one summary call lasted about 0.2 s, where each of the five calls of a default page lasted 0.7 to 1 s.
  Each Product's Variants are locked only when its assessment gets there, and GTIN, SKU and Unit target
  writes and Variant reactivation hold a Variant while they ask for its Product. Waiting for each other,
  the two would deadlock and PostgreSQL could abort the staff write. The anonymous summary and detail
  reads therefore do not wait for a Variant row another transaction holds for writing (`NOWAIT`): the
  whole call fails and the route answers a retryable 503, never a page without that Product. This holds
  for any write of a Variant row in progress at that moment, where the read formerly waited for it.
  Locking Variants before Products instead would deadlock with the writes that take the Product first;
  locking them earlier would lock rows of Products whose assessment ends before it needs them; and
  without row locks a decision could be answered after a write it did not see. Other Catalog assessments,
  staff Actions included, still wait for the Variant, so a deadlock with those writers remains possible
  among them.
- **What the budget still reveals.** Such a page (fewer than `limit` Products with a `nextCursor`, or
  a full one with nothing visible behind it) shows that the candidates examined held no more listed
  Products than it lists. When the page budget ended it, that bounds from below how many candidates
  in that stretch are not listed, never which or why: hidden, not Catalog-ready and undecided ones
  are not told apart. The time bound can end a scan with no hidden candidate at all (slow owners or a
  large `limit`), so a short page alone is not proof of hidden Products. Response time grows with the
  candidate pages read and the disclosable Products assessed; a hidden Product is not assessed by
  Catalog. This is bounded, not eliminated. While every request finds `limit + 1` Products to list or
  the end of the candidates within its budget, page shape is that of a Catalog holding only those
  Products.
- **Cursor.** Its position is a Product id: the last listed one, or the last candidate examined, which
  may be a Product the visitor may not see. The edge never passes it through: it is sealed with
  AES-256-GCM under
  `ONTOS_STOREFRONT_CURSOR_KEY`, bound to Tenant, storefront, Selling Legal Entity, Channel, locale
  and the stated `marketId`, and expires after 30 minutes. It also keeps the Market the traversal was
  decided for. A tampered, foreign, expired or no longer matching cursor is 400 `REQUEST_INVALID`; the
  storefront starts again from the first page. The edge keeps no state.
- **Failure.** Visibility that Assortment cannot verify, including no applicable rule at all and
  Assortment being unavailable, is 503 `ASSORTMENT_VERIFICATION_UNAVAILABLE`; unreadable Catalog facts
  or an unusable cursor key are 503 `PRODUCT_DATA_UNAVAILABLE`. A refused Market selector is 422
  `MARKET_UNAVAILABLE_FOR_SELECTION`, and several eligible Markets without a selector 409
  `MARKET_SELECTION_REQUIRED`. No failure carries Product data.
- **Credentials.** Assortment is called with the token's company and Storefront (`subject` scope).
  Catalog's customer reads forbid a Legal Entity, so the edge asks Shell for a `tenant`-scoped
  assertion of the same storefront workload. Assortment's own calls to Storefront Registry, Market
  Catalog and Catalog are delegated again under Assortment's module credential.

### Anonymous Assortment visibility

_Implemented_ in the owners. Assortment answers two reads for a
verified storefront credential only (never a relayed person or customer session), under the token's
company: `commerce.assortment.api.storefront-product-listing` (up to 50 Product ids of one page) and
`commerce.assortment.api.storefront-product-visibility` (one Product). Both take only Product ids and
an optional Market selector. Assortment verifies the Current B2C application with Storefront Registry
and the Market with Market Catalog, issues its own immutable Guest browse context, reads its policy
with its fence generation in one snapshot, classifies the Products with Catalog, and publishes only
what survives final revalidation of all of those, with one bounded retry.

Neither Assortment's policy read nor Catalog's classification read locks, so anonymous traffic cannot
hold back a staff change of visibility. (Catalog's readiness reads do lock Product rows while they
answer, as stated above.) Assortment asks Storefront Registry, Market Catalog and Catalog again, at
the same time, after every Product is decided; then it reads its policy again in the publishing
transaction and discards an attempt whose generation or rules differ. Catalog compares its fence
revision before and after its facts. A change that commits after that final read belongs to later
requests. This holds also while the edge is still reading Catalog for the same request: a list or
detail answers Assortment's decision as it was at that read, and the list reads its Catalog summaries
after it (about 0.2 s for a default page filled from one candidate page, on the machine measured). A
list that reads further candidate pages does not ask again about Products found on earlier ones, so
their decision is as old as the rest of the scan, bounded only by the route deadline.

The request's applicable rules are materialized and proved once and shared by all its Products. The
proof identifies the browse context, the rules and the fence generation, not the request time.

- The listing answers the disclosable ids. It states no total, omitted id, count or reason, records no
  Decision Evidence, and is not a complete set of the visible Products (#701). The edge fills its page from
  as many such answers as its scan budget allows. An empty list of ids asks only whether the Market and
  the visibility configuration can answer the request.
- The detail read answers `NOT_DISCLOSABLE` alike for a hidden, undecidable and absent Product, and
  records Decision Evidence for an ELIGIBLE or INELIGIBLE outcome (#700).
- The ledger holds **one record per distinct set of decision facts**: company, request, browse
  context, Product, outcome, candidates and every fact and set proof, apart from the operation time.
  Deciding the same facts again answers the existing record and changes nothing; any changed fact or
  proof, including any policy write in the Tenant, is a new record, and no earlier one is updated.
  Not recorded: the operation and record time of a repeat (a record keeps those of its first
  decision), and how often or how recently the same facts were decided. Growth follows Products,
  contexts and fact changes, not request count. This bounds the Assortment ledger only: Core still
  writes its own `core.data_access_events` row for every admitted read, so those grow per request,
  and a list request makes at least two admitted reads per candidate page and one more per summary
  call.
- Anything that concerns the whole request fails it as unavailable: an owner outage, no applicable
  SHARED VISIBILITY rule, an unprovable classification while a CATEGORY rule applies, or facts that
  keep changing.
- Nothing is visible without an explicit ALLOW rule. Every Current SHARED VISIBILITY Binding of the
  company must store its scope and selector canonically: Channel `B2C` or `B2B`; Market Catalog Market
  id and Storefront Registry application id as lower-case UUIDs; selectors as `commerce.catalog`
  references of type `commerce.catalog.product` or `commerce.catalog.product-category`. The Rule,
  Rule Revision, Create Binding and Replace Binding payloads require those identities; a Binding
  stored otherwise still fails every anonymous request for that company, and Assortment logs its id.
- The runtime role holds no privilege on Assortment policy tables. Anonymous reads, browse contexts,
  Decision Evidence, the policy Actions, their Current check and the Rule, Revision and Binding
  configuration reads reach the tables through scoped owner routines. Closed Boundary Actions and
  reads still query tables directly, so PostgreSQL refuses them under that role.

### Staff administration of visibility rules

_Implemented_ for the whole shop only, meaning the company's `B2C` channel across all its
storefronts, over HTTP and without a staff screen
([runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md#staff-publish-and-revoke-visibility-rules)):

- Create Rule and Create Rule Revision with purpose `VISIBILITY` and selector `ALL`, `PRODUCT` or
  `CATEGORY`. A Product or Category selector is published only after Catalog, asked as the staff
  person, says the target exists: an unknown target or a Catalog refusal is 403, and a Catalog that
  does not answer within three seconds is 503. Nothing asks again later; a target that vanishes
  matches nothing.
- Create and Replace Binding with the `SHARED` audience, Channel `B2C`, no Market and no Storefront,
  pinning such a Revision.
- End and Replace of any live `SHARED` `VISIBILITY` Binding of the company, whatever scope or
  selector it stores, so a Binding that fails anonymous requests can be revoked.
- Retire of a Rule whose latest Revision is `VISIBILITY`.
- Configuration reads of those Rules, of those Revisions with any of the three selectors and of
  `SHARED` Bindings that pin them. A Binding and a Rule answer `basisFingerprint`, the basis End,
  Replace and Retire require. Only a Current record is read: an ended or not yet effective Binding and
  a retired Rule are 403.

"Show all" is an `ALLOW` `ALL` Rule plus its Binding; "hide" is a `DENY` Rule plus its Binding.
Ending a Binding revokes it. A Revision changes nothing until the Binding is replaced, because a
Binding pins one Revision. Retirement leaves an existing Binding in force. A Rule with any retirement
fact, also one effective later, answers no `basisFingerprint` and refuses new Revisions and Bindings
at once. Two Bindings with opposite effects at the same specificity are accepted and leave Products
undecided. With no applicable Binding at all both anonymous Product routes are 503. While a `DENY`
Binding applies and no `ALLOW` does, they are not: the list answers 200 with nothing listed.

**Staff commands do not schedule.** Create, End and Replace Binding refuse an effective instant later
than the Action's transaction time (409). #682 permits a later start and a scheduled End, and
Assortment still stores and evaluates such periods, but a Binding that is not yet effective cannot be
ended and one with an End fact cannot be ended or replaced again, so a later instant could not be
taken back. Offering scheduling needs a way to cancel it first.

**Not available:**

- Other audiences, `B2B`, Market or Storefront narrowing, `PURCHASE`, closed Boundaries.
- A list of Rules or Bindings: the client keeps the references the Actions return.
- Scheduled changes, and ending a stored Binding that is not yet effective.
- A browser session for Rule commands: a session's gateway assertion carries the selected company,
  which those tenant-wide Actions refuse. Use the staff person's own API key.
- The closed Boundary and Commitment Confirmation Action endpoints over real HTTP: their contracts
  still declare the header codec that made the six staff endpoints refuse every ordinary request
  (400). They are outside this slice, not repaired and not separately exercised.

`commerce-storefront-staff-visibility.test.ts` proves the flow over HTTP: the real access gate, a
staff person holding only these roles, their own API key, Shell gateway contexts and module
transport, and the Assortment and Catalog processes, with the anonymous list asserted after each
step.

Every anonymous request loads every current `SHARED` Binding of the company, so its cost grows with
the number of hide rules
([measured figures](../evidence/1412/acceptance.md#anonymous-list-with-many-hide-rules)).

### Residual database risk of the policy routines

Ordinary policy is read and appended through `SECURITY DEFINER` routines granted to the shared
runtime database role, like the other routine-based owners (Storefront Registry, Market Catalog,
Price Group Catalog, Customer Context). A routine refuses a Tenant or company other than the one of
its transaction scope, and that scope is the shared role's session-setting authority. A routine checks
no Permission and no Current question, and records no Action or audit evidence.

**Any holder of the shared runtime database login can call these routines, and so can publish, change
or revoke Assortment policy of any Tenant outside every control of the policy Actions.** This is not
a separation between deployments. Append-only guards still prevent altering or erasing recorded
policy, and the routines cannot state the fixture scope version. Only a dedicated Assortment database
identity would remove the risk; it is not built. See
[Database Trust Boundaries](DATABASE_TRUST_BOUNDARIES.md).

The tables force row-level security and have no policy that lets their owner read them; the only
policies for the owner's routines are the fixture-only `INSERT` policies of the C14 import on Stable
Rules, Revisions and Bindings. The migration identity that owns the policy routines must therefore be
able to bypass row-level security (superuser or `BYPASSRLS`).

### Availability on Product detail

_Implemented_ (`api/ingress/product-availability.ts`). Production answers `INDETERMINATE` or the
notice only, because two owner facts it needs have no operation yet (below).

A detail with `variantId`, `quantity` and `unitId` (the canonical Catalog Unit) asks Availability's
protected `current-availability` Read once, as the same storefront workload, about that exact Variant,
quantity and Unit for informational use. Assortment and Catalog have answered first: a hidden or
absent Product asks Availability nothing. A `variantId` that is not a recorded Variant of the Product
is 400 `REQUEST_INVALID`. For the Market Assortment decided for, the edge first asks Customer Context's
`storefront-purchasing-context` and passes its short-lived reference as `contextResolutionRef`;
Availability resolves it, and asks again before use, through `purchasing-context-resolution`. No issued
context is the `AVAILABILITY_INDETERMINATE` notice.

```json
"availability": {
  "authority": "INFORMATIONAL_ONLY",
  "evaluatedAt": "2026-12-01T12:00:00.000Z",
  "outcome": "AVAILABLE",
  "quantity": "2",
  "reservationProof": "NOT_PROVIDED",
  "unitId": "<unit>",
  "variantId": "<variant>"
}
```

| Situation                                                                                                     | Answer                                                   |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Availability's owner-verified Current decision about exactly the asked subject: supported                     | 200 `AVAILABLE`                                          |
| The same, with a proven shortage                                                                              | 200 `UNAVAILABLE`, notice `PRODUCT_NOT_AVAILABLE`        |
| Availability answered `INDETERMINATE`, did not answer in time, refused or failed, or answered another subject | 200 `INDETERMINATE`, notice `AVAILABILITY_INDETERMINATE` |

Availability gets three quarters of the route deadline and its failure never fails the Product.
`evaluatedAt` is present only for an Availability decision. The value reserves nothing, promises no
date and is not a purchase permission; a later step has to ask again. The edge reads no Inventory,
Symmy or provider data and has no fallback. The client takes `unitId` from the Variant of the same
Product detail (`variants[].unitId`).

Availability decides from Inventory's published reads: backend configuration, Catalog→Stock binding,
the potentially relevant Position set, sharing per Position and stock evidence per Position. It reuses
no earlier decision, so a stated `previousResultRef` is refused. It examines at most 12 candidate
Positions per decision; more is `INDETERMINATE`. Inventory states physical `ON_HAND`, `RESERVED`,
committed obligations and unresolved effects separately, and no accepted rule says how the claims
reduce `ON_HAND`. Until one does, `AVAILABLE` needs enough stock free even if every claim holds,
`UNAVAILABLE` needs a request above the physical stock (or a proven empty set), and a request in
between is `INDETERMINATE` (product-owner decision open).

Those five Inventory Reads admit Availability's call for the storefront workload. A person relayed
through Availability needs the same Inventory permissions as for calling the Read directly, and
without them gets `INDETERMINATE`.

**Not available in production.** Availability binds these two to an unavailable implementation
(`verticals/availability/shared/domain/availability-evidence-owners.ts`), so its Read decides only
`INDETERMINATE` and the edge answers the notice:

| Missing operation                                                                                      | Owner      |
| ------------------------------------------------------------------------------------------------------ | ---------- |
| Publish the exact selection meaning of a Catalog Selection, which Inventory's binding Read is keyed by | Catalog    |
| A production decision source for the `PURCHASE` eligibility evaluation, admitting Availability         | Assortment |

## Price

_The routes are implemented; no amount can be resolved yet_
([ADR-0035](../../../docs/adr/0035-display-price-before-a-cart.md),
[#895](https://github.com/TechsioCZ/ontos/issues/895)). Display on `B2C` only. A price is no Quotation,
reserves and commits nothing and is never an input to an Order. It needs no Cart, login or Guest
session.

**What is missing for an amount.** A Variant that has a Current price is answered `INDETERMINATE`
(`PRICE_TEMPORARILY_UNAVAILABLE`). A Variant without one is Pricing's own `NO_PRICE`.

| Missing                                                                                                                                                                                                                                                                        | Owner            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| Catalog's pricing-purpose equivalence needs a finite validity window (`verticals/catalog/src/api/pricing-purpose-equivalence.read.ts`, `finiteCurrentInterval`), and Pricing asks it for every priced line.                                                                    | Catalog, Pricing |
| Catalog states a window only for a configured selection with a scheduled Configuration successor (`verticals/catalog/src/persistence/catalog-selection-current-basis.ts`, `withScheduledConfigurationBoundary`). A plain Variant, which is what the storefront asks, has none. | Catalog          |

| Route                                                                                                    | Route key                   | Who                       |
| -------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------- |
| `GET products/{productId}?locale&variantId&quantity&unitId[&marketId]`                                   | `products.detail`           | anonymous visitor         |
| `GET retail-profiles/{profileId}/products/{productId}/price?locale&variantId&quantity&unitId[&marketId]` | `retail-product-price.read` | signed-in Retail customer |

`unitId` is the one the same Product detail states for the Variant (`variants[].unitId`). Only the
Variant's own Unit and an exact quantity Catalog need not round or convert are priced.

**Visibility first.** Both routes decide the public visibility exactly as Product detail does:
Assortment, then Catalog only for a disclosable Product, and only a recorded Variant. A signed-in
customer is therefore never priced for a Product the storefront shows nobody
(404 `PRODUCT_NOT_FOUND_OR_VISIBLE`; an unrecorded Variant is 400 `REQUEST_INVALID`).

**Composition** (`api/ingress/product-price.ts`). The edge holds no amount, currency or context:

1. Customer Context `storefront-purchasing-context`, as the storefront workload, for the Market
   Assortment decided. It decides the Purchase Currency and, on `B2C`, issues the one-request Guest
   context. Product detail asks once and shares it with availability.
2. Signed-in only: Customer Context `customer-purchasing-context`, as the customer, from that
   reference and the named Retail profile. It applies the profile's Current Market restrictions
   (`market-subject-restrictions-current`, its own facts): a Market they do not positively admit has no
   price. No restriction narrower than the profile's state, Channel and company is stored today.
3. Catalog `quantity-preparation`, as the storefront workload.
4. Pricing `current-pricing-decision`: as the storefront workload, or as the customer. Pricing then
   asks Customer Context, Catalog and Market Catalog as that same subject; for a customer that is
   [delegation](#delegating-a-signed-in-customer), which stays refused until an operator opts Pricing
   in by name.

```json
"price": {
  "authority": "DISPLAY_ONLY",
  "amount": "24.90",
  "currencyCode": "EUR",
  "evaluatedAt": "2026-12-01T12:00:00.000Z",
  "outcome": "PRICED",
  "quantity": "2",
  "taxBasis": "PRE_TAX",
  "unitId": "<unit>",
  "variantId": "<variant>"
}
```

The decision is asked for the instant Catalog assessed the quantity, within the context's validity, and
`evaluatedAt` is that instant. Pricing compares it with the instants its owners observe their facts, so
it answers `INDETERMINATE` while the clocks of the services and their databases disagree by more than
the time between those observations: keep them synchronised.

`amount` is the total of the asked quantity before Tax. Without `PRICED` there is no amount, currency
or time, never zero, an estimate or another subject's price.

| Pricing answer                                                    | `outcome`       | Notice                          |
| ----------------------------------------------------------------- | --------------- | ------------------------------- |
| `PRICE_RESOLVED`                                                  | `PRICED`        | none                            |
| `NO_APPLICABLE_PRICE`                                             | `NO_PRICE`      | `PRICE_NOT_APPLICABLE`          |
| `PRICING_CONFIGURATION_ERROR`                                     | `INDETERMINATE` | `PRICE_CONFIGURATION_ERROR`     |
| `PRICING_CONFLICT`, or Catalog cannot state the asked quantity    | `INDETERMINATE` | `PRICE_CONTEXT_CONFLICT`        |
| `PRICING_STALE`                                                   | `INDETERMINATE` | `PRICE_STALE`                   |
| `PRICING_INDETERMINATE`, no context, no answer, refusal or outage | `INDETERMINATE` | `PRICE_TEMPORARILY_UNAVAILABLE` |

The price gets three quarters of the route deadline and its failure never fails the answer. The
signed-in route refuses, instead of answering without an amount: a profile that is not the customer's
own (403 `PROFILE_ACCESS_DENIED`), a profile under reconciliation (409
`PROFILE_RECONCILIATION_REQUIRED`) and every session failure. A relay Shell refuses reads as
`INDETERMINATE`, and the edge log has `The price was not answered`.

**Not published.**

- **B2B price.** Which Products a business customer may see is an open product-owner question, so no
  `B2B` route or field states a price.
- **A customer with an assigned Price Group** gets no amount: resolving it needs a second hop ADR-0034
  refuses. It is never answered with the general price.
- **Price in the Product list, Tax, discounts as separate facts, Quotation.**

## Required owner registrations

| Receiver                       | Needed                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Public-path owners             | the declarations above; Tenant module active                                                                           |
| Customer-path owners           | `ontos.commerce.portal.better-auth.v1` registered for its own audience; portal capability and owner rule per operation |
| Commerce Customer Context      | _Implemented_ registration (`api/portal-auth/authentication-namespace-registry.ts:22`)                                 |
| Shell external-identity config | namespace deployment; per Tenant a `gateway-context` grant for the storefront Principal and each owner audience        |
| Storefront Principal workloads | `commerce.storefront-client`, and `core.identity-provider` so Shell can read the customer's Principal Auth Binding     |
| Availability and Inventory     | Availability's module credential and binding; both modules active in the Tenant; its Customer Configuration setting    |
| Commerce verification grants   | the storefront Principal per Tenant                                                                                    |
| Shell module bindings          | the edge's module credential, updated with every release                                                               |

## Responses

Success bodies contain only allowlisted fields mapped field by field from decoded owner
responses. Owner schemas are never re-exported, spread or passed through.

Errors are RFC 9457 Problem Details declared per route, with extensions `code`, `messageKey`,
`severity: "error"`, `retryable` and `correlationId`. The mapping from each owner outcome and
transport failure to a public code is exhaustive and typed; HTTP status alone never selects a code.
An unknown owner answer is the route's unavailable problem; a defect is a sanitized
`INTERNAL_ERROR`. Application authentication failure (`WWW-Authenticate: Bearer`) and customer
session failure (`WWW-Authenticate: OntosCustomerSession`) have different codes. Hidden and absent
resources give an identical response.

A composed product response is HTTP 200 only after every mandatory authority succeeded. A published
optional component then reports its own status with a notice
`{ code, component, severity, messageKey, retryable }`. A component whose owner is not published
cannot be requested.

Before the first route is published, a versioned inventory of routes, response fields, permissions
and error codes is committed in the edge contracts package or `app/docs`, and changes with them.

Actions require `Idempotency-Key` (428 without it) and are forwarded once, never retried by the
edge. The owner payload is a pure function of the public request and the verified context, with no
clock or random value, so the owner's request hash stays stable. Owner `invocationId`,
`resolution` and `retryCommand` pass through unchanged. `RESOLVE_COMMIT` is answered by
[resolving the change](#resolving-an-uncertain-change).

_Implemented_ for the saved address changes. A repeated key whose commit the owner stored answers
that original reply again; `ACTION_ALREADY_COMMITTED` is the owner's answer when it cannot.

## Resolving an uncertain change

_Implemented_ (#1423) for every published change. The storefront states the change again, with the
`Idempotency-Key` it sent it under, in a `POST` that changes nothing:

| Route (`POST /storefront/v1/...`)                                                 | `change.operation`                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `retail-profiles/{profileId}/change-resolutions` (`B2C`)                          | the seven address operations, `withdraw-consent`              |
| `counterparties/{counterpartyId}/profiles/{profileId}/change-resolutions` (`B2B`) | `add`, `update`, `remove`, `set-default-*`, `clear-default-*` |
| `counterparties/{counterpartyId}/access/change-resolutions` (`B2B`)               | `grant`, `revoke`                                             |

The body is `{ "idempotencyKey", "change": { "operation", "request", "addressId"?, "grantId"? } }`,
where `request` is the body the change was sent with. The address operations are `add`, `update`,
`remove`, `set-default-billing`, `set-default-delivery`, `clear-default-billing` and
`clear-default-delivery`; `update` and `remove` also name `addressId`, `revoke` names `grantId`.

The edge builds the owner payload with the same function as the change and asks the change's owner as
the customer, through that owner's governed Read:

| Read                                                   | Capability                                              | Portal roles that hold it        |
| ------------------------------------------------------ | ------------------------------------------------------- | -------------------------------- |
| `commerce.customer-context.api.customer-change-commit` | `commerce.customer-context.customer-change-commit.read` | Retail and Counterparty customer |
| `privacy.core.api.own-change-commit`                   | `privacy.core.own-change-commit.read`                   | Consent Subject                  |

Core checks that the owner's module is active for the Tenant, decides the capability, refuses a
module calling for someone and records Read evidence (metadata only). The owner pins the published
Actions and reads Core's record ([commit resolution](./ACTIONS.md#reconciliation)). The scope is
Core's idempotency identity: Tenant, company, customer Principal, Action and content. It is not
limited to the storefront that sent the change. The capability is not the change's own Permission:
a customer whose change Permission was revoked since still learns what happened to their change. No
delegation pair or schema change is added.

| Answer                                 | Meaning                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 200 `COMMITTED`, `retryCommand: false` | It happened. Read the Current state; send nothing.                                                |
| 200 `OPEN`, `retryCommand: true`       | No commit is recorded yet. Only now may the same request go again, with the same key and content. |
| 200 `REJECTED`, `retryCommand: false`  | Core refused it and changed nothing. No invocation id is stated.                                  |
| 404 `CUSTOMER_DATA_NOT_FOUND`          | No such change for this customer and content. It proves nothing about a commit.                   |
| 403 `PROFILE_ACCESS_DENIED`            | The portal role does not open the owner's Read.                                                   |
| 503 `CUSTOMER_DATA_UNAVAILABLE` or 504 | Unknown. Ask again later.                                                                         |

A resolution waits for the change's own transaction. `OPEN` may still be overtaken by that change
before the repeat arrives; Core then runs the handler once, whichever request gets there. A change
parked for approval, which only a direct owner request can propose, answers 503, not `REJECTED`: it
may still be approved.

## Caching

The edge caches no token decision, session, Permission, owner response or Current fact. Every
response is `Cache-Control: no-store`. Only verification keys and the admitted Composition are
cached by their existing mechanisms. Browser and CDN caching belongs to later storefront work and
needs an owner-declared validity first.

## Limits

Required configuration, with no unlimited default: maximum body bytes, page size, owner calls per
request, candidate pages scanned per product page, and route deadline. The request rate and the
concurrent requests per client have defaults, below. Size and authentication are checked before
buffering or decoding. A deadline cancels reads; after an Action was sent it yields the
unconfirmed-commit result. Reads may be retried only for a retryable outcome inside the same budget.
Managed keys have no provider rate limit (`apps/shell-super-app/api/auth/api-key-service.ts:250`).
Numbers are set from measurement before release. Token endpoint limits are Shell's, above.

### Request rate per client

_Implemented_ (`api/ingress/channel-concurrency.ts`).

- **Limit.** `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` is optional JSON
  `{ "requests": n, "windowSeconds": s }` and defaults to 300 requests in 5 seconds. It is a token
  bucket: a client may send `requests` at once and gets them back evenly over the window. A stated
  value that is not usable answers every route 503. There is no unlimited value. One value applies to
  every client; no client has its own.
- **Client.** As for requests in flight, below: the Tenant and Storefront Application of the verified
  access token. All visitors of a storefront share its allowance. Revocation is decided at Shell,
  after the request was counted, so a revoked but unexpired token still spends it. A request without
  a valid token is answered 401 and counts nothing; limit those at the ingress.
- **Order.** After token verification, before the in-flight slot, the module gate and any owner call.
  Every request with a valid token counts, whatever it is then answered; one the rate refuses does
  not.
- **Over the limit.** No module-state read and no owner call; 429 `REQUEST_LIMIT_EXCEEDED` with
  `retryable: true` and `Retry-After` in whole seconds until the client has a request again. Nothing
  of a change was forwarded, so it can be repeated with the same `Idempotency-Key`. The log has
  `Commerce storefront client request rate reached` beside the request record.
- **Per instance**, as the in-flight limit: N instances admit up to N times the rate between them,
  and a restart refills every bucket. It is no fleet-wide quota.
- **Memory.** One bucket for each application that has presented a verified token since the instance
  started.
- **Work behind one request.** The rate counts public requests, not owner calls; each route's owner
  attempts are bounded separately.
- **Not measured.** The default is a judgement, not a capacity figure.

### Requests in flight per client

_Implemented_ (`api/ingress/channel-concurrency.ts`). The product owner chose to limit this in the
edge, per instance, rather than in deployment ingress.

- **Limit.** `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` is optional and defaults to 32. A stated
  value that is not a positive whole number answers every route 503. There is no unlimited value.
- **Client.** The Tenant and Storefront Application of the verified access token. Its Principals,
  Selling Legal Entities, Channels and routes share one allowance; nothing else the caller states
  changes it. A request without a valid token takes no slot and is answered 401 even while a client
  is at its limit. Revocation is decided at Shell, inside the slot, so a revoked but unexpired token
  can occupy only its own client's slots, and only until it is refused.
- **Slot.** Taken after token verification, before the module gate and any owner call, and held until
  the edge has its answer. Success, refusal, defect, deadline and interruption give it back, and the
  route deadline bounds how long one is held.
- **Over the limit.** No module-state read and no owner call; 429 `REQUEST_LIMIT_EXCEEDED` with
  `retryable: true` and `Retry-After: 1`. Nothing waits in a queue. Nothing of a change was
  forwarded, so it can be repeated with the same `Idempotency-Key`. The log has
  `Commerce storefront client limit reached` beside the request record.
- **Per instance.** Each running process counts by itself: N instances admit up to N times the number
  between them, and a restart starts from zero. It is no fleet-wide quota.
- **Memory.** One counter for each client that has a request in flight, and none otherwise.
- **The number is not measured.** 32 is a conservative judgement: room for a storefront backend
  serving several visitors at once, while one application cannot queue unbounded work on the owners
  and their database connections. Set it from a load measurement before release.

## Correlation and redaction

Accept a bounded safe `x-correlation-id`, otherwise generate one; forward it with the trace context
to Shell and owners and return it. Per request record route key, client Principal, Tenant,
Storefront, Channel, actor kind, outcome code, status, latency, owner capability and Composition
revision.

_Implemented._ The trace context is that of the edge's request span, which continues a valid inbound
`traceparent` and otherwise starts a trace. Every Shell and owner call carries `traceparent` and the
trace identifier as `x-trace-id`, which Core records on an Action Invocation. The edge adds them to
its own outbound transport; the published owner clients are unchanged.

Core leaves the invocation of a refused or failed change open
([Actions](./ACTIONS.md)), so the owner's log is where its outcome is found. Under the request's
correlation and trace identifiers it holds `An Action request did not succeed`, with the invocation
and the failure tags and codes, and `An owner routine invocation failed`, with the routine key,
SQLSTATE and constraint. Neither holds a payload, argument, row, statement or reason text.

Core's data access events have no correlation field, so for each owner Read that reaches Core its
HTTP seam logs `A governed Read was served` or `A governed Read did not succeed` under the
correlation identifier, with the read key and, for the latter, the failure tags and codes
([Data access](./DATA_ACCESS.md#governed-read-lifecycle)). What runs inside a Read, a failed routine
included, logs under the same identifier.

A successful answer that states a notice or an unavailable section is recorded `PARTIAL`, with its
notice codes, not `SUCCESS`.

Never record or echo the client secret, access or gateway token, module key, session credential,
cookie, invitation proof, request or response body, address, or query values. Register
`authorization`, `x-api-key`, `ontos-customer-session`, `cookie` and `set-cookie` as redacted
headers. Unexpected edge defects log reason classes only, as the Symmy ingress does
(`apps/shell-super-app/api/index.ts`, `SymmyIngressDefectLive`). Shell and the owner processes on
these paths log the cause of an unexpected failure, Core's included, without what its failures state
([Errors](./ERRORS.md)): types, error codes, SQLSTATE and constraint, a failed query's parameterized
statement and stack frames, found by the correlation identifier. Outbox workers are not on a request
path and are not changed. A correlation ID grants no lookup.
