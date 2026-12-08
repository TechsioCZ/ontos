---
status: accepted
---

# ADR-0037: The Storefront API is standard REST defined by Effect HttpApi

> **Status, 7 December 2026.** `accepted`: approved by the user as Product Owner on 7 December 2026 (chat
> instruction in the implementing session: "yes, create the ADR and mark it as accepted"; nothing is posted on
> GitHub). Partially supersedes [ADR-0034](0034-commerce-storefront-api-edge.md): only its rule that a dedicated
> channel-ingress generator is the only way to add a public route.

A storefront backend is the only system outside OntOS that this decision concerns. It connects through a standard
REST API whose routes, fields, headers, errors and access facts are stated once, in Effect HttpApi definitions in
code. The REST surface, its OpenAPI document and its documentation are artifacts derived from that definition,
never written or kept by hand. Inside OntOS nothing about the transport changes: the edge still reaches the owners
through Shell-issued assertions and their Reads and Actions.

## Context

The first Storefront API ([D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412), merged on 6 December 2026)
was already built on HttpApi, but it mixed in remote-procedure shapes: removals as `POST …/removal`, defaults set
through verbs, availability and price switched on by query selectors of the Product detail, and separate routes to
ask what happened to an unconfirmed change. The HttpApi groups were emitted by the `scaffold:channel-ingress`
generator from command-line flags, and the routes were repeated by hand in `route-inventory.ts` and in the
documentation. Content (D23) had no storefront route at all, and Counterparty invitations (D22 delivery) only an
unmounted draft. The owners' Reads and Actions (`POST /reads/<name>`, `POST /<module>/actions/<name>`) are the
platform's internal transport and were never meant for a storefront.

## Decision

1. **One definition.** The Effect HttpApi definition in `packages/commerce-storefront-api-contracts` is the only
   statement of the Storefront API. Facts HTTP has no place for (actors, Channels, owner operations, error codes,
   acceptance rows) are typed annotations on the endpoint. The OpenAPI 3.1 document (served and committed, with a
   test that fails on drift), the Swagger documentation (`HttpApiSwagger`, public), the compatibility baseline and
   the consumer route tables are generated from it. `route-inventory.ts` and the `scaffold:channel-ingress`
   generator are removed.
2. **Standard REST.** Plural nouns, ids in the path, no verbs. `GET` reads, `POST` creates on the collection (`201`
   with `Location`), `PATCH` changes part, `PUT` sets, `DELETE` removes (`204`). An operation that is not create,
   change or delete becomes a sub-resource that is created (a resend is a new `deliveries` item). Revisions travel
   in `ETag` / `If-Match` (`412` when stale, `428` when missing). Errors are `application/problem+json` with the
   existing stable codes.
3. **A token on every request.** The storefront obtains an OAuth 2.0 Client Credentials token from Shell's token
   endpoint (ADR-0034) and sends `Authorization: Bearer` on every request; a signed-in customer's session travels
   in its own header on customer routes only.
4. **Retry is a repeat.** Every change carries `Idempotency-Key`. A storefront that did not get an answer repeats
   the same request with the same key. The edge first asks the owner whether that change is recorded: a recorded
   change answers its original outcome (`Idempotent-Replayed: true`) and the same key with another body `422`. A
   change the owner never recorded, or holds open with no commit yet, is sent under the same key; the owner's
   idempotency runs it at most once, and a repeat that meets a first send still running waits for it. The
   `change-resolutions` routes are removed.
   Invitation acceptance deviates (8 December 2026): the body carries the invitation secret, which the edge never
   hashes or keeps, so the owner checks the secret before the key and a reused key with another body is a `404` or
   a `422` ([Counterparty invitations](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#counterparty-invitations)).
5. **Only the outside connection changes.** The storefront reaches only the token endpoint and `/storefront/v1`;
   its credential is refused by Shell's gateway issuance and by every owner. The edge keeps calling owners with a
   Shell-issued assertion per call. The internal endpoints of D22 Communications, D23 Content and every other
   module, Symmy's own integration API and provider callbacks are not part of this decision.
6. **`/v1` is rewritten in place.** No storefront called the merged routes and no deployment served them, so the
   new definition replaces them under `/storefront/v1` without a second version or a transition period.
7. **Which routes exist.** Every route a storefront needs whose owner capability exists on `main` is defined,
   including published Content, Counterparty invitations, the Retail payment-term preference and Retail consents
   (the last answer the owner's refusal until Privacy wires its authority). An operation without a real owner
   capability has no route and is listed as waiting on its owner.

## Considered options

1. **Keep the generator as the source.** Rejected: a route would be stated in command-line flags, the HttpApi it
   emits and a hand-kept inventory, three places that drift.
2. **Make the owners REST as well, so the storefront token authorizes owner calls directly.** Rejected: owners would
   either trust the edge without proof of the caller, or every owner module would have to accept the storefront
   token, a security rewrite of all of them. The internal hop is what keeps each owner deciding for itself who is
   asking.
3. **Publish a `/v2` beside `/v1`.** Rejected: nothing depended on `/v1`.

## Consequences

- The Storefront API is REST while the modules inside keep `/reads` and `/actions`. A module that later moves to
  REST does so through its own generators, not through this edge.
- A route change is a change of the HttpApi definition and shows up in the committed OpenAPI document, which
  review sees.
- A Product page asks up to three resources (Product, price, availability) where one request answered before.
