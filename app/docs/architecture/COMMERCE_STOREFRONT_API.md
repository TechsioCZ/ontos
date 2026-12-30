# Commerce Storefront API

Mechanics of the `commerce-storefront-api` channel edge. Boundaries are owned by
[Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md), rationale by
[ADR-0034](../../../docs/adr/0034-commerce-storefront-api-edge.md).

**Status: everything here is target design unless marked _Implemented_** (design accepted, open
domain decisions in ADR-0034; REST shape in
[ADR-0037](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md)). Published routes: `GET /storefront/v1/context`,
the anonymous [Product list, detail and Variant price and availability](#anonymous-product-list-and-detail),
the anonymous [Content reads](#content), and for a signed-in Retail customer
[`GET /storefront/v1/me`](#signed-in-customers-profiles), the profile, saved address reads and the seven saved
address changes under `/storefront/v1/retail-profiles/{profileId}`, its price, payment terms and the set and clear
of its payment term preference, and its own marketing [Consent](#own-marketing-consent) (the list,
`GET .../consents`, and the change, `PUT .../consents/{consentId}`), and for a signed-in Counterparty representative
[the same under `/storefront/v1/counterparties/{counterpartyId}`](#counterparty-routes), with access grants,
[invitations](#counterparty-invitations) (create, a new delivery, the detail read with its recorded delivery and revoke) and [payment terms](#payment-terms),
and for the signed-in customer an invitation was sent to,
[accepting it](#counterparty-invitations) (`PUT /storefront/v1/invitations/{invitationId}/acceptance`, `B2B`). The
statement of them is the HttpApi definition
`packages/commerce-storefront-api-contracts/src/storefront-api.ts` ([definition seam](#definition-seam)); what a
storefront backend needs is in
[Commerce Storefront API for storefront backends](./COMMERCE_STOREFRONT_API_CONSUMER.md).
Shell's side of [Storefront Client identity](#storefront-client-identity) is _Implemented_.
`path:line` references point at the existing mechanism being reused, relative to `app/`. Their line numbers were
last checked at revision `666edb33f7` and have not been checked again except where a section says otherwise; the file
and the named symbol are the anchor, a line may have moved.

The [ADR-0041 endpoint audit](./COMMERCE_STOREFRONT_ADR0041_AUDIT.md) records the current operation inventory, composition guarantees and verification evidence.

## Deployment shape

_Implemented_: the unit as an api-only MicroVertical with its module contract and deployment
topology, the `packages/commerce-storefront-api-contracts` error catalogue, Problem Details, notices,
request headers and HttpApi definition (`storefront-api.ts`), the ingress modules (`api/ingress/`), the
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

The edge imports workspace packages only (`packages/*`: the owners' `*-contracts` packages, `core-runtime`, for the
Core gate, the active Composition and logging, `shared-contracts` and `gateway-principal-verifier`), Effect and the
Modern.js libraries, never another vertical's source. `check-lean-core-dependencies` freezes module-to-module and package-to-module dependencies, so each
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
| Published Content and Content changes           | `content-contracts`                              |
| Gateway, external identity, access-token claims | existing `shared-contracts`                      |

Owner base paths come from the gateway answer, never from request data.

## Definition seam

_Implemented_ ([ADR-0037](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md)). The public API is one Effect
HttpApi, `StorefrontApi` in `packages/commerce-storefront-api-contracts/src/storefront-api.ts`, made of one
group file per route group in the same package. It is the only statement of the routes: path, method,
parameters, request and success schemas and declared problems. The edge (`shared/api.ts`) mounts the same
groups beside its readiness route, and its unit tests hold the two equal.

What HTTP has no place for is typed, with its vocabulary in `endpoint-facts.ts`: actors and Channels, the
Permission and owner operations, the error codes, the availability state and the owner issues it waits on, and the
composed tests that prove it. Each group declares its endpoints as one `const <group>Endpoints = [...] as const`,
adds them with `.add(...<group>Endpoints)` and states their facts in one group annotation,
`.annotateMerge(storefrontEndpoints(<group>Endpoints, { <endpoint>: facts, ... }))` from `annotations.ts`; a
missing or extra endpoint name is a type error. The facts sit on the group because the platform's API baseline
(`pnpm api:check`) accepts an endpoint only as a plain `HttpApiEndpoint.<method>(...)` declaration. The route key
is the OpenAPI `operationId`, `<group>.<endpoint>`. `readStorefrontEndpoints` reads the facts back for the consumer
route tables and the compatibility baseline (`baseline/storefront-v1.json`), and reports an endpoint without facts
or facts of no endpoint as a gap. The OpenAPI 3.1 document is generated from the definition, each operation with
its purpose as description and its facts as `x-ontos-*` extensions, and committed as `openapi/storefront-v1.json`.
The edge serves it at `/storefront/v1/openapi.json` and a Swagger UI, rendered by Effect's `HttpApiSwagger`, at
`/storefront/v1/docs`, both under the mount prefix and both public. The two routes are the
`StorefrontDocumentationApi` group of `openapi.ts`, which the document excludes; the edge's handlers answer them
from `storefrontDocumentationLive`, which builds the document and a private Swagger router once per runtime. Edge
unit tests fail when the committed document, baseline or consumer tables differ from the definition.
`UPDATE_STOREFRONT_OPENAPI=true` regenerates the OpenAPI document (`tests/unit/storefront-openapi.test.ts`);
`UPDATE_STOREFRONT_CONTRACT=true` regenerates the baseline (`tests/unit/contract-baseline.test.ts`) and the consumer
route table (`tests/unit/storefront-definition.test.ts`). Regeneration lives inside those tests; there is no script.

**What the document states of the request, and where.** The mounted API declares no request header and no security: the
edge admits a request itself before anything of it is decoded (`StorefrontChannelBoundary`), and a framework that decoded
the headers would answer a request the edge accepts today as another problem. The OpenAPI document states them
instead, generated from the header schemas of `request-headers.ts` and attached to the documented copy of the API only
(`src/openapi-request-headers.ts`). It declares `Ontos-Channel` (required), `traceparent` and `X-Correlation-Id`
(optional) on all 111 operations across 94 paths. It declares `Ontos-Customer-Session` on 80 routes (39 required,
41 optional), `Ontos-Guest-Session` (optional) on 17 routes including Cart and Checkout, `Idempotency-Key` on the
50 changes and `If-Match` on the 24 versioned changes. Header names are lower case. Every operation declares one
Bearer scheme, `components.securitySchemes.bearer`. The counts include the AKROS and N1 demo operations (see the
[ADR-0041 audit](./COMMERCE_STOREFRONT_ADR0041_AUDIT.md#demo-trunk-operations)). The two documentation routes are
tokenless and not operations of the document. Ten changes read an undeclared `If-Match` without comparing it as a
resource revision (a malformed one is `400`): `cart-changes.add`, `.repeat-order`, `.transfer`, `counterparty-access-change.grant` and
`.revoke`, `counterparty-address-book.add`, `retail-address-book.add`, `counterparty-invitation.create`, `invitation-acceptance.accept`,
`customer-enrollments.start`. `storefront-rest-conventions.test.ts` pins this list. What the
document still leaves out (the headers an error answer carries, the statuses a route can really answer, which
`Location` is readable, which change answers `Idempotent-Replayed`) is in the consumer page, [What the OpenAPI document
does not tell you](./COMMERCE_STOREFRONT_API_CONSUMER.md#what-the-openapi-document-does-not-tell-you).

**A second document.** The platform serves its own OpenAPI document of the whole edge at
`/commerce-storefront-api-api/openapi.json` (`modern.config.ts`, `bff.effect.openapi.path`). It is generated from the
mounted API, not from the committed one: its `info.title` is `Api`, it lists readiness and every route, and it states
no header and no security (`components.securitySchemes` is `{}`), as before the committed document gained them. It is
a plain router entry outside the HttpApi, so none of the edge's authentication runs for it: in the harness the readiness
test uses, a request without any `Authorization` answered `200`
([verification of 9 December 2026](../../../docs/storefront-rest-api-audit-verification.md), T4-8). Whether a
deployment's ingress forwards that path to the public internet cannot be decided from this repository. The committed
document is the statement of the API; this one is not.

**Route facts that are still listed by hand.** The edge's route table is read from the definition, and a route is
stated once. `channelRoutes` (`api/ingress/channel-routes.ts`) is built from the endpoint annotations (Channels, owner
operations and form) and holds only the owner attempt budgets of its own (`ownerAttemptsOf`, the routes that ask an
owner more or fewer times than they declare). Every `Location` is `storefrontLocation(routeKey, selectors)`
(`api/ingress/change-semantics.ts`): the path of the route's definition with its selectors filled, under the mount
prefix. Four places still list the groups by hand, because the tooling reads them as source or cannot infer one long
definition: `shared/api.ts` (one `.addHttpApi` per group; a single nested definition is too long for the compiler to
infer, TS7056; `storefront-openapi.test.ts` holds the mounted API equal to the definition), `api/index.ts` (the handler
layers between the `generated-governed-http-handler-layers` markers; no test of its own list was found), and
`vertical.manifest.ts` and `vertical.registration.ts` (`scripts/channel-ingress-boundary.mts` reads both as source;
`storefront-group-lists.test.ts` holds both equal to the definition). Each handler also repeats its `channels: [...]`
literal, because that boundary check requires it; the handler is refused when it is built if the literal differs from
the definition (`channel-route-table.test.ts`).

The ingress is its own governed seam (`scripts/channel-ingress-boundary.mts`, run by the module-entrypoint and
API boundary checks). A handler is exactly one of the gateway adapter's three forms (`publicRead`,
`customerRead`, `customerAction` in `api/ingress/channel-gateway.ts`), each with a typed `channels` declaration.
The check admits the seam only when every path starts with `/storefront/v<n>/`, a change method (POST, PUT, PATCH,
DELETE) is published only by a `write` entrypoint, the runtime serves no batch endpoint, and the unit imports no
database table or client, owner private source, or Core Action or Read runtime. `authenticated_principal` is
truthful: the edge decides no Permission; Shell delegation and the receiving owner do.

The gateway adapter holds the limits, token verification, module gate, application admission, session handoff,
owner credentials, problem mapping, correlation and redaction. The fourth gateway issuer (the token endpoint) is
Shell's. _Implemented_: the inventory check requires exactly the four issuers and that the token group is mounted
with its boundary.

## REST conventions

_Implemented_ for every published route.

- **Resources and methods.** `GET` reads; `POST` to a collection creates; `PUT` sets a resource the client names
  in full (a default address); `PATCH` changes some fields of one (a saved address); `DELETE` removes or clears
  one. A create answers `201` with `Location`, the path at which the storefront reads the created resource under
  the mount prefix; a `PUT` or `PATCH` answers `200` with the changed resource; a `DELETE` answers `204` with no
  body, also for a resource that is already gone, so a repeat never reads as a failure.
- **Revisions.** A read of a versioned resource (a profile, a saved address, the default addresses) answers
  `ETag`, one strong tag holding the owner's revision in quotes, for example `"3"`. A `PATCH`, `PUT` or `DELETE`
  of a versioned resource, and the set and clear of a payment term preference and a new delivery or the revoke of an
  invitation, need
  `If-Match` with that tag: without it the edge answers `428` `ACTION_REVISION_REQUIRED` before any owner is asked;
  a weak tag, a list or `*` is `400` `REQUEST_INVALID`; an owner revision other than the stated one is `412`
  `ACTION_REVISION_CONFLICT`. A changed versioned resource answers its new `ETag`. Lists, `me` and the context
  carry no `ETag`.
- **Idempotency.** Every `POST` except a question, and every `PUT`, `PATCH` and `DELETE`, needs `Idempotency-Key`
  (`428` `ACTION_IDEMPOTENCY_KEY_REQUIRED` without it); a `GET` takes none. Only `POST`, `PUT` and `PATCH` carry a
  JSON body. How a repeat is answered is in [Repeating a change](#repeating-a-change).
- **Questions** (_proposed_, [ADR-0037 amendment](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-questions-proposed)).
  A read whose input is free text a person typed is a `POST` of the whole question as one strict JSON body to a
  plural noun. It answers `200`, never `201` or `Location`, takes no `Idempotency-Key`, `ETag` or `If-Match`, and has
  no query string and no part of the question in its path. Only a `publicRead` in a `read` group may be one; the
  route table marks it `body: 'question'` (a read sent as `POST`). The four Search routes are the only
  questions; see [Search](#search).

**Where the shipped routes differ from these rules.** The interface is frozen as shipped
([ADR-0037, As built](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#as-built)); these
differences are held by `verticals/commerce-storefront-api/tests/unit/storefront-rest-conventions.test.ts`
(conventions) and `storefront-wire-characterization.test.ts` (answers), so a change of one shows as a failing test:

| Route                                                                                                    | What differs                                                                                                               |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `POST counterparties/{counterpartyId}/access-grants`                                                     | `201` and `Location` for every outcome, `ALREADY_ACTIVE` and `CONFLICT` included; the `Location` has only `DELETE`         |
| `POST …/addresses` (Retail and Counterparty)                                                             | `201` and `Location` also when the owner reused an address (`REUSED`)                                                      |
| `POST counterparties/{counterpartyId}/invitations`                                                       | a second success, `200` `ALREADY_PENDING`; `Location` without the `scope` query its read requires                          |
| `POST …/invitations/{invitationId}/deliveries`                                                           | `201` whose `Location` is the invitation (a delivery has no address), without `scope`                                      |
| `PUT invitations/{invitationId}/acceptance`                                                              | an event that carries a secret, spelled as a `PUT` on a singular sub-resource; `200`, no `Location`                        |
| `PUT retail-profiles/{profileId}/consents/{consentId}`                                                   | giving a Consent that is already given is `404`, not the same `200`; no read of one Consent, and the list has no `ETag`    |
| `PUT` and `DELETE …/payment-term-preference`                                                             | `If-Match` is the `ETag` of `GET …/payment-terms`, another URL's validator                                                 |
| `/me`, `/context`, `…/acceptance`, `…/payment-term-preference`, `…/default-addresses/{billing,delivery}` | singular nouns; `scope` is a required query selector of the invitation read, new delivery and revoke (it switches nothing) |
| Any path with a method it does not publish                                                               | the framework's empty `404` ([Request admission](#request-admission))                                                      |

## Storefront Client identity

_Implemented_ in Shell (`apps/shell-super-app/api/auth/storefront-client/`). Operator steps:
[Storefront Client credentials](../../../docs/runbooks/commerce-storefront-client-credentials.md).

### Credential and binding

A Storefront Client is a Tenant-scoped `service` Principal with a managed API key, using the create,
issue, rotate and status operations of Shell identity. `client_id` is the Principal ID;
`client_secret` is the API key. Rotation changes the secret and keeps `client_id`.

Storefront Registry owns the binding: one record per client Principal, with its Tenant, its Storefront
application and its Selling Legal Entities, a lifecycle (`ACTIVE`, then `REVOKED` for good) and an append-only
revision history that names the authenticated operator Principal of every change. The Actions
`register-storefront-client-binding` and `revoke-storefront-client-binding` change it, idempotently and fenced
on the observed revision. Allowed Channels, lifecycle and effective interval of the application stay Registry's own
answer per request. One client Principal has one binding, an application has at most one active client, and a
revoked Principal is never enrolled again: a new client is a new Principal.

Shell stores no binding. At the token endpoint, on every exchange that presents a token, and when it rechecks the
Storefront of a customer delegation, it asks Registry's `resolve-storefront-client-binding` Read, as the client
Principal: an assertion of that Principal's own current credential, relayed to the approved Registry release.
Tenant and Principal are the assertion's, never a request field, and nothing is cached. A Registry that cannot
answer is 503; a Principal Registry does not bind, or one without an active storefront-client workload, is refused as
unbound. A Principal that holds that workload while Registry refuses its Read is a misconfiguration, answered 503 with
its own non-secret log record, never as unbound.

Registry does not read Core, so its `register-storefront-client-binding` Action cannot check that the client is a
service Principal of the Tenant or that the Selling Legal Entities are the Tenant's. The operator command asks Core
about the Principal before recording; a Legal Entity that is not an active company of the Tenant is refused when the
token is issued and on every exchange.

Each bound Principal also needs active Core workload bindings for `commerce.storefront-client` and for
`commerce.storefront-registry.storefront-client`, the key that admits the one binding Read
(`packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts`). A client registered before the
lookup workload existed gets it by repeating `pnpm storefront:client register`.

A storefront client's API key is accepted **only** by the token endpoint. The direct API-key gateway
(Symmy and Payment relays included), the delegated gateway caller and the external-identity routes
refuse it with 403, so the secret cannot reach an owner or mint a customer context around the edge.
This token-only status does not come from the Registry record: it applies to any
Principal that holds, or ever held, a `commerce.storefront-client` workload binding. Binding rows
survive revocation, and Shell reads all of them for the Principal, as it already reads the registry
for registered-workload evidence; Core is unchanged. Such a Principal therefore also loses direct
calls to enrollment Actions. A failed read is 503, never an allow.

_Implemented_: outside the stage and local installers, an operator enrolls and ends a client with
`pnpm storefront:client`
([runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md#register-and-revoke-a-client)).
The command calls the Registry Action through Shell's API-key gateway as the operator, authenticated by the
operator's own managed API key, so the Registry record and the Core audit event name that Principal and no free
text. Core is a second owner's table, which Registry's transaction cannot write, so the Core workload bindings
are written afterwards over the administrative database identity, from the Registry answer: one transaction there
decides from Current facts, writes the bindings and records an audit event
(`core.identity.storefront-client-workloads.registered` or `.revoked`). It makes a client only of an active
`service` Principal that has no other workload, and binds the storefront workload only while that
Principal has no unrevoked API key: token-only status is permanent. Core's refusals are checked before anything
final is recorded in Registry.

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
Principal, not a module credential, principal kind `service`, a Storefront Registry binding of that Principal
(read for this request, see [Credential and binding](#credential-and-binding)), an active
`commerce.storefront-client` workload binding, a company that is in that binding and active in the Tenant, edge
module state allowing `read`, and an admitted Shell release containing the edge.
`validateAuthorizedLegalEntity` is not used: a workload on its own request selects no company
(`packages/core-runtime/src/access/enforcement/service.ts:1155`). Shell reads the binding from Storefront Registry
but does not ask it whether the application is current or which Channels it allows
(`apps/shell-super-app/api/auth/storefront-client/admission.ts`), so a suspended application still obtains tokens; the
edge refuses its requests.

### Token format and validation

The token is the existing Ed25519 gateway assertion (version 2), audience
`commerce-storefront-api`, lifetime 300 s
(`packages/shared-contracts/src/gateway-context.ts`), pinned to the admitted Composition revision
and target build. Its principal carries `authMethod: api_key`, the staff namespace, `tenantId`,
`principalId`, `legalEntityId`, `trustedStorefrontId = storefrontAppId` and
`trustedStorefrontResourceId = storefrontApplicationId`, both from the Registry binding read for the
exchange. The second tells apart two registrations of one application id; the schema admits it only
beside the first.

Only Shell sets `trustedStorefrontId`: Core accepts it solely from a verified gateway assertion
(`packages/core-runtime/src/auth/system-principal-context-provenance.ts:679`) and requires a Legal
Entity with it (`packages/core-runtime/src/actions/principal-context.ts:79`). That is why every
token names one Selling Legal Entity. Core rules are unchanged.

A staff-namespace assertion for this audience could otherwise come from another issuance path.
Therefore, all _Implemented_:

- the version 2 claims carry `tokenUse: storefront_client_access`, set only by the token endpoint's
  private issuance wrapper; the schema admits it only with this audience, `api_key`, a company, a
  Storefront and its registration;
- Shell refuses audience `commerce-storefront-api` on every other issuance path;
- the shared verifier's non-consuming `verifyAssertionClaims`
  (`packages/gateway-principal-verifier/src/server.ts`) returns `tokenUse`, and its `verify` and
  `verifyAndRedeem` refuse an assertion that carries it;
- Shell applies the same requirement when the token arrives as `channelClient` or `Assertion`.

Target for the edge: verify signature, issuer, audience, expiry, build and revision without
redeeming, and require version 2, no `act`, the claim, `api_key`, `legalEntityId` and
`trustedStorefrontId`. Every downstream assertion is redeemed once by its owner, except a storefront search read and
a module's repeatable read, which their receiver accepts again for a few seconds (ADR-0034). An API
key presented to the edge is refused.

### Revocation on the next request

Every authenticated request makes at least one Shell exchange carrying the token. _Implemented_:
each exchange, delegated or external, rechecks the key's enabled state and expiry, the Principal
binding, the client binding Storefront Registry holds (Principal, Tenant, `storefrontAppId`,
`storefrontApplicationId`, company), the active
workload binding, the company and edge module state. A dead credential answers
`authentication_required` (401), every other refusal `forbidden` (403), an unreadable fact 503. On
the customer route a 403 that refuses the calling workload or its deployment carries
`refusal: "workload"`, and the edge answers it as `AUTHORIZATION_UNAVAILABLE`, never as a refusal of
the customer. The edge then reads Current registration. So key revocation or rotation, Principal
suspension, workload revocation, module deactivation, application suspension and Channel withdrawal
all stop the next request. Individual access tokens are not revocable; their credential is.

The full recheck applies to the exchange that presents the access token. A later owner-to-owner hop
relays the delegated assertion and rechecks the credential only, as for any API-key
subject. A relayed customer is different: see
[Delegating a signed-in customer](#delegating-a-signed-in-customer).

## Request admission

_Implemented_: all steps. A public route ignores a presented customer session: it neither verifies nor
refuses it and answers as it does when none is presented. A customer route refuses a missing one.

1. Match a published route; anything else is 404 with no downstream call. That 404 is the framework's, also for a
   published path with another method (a `POST` to `/storefront/v1/products`): it has an empty body, no
   `Content-Type` and no `Allow`, so it is neither `application/problem+json` nor `405`
   (`tests/unit/commerce-storefront-api-readiness.test.ts` asserts the `404`; the empty body was probed on the harness
   that test uses, [verification of 9 December 2026](../../../docs/storefront-rest-api-audit-verification.md), T3-25,
   and not through a running Modern.js server).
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
5. A request that carries `Origin` is admitted only when that exact origin is in the Current answer's
   `allowedOrigins`; otherwise it is `403` `ORIGIN_NOT_ALLOWED` with no owner call and no CORS headers. An admitted
   one is answered with `Access-Control-Allow-Origin`, `Vary: Origin` and the exposed headers
   ([ADR-0039](../../../docs/adr/0039-storefront-access-is-allowlisted-by-registry-registration.md)). The server guard
   answers an `OPTIONS` preflight of a published path itself, for any well-formed origin.
6. On a customer route, verify `Ontos-Customer-Session`. A public route or a visitor's change (`publicAction`:
   `POST /storefront/v1/customer-enrollments`) does not verify it, and only the
   enrollment of an existing account hands it to the realm; a change of either kind needs `Idempotency-Key`.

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

The table above is the design of the first routes. The current statement is the authorization catalogue
(`topology/authorization-catalog.json`), which lists the edge as a caller of 14 operations: seven of the table's
(`current-storefront-application`, `market-bootstrap-resolution`, `current-payment-terms`, the two Assortment reads
and the two Catalog reads), and these seven that the table does not name. The two Market Catalog rows above are reads
Assortment makes among the owners; the catalogue does not list the edge as their caller. Each of the 14 also lists
`commerce.storefront-client` in `subjectWorkloads`, with `tenant` scope.

| Read key                                                      | `callers`                                              | `subject`  |
| ------------------------------------------------------------- | ------------------------------------------------------ | ---------- |
| `commerce.catalog.api.quantity-preparation`                   | `commerce-cart`, `commerce-customer-context`, the edge | `identity` |
| `commerce.availability.api.current-availability`              | the edge                                               | `rights`   |
| `commerce.pricing.api.current-pricing-decision`               | the edge                                               | `rights`   |
| `commerce.customer-context.api.storefront-purchasing-context` | the edge                                               | `rights`   |
| `commerce.content.api.published-content`                      | the edge                                               | `identity` |
| `commerce.content.api.published-content-set`                  | the edge                                               | `identity` |
| `commerce.content.api.content-changes`                        | the edge                                               | `identity` |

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
  or without `channelClient`. The edge is its production caller: `delegateCustomer` in
  `api/ingress/channel-gateway.ts` calls `issueExternalGatewayContext` (`:445`) once for each owner attempt of a
  customer route;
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
verification, per-Tenant audience grants and short-lived assertions bound this. A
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

| Route                                                            | Owner operation                         | Permission                         |
| ---------------------------------------------------------------- | --------------------------------------- | ---------------------------------- |
| `GET {p}`                                                        | `customer-profile-read`                 | `counterparty.profile.read`        |
| `GET {p}/addresses[/{addressId}]`                                | `saved-address-list`, `-detail`         | `counterparty.address_book.use`    |
| `GET {p}/default-addresses`                                      | `saved-address-defaults`                | `counterparty.address_book.use`    |
| `POST`, `PATCH`, `DELETE` under `{p}/addresses`, `PUT`, `DELETE` | the seven saved address Actions         | `counterparty.address_book.manage` |
| under `{p}/default-addresses/{billing,delivery}`                 |                                         |                                    |
| `GET access-grants`                                              | `counterparty-commerce-access-list`     | `counterparty.access.read`         |
| `POST access-grants`                                             | `grant-counterparty-commerce-access`    | `counterparty.access.manage`       |
| `DELETE access-grants/{grantId}`                                 | `counterparty-commerce-access-list`,    | `counterparty.access.read` and     |
|                                                                  | `revoke-counterparty-commerce-access`   | `counterparty.access.manage`       |
| `POST invitations`                                               | `create-counterparty-access-invitation` | `counterparty.access.manage`       |
| `POST invitations/{invitationId}/deliveries?scope=`              | `resend-counterparty-access-invitation` | `counterparty.access.manage`       |
| `GET invitations/{invitationId}?scope=`                          | `counterparty-access-invitation-read`   | `counterparty.access.read`         |
| `DELETE invitations/{invitationId}?scope=`                       | `revoke-counterparty-access-invitation` | `counterparty.access.manage`       |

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
- A grant takes `{ "principalId", "permission", "scope" }` and an edge-fixed reason, and answers `201` with
  `Location` and `{ "grant", "outcome" }`, `outcome` being the owner's `APPLIED`, `ALREADY_ACTIVE` or `CONFLICT`. The
  `201` and the `Location` are the same for all three: a grant that was already active or that conflicts with a stored
  grant is also answered as created (`counterparty-access-change-ingress.ts`, `answerGrant`;
  `storefront-wire-characterization.test.ts` pins it). Read `outcome`, not the status. The `Location` is the grant's
  path, at which only `DELETE` exists. Only customer-delegable permissions pass.
- A revoke names the grant in the path and sends no body and no `If-Match`. The edge first reads the owner's access
  list as the customer and states the grant exactly as listed: a grant the list does not name, unknown or another
  Counterparty's, is `404` `CUSTOMER_DATA_NOT_FOUND`. A revoked grant, also one revoked before, is `204`; the
  owner's `LAST_ADMIN_PROTECTED` is `403` `ACTION_PERMISSION_DENIED` and `SCOPE_MISMATCH` `404`
  `CUSTOMER_DATA_NOT_FOUND`; neither changes anything.
- `principalId` of a new colleague has no source here: it comes from the access list or from
  outside. A person who has no Principal yet is [invited](#counterparty-invitations).

#### Counterparty invitations

_Implemented_: inviting a person, sending the invitation again, reading it with the delivery the owner recorded and
revoking it (#326, #1405). Each change is one owner Action sent as the customer, and Customer Context decides whether the customer may administer the Counterparty in
that scope and delegate the permissions.

- **Create.** `POST invitations` takes `{ "contactPoint": { "contactPointId", "revision" }, "expiresAt",
  "permissions", "scope" }` and an edge-fixed reason. The edge states the one delivery the owner supports,
  `VERIFIED_CONTACT_POINT` to that Contact Point revision, and the expiry as the owner's canonical instant; a date
  that does not exist is `400` `REQUEST_INVALID` before any owner is asked. An invitation lives at most 7 days
  (Product Owner decision of 8 December 2026): Customer Context refuses an `expiresAt` that is not in the future, or
  that is more than 7 days from now, as `422` `ACTION_INVALID_INPUT` before it writes, and its database routine
  refuses the same. Customer Context asks Party Registry, as the customer, whether the contact belongs to the Counterparty's company
  ([delegation](#delegating-a-signed-in-customer)). A contact it does not tie, or one that is not a Current e-mail
  revision, is `422` `ACTION_INVALID_INPUT`, the same answer whatever the reason. A new invitation answers `201`
  with `Location` (the invitation's path), `ETag` and `{ "invitation", "notices", "outcome": "CREATED" }`. That
  `Location` has no query, while the read of the invitation requires `scope`: a client that follows it as it is sends a
  request the definition refuses (`400` `REQUEST_INVALID`, derived from the required query, not exercised) and has to
  add `?scope=` with the answered invitation's `scope`. `storefront-wire-characterization.test.ts` pins the `Location`
  without a query.
- **Already pending.** The owner matches a pending invitation by the Counterparty's purchasing profile and the
  delivery reference (the Contact Point revision) only, not by Permissions, scope or storefront. When one exists it
  creates nothing and the edge answers `200` with that invitation's `Location` and `ETag` and `outcome`
  `ALREADY_PENDING`. The invitation answered is the existing one, so its `permissions`, `scope` and `expiresAt` can
  differ from the request's, and it can have been made through another storefront or Counterparty-wide; a new
  delivery or a revoke of it names its own `scope`.
- **A new delivery.** `POST invitations/{invitationId}/deliveries?scope=COUNTERPARTY|STOREFRONT` with `If-Match`
  and no body sends the invitation again, with a new secret, to the stored contact, which Party Registry is asked
  about again. The invitation keeps its expiry. It answers `201` with the invitation's new `ETag` and `outcome`
  `RESENT` or `ALREADY_SENT`. A delivery has no address of its own, so `Location` names the invitation, without the
  `scope` query its read requires. The owner's `ALREADY_SENT` is not turned into `Idempotent-Replayed`.
- **Revoke.** `DELETE invitations/{invitationId}?scope=COUNTERPARTY|STOREFRONT` with `If-Match` answers `204`, also
  for an invitation already revoked; a claimed or expired one is refused. An invitation that the administered
  Counterparty does not have is `422` `ACTION_INVALID_INPUT`; one of a Counterparty that the customer does not
  administer is `403` `ACTION_PERMISSION_DENIED`.
- **What is answered.** `{ "invitationId", "permissions", "scope", "state", "revision", "createdAt", "expiresAt" }`.
  The claim proof, the delivery reference, the inviter and the reason stay with the owner.
- **Delivery is what the owner recorded, and never a delivery.** Every create, new delivery and read answer carries
  `delivery`: `{ "state", "observedAt" }`, the owner's record of the invitation's newest message (a new delivery
  replaces it; an earlier message's outcome states nothing of the later one). `state` is `NOT_OBSERVED` (nothing is
  recorded yet, with no `observedAt`), `NOT_SUBMITTED`, `PENDING`, `PROVIDER_ACCEPTED` (the provider took the message
  over, nothing more), `NOT_SENT`, `FAILED` or `UNCERTAIN`; `UNKNOWN` states only that the record could not be read
  just after a change was committed, and a read of the invitation answers it later. No state is a delivery: the owner
  records no provider delivery evidence, so every answer also carries the notice `INVITATION_DELIVERY_UNCONFIRMED`.
  Never in `delivery`: the recipient, the secret, the delivery reference, the provider or the codes behind a state.
- **Read.** `GET invitations/{invitationId}?scope=COUNTERPARTY|STOREFRONT` answers `200` with `ETag` (the revision for
  the `If-Match` of a new delivery or a revoke) and `{ "delivery", "invitation", "notices" }` to a customer who holds
  `counterparty.access.read` for the Counterparty in that scope. An invitation that does not exist, is another
  Counterparty's or lies outside the stated scope is `404` `CUSTOMER_DATA_NOT_FOUND`, the same answer for each; a
  customer who may not read the Counterparty's access is `403` `PROFILE_ACCESS_DENIED`. It is its own route
  (`counterparty-invitation-detail.read`), so that a storefront observes the delivery after the answer of a change.
- **Repeats.** No lookup covers invitations, so the owner Action answers a repeat itself
  ([Repeating a change](#repeating-a-change)): the same key and body answer the stored result again, without
  `Idempotent-Replayed`, and another body is `422` `ACTION_IDEMPOTENCY_CONFLICT`. The definition declares no
  `Idempotent-Replayed` on any invitation answer.
- **Contact Point ids** have no source here: no storefront route publishes them, so they come from outside.

_Implemented_: accepting an invitation as the signed-in customer it was sent to,
`PUT /storefront/v1/invitations/{invitationId}/acceptance` (`B2B`, product owner, 8 December 2026). The path is not
under `/counterparties/{id}`: the customer holds no Counterparty access before it succeeds, and may hold only a
Retail profile, which stays as it is. The storefront's claim page sends what the invitation link carried,
`{ "proofReference", "claimProof" }`, with an `Idempotency-Key`; the edge forwards it once to Customer Context's
`accept-counterparty-access-invitation` under the customer's own assertion and answers `200`
`{ "counterpartyId", "invitationId", "permissions", "scope" }`.

- Customer Context redeems the secret for the customer, compares the customer's own verified email address with the
  address the proof was released to, and runs its claim Action as the customer. Only missing Permissions are granted;
  other grants stay.
- Every invitation the secret does not open (unknown, revoked, used by someone else, wrong secret) is one `404`
  `INVITATION_NOT_FOUND`. Only with the right secret: `422` `INVITATION_EXPIRED`; `403`
  `INVITATION_EMAIL_UNVERIFIED` when the customer has no verified email address, or its verification expired
  (product owner, 8 December 2026, who also approved the Czech texts); `403` `INVITATION_RECIPIENT_MISMATCH` for another
  verified address. Attempts are throttled as the enrollment claim is (`429` `ACTION_RATE_LIMITED`), per customer and
  invitation, not per customer: the owner's counter is keyed by Tenant, company, invitation and claimant, and a customer
  has its own five attempts for every invitation it can name (see the accepted leftover below).
  Today the Commerce portal keeps no session for an account without a verified address, so such a customer is
  refused first with `401` `CUSTOMER_SESSION_EXPIRED`; `INVITATION_EMAIL_UNVERIFIED` is Customer Context's own check
  behind that, for a verification withdrawn while a request is under way.
- Both addresses are compared after trimming and lower-casing, the portal's own normalisation; no Unicode (NFC)
  normalisation is applied. An address written in another Unicode form therefore does not match, and the acceptance
  fails closed (`403` `INVITATION_RECIPIENT_MISMATCH`), never open.
- A Counterparty-wide invitation is accepted on any storefront of the inviting company, a storefront invitation
  only on its own storefront (`404` elsewhere).
- A signed-in person with no portal role in the inviting company yet may accept (product owner, 8 December 2026;
  [ADR-0034 amendment](../../../docs/adr/0034-commerce-storefront-api-edge.md)). For this route only, the edge asks
  Shell for a customer assertion restricted to this one owner operation; Shell then checks only that the company is
  active, not that the customer may select it, and every other route and owner refuses that assertion. The secret and
  the verified address still decide. The Product Owner signed off this operation-bound assertion on 8 December 2026
  (chat approval in the implementing session; a Product Owner sign-off, not an independent security audit).
- Accepting again with the same secret answers `200` with the same acceptance. Only the same request again under the
  Idempotency-Key whose claim committed is marked `Idempotent-Replayed`; the same acceptance under a new key is not.
  Two requests sent at the same time with the same secret both answer the acceptance: the one that lost the race
  finds the committed acceptance in the same transaction, and no failed attempt is counted.
- Same Idempotency-Key, different body (a deviation from [Repeating a change](#repeating-a-change), which
  compares the whole body first). The edge cannot hash the body before the owner call without keeping the secret, so
  the owner decides in this order: a body whose secret opens no invitation answers `404` `INVITATION_NOT_FOUND`; a
  verified secret of another invitation, under a key whose claim already committed, answers `422`
  `ACTION_IDEMPOTENCY_CONFLICT` before anything stays redeemed. A key whose first claim is still running (not yet
  committed) is caught only by Core's request-hash check on the claim, with the same `422`: the second invitation's
  secret then stays redeemed for this customer alone, unclaimed, and the customer completes it by accepting again
  under a new key.
- The secret is never logged, stored by the edge, answered or named in a problem.
- Accepted leftover: the throttle tells an existing invitation from an unknown one. Five wrong secrets for an
  existing invitation answer the neutral `404`; the sixth within 15 minutes, from the same customer for the same
  invitation, answers `429` (the owner counts the fifth failure and blocks the next attempt). An unknown invitation id
  answers `404` forever, because it returns before any attempt is recorded. The signal costs five attempts per customer
  and invitation and reveals only that an id exists, never its company or recipient. The ADR amendment says "per
  customer"; the counter is per customer and invitation
  ([verification of 9 December 2026](../../../docs/storefront-rest-api-audit-verification.md), T3-15).
- Module state (T3-16, fixed in `811b7c074a`): the route asks the claim Action's module-state gate
  (`ModuleEntrypointGateway`, the claim entrypoint) before it redeems the secret or writes the invitee's Core portal
  role, so a Tenant without an active Customer Context redeems nothing and admits nobody. The refusal is the one the
  route already answered (`ModuleStateDeniedError` → forbidden, `ModuleStateCheckUnavailableError` → unavailable, in
  `accept-counterparty-access-invitation-problems.ts`), so the wire answer did not change; the claim Action still runs
  its own check. Pinned by `counterparty-invitation-acceptance.test.ts`. The enrollment claim journey has the same shape
  as before the fix (audit L2-06) and is not changed. The edge's own module gate still checks only the edge's entrypoint.
- The answer states only the Permissions the public list can name: an owner Permission outside it is left out of
  `permissions`, and the acceptance still succeeds (`invitation-acceptance-ingress.ts`, `projectAcceptance`).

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
resolution of a purchase, which is not published. The read answers its revision as `ETag`, the `If-Match` of a
preference change; the body `revision` states the same number.

**Clearing the preference** (`DELETE retail-profiles/{profileId}/payment-term-preference`, `B2C`, with
`If-Match`, Permission `retail.settings.payment_term_preference.manage`). The edge first reads the entitlements as
the customer: a profile without a preference is already cleared and answers `204` without a change; a revision
other than `If-Match` is `412`. Only then is Customer Context's `change-retail-payment-term-preference` sent once,
and the owner Action answers a repeat itself.

**Setting the preference** (`PUT retail-profiles/{profileId}/payment-term-preference` `{ "paymentTermId" }`, `B2C`,
with `If-Match`, the same Permission). The edge reads the entitlements as the customer first: a term the profile
does not hold now is `422` `ACTION_INVALID_INPUT` before anything is sent, and a revision other than
`If-Match` is `412`, unless the term already is the preference: then the owner checks the revision itself. Customer
Context's `change-retail-payment-term-preference` is then sent once with `SET_PREFERENCE` and no instant; the owner
asks Payment Term Catalog, as the customer over the [relay](#delegating-a-signed-in-customer), for the Current
definition of the term. The answer is `200` `{ "outcome": "SET" | "UNCHANGED", "preference": { "paymentTermId",
"effectiveFrom" } }` with the new revision as `ETag`.

The set and the clear state no instant: Customer Context takes its own commit instant (a set of the term that is
already the open preference keeps it and answers `UNCHANGED`). So every repeat under the same Idempotency-Key is the
same content, and Core binds it to the first send: a repeat while the first send still runs waits for it, a repeat
of a refused change answers the recorded refusal, and a repeat of a committed set answers the saved reply, which the
edge marks `Idempotent-Replayed: true` when its revision is one the edge's own read already held. A repeat of a
committed clear finds no preference in the edge's read and answers `204` without asking the owner, so nothing tells a
clear's repeat apart: the definition declares no `Idempotent-Replayed` on the clear.

**What the edge decides itself here.** These two routes are the exception to "the owner decides a repeat": the edge
reads the held terms as the customer before it asks the owner about the key
(`api/ingress/retail-payment-term-preference-ingress.ts`, `answerSet` and `answerClear`), and answers from that read:

- a set of a term the profile does not hold is `422` `ACTION_INVALID_INPUT`, and a set whose `If-Match` is not the
  read's revision is `412` unless the term already is the preference;
- a clear is `412` when `If-Match` is not the read's revision, and `204` without any owner call when no preference is
  held, whatever the key was used for before (the wire test pins this and that it never carries `Idempotent-Replayed`);
- the replay marker of a set is inferred by the edge from revisions (`changed && state.revision <= held.state.revision`),
  not stated by the owner.

Read from the order of these checks (no test exercises them): a repeat of a committed set or clear after any later
change of the preference answers `412` (or, for a clear, `204`), not the saved reply; and the same key used for another
term is `412` or `ACTION_INVALID_INPUT`, not `ACTION_IDEMPOTENCY_CONFLICT`. The edge reads and then writes, so a change
that lands between the read and the send is decided by the owner alone. The `If-Match` of both routes is the `ETag` of
`GET …/payment-terms`, a validator of another URL, which is the convention of this API and not HTTP's own. These are
frozen deviations from ADR-0037 decision 4 (see
[As built](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#as-built)).

**No Retail profile can hold a payment term yet.** Customer Context's only Action that grants a payment term
entitlement, `change-customer-payment-terms`, takes Counterparty profiles only, and no staff or owner path grants one
to a Retail profile. Until one exists, every set answers `422` `ACTION_INVALID_INPUT` in production, and the read
lists no term. The composed test seeds the entitlement directly in Customer Context's store.

### Own marketing Consent

_Implemented_, by the Product Owner's order of 8 December 2026 ([#332](https://github.com/TechsioCZ/ontos/issues/332),
[#1412](https://github.com/TechsioCZ/ontos/issues/1412)). Route groups `retail-consents` (read) and
`retail-consent-change` (change), both `B2C`. Privacy owns both answers; the edge implements no Consent rule.

| Route                                                  | Owner operation                                      | Capability                          |
| ------------------------------------------------------ | ---------------------------------------------------- | ----------------------------------- |
| `GET retail-profiles/{profileId}/consents?language=`   | Privacy's Read `privacy.core.api.own-consents`       | `privacy.core.own-consent.read`     |
| `PUT retail-profiles/{profileId}/consents/{consentId}` | Privacy's Action `privacy.core.consent-self-service` | `privacy.core.consent.self-service` |

**Actor path.** The edge relays the signed-in customer to Privacy, the way it relays them to Customer Context.
Privacy refuses anyone but a customer signed in through a storefront: a support impersonation, a staff session or an
API key is denied. Privacy then asks Customer Context, as the customer, through the Shell pair of the
[ADR-0035 amendment](../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-privacy-to-customer-context).
Customer Context answers with the customer's own Active binding to the profile, its revision and the profile's
Party, while the binding holds `retail.consent.manage`. Privacy matches its Data Subjects of that Party itself, and
Party Registry is not asked. Both capabilities come from Privacy's portal role `privacy.core.consent-subject`, which
Customer Context assigns with each Retail binding activation and ends with it. Neither is the broad
`privacy.core.consent.read`. The Consent Self-Service Action authorizes through Customer Context only a change it
built itself from the customer's own request; a stated `CURRENT_PROFILE_BINDING` request stays unavailable to every
caller.

**Rollout.** A binding activated before Privacy's role was assigned at activation, or while no published release
carried Privacy's capabilities (Customer Context binds the customer without the role then), has no assignment. After
Privacy is released, an operator holding `commerce.customer-context.consent-portal-roles.assign` runs Customer
Context's Action `commerce.customer-context.assign-consent-portal-roles` per Selling Legal Entity, page by page
(`{ "limit": 1..100 }`, then `afterBindingId` from the previous answer's `nextAfterBindingId` until it is absent).
Each page assigns the role to the ACTIVE bindings listed under the source of their current activation, so ending
the activation ends it too, and a repeated page assigns nothing again. While Privacy is unreleased the page is
refused with `CONSENT_ROLE_UNRELEASED`.

**List.** One item per marketing scope of the customer's own Data Subjects, and one `NOT_GIVEN` item, revision `0`,
for each offered channel they have decided nothing on. Each item has `consentId`, `channel`, `purposeMeaning`,
`state` (`GIVEN`, `WITHDRAWN`, `NOT_GIVEN` or `UNRESOLVED`) and `revision`, plus `decisionId` and `effectiveAt` once
given or withdrawn. A Consent the customer refused is `NOT_GIVEN` with neither, exactly like one never decided. Where
the item can be given now, it also has the `notice` to show (`noticeId`, `language`, `wording`). Without `language`,
a Notice is shown only where the shop has it in one language. Every other own Consent (another purpose, or more than
a channel) is listed without `channel` and `notice` while it is `GIVEN` or `UNRESOLVED`, only to withdraw. An
`UNRESOLVED` Consent Privacy could not record a withdrawal for is not listed. `consentId` is an opaque id Privacy
derives from the scope; no Subject, Party, Controller, scope reference, scope dimension or evidence is published. A
foreign or unknown profile is `403` `PROFILE_ACCESS_DENIED`.

**Change.** `{ "state": "GIVEN", "noticeId" }` or `{ "state": "WITHDRAWN" }`, with `If-Match: "<revision>"` (the
`revision` of the item the list answered: the list carries no `ETag`, and there is no read of one Consent) and an
`Idempotency-Key`. The edge forwards it once with that key, and Privacy answers a repeat itself with the committed
answer. Privacy holds the scope and compares the revision again just before it appends, so of two changes made on one
revision exactly one is recorded and the other is `412`.

| Situation                                                               | Answer                           |
| ----------------------------------------------------------------------- | -------------------------------- |
| No `If-Match`                                                           | `428` `ACTION_REVISION_REQUIRED` |
| A revision Privacy no longer holds                                      | `412` `ACTION_REVISION_CONFLICT` |
| A give whose Notice is not the scope's current marketing Consent Notice | `422` `CONSENT_NOTICE_INVALID`   |
| A foreign, unknown, already given or not giveable scope                 | `404` `CONSENT_NOT_FOUND` alike  |
| A profile the customer is not bound to                                  | `403` `ACTION_PERMISSION_DENIED` |

A give records the Notice Provision of the Notice shown, in the same transaction as the decision, and the decision
cites it. A withdrawal cites the evidence of the decision it withdraws. The answer is
`{ "consentId", "decisionId", "effectiveAt", "state" }` with an `ETag`. Communications is not told and not changed.

That `ETag` is the edge's own figure, not Privacy's revision: Privacy's answer carries the decision only
(`decision`, `decisionId`, `effectiveAt`), so the edge answers the `If-Match` revision plus one
(`api/ingress/retail-consent-change-ingress.ts:52`). It is the owner's revision only if Privacy raised it by exactly one;
the edge reads no revision from Privacy. A repeat answered from Privacy's saved reply states the same tag again,
whatever has changed since. The route declares `Idempotent-Replayed` and never sends it, a repeat included
(`storefront-wire-characterization.test.ts`, "Retail consent change"). Giving a Consent that is already given is `404`
`CONSENT_NOT_FOUND`, not the same `200` a `PUT` would repeat: a give appends a decision with the Notice shown.

### Delegating a signed-in customer

_Implemented in Shell, dormant_ ([ADR-0035](../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md)).
No deployment grants it. Its published users are the signed-in [price](#price), the Retail
[payment term preference set](#payment-terms), the [invitation](#counterparty-invitations) create and new delivery,
and the customer's [own marketing Consent](#own-marketing-consent). The Product Owner signed off the three pairs of
8 December 2026 (Customer Context to Payment Term Catalog, Customer Context to Party Registry, Privacy to Customer
Context) on 8 December 2026, in a chat approval in the implementing session; that is a Product Owner sign-off, not an
independent security audit, and agents reviewed each lane's change. The 19 December 2026 Product Owner decision retains the narrow Pricing → Promotion pair. A static agent review
is recorded in [ADR-0035](../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md#amendment-19-december-2026-pricing-to-promotion),
including the Promotion Read's residual subject-binding risk. The required named security sign-off before production
release is still outstanding. Each pair stays off until the operator grants it under the ADR's release conditions.

An owner that calls another owner while serving a customer relays the customer assertion through
`POST /auth/delegated/gateway-context`. For a Commerce-namespace session subject, `Assertion` only,
Shell (`api/auth/gateway-delegation-external-session.ts`) requires, in this order:

1. The caller's own version 2 assertion with no `act`, `authMethod: session`, a Commerce session
   reference, no impersonator, `legalEntityId` and `trustedStorefrontId`, and `legalEntityScope:
   "subject"`.
2. A reviewed pair, in the admitted release: for a [display price](#price), `pricing` to
   `commerce-customer-context`, `catalog`, `commerce-market-catalog` or, when Promotion is installed, `promotion`
   (added in #1803/#1808 and retained by Q1 A on 19 December 2026: Pricing asks for the Current proof, offer-free
   calculations included; the `pricing-delegation-surface` test pins the receiving operations. The proof Read is
   `identity`, the issue Action is `rights`; the production release conditions in ADR-0035 still apply); for the
   [payment term preference set](#payment-terms) (ADR-0035 amendment of 8 December 2026),
   `commerce-customer-context` to `payment-term-catalog`, whose only operation admitting Customer Context is the
   Current read `current-payment-terms`; for an [invitation](#counterparty-invitations)'s contact,
   `commerce-customer-context` to `party-registry` (ADR-0035 amendment of 8 December 2026); for the customer's
   [own marketing Consent](#own-marketing-consent), `privacy` to `commerce-customer-context` (ADR-0035 amendment of
   8 December 2026). No other pair exists.
3. Exactly one `delegation-revalidate` grant for that Tenant with `targetAudience` equal to the
   destination and `sourceAudience` equal to the calling module: `"pricing"` for Pricing's pairs
   ([operator step](../../../docs/runbooks/commerce-storefront-client-credentials.md#display-price-pricing-to-customer-context-catalog-and-market-catalog)),
   `"commerce-customer-context"` for the Payment Term Catalog pair
   ([operator step](../../../docs/runbooks/commerce-storefront-client-credentials.md#payment-term-preference-customer-context-to-payment-term-catalog))
   and the Party Registry pair
   ([operator step](../../../docs/runbooks/commerce-storefront-client-credentials.md#invitation-contact-customer-context-to-party-registry)),
   and `"privacy"` for the Privacy pair
   ([operator step](../../../docs/runbooks/commerce-storefront-client-credentials.md#own-consent-privacy-to-customer-context)).
   A grant that names no source, or another source, admits no relay, so an unnamed grant left from an earlier
   release switches no pair on.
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
module in a test. Party Registry lets a relayed customer reach only `contact-point-counterparty-link`: its other
operations that admit Customer Context by identity alone (`counterparty-read`, `party-match`, `create-party`)
refuse a Commerce Portal session themselves.

For future purchase operations, [ADR-0041](../../../docs/adr/0041-storefront-principle-of-one-endpoint.md#customer-bound-purchase-composition)
requires independent fresh first-hop customer assertions from D24 where needed and exact owner-verified purchase
inputs. It does not expand the relay list or authorize a workload to substitute for a customer. The full Cart
purchase path is not yet built.

## Guest

A request without `Ontos-Customer-Session` is a Guest. Public routes need no Account, login or
Guest session. The edge sets no cookie and creates no Guest Principal; it keeps no Guest session or evidence of its own.
For the display price and the availability it forwards the reference of the context
Customer Context issues to the storefront ([Price](#price)). Without a Guest session that context is display-only and has a Guest-shaped subject whose references
are self-issued placeholders (`ccc:display-only:no-guest-session:…`, `ccc:display-only:no-owner-evidence:…`, in
`verticals/commerce-customer-context/src/services/storefront-purchasing-context.service.ts:64-69`): they name no Guest
session and no owner evidence, and the context is not an owner-verified Guest: Pricing and Availability resolve a
context whose subject only has the shape of a Guest
([ADR-0036](../../../docs/adr/0036-display-price-before-a-cart.md) sanctions it). Owner-protected anonymous operations
stay unpublished.

#### Guest session

The original public issuance route was retired in #2280. The remaining handling of existing references is described
below. [ADR-0037's 19 December amendment](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-19-december-2026-guest-continuity-and-purchase-operations)
records the target: the first Cart operation obtains or verifies Customer Context continuity internally (#1931/#1974),
without a public preparatory call. The Cart routes below adopt it.

#### The Cart routes and the Guest-or-customer form

The product owner ordered the Cart routes on 21 December 2026 (E29 #1906, #1974): `GET /carts/current`,
`POST /carts/current/lines`, `PATCH` and `DELETE /carts/current/lines/{lineId}` and
`POST /carts/current/price-confirmation`, each with the Market in the `marketId` query. Each is one request (ADR-0041): the edge composes the holder, Customer Context's purchase-purpose
context for exactly that candidate (`READ` for the Cart read, `PREPARE` for the change, each bound to the digest of the
canonical candidate text), the Cart's current revision, and the Cart operation. The browser never holds a context or a
Cart reference.

These routes are handled in the Guest-or-customer form (`guestOrCustomerRead`, `guestOrCustomerAction` in
`api/ingress/channel-gateway.ts`; actors `guest`, `retail`, `b2b`). A presented `Ontos-Customer-Session` is proven as for
every customer route and a session that is not usable is refused, never served as a Guest. A request without one is the
visitor's: a read without `Ontos-Guest-Session` holds no Cart (`NO_OPEN_CART`, nothing is issued or created); a change
issues or verifies the Guest continuity through Customer Context's `issue-guest-session` Action inside the request and
answers it as `guest` (`ISSUED`, `VERIFIED` or `REPLACED_NOT_CURRENT`). A Guest holds only `B2C`. A signed-in customer
is held under the one active Retail profile or Counterparty their person may use; a person with several is refused until
the owner decides how a subject is chosen.

A change answers `200` (`204` for the removal) with the new revision as `ETag`; a change of a held line, the removal and
the price confirmation need the revision in `If-Match` (`428` without it, `412` when it is stale). The answers state no
`Idempotent-Replayed`: the Cart Action answers a repeat itself. A Cart or Customer Context that cannot answer is
`CUSTOMER_DATA_UNAVAILABLE` (read) or `ACTION_SERVICE_UNAVAILABLE` (change, nothing committed), never an empty Cart or a
success; a rejected change is `ACTION_INVALID_INPUT` (`422`), which is also the caller's answer for a context that
cannot take a held voucher choice. The routes are `blocked-on-owner` in the route table until Customer Context's Market
eligibility and the Cart's checks with Assortment, Availability, Pricing and Tax are wired in production.

For a held whole-Cart Voucher, `GET /carts/current` can return `amounts.voucher` separately from the choice
identity. `APPLIED` states the exact positive discount and whether it includes Tax; `NOT_APPLIED` carries no
amount. The priced lines, net total and Tax already include its effect. Neither the edge nor the storefront
subtracts it a second time. Without a verified outcome, no saving is stated.

#### Checkout of the current Cart

A single public request represents one customer intent. `GET /checkouts/current` rechecks the held choices.
`PUT /checkouts/current/choices` replaces them. `POST /checkouts/current/price-consent` records consent to the
exact review shown and returns a fresh review. Only `POST /checkouts/current/submissions` can submit it. All three
changes require the Cart revision in `If-Match` and an `Idempotency-Key`. A changed price returns a review for
explicit consent, including when a component decreased or the total stayed the same.

`GET /checkouts/{cartId}/submissions/{submissionId}` recovers the named submission under fresh authority for its
original holder. A later Cart is irrelevant. The public submission reference is the review identifier. A
`SUBMITTED` result confirms local storage and closure. An order number requires the acceptance owner's result.
The [E33 verification record](../evidence/2091/README.md) lists the owner dependencies that block a live purchase.

#### Guest session continuity

- Customer Context owns session issuance. Checkout only accepts existing references.
- Variant price and availability are anonymous `B2C` routes under registered access (ADR-0039): a request with `Origin` is admitted only from a
  listed origin, the answer carries the CORS headers, and a preflight allows `Ontos-Guest-Session`.
- The storefront may send an existing reference in `Ontos-Guest-Session` when asking for Variant price,
  availability or both on a localized product detail. Cart and Checkout also accept the reference. The purchasing
  context then seals the session, lasts no longer than it, and Customer Context reads it again at every verification:
  Pricing's proof names the session and its evidence (`ccc:guest-session:…`, `ccc:guest-evidence:…`) with the record's
  revision. The price is still a display price.
- A malformed, unknown, expired or revoked reference, or one of another Tenant, company or Storefront, is
  `400 REQUEST_INVALID`. Customer Context not answering is not that refusal.
- Customer Context holds the record (Tenant, company, Storefront, session identity, issue, expiry and revocation time,
  revision; no personal data). `ONTOS_GUEST_SESSION_LIFETIME` sets the lifetime, and
  `commerce.customer-context.revoke-guest-session` revokes one; it has no Storefront route.

Public product routes answer the public visibility context, stated as `visibilityContext: "PUBLIC"`.
Like every public route they ignore a presented customer session (it neither changes the answer nor
is refused); customer-specific Assortment is not published in v1.

### Anonymous Product list and detail

_Implemented_ (`api/application/read-products.ts`, `B2C` only, route keys `products.list` and
`products.detail`). Both answer with the storefront token alone: no Account, login, Guest session or
cookie, and none is created. Responses carry allowlisted identity, `name`, `description`, locale,
notices and, on detail, the recorded active Variants (an empty list for a Product with none), each
with its identifier, the `unitId` its quantity is stated in and that Unit's `unitLabel`, and its `name`
in exactly the requested locale. Each of the last three is absent where Catalog holds none (no other
language is substituted). Where the listed Variants differ on Current Variant Axes whose values Catalog discloses, the
detail also states `variantAxes` (in Catalog's axis order: `axisId`, a `label` only where Catalog approved and granted
one for display in exactly the requested locale, and exactly the `values` the listed Variants carry, at least two,
each a `key` and its `items`) and each Variant's `axisValues` (its `key` on every axis). A value is disclosed only as
Search may publish it: with a current `VARIANT_AXIS_VALUE` grant for `DISPLAY` on every listed Variant, a Controlled
Attribute Value in effect and ACTIVE or RETIRED, and a measurement as its exact `amount` in the `unitId` its discovery
unit binding publishes (with that Unit's granted `unitLabel`), never the stored symbol; an axis of text is never
stated. A value only an unlisted Variant carries is never named, and the valid combinations are exactly those of the
listed Variants. A `key` is opaque: an HMAC of Catalog's own value identity under a key derived from
`ONTOS_STOREFRONT_CURSOR_KEY`, bound to the Tenant, Product and axis, the same on every request and in every locale. They carry no content, price or availability: those are the Variant routes
`GET products/{productId}/variants/{variantId}/availability` (`products.availability`,
[availability](#availability-of-a-variant)) and `.../price` (`products.price`, [display price](#price)), and
[Content](#content) has its own routes. A missing translation is the `PRODUCT_TRANSLATION_MISSING` notice; no other
language is substituted.

| Query                | Route                          | Meaning                                                           |
| -------------------- | ------------------------------ | ----------------------------------------------------------------- |
| `locale`             | both                           | required, matched exactly against stored Product texts            |
| `marketId`           | both                           | optional Market selector; Assortment and Market Catalog decide it |
| `limit`              | list                           | the most Products a page lists, 1 to 50, default 24               |
| `cursor`             | list                           | `nextCursor` of the previous page of the same request context     |
| `quantity`, `unitId` | Variant price and availability | required: the exact purchase asked about                          |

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
- **Provenance (#1421: which owner supplied a value).** Product detail, the Variant price and availability and the
  Retail price answer carry
  a `provenance` member: per component, the owner operation whose answer the value is, as in the route
  definition's `ownerOperations`. `product` is Catalog's `customer-product-detail` (the Product and Variant
  facts), `visibility` Assortment's `storefront-product-visibility`, `availability` Availability's
  `current-availability` and `price` Pricing's `current-pricing-decision`, or Catalog's
  `quantity-preparation` when Catalog found the asked quantity unpriceable. `availability` and `price` are
  named only when an owner stated a value: an unverified (`INDETERMINATE`) component has no entry, so an
  entry is never a claim about a default of the edge. Shape and meaning are the edge's own smallest
  reading of #1421; the issues define no shape.
- **Detail**: Assortment first (`storefront-product-visibility`), Catalog only for a disclosable
  Product. A hidden, absent, draft or retired Product answers the same 404
  `PRODUCT_NOT_FOUND_OR_VISIBLE`.
- **Page filling.** The edge's own design, changed on 2 December 2026 by decision AD-5 to complete-or-error and not
  confirmed by the product owner
  ([ADR-0034](../../../docs/adr/0034-commerce-storefront-api-edge.md#open-domain-decisions)). A page
  lists up to `limit` visible Products and carries `nextCursor` only when the edge found at least one
  more; the next page starts after the last listed one. No `nextCursor` means the end of the visible
  Products was reached at that read. A page is complete or there is none: it is full, or it is the
  proven last one, or the request is a declared error (scan budget below). Pages are separate Current reads, so a Product found behind a page may be gone when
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
  the page is not full, the whole request answers 503 `PRODUCT_DATA_UNAVAILABLE` (retryable, cs-CZ text
  "Informace o produktu se teď nepodařilo načíst. Zkuste to prosím znovu."), with no Product, no cursor
  and no count. The edge never returns a short or empty page that continues. A page that is not full is
  answered only when Catalog had no candidate left, so it is the last one and has no cursor. Which
  requests end in the error depends on the hidden candidates, so a Catalog that holds more than 200
  candidates in a row without enough visible Products to fill the page cannot be listed from there.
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
- **What the budget still reveals.** Nothing about the Products left out. A page is full, or the proven
  last one, or the request is the declared error above, so no page states how many candidates were not
  listed or that any were. What remains observable is that a request fails or succeeds, and its response
  time, which grows with the candidate pages read and the disclosable Products assessed (a hidden Product
  is not assessed by Catalog). A visitor can therefore tell that some stretch of the Catalog holds too few
  visible Products for the budget, not which Products or why. Where a request completes, the page is the
  page of a Catalog holding only the visible Products.
- **Cursor.** Its position is a Product id, the last listed one. The edge never passes it through: it is sealed with
  AES-256-GCM under
  `ONTOS_STOREFRONT_CURSOR_KEY`, bound to Tenant, storefront, Selling Legal Entity, Channel, locale
  and the stated `marketId`, and expires after 30 minutes. It also keeps the Market the traversal was
  decided for. A tampered, foreign, expired or no longer matching cursor is 400 `REQUEST_INVALID`; the
  storefront starts again from the first page. The edge keeps no state.
- **Failure.** Visibility that Assortment cannot verify, including no applicable rule at all and
  Assortment being unavailable, is 503 `ASSORTMENT_VERIFICATION_UNAVAILABLE`; unreadable Catalog facts
  or an unusable cursor key, or a list scan whose budget ends before a page is complete, are 503
  `PRODUCT_DATA_UNAVAILABLE`. A refused Market selector is 422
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
- Anonymous reads, browse contexts and Decision Evidence reach the Assortment policy tables through
  scoped owner routines. The policy Actions, their Current check and the configuration reads, as on
  `main`, query the tables directly, as do the closed Boundary Actions and reads.

### Staff administration of visibility rules

_Not part of D24._ #1412 asks for no staff screens before activation of D28 and #1422 asks for no
administrative functions, so the product owner moved this out (AD-7, 2 December 2026). The Rule and
Binding Actions are the ones `main` has: they write the Assortment policy tables directly, a Product or
Category selector is not proven against Catalog, and there is no `assortment-category-existence-v1`
read. The storefront routes only read policy; how a Tenant's rules are published is not delivered here.
The work (owner routines, local Currentness, existence proofs, `basisFingerprint`, the HTTP codec
repair and the composed test) is kept on the local branch `d24/assortment-policy-routines`.

Every anonymous request loads every current `SHARED` Binding of the company, so its cost grows with
the number of hide rules
([measured figures](../evidence/1412/acceptance.md#anonymous-list-with-many-hide-rules), taken with
the moved-out staff commands).

### Availability of a Variant

_Implemented_ (`api/ingress/product-availability.ts`, `GET products/{productId}/variants/{variantId}/availability`).
A request with `quantity` and `unitId` (the canonical Catalog Unit) asks Availability's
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

| Situation                                                                                                     | Answer                                                                                                          |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Availability's owner-verified Current decision about exactly the asked subject: supported                     | 200 `AVAILABLE`                                                                                                 |
| The same, with a Current shortage that is informational only                                                  | 200 `INDETERMINATE`, notice `AVAILABILITY_INDETERMINATE`, and `informationalOutcome` `UNAVAILABLE` (_Proposed_) |
| Availability answered `INDETERMINATE`, did not answer in time, refused or failed, or answered another subject | 200 `INDETERMINATE`, notice `AVAILABILITY_INDETERMINATE`                                                        |

This GET accepts only `INFORMATIONAL_ONLY`. An unexpected authority, including `CURRENT_EXACT_USE`, gives
`INDETERMINATE` without a shortage hint. The general mapping reserves `UNAVAILABLE` and
`PRODUCT_NOT_AVAILABLE` for a Current negative proven for the exact use. A purchase needs its own such decision.

An informational shortage and an outage both give `INDETERMINATE`. The edge sets `informationalOutcome` only
when Availability confirms a Current informational shortage for the exact subject. An outage gives neither
that hint nor an evaluation time. The field is **Proposed**. The Product Owner with D24 and D27 still needs
to decide whether an anonymous page may show it ([gap register](CHANNEL_PUBLICATION_GAPS.md)).
If it is refused, the field is removed.

Availability gets three quarters of the route deadline and its failure never fails the Product.
`evaluatedAt` is present only for an Availability decision. The value reserves nothing, promises no
date and is not a purchase permission; a later step has to ask again. The edge reads no Inventory,
Symmy or provider data and has no fallback. The client takes `unitId` from the Variant of the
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

Before those reads, Availability asks Catalog for the exact selection stock meaning of the asked
Selection, Unit and Quantity (`commerce.catalog.selection-stock-meaning`). For a plain Variant that
meaning is `catalog-variant:<variantId>`; a Package Option, configuration or Set composition has none
published, and a quantity the Variant's Unit rule would round, another Unit or a Selection that is no
longer sold is not stated. Each of those is `INDETERMINATE`. One request names up to 12 such items and
gets one answer for each, in the order asked; an item that is refused (`NOT_FOUND` for a Product the
Tenant does not have) or whose facts cannot be read (`UNAVAILABLE`) changes no other answer. The stock
of a listing therefore asks Catalog once before the Inventory reads and once more to verify, for every
12 Variants. If Catalog does not answer the whole request, each item is asked about alone.

Availability also asks Assortment, on every use, whether the exact Selection may be purchased
(`commerce.assortment.storefront-purchase-eligibility`). Assortment decides from its own `PURCHASE`
Rules and `SHARED` Bindings for the anonymous visitor of the verified `B2C` storefront; a `VISIBILITY`
rule never permits a purchase. Only its `ELIGIBLE` lets Availability claim `AVAILABLE` or
`UNAVAILABLE`. `INELIGIBLE`, no applicable or conflicting rules, a Selection that is not a plain
Current Variant and anything that cannot be verified are `INDETERMINATE`. A signed-in buyer and a
Cart, Checkout or Order use get no Assortment answer, so they are `INDETERMINATE` too. Until a company
has published a `PURCHASE` rule, its storefront therefore shows no availability.

## Content

_Implemented_ (`api/ingress/contents-ingress.ts`, `content-scope.ts`, `content-withholding.ts`), `B2C` only, anonymous:
published Content of D23, asked of Content's machine reads as the storefront workload. A read states one scope with
the optional `contentScope` (ADR-0037, [amendment of 11 December 2026](../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-of-11-december-2026-scoped-content-and-the-host-binding-read), #2231).

| Route                                                                           | Route key               | Content read            |
| ------------------------------------------------------------------------------- | ----------------------- | ----------------------- |
| `GET contents/{useKey}?language[&marketId&contentId&contentScope]`              | `contents.read`         | `published-content`     |
| `GET products/{productId}/contents/{useKey}?language[...]`                      | `contents.product-read` | `published-content`     |
| `GET products/{productId}/variants/{variantId}/contents/{useKey}?language[...]` | `contents.variant-read` | `published-content`     |
| `GET contents?[useKey&language&limit&cursor&marketId&contentScope]`             | `contents.list`         | `published-content-set` |
| `GET content-changes?after[&limit&marketId&contentScope]`                       | `contents.changes`      | `content-changes`       |

- **`contentScope`** is `TENANT`, `CHANNEL` or `STOREFRONT` and names a kind only. The Channel is the request's
  `Ontos-Channel` and the Storefront is the application of the verified token: a client sends neither, and an
  undeclared member (`storefrontAppId`, `channel`, `appId`) or a repeated or unknown `contentScope` is `400`
  `REQUEST_INVALID` before any owner is asked. Absent means `TENANT`, and the request, the owner call, the
  `tenant`-scoped assertion, the answer and the cursor are exactly those of v1.

  | `contentScope`   | Content's context              | Assertion                  | Reads                                                 |
  | ---------------- | ------------------------------ | -------------------------- | ----------------------------------------------------- |
  | absent, `TENANT` | `{}`                           | `tenant`                   | the Tenant's own selection                            |
  | `CHANNEL`        | `{ channel }`                  | `subject`                  | what is selected for the request's Channel            |
  | `STOREFRONT`     | `{ channel, storefrontAppId }` | `subject`, the token's app | what is selected for this application in that Channel |

  A scope reads its exact target only: a Channel never inherits the Tenant's selection nor a Storefront the
  Channel's, and nothing is answered with another scope's text when the asked one has none. The routes stay `B2C`:
  a `B2B` request of any scope is `403` `STOREFRONT_CHANNEL_FORBIDDEN` before an owner (Q4/B opens no `B2B` browse).

  On a point read the edge verifies the returned use, both subject references, Tenant, language, exact selection
  target and any requested Content id before checking embedded Products. Content written for a broader scope can be
  selected explicitly at this target. An inconsistent publication gives `503 CONTENT_UNAVAILABLE`.

- **Positions and cursors of a scope.** A `CHANNEL` or `STOREFRONT` list cursor is sealed with the scope and the
  Channel as well, so a cursor of another scope, Channel or Storefront is `400` `REQUEST_INVALID`; a Tenant cursor sealed
  before scopes existed still opens for the Tenant. Content's change position is the Tenant's bare counter and cannot tell
  one scope from another, so the edge hands a scoped position (`changePosition` of a page and of a point read,
  `nextPosition` and each change's `changePosition`) out as a whole number bound to the Tenant, application, company, scope and Channel; it opens
  only there, and a position of another Storefront (#2230, R8), another scope or a plain Tenant number is `400`
  `REQUEST_INVALID`. `after=0` starts a feed of any scope. Keep one cursor and one position for each scope. A Tenant
  position is the plain number it was.
- **A Storefront the owner no longer confirms.** A scoped list page or feed whose owner read is `404` is `403`
  `STOREFRONT_NOT_CURRENT`: stop serving that scope. A scoped point read the owner cannot select is the usual
  `CONTENT_NOT_FOUND`, which does not tell a missing selection from an unconfirmed Storefront. A Content outage is
  `503` `CONTENT_UNAVAILABLE` and never the Tenant's text.
- `useKey` is a slug of at most 120 characters (`about-us`); `language` a canonical BCP 47 tag (`cs-CZ`).
- **Product and Variant routes.** The Product is decided as Product detail decides it (Assortment, then Catalog):
  a Product the storefront does not show is `404` `PRODUCT_NOT_FOUND_OR_VISIBLE`, and a Variant route needs a
  recorded Variant of it.
- **Withholding.** Content states Catalog references without asking Catalog, so the edge withholds every unit of a
  text that names a Product or Variant the storefront's public visibility does not show: a block, a table row or
  column, the attribution, an SEO entry or the publisher is left out whole, and a media placement goes with its
  data block. The title unit cannot be left out, so a text whose title names a hidden Product is not answered. The
  Products a text names are asked of Assortment in batches within a fixed budget; one beyond the budget is not
  shown. Nothing tells that or how many units were withheld. Product Categories are not decided here and stay.
- **Images.** A published text read states `mediaPublicUse`: `ANSWERED` when Core Media answered, or `UNAVAILABLE`
  when it gave no answer and the text carries no public id. A media placement whose asset has a current public-use
  grant for the storefront's registered application, or for every application, also carries `publicId`. Core is asked
  about at most 100 distinct assets of one text, in placement order, so a placement beyond them carries none while the
  text still says `ANSWERED`. When the edge cannot establish the application it asks for no id at all. The image is
  `GET /core/media/public/<publicId>` on the Shell's API base and needs no credential
  ([Core Media](CORE_MEDIA.md#public-use-and-the-anonymous-route)). Without a `publicId` show the placement's text
  alternative; never build an address from `assetRef`. A revoked address answers `404` at once, so take the id from a
  fresh read. A withheld placement leaves the answer with its id.
- **Variant uses are not listed.** No owner states the Product of a Variant, so the edge cannot decide whether a
  Variant use is one the storefront shows; the list and the change feed leave every use about a Variant out (a Variant
  text is read through `contents.variant-read`, where the Product is in the path). A traversal that left such a use
  out never answers `complete: true`, on any page, and a consumer then drops no held use; the feed states no Variant
  selection change, so a consumer re-reads a Variant text it holds rather than wait for a signal. Uses about a hidden
  Product are left out as before and do not stop `complete`.
- **Cursor.** The list cursor is sealed like the Product cursor, bound to the request and its scope and carrying whether an earlier
  page left a Variant use out; `content-changes` pages by the feed position `after`.
- **A page can be short and still continue.** The edge drops withheld entries after the owner filled the page and does
  not refill it (`api/application/read-content.ts`, `answerList` and `answerChanges`), so a list page can hold fewer entries than
  `limit` and still carry `nextCursor`, and a changes page can hold fewer than `limit` with `complete: false`. The
  Products rule of a complete page or a `503` does not apply to Content. The shape is legal for the owner too (its
  set read may end a page early at its answer-size budget and says only `nextCursor` tells whether more remain), so
  a short page does not say that entries were withheld; nothing says why a page is short
  ([verification of 9 December 2026](../../../docs/storefront-rest-api-audit-verification.md), T3-10).
- **Failure.** Content that cannot be read is `503` `CONTENT_UNAVAILABLE`; a text not published for the use is
  `CONTENT_NOT_FOUND` and one not published in the asked language `CONTENT_LANGUAGE_MISSING`; a feed position the
  feed no longer holds is `CONTENT_CHANGES_RESTART_REQUIRED`.

## Localized pages

A B2C backend authenticates with OAuth 2.0 Client Credentials. Select the operation for the requested resource.

| Intent            | Example request                                                                      |
| ----------------- | ------------------------------------------------------------------------------------ |
| Product detail    | `GET /storefront/v1/products/%2Fprodukt%2Fvrtacka?host=obchod.example.cz`            |
| Published article | `GET /storefront/v1/contents/%2Fclanky%2Fo-nas?host=obchod.example.cz`               |
| Homepage          | `GET /storefront/v1/contents?host=obchod.example.cz&path=%2F&uses=TENANT%3Aabout-us` |

Each operation accepts its own selectors and returns only its declared resource type. A canonical path for a different type yields `UNKNOWN`.
A verified alias outside the resource namespace returns only a `REDIRECT` with its approved destination, disposition, language and revision.

The application operation in `api/application/read-page.ts` checks the current binding, selects the
language from Registry configuration and resolves market, disclosure and translations under one deadline.
It compares the binding snapshot across the Registry reads. A changed snapshot fails closed.
A public path is an alternate key on the existing product and content item routes. Encode it as one path
segment. A caller that knows the UUID or use key can supply that key directly with `host` and `language`.
Known content identities also require the exact `contentId` and `contentScope`. The edge checks the
Registry result against that identity before reading owner data. Without `host`, the catalog, content
and paginated collection contracts retain their original selectors and response formats.
The caller never needs to retrieve that reference from a discovery service.

The response carries the admitted host revision, indexing policy, market context and resource. It omits application identities and the host and language inventories. For a resolved market, a visible
product or article includes the localized representation. A homepage carries its canonical identity and up to 14 required scoped texts.
A product can include up to eight optional scoped notes. The product operation reuses the visible
product and its variants to verify those notes. A note that is not published, not in the language, or about something
the storefront does not show is left out and nothing is said about it. A note Content refuses with a configuration
conflict or a `422`, for example because the text is too large to answer, reaches the edge as `CONTENT_NOT_FOUND` and is
also left out without a notice, so a missing note alone does not prove that no text exists. When reading or verifying a
note fails in any other way, for example because Content is down, the note is left out and the product carries the
`OPTIONAL_CONTENT_UNAVAILABLE` notice once. The API answers `200` with the product. A [refusal by Shell or Content](CONTENT_HANDOFF.md#channel-and-storefront-reads-by-the-storefront-client)
applies across the page, including alternate and homepage checks. The edge drops all affected notes and any
homepage link that depends on a refused context. It withholds the page if required text is affected.
An ordinary `503` affects only its own read. Reads and optional destinations share the first three quarters of the route deadline. Completed notes keep
their order and text even if the links time out. The reference storefront omits missing notes without displaying the
API warning.

With an exact `variantId` and `quantity`, a canonical product with a known sales unit also includes
`purchase`. Pricing and Availability share one purchasing context and run concurrently.
Either can return its own unverified outcome. A missing unit leaves purchase information absent.
The canonical host and path and the verified translations come from Registry. Honor permanent and temporary
redirects separately. Unknown and hidden pages are indistinguishable. A withdrawal is `GONE`.
An incomplete alternate set has no entries. A failed mandatory read is a typed failure.
The limit is 51 owner attempts for a primary and eight alternatives, including up to two calls for
product links. A list can carry a URL on each localized product. A scoped text can carry up to 16
product destinations. If optional enrichment is unavailable, render a label without a link.

## Search

_Implemented_ (`api/ingress/search-ingress.ts`, `search-outcome-mapping.ts`): anonymous on `B2C` by default, and on `B2B`
the signed-in representative of one company. The routes are
mounted while the [Questions amendment](#rest-conventions) of ADR-0037 is proposed; the owner of ADR-0037 decides it.

| Route                     | Route key            | Commerce Search read            |
| ------------------------- | -------------------- | ------------------------------- |
| `POST product-searches`   | `search.list`        | `storefront-product-search`     |
| `POST searches`           | `search.full`        | `storefront-search`             |
| `POST search-suggestions` | `search.suggestions` | `storefront-search-suggestions` |
| `POST search-previews`    | `search.preview`     | `guest-preview`                 |

- **Admission and carrier.** Admission is that of every public read; Storefront Registry's Current application is
  asked first. Commerce Search is asked with the edge's delegated assertion: actor the edge, subject the
  storefront client Principal, `subjectWorkloads` `commerce.storefront-client`, the token's seller scope (ruling
  M-2 of #1599). There is no separate Guest enrollment.
- **Signed-in Retail discovery** (#1627). Every `B2C` question accepts `retail: { marketId, retailProfileId }`;
  `b2b` excludes it and `B2B` refuses it (`STOREFRONT_CHANNEL_FORBIDDEN`). The edge requires
  `Ontos-Customer-Session` on each such request, bypasses Guest sharing, and asks Customer Context for a fresh
  discovery proof under the customer credential. Search receives that proof and Market, not the session or a
  caller-selected principal, admits the profile again and answers only the Products Assortment discloses for it;
  Categories and Content stay public, and a question that asks for no Product discloses none. Search types Customer
  Context's denial of that admission (`SIGNED_IN_SELECTION_DENIED`), which is `PROFILE_ACCESS_DENIED`; its `403`
  stays the storefront's, `STOREFRONT_NOT_PERMITTED`. Both exchanges use the same generated request correlation. A
  session header alone does not select Retail. A body that names `retail`, even malformed, is a Retail question: the
  session is verified before the question is decoded, as on the listing. Failed admission never retries as Guest.
- **Business buyer** (#1626, #1627). On `B2B` every question carries `b2b: { counterpartyId, marketId }` and
  `Ontos-Customer-Session`; `B2B` has no Guest question and `b2b` is refused on `B2C` (`STOREFRONT_CHANNEL_FORBIDDEN`).
  Like Retail, the request bypasses Guest sharing (no shared Registry answer or storefront search read assertion,
  neither used nor filled), and the edge asks Customer Context for a fresh proof under the customer credential that
  the session acts for that company on this storefront and Market; a company the session does not hold is `403`
  `PROFILE_ACCESS_DENIED`. Search receives `b2b: { counterpartyId, discoveryProof, marketId }`, admits the buyer again
  and serves only that company's index; its `403` for a buyer is `PROFILE_ACCESS_DENIED`, never
  `STOREFRONT_NOT_PERMITTED`. No prices, so `b2b` excludes `retail`, a price range and a price order. A question takes
  3 owner attempts (Registry, proof, Search); a Full Search or suggestions route deployed with a Guest's 2 refuses a
  buyer as `STOREFRONT_CONFIGURATION_UNAVAILABLE` before the proof.
- **One-unit prices.** Only signed-in `search.list` accepts `retail.pricing: "one_unit"`. It requires no cursor,
  a complete page of 1–24 Products and at most 30 owner selections. At launch this limit applies before `filters.price`,
  even when the range would keep just one Product. Count only matches visible to this customer. Beyond the limit,
  price orders and ranges answer HTTP 413 `REQUEST_TOO_LARGE`, never a partial page or another order; the shop asks
  the shopper to narrow the search to sort or filter by price. Once the discovery proof is issued the edge reads
  the storefront and customer purchasing contexts beside Search and uses them only after Search verified the page.
  It then requests customer Pricing alternatives (`commerce.pricing.alternatives.read`), refreshes the discovery
  proof and repeats Search before release. This takes 8 owner attempts including
  Registry, versus a minimum of 3 for unpriced signed-in discovery, and 9 when the same question also asks `stock`.
  Each item's `prices[]` holds the released prices of its one price domain: the selections Search names relevant for
  its Product (`priceCohorts`, named on every priced answer), and of an `exactTarget` that choice alone (an exact
  choice Search did not name among them is refused, never priced from a sibling). Each entry states `variantId`,
  optional `packageId`, `quantity: "1"`, `unitId`, `amount`, `currencyCode`, `evaluatedAt` and `DISPLAY_ONLY`,
  `PRE_TAX`, `PRICED`. Missing prices never mean zero and establish no availability. Pricing answers each purchase:
  with its price, or in `noApplicablePrice` when it proved there is none for this customer. An absence is held to a
  price's instants (alternatives read schema version 2): proven within its own evaluation, proven again after the
  answer's cut when it was proven earlier, so the whole answer holds at one instant, and valid only until its own
  `nextApplicabilityBoundary`, the earliest of a price of its exact key starting, any other material of its proof
  changing, the customer context's `validTo` and the Catalog lease. An absence that cannot be confirmed at the cut
  makes the answer `unavailable`. A Product whose domain has no released price answers `prices: []` beside the priced
  ones, without `pricing`: Pricing proved none, or Catalog hands over no relevant choice to price. When the Pricing
  step alone releases no price, the edge answers the first verified observation's Products without `prices[]` and with
  `pricing: { state: "unavailable" }`, without the renewed observation, recorded as `PARTIAL` with a closed
  `partialReason` (`ontos_storefront_partial_total` by route and reason): Shell issued no Pricing grant to this edge
  (`pricing_grant_unavailable`), Pricing refused (`pricing_denied`, its 401/403), answered `incomplete`
  (`pricing_incomplete`), was out, answered `unavailable` or did not answer within its share of the deadline
  (`pricing_unavailable`; the share ends `PRICING_ANSWER_RESERVE_MILLIS`, 250 ms, before the read window, so the page
  can still be answered), or answered what does not pair with the purchases asked (`pricing_mismatch`: foreign,
  substituted or missing occurrences or another currency, possibly another customer's answer, logged at error level).
  A refusal and an outage give the same answer to the byte, headers included: no delay of Pricing's is kept. Every
  gate that decides which Products the customer sees held before Pricing was asked; a refused or failed discovery
  proof, storefront or customer purchasing context, Shell refusing the customer's own session, binding or company for
  Pricing, and Pricing's 400, 404, 409 or 422 (a request or profile problem) still refuse as before, and a price
  range, a price order or the Price facet range, which need the prices, answer `CUSTOMER_DATA_UNAVAILABLE`: a Price
  facet is never bounded from a partial set of prices.
- **Price range and price order** (E-PRICE-BASIS/A, #1687/#1696). Only that priced request accepts
  `filters.price` (`min`/`max`, inclusive) and `sort: PRICE_ASC | PRICE_DESC`; a Guest or unpriced one is
  `REQUEST_INVALID`. Search admits them only where the storefront's effective configuration offers them (a price
  sort in `allowedSorts`, the Price facet for a range) and names, per Product, its relevant selections
  (`MATCHING_SELECTIONS`: the Variants Core matched after every other condition; `STRICT_COMPATIBILITY` with an
  exact code match: that target; `PRODUCT_LEVEL`: all). What an item shows is what it is ordered and ranged by: after
  Pricing, the edge applies `orderRetailListingByPrice` of `@app/commerce-search-contracts` over each item's price
  domain without its selections Pricing proved have no price, so a Product's metric is the lowest price it shows,
  known only when they share one Unit and currency. A Product that shows no price has no minimum and is never priced
  at zero; the range and both orders use that same minimum over the complete answer; a Product without one is last in
  both orders and never matches a range, ties go by Product id, in every answer alike: where no Product shows a price,
  the order is by Product id and a range matches nothing. Every selection of every domain must have been answered by
  Pricing; minima in more than one Unit or currency are refused (`CUSTOMER_DATA_UNAVAILABLE`). A range answers
  `total` of what remains and counts its facet groups under it (see "Facet counts under live filters"). Search
  computes no price, and Core holds none. Search names the
  relevant Variants from the member keys Core matched. The Price facet setting admits the range and never turns the
  storefront's other facet counts off. Search says per priced answer whether the Price facet is offered
  (`retailPricing.priceFacet`: facets asked and the Price facet enabled, never merely a price sort); only then does
  the edge add to counted groups one `{ key: { kind: "price" }, kind: "range", min, max, currencyCode, unitId }` group
  (`retailPriceBounds`), so a range control can be drawn. `min` and `max` are the lowest and highest Product minimum
  of the complete answer before any price range, in the one basis they share, over exactly the prices each item shows;
  a Product that shows none is left out. It is the minimum the range and both orders compare, so choosing `min` to
  `max` as the range keeps every Product that shows a price. No Product showing a price, or minima in more than one
  basis, state no group, and the Products still answer. Beside a range the group still states the minima before
  it, so a range control keeps its bounds; an answer the range leaves empty states none. A priced question with no match answers empty results
  without asking Pricing; one with more matches than one priced page holds answers `REQUEST_TOO_LARGE` (not retryable:
  narrow the question), and so does one whose Products Catalog verified have more selections the customer may see than
  one priced batch holds (30): the Retail roster is read in full like any selection read, Catalog answers `too_many`
  from it before any price is read, Search (still within its pricing deadline and Catalog basis) releases the page
  without `retailPricing` and with `retailPricingDeclined: "TOO_MANY_SELECTIONS"`, and no Pricing is asked.
- **Offered orders and price policy** (#1687 E5-F16, #1767 I4-F05, #1768 I5-F09). Every listing answer states
  `sorts`: the storefront's effective `allowedSorts` a storefront may ask, in configured order (`runProductListing`).
  Search offers `PRICE_ASC` and `PRICE_DESC` only to a priced Retail question, and the edge drops them again when
  Pricing released no price (`pricing: unavailable`). Search also states its effective `priceAvailabilityPolicy` on
  every listing; the edge answers it as `metricScope` exactly when the question asked `retail.pricing` or `stock`.
- **Stock** (#1687, #1696, #1767; #874). B2C `stock: { marketId }` is asked on `search.list` and `search.full`,
  never with `b2b`, and with `retail` only in its Market. Search returns the Catalog roster of
  relevant non-package Variants and their Units, and keeps no stock. The edge reads Customer Context’s display
  purchasing context and asks Availability `current-availability-set` once per page. Each item’s `stock` carries a
  Product state (`IN_STOCK` if a Variant is, `OUT_OF_STOCK` if all are, else `UNKNOWN`) and per Variant a state and
  an amount in that Variant’s own Unit, never summed. A `filters.stock` filter (`inStock`, `minimum`) applies only
  over a complete answer (no `nextCursor`, `total` equal to `items`), with `total` the matches; otherwise it answers
  `REQUEST_TOO_LARGE`, as does a `too_many` roster or a page with more than 30 Variants. A complete faceted answer
  adds one `{ count, key: { kind: "stock" }, kind: "in_stock" }` group: the Products it would have with `inStock`
  added; under a stock filter its other groups are counted as _Facet counts under live filters_ says. When
  Availability is down the answer states `stock: { state: "unavailable" }` without item stock, or answers
  `PRODUCT_DATA_UNAVAILABLE` under a stock filter. `search.list` needs 9 owner attempts for a priced question that
  also asks stock (`listingQuestionOwnerAttempts`) and 8 for every other priced or stocked question; `search.full`
  needs 5 for a stocked question. Below that, only the questions that need more answer
  `STOREFRONT_CONFIGURATION_UNAVAILABLE`. Nothing is cached.
- **Stock beside prices** (#1767 §D.3, §D.4, §G; #1687 E5-F07). A signed-in `retail.pricing: "one_unit"` listing
  may also ask `stock`. Search names the stock roster from the priced Catalog roster, with the same policy as the price
  cohorts (`listingStockRoster`), so Catalog is asked once. Beside the renewed observation the edge asks Availability
  once, within the priced answer's window, in the Market's display purchasing context the pricing already issued for
  this request. Only a renewal that confirms the page releases that stock; otherwise it is dropped. One order of evaluation follows (`listing-live-filters.ts`): prices are paired with the whole verified
  page, then `filters.stock` keeps what passes (`stockedDomain`), and only then are the minimum, `filters.price` and a
  price order taken over what stayed. Under `MATCHING_SELECTIONS` a Product keeps only the Variant selections of its
  price domain whose own Variant passes; a package never passes, as Availability states stock per Variant in its own
  Unit; a Product with none left fails, and the item shows exactly the prices of what stayed. Under `PRODUCT_LEVEL` a
  Product passes when a Variant it lists passes and keeps its whole domain, so its minimum may be another Variant's,
  each price naming its own. UNKNOWN never passes; an unknown price never matches a range. An `exactTarget` keeps that
  choice alone under either policy, as the published `prices` promise: whether a Product-level policy should price an
  exact code hit by the whole Product (#1767 §D.4) is an open owner question, because it would change what the
  published `prices`, `filters.price` and price orders mean. A counted answer adds the in_stock group, counted like
  every other count (`inStockCount`): the Products the answer would have with `inStock` added, stock first, then the
  minimum and the range, never the returned page's stock states (under a stock filter, every Product of the answer).
  An Availability outage answers `stock: unavailable` without a stock filter and `PRODUCT_DATA_UNAVAILABLE` under one;
  a Pricing outage keeps the stock filter and answers `pricing: unavailable` only while Products remain.
- **Facet counts under live filters** (#1685 E3-F15, #1767 I4-F07, #1768 I5-F06, #1687 E5-F07). The customer's
  price range and stock filter narrow the complete answer at the edge, so Search's own counts, taken before them, never
  reach the answer. With `facets: true` the edge asks the first observation `metricFacets: "evaluate"`, and Search
  answers, for each counted value, the Products and relevant selections the answer would have with that value added
  (`query/metric-facet-hypotheses.ts`): one Core read of the page's own filters with the value added (OR inside a
  facet, AND across), in the page's snapshot and under the same Retail access, naming only Products of the page and
  their selections and stocked Variants by the same functions as the page (`retailPriceCohorts`,
  `listingStockRoster`). The edge counts each value with the same filters in the same order as the answer
  (`listing-metric-facets.ts`: exact choice, stock filter, minimum, range), leaves zero counts out, counts a selected
  value as `total`, and states groups it cannot count in `facets.uncounted` (values without numbers, never zero): a
  ticked group where another value could bring in a Product outside the page (Core's own prospective count exceeds
  `total`), a value whose exact target or stocked Variants differ from the page's, a measured range group, or a group
  whose reads do not fit the budget of `METRIC_FACET_READS_MAXIMUM` (24) Core reads per answer, spent group by group in
  counted order; the renewed observation reads none. A failed or moved read, a Product dropped at release or a page
  that is not complete names no hypotheses, and the groups answer `unavailable`. The reads make no owner call and keep
  nothing. Counts for a ticked group that would need Products beyond the one-page answer wait for priced paging.
- **Disclosure.** Search distinguishes the full observed Catalog receipt (one complete page of 1–30 Products)
  from the serving generation’s exact indexed inventory. Identified, signed-in Assortment must partition every
  observed Product exactly once into public inclusions and proven exclusions. Every inclusion must be indexed.
  Core checks the exact index and restricts facets, counts, matching, typo correction, ordering and cursors to
  approved IDs; `[]` admits nothing. Search rechecks before release and fails closed on missing or mismatched
  inventory, incomplete or stale evidence, or changed approval. Discovery alone grants no private visibility, B2B access or prices.
- **The question.** Every member of the question, filters, sort, `locale`, `limit` and `cursor` included, is in the
  body. The edge maps it member by member to Search's request (`locale` to `languageTag`, `limit` to `pageSize`)
  and checks it with Search's published codec before any Search credential is taken: a question Search would refuse
  is `400` `REQUEST_INVALID`. An undeclared body member is refused, never dropped.
- **The answer.** The edge projects Search's answer field by field to its own schemas (`items`, `nextCursor`,
  `total` only when exact); nothing of Search's contract is passed through. A question without searchable text is
  `200` `empty_query`; a group the Tenant or storefront turned off is its `disabled` state. A Full Search `results`
  answer states `groupOrder`, the three groups in the order the configuration it was computed under gives them (Products,
  Categories, Content by default; suggestions answer their groups as a list in that same order). It lists a disabled
  or empty group in its place, so it tells nothing the keyed groups do not. Only `results` carries it: the `200`
  `empty_query` answer and every refusal state no order. A Product listing is
  not `products.list`: that one is the unfiltered catalogue page, this one searches, filters, sorts and counts.
  An optional `exactTarget` names a uniquely resolved current Variant or Package Option. Never infer one from
  match reasons or substitute a different selection.
- Each hit carries a verified link or an explicit link-unavailable outcome. When Search supplies
  no destination evidence, the edge reports `TEMPORARILY_UNAVAILABLE`. Each group holds at most 24
  hits. An oversized group fails the request before any partial results reach the caller.
- **Failure.** A cursor of a result Search no longer serves is `409` `SEARCH_RESTART_REQUIRED`: start again from the
  first page. Search that does not answer, or answers what the edge cannot state, is `503` `SEARCH_UNAVAILABLE`
  (retryable, with the delay Search stated for its declared outage). Neither Problem repeats the question.
- **Preview** (#1772 I9; B2C Guest or Retail, B2B company). Signed-in requests bind the selection in the staff receipt and require its own session proof as for Full Search. A staff member with `commerce.search.preview.authorize` asks Commerce Search's `staff-preview-authorize` for one exact request and receives a single-use receipt that lives 30 seconds. The storefront backend sends that receipt with the same `executionNonce`, `revisionId`, `query`, `locale`, `limit` and `explain` to `POST search-previews`. The edge adds the storefront of the token, rebuilds Search's request member by member (`pageSize` only when `limit` is sent, `purpose` `empty_query` only for a blank query), and asks `guest-preview` on a fresh delegation, never the shared storefront search read (ADR-0034, amendment of 11 December 2026). The correlation id is generated as for every question; the receipt is sealed to the request, not to a correlation. Search's refusal of a used, expired or foreign receipt is `403` `STOREFRONT_NOT_PERMITTED`. The answer is `comparison` (each side's group order, Product ids and total), `explanation` (one Product on each side) or `empty_query`. Nothing is cached or kept, no shopper sees it, and the live configuration does not change. No staff surface hands a receipt to a storefront backend yet.
- **Privacy of the question.** The question appears nowhere but in the body: not in the path, the query string, a
  response header, a Problem, a span attribute or a log line. The correlation id of a question is always generated and
  an inbound `x-correlation-id` or trace context is ignored ([Correlation and redaction](#correlation-and-redaction)).

## Price

_Implemented_ ([ADR-0036](../../../docs/adr/0036-display-price-before-a-cart.md),
[#895](https://github.com/TechsioCZ/ontos/issues/895)). Display on `B2C` only. A price is no Quotation,
reserves and commits nothing and is never an input to an Order. It needs no Cart, login or Guest
session. An amount is answered only while Pricing holds a Current decision for a Catalog meaning that
states a finite validity ([Catalog's validity lease](#catalogs-validity-lease)).

### Catalog's validity lease

_Implemented_ (`pricingLeaseEnd` in `packages/catalog-selection-contracts/src/domain/catalog-quantity-handoff.ts`, which
Catalog's `pricing-purpose-equivalence` and quantity handoff reads share).
This is a rule of Catalog's owner contract, recorded here because Catalog has no document of its own for
it; the contract schema is `@app/catalog-selection-contracts/pricing-purpose-equivalence`. Pricing asks
Catalog's pricing-purpose equivalence for every priced line and needs a finite validity window for it.
Catalog states a window of its own only for a configured selection with a scheduled Configuration
successor (`verticals/catalog/src/persistence/catalog-selection-current-basis.ts`,
`withScheduledConfigurationBoundary`). For every other exact selection, a plain Variant being what the
storefront asks, Catalog states a **lease**: a validity that ends 5 to 10 minutes after the instant it
assessed the meaning, on a fixed five-minute grid, so that two reads of the same meaning state the same
end.

- **For every consumer.** The lease applies to every read of the pricing-purpose equivalence, not only the
  display price, and it is not limited to a display-only request. Pricing's owner final fence still
  replays Catalog before a decision is published; anything that trusts the stated end alone is not
  protected by it.
- **A decision of the user** (2 December 2026, chat): keep the lease and record it in Catalog's contract.
  No Catalog owner has reviewed it. **The Catalog owner must review it before release**; until then it is
  a proposed rule, and a Cart or Quotation must not use this read without that review
  ([ADR-0036](../../../docs/adr/0036-display-price-before-a-cart.md#consequences-and-residual-risk)).
- **Narrowing it** would need a display-only flag through Pricing's decision request, the Catalog read
  and their contracts.

| Route                                                                                                               | Route key                   | Who                       |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------- |
| `GET products/{productId}/variants/{variantId}/price?locale&quantity&unitId[&marketId]`                             | `products.price`            | anonymous visitor         |
| `GET retail-profiles/{profileId}/products/{productId}/variants/{variantId}/price?locale&quantity&unitId[&marketId]` | `retail-product-price.read` | signed-in Retail customer |

`unitId` is the one the Product detail states for the Variant (`variants[].unitId`). Only the
Variant's own Unit and an exact quantity Catalog need not round or convert are priced.

**Visibility first.** Both routes decide the public visibility exactly as Product detail does:
Assortment, then Catalog only for a disclosable Product, and only a recorded Variant. A signed-in
customer is therefore never priced for a Product the storefront shows nobody
(404 `PRODUCT_NOT_FOUND_OR_VISIBLE`; an unrecorded Variant is 400 `REQUEST_INVALID`).

**Composition** (`api/ingress/product-price.ts`). The edge holds no amount, currency or context:

1. Customer Context `storefront-purchasing-context`, as the storefront workload, for the Market
   Assortment decided. It decides the Purchase Currency and, on `B2C`, issues the display-only
   context of the request: valid for five minutes, bound to the Tenant, company, Storefront and Market,
   and, without `Ontos-Guest-Session`, no Guest session and no owner-verified Guest (its references are
   `ccc:display-only:…`); with one, the context is of that [Guest session](#guest-session).
2. Signed-in only: Customer Context `customer-purchasing-context`, as the customer, from that
   reference and the named Retail profile. It applies the profile's Current Market restrictions
   (`market-subject-restrictions-current`, its own facts): a Market they do not positively admit has no
   price. It decides the Purchase Currency again for the customer's own subject and refuses a
   currency the Current policy or the sealed Pricing support no longer allows. No restriction narrower than the profile's state, Channel and company is stored today.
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

The decision is asked for the instant Catalog assessed the quantity, within the context's validity.
`evaluatedAt` is the instant Pricing states it decided (its final evidence validation, an additive optional
field of its customer answer); an answer of a Pricing build that states none keeps the instant the decision
was asked for. Pricing compares that asked instant with the instants its owners observe their facts, so
it answers `INDETERMINATE` while the clocks of the services and their databases disagree by more than
the time between those observations: keep them synchronised.

`amount` is the total of the asked quantity before Tax. Without `PRICED` there is no amount, currency
or time, never zero, an estimate or another subject's price.

| Pricing answer                                                                                                                         | `outcome`             | Notice                          |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------- |
| `PRICE_RESOLVED`                                                                                                                       | `PRICED`              | none                            |
| `NO_APPLICABLE_PRICE`, or Catalog cannot price the asked quantity                                                                      | `NO_PRICE`            | `PRICE_NOT_APPLICABLE`          |
| `PRICING_CONFIGURATION_ERROR`                                                                                                          | `CONFIGURATION_ERROR` | `PRICE_CONFIGURATION_ERROR`     |
| `PRICING_CONFLICT`                                                                                                                     | `CONFLICT`            | `PRICE_CONTEXT_CONFLICT`        |
| `PRICING_STALE`                                                                                                                        | `STALE`               | `PRICE_STALE`                   |
| `PRICING_INDETERMINATE`, no context, no answer, refusal or outage, or Catalog cannot verify the quantity now (`UNVERIFIABLE`, `STALE`) | `INDETERMINATE`       | `PRICE_TEMPORARILY_UNAVAILABLE` |

The optional price call gets three quarters of the route deadline. A failed relay there leaves the price
`INDETERMINATE`, and the edge logs `The price was not answered`. The standalone signed-in route refuses
another customer's profile (403 `PROFILE_ACCESS_DENIED`), a profile under reconciliation (409
`PROFILE_RECONCILIATION_REQUIRED`) and session failures. A Pricing outage encountered through Customer Context gives
503 `AUTHORIZATION_UNAVAILABLE`. A disabled signed-in Pricing relay gives 503 `CUSTOMER_DATA_UNAVAILABLE`.

**Not published.**

- **B2B price.** Which Products a business customer may see is an open product-owner question, so no
  `B2B` route or field states a price.
- **A customer with an assigned Price Group** gets no amount: resolving it needs a second hop ADR-0035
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
responses. Owner schemas are never re-exported, spread or passed through. The Content schemas are the contracts
package's own (`packages/commerce-storefront-api-contracts/src/published-content/`, no `@app/content-contracts`
import); `verticals/commerce-storefront-api/tests/unit/content-owner-compatibility.test.ts` is the guard: it runs what
Content's owner emits through the real Content routes and fails when the public form differs from the committed
contract, so an owner change cannot silently change the REST contract.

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

The HttpApi definition, with its endpoint annotations, is the versioned statement of the routes, response fields,
permissions and error codes ([definition seam](#definition-seam)).

Changes are forwarded once, never retried by the edge. The owner payload is a pure function of the public request
and the verified context, so the owner's request hash stays stable. Owner `invocationId`, `resolution` and
`retryCommand` pass through unchanged.

## Repeating a change

_Implemented_ (`api/ingress/change-semantics.ts`, ADR-0037 decision 4). A storefront that got no answer sends the
same request again with the same `Idempotency-Key`. The edge stores nothing; it decides per request from what the
owner answers. Before the nine saved address and Counterparty access Actions (16 routes), it asks Customer Context's
`customer-change-commit` Read, as the customer, what is recorded for that key and the content exactly as it is sent:

| Owner's record                  | Answer                                                                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None for this key and content   | The change is forwarded, once.                                                                                                                                                                                              |
| `COMMITTED` or `REJECTED`       | The change is forwarded; Core answers the saved reply or recorded refusal without running it, and the edge marks the answer `Idempotent-Replayed: true`. A reply older than Core keeps is `409` `ACTION_ALREADY_COMMITTED`. |
| `OPEN` (no commit recorded yet) | Forwarded again under the same key; a first send still running holds the owner's invocation lock, so the repeat waits for it.                                                                                               |
| The same key with another body  | `422` `ACTION_IDEMPOTENCY_CONFLICT`, without running anything.                                                                                                                                                              |
| The record cannot be read       | Refused (`503` `ACTION_SERVICE_UNAVAILABLE`, or the owner's `400`, `401`, `403`, `429`); the change is never forwarded on an unknown record.                                                                                |

A versioned change whose `If-Match` no longer matches is `412` `ACTION_REVISION_CONFLICT`, unless the record is a
refusal: the repeat of a change the owner recorded as refused keeps the owner's `409` `ACTION_REVISION_CONFLICT`
(`owner-outcome-mapping.ts`, `restChangeCause`; `change-semantics.test.ts`), so the first send of one stale change
answers `412` and its repeat `409`.

**Which routes ask the owner first, and which can say "repeat".** Of the 24 change routes listed below, the lookup covers 16.
Replay marking differs for the other eight. This table excludes Cart, Checkout and demo changes.

| Change routes                                                                          | Lookup | `Idempotent-Replayed: true`                                                                |
| -------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------ |
| The 16 saved address and access routes (Retail 7, Counterparty 9)                      | yes    | when the owner's record is `COMMITTED` or `REJECTED`, set before the change is forwarded   |
| `invitation-acceptance.accept`                                                         | no     | only when the owner's outcome is `REPLAYED`                                                |
| `customer-enrollments.start`                                                           | no     | only when the realm answers `replayed` (a repeat of this key, answered `200` `EXISTING`)   |
| `retail-payment-term-preference.set`                                                   | no     | inferred by the edge from revisions ([Payment terms](#payment-terms))                      |
| Invitation create, new delivery and revoke, and `retail-payment-term-preference.clear` | no     | never; the definition declares none                                                        |
| `retail-consent-change.change`                                                         | no     | never, though the definition declares it ([Own marketing Consent](#own-marketing-consent)) |

So 16 of the 24 routes are marked by the owner's record, three more by an owner signal or an edge inference, and five
never. Where there is no lookup the owner Action answers a repeat from its own idempotency (its saved reply, its
recorded refusal, or `ACTION_ALREADY_COMMITTED`) and the answer carries no `Idempotent-Replayed`. The same key with
another body is `422` `ACTION_IDEMPOTENCY_CONFLICT` where the owner Action answers it (`restChangeCause` maps the
owner's conflict to `422`), which is not the case on the preference routes, whose edge read answers first
([Payment terms](#payment-terms)), nor on the acceptance, which orders its checks differently
([Counterparty invitations](#counterparty-invitations)).

The limits of "answers its original outcome":

- **The marker is set before the forward.** `Idempotent-Replayed` is added once the lookup finds the change recorded,
  and the change is forwarded afterwards, so a forward that ends in `429`, `503`, `ACTION_COMMIT_UNCONFIRMED` or a
  deadline answers with `Idempotent-Replayed: true` although nothing was replayed in that answer
  (`change-semantics.ts`, `repeatOrForwardChange`; pinned by `storefront-wire-characterization.test.ts`, "frozen:
  T3-30"). The marker also rides on problem answers: `409` `ACTION_ALREADY_COMMITTED` and a restated refusal carry it.
- **A reply Core no longer keeps** answers `409` `ACTION_ALREADY_COMMITTED` with the marker, not the original outcome
  (the table above; `change-semantics.test.ts`).
- **The key is scoped to one owner Action.** Core finds a repeat by Tenant, Action, Principal and key
  (`packages/core-runtime/src/actions/repository.ts`, `resolveIdempotentInvocation`), so "the same key with another body
  is `422`" holds within one Action. A key reused on another route is a new change, not a conflict.
- **A deadline before the change counts as sent** answers `504` `ACTION_SERVICE_UNAVAILABLE` without `retryable`
  (`owner-outcome-mapping.ts`, `mapOwnerDeadline`, `action_not_sent`), although repeating with the same key is the
  recovery. The lookup of the 16 routes, and the pre-reads of the preference routes, run before the change is marked
  sent, so a slow one ends in this answer; the wire test pins a deadline after a recorded lookup as `504` with the
  marker.

A commit the owner cannot confirm is `503` `ACTION_COMMIT_UNCONFIRMED` with `resolution: "RETRY_READ"` and
`retryCommand: true`: send the same request again with the same key, or read the Current state. The
`customer-change-commit` Read is opened by the Retail and Counterparty customer portal roles
(`commerce.customer-context.customer-change-commit.read`); its scope is Core's idempotency identity (Tenant, company,
customer Principal, Action and content), not limited to the storefront that sent the change.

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

**Missing configuration.** A missing or unusable deployment value (a route's entry of
`ONTOS_STOREFRONT_ROUTE_LIMITS`, the module credential, the Shell gateway URL, the Commerce Portal URL or a
client limit) answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` (a `proposed` code), not
`AUTHORIZATION_UNAVAILABLE`, which means an authority could not be asked. The limits of a route are read with
that request, so a missing or unusable entry fails only the route it belongs to; another route, Product
reads included, keeps serving. A missing or unparsable `ONTOS_STOREFRONT_ROUTE_LIMITS` document, and the two
client-wide limits below, fail every route.

### Request rate per client

_Implemented_ (`api/ingress/channel-concurrency.ts`).

- **Limit.** `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` is optional JSON
  `{ "requests": n, "windowSeconds": s }` and defaults to 300 requests in 5 seconds. It is a token
  bucket: a client may send `requests` at once and gets them back evenly over the window. A stated
  value that is not usable answers every route 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`, because the value
  is client-wide. There is no unlimited value. One value applies to every client; no client has its own.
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
  value that is not a positive whole number answers every route 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`,
  because the value is client-wide. There is no unlimited value.
  `ONTOS_STOREFRONT_CLIENT_LIMITS` may name single clients (Tenant and Storefront Application) with their
  own in-flight limit and request rate, such as the dedicated client of the Search capacity job; every
  other client keeps the defaults.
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

## Owner limits and `Retry-After`

An owner that limits or cannot serve a request states the delay as `retryAfterSeconds` in its declared problem, as the
Shell's throttle does; the generated owner clients drop response headers, so a header alone reaches nobody. The edge
answers that delay, in whole seconds and at least 1, as `Retry-After` on a 429 (`REQUEST_LIMIT_EXCEEDED`,
`ACTION_RATE_LIMITED`) and on a 503 whose answer says `retryable: true`. A delay that is missing, negative or not a
finite number is not stated, a final refusal states none, and no delay is part of the public body. Customer Context's
consumer views declare the member on their 503 and on the access Action 429 (optional, so every existing answer stays
valid); no owner states a delay yet, and an owner that declares a 429 on a Read or on another Action adds the same
optional member to that problem.

## Correlation and redaction

Accept a bounded safe `x-correlation-id`, otherwise generate one; forward it with the trace context
to Shell and owners and return it. A question ([Search](#search)) keeps nothing the caller sent beside its body: its
correlation id is always generated and its request span starts a new trace, so a storefront cannot copy the question
into a header that travels on. The route table's `body: 'question'` decides it (`channelRouteBody` in
`api/ingress/channel-routes.ts`). Per request record route key, client Principal, Tenant,
Storefront, Channel, actor kind, outcome code, status, latency, owner capability and Composition
revision.

_Implemented._ The edge's request span continues a valid inbound `traceparent` and otherwise
starts a trace. For Shell and owner calls, the edge uses the nearest span that allows propagation,
skipping disabled spans. Its transport preserves an explicit `traceparent` and supplies one when
absent. It also sends the propagating span's trace identifier as `x-trace-id`, which Core records
on an Action Invocation. Without a propagating span, the edge adds neither header.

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
notice codes, not `SUCCESS`. The record's `status` is the status the response carries, which the definition chose for
the answer: an invitation create that finds a pending invitation answers and is recorded `200`, a created one `201`
(`api/ingress/channel-gateway.ts`, where the record is written from the response;
`tests/unit/channel-telemetry-status.test.ts`).

Never record or echo the client secret, access or gateway token, module key, session credential,
cookie, invitation proof, request or response body, address, or query values. Register
`authorization`, `x-api-key`, `ontos-customer-session`, `cookie` and `set-cookie` as redacted
headers. Unexpected edge defects log reason classes only, as the Symmy ingress does
(`apps/shell-super-app/api/index.ts`, `SymmyIngressDefectLive`). Shell and the owner processes on
these paths log the cause of an unexpected failure, Core's included, without what its failures state
([Errors](./ERRORS.md)): types, error codes, SQLSTATE and constraint, a failed query's parameterized
statement and stack frames, found by the correlation identifier. Outbox workers are not on a request
path and are not changed. A correlation ID grants no lookup.
