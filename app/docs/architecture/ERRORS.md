# Effect Error and HTTP Contracts

This document defines the error contract from backend Effect programs, through HTTP, into generated Backend for Frontend (BFF) clients and frontend feature code.

Governed context, read denial/evidence, and isolation failures follow [Governed Data Access and Operation Scope](./DATA_ACCESS.md). Context or authorization uncertainty is a declared retryable `503`; business handlers and adapters must not receive database executors or leak database/SpiceDB diagnostics.

## Non-Negotiable Rules

- Model every expected failure as a tagged, typed Effect error.
- Model BFF contracts with Effect HttpApi and declare each endpoint's input, success, and error schemas.
- Declare every public backend error in the BFF endpoint's Effect Schema error contract.
- Assign every declared public error its semantically correct HTTP status with the Effect HttpApi schema annotation.
- Implement handlers as Effect programs that fail with declared errors. Do not hand-build error `Response` objects.
- Serialize HTTP errors as RFC 9457 Problem Details using `application/problem+json`.
- Derive the BFF client from the same contract. The client must decode declared backend failures back into its typed Effect error channel.
- Keep client transport and response-decoding failures typed as well.
- Handle typed client failures exhaustively in route or feature code before mapping them to a UI state.

An endpoint is incomplete when any path can return an undeclared error shape, an incorrect status, a thrown expected error, or an untyped Promise rejection.

## Backend Error Flow

Use this flow for every backend request:

```text
typed domain/infrastructure error
  → exhaustive endpoint mapping
  → declared public Effect error schema + status
  → RFC 9457 HTTP response
  → generated client decoding
  → typed client Effect error
  → feature/UI-state mapping
```

Internal domain and infrastructure errors may be more detailed than the public contract. Map them at the BFF endpoint to the smallest useful public error union. Never expose secrets, stack traces, internal identifiers, authorization details, or persistence errors.

Module entrypoint failures from [Module Entrypoints and Tenant State](./MODULE_ENTRYPOINTS.md) remain typed and sanitized across every boundary. A definite tenant-state denial normally maps to a declared `403`; an unavailable/indeterminate gate check maps to a declared retryable `503`. Frontend integrations must handle both explicitly before any private implementation or remote is loaded.

Shell composition uses `401` for a missing session, `409` when legal-entity selection is required, `403` for definite module/resource denial, `404` for safely undiscoverable targets, retryable `503` for catalog/state/context/authorization/provider uncertainty, and a redacted declared `500` only after logging an unexpected Effect cause. HTTP status and Problem Details `status` must match.

Unexpected defects are not expected failures. At the outer HTTP seam, log the full Effect cause with correlation context, then convert it to a declared, non-sensitive typed `InternalServerError` with status `500`. No defect may escape as an unstructured backend response.

A runtime process on a storefront request path is the one exception: a log must not carry sensitive values there, so it installs `redactingRuntimeLoggers` (`@app/core-runtime/observability/runtime-loggers`) with `Logger.layer`, which also keeps the values bound to a failed database query out of Drizzle's query error message. Of a cause, and of a failure object given to a log call, it writes only the error types, identifiers such as an error code, SQLSTATE and constraint, the parameterized statement of a failed database query, stack frames and the same of what the failure wraps. It writes no message, reason text, other property or thrown value, so diagnose such a failure from those facts and the correlation context. Text a log call states itself and its annotations are written as given: put no request value, failure message or printed cause in them. Every other process writes the full cause, and any message a defect carries is printed as written, so do not build one from a request value.

Generated Action BFF endpoints must also map the complete Core Action error union. `ActionPolicyDenied` carries a stable Policy reason code and safe human-readable reason, but Core deliberately assigns no HTTP status: the endpoint maps the Policy's declared semantics to the correct public Problem Details schema, such as `403` for authorization-like denial, `409` for current-state conflict, or `422` for semantic ineligibility. `ActionPolicyEvaluationError` represents a sanitized evaluator defect or unavailable required capability and must map to the endpoint's declared operational failure, commonly a retryable `503` when appropriate. Neither error may fall through to an exception, generic Action endpoint, or ad hoc response.

For the Shell-user MicroVertical Action identity boundary, the generated verifier keeps expected failures typed as missing, invalid, expired, scope-invalid, configuration, or verification unavailable errors. The owning endpoint must map missing, invalid, expired, and scope-invalid credentials to its declared `401` Problem Details schema and attach `WWW-Authenticate: Bearer`. Configuration or verification capability failures map to a declared retryable `503`. Never expose the assertion, a JWK, signature diagnostics, or claim contents in Problem Details or logs. A verified assertion supplies authentication context only; SpiceDB denial remains `403` and Policy failures retain their endpoint-specific semantics.

## Status Code Semantics

Choose the status from the meaning of the failure, not from a generic domain-error default.

| Status | Use when                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------- |
| `400`  | The request cannot be decoded or structurally validated against its schema.                                         |
| `401`  | Credentials are missing, invalid, expired, revoked, or otherwise unusable. Include a `WWW-Authenticate` challenge.  |
| `403`  | Authentication succeeded, but the principal is not permitted to perform the operation.                              |
| `404`  | The requested resource is absent and revealing that fact is allowed.                                                |
| `409`  | The operation conflicts with the current mutable state or a concurrency invariant and may succeed after resolution. |
| `422`  | The request is structurally valid but semantically ineligible, and the failure is not authorization or conflict.    |
| `429`  | The caller exceeded a rate or quota limit.                                                                          |
| `500`  | An unexpected internal defect was caught at the outer HTTP seam.                                                    |
| `503`  | A required capability is temporarily unavailable and retry may succeed later.                                       |
| `504`  | A required upstream operation did not complete before its deadline.                                                 |

Identity endpoints apply the same meanings exhaustively. Missing or unusable Shell credentials use `401` with a Bearer challenge; the API-key exchange uses an API-key challenge. A definite permission denial or active credential bound to a forbidden tenant/principal/legal entity is `403`; lifecycle state races are `409`; missing runtime records are `404`; ineligible targets are `422`; a missing required idempotency key is `428`; provider throttling is `429`. Structurally invalid operation payloads are `400`. Database, SpiceDB, resolver, evidence, or provider uncertainty is retryable `503`, while only caught defects at the outer handler seam become sanitized `500`. Problem Details never include keys, hashes, cookies, provider diagnostics, identifiers, or signature details.

The Core Media reserve Action refuses a declared size the object store's protocol can never write with `422` (`media_too_large`): a retry of the same size cannot succeed.

The Core Media byte-ingress edge (`PUT /core/media/assets/:mediaAssetId/bytes`) keeps the same meanings and adds one: a body that does not state its exact `Content-Length` is `411` (no body is read for it, and no product size limit is implied). Its other answers are `403` for a caller who lacks the confirm capability, `404` for an absent or foreign asset and for a principal that did not reserve it, `409` for a state or content conflict (another size or other bytes than the reservation fixed), `410` for an asset whose content was disposed of (`MediaContentErased`: the asset exists, its bytes may no longer be read or written), `422` for proven corruption, and a retryable `503` for an upload that is uncertain or unavailable; only `200` with `processingStatus: ready` is a success. The `403` is decided before a body byte is read; a decision that cannot be made is the `503`.

Content that was disposed of ([ADR-0042](../../../docs/adr/0042-core-media-content-disposal.md)) is `410` `MediaContentErased` on the download and `HEAD` edges (the document owner route included), on the byte upload, and on the confirm, rename, public grant and document link operations. A caller for whom the asset is absent still gets `404`, the anonymous public route answers `404`, and the metadata read stays `200` with `contentDisposal`. The disposal route itself (`POST /core/media/assets/:mediaAssetId/disposal`) answers `200` with the proven outcome, a failed or partial erasure included; `409` for a named blocker, another decision or a reused key with another body; `428` without `Idempotency-Key`; and `503` when the request or the outcome could not be recorded, after which the same request resumes it.

The Core Media reserve, byte PUT, confirm and metadata routes also take a machine API key in `x-api-key` ([Core Media](CORE_MEDIA.md#entrypoints-and-declaration-keys)). A key that is present but not accepted (empty, unknown, expired or revoked) answers `401` with the title `API key authentication required`, the detail `A valid API key is required.` and `WWW-Authenticate: ApiKey realm="ontos-gateway"`, whatever `x-legal-entity-id` says; such a caller is never told to sign in to the Shell. An accepted key with a malformed company header answers `422`. A principal kind or company the key may not use is `403`, as are a disabled principal, a suspended Tenant, a module deployment key, a Storefront Client key and a missing workload binding. Provider throttling is `429` and uncertainty a retryable `503`. A caller without the header is a session caller and keeps the `401` Bearer challenge.

`ActionAlreadyCommitted` is a terminal idempotency conflict (`409`) at identity transports, not a retryable capability outage. The internal stopped-impersonation recovery path treats that exact outcome as successful checkpoint replay, then retries deletion of its Auth-owned recovery record. If any work after provider restoration remains pending, Shell forwards the restored cookie first and returns the declared retryable `503` without exposing recovery data. Requested and started checkpoint failures preserve their typed Action error: definite permission denial maps to `403`, invalid identity state maps to `422`, and authorization or persistence uncertainty maps to `503`. A stopped checkpoint that fails after mechanical termination is reported only as pending recovery and never reactivates the impersonated session.

Use other RFC 9110 statuses when they are a more accurate semantic match. Do not disguise authentication or authorization failures as validation errors, and do not use `500` for declared business rejections.

## Core Action Permission Failures

Core keeps its Action errors transport-neutral. An Action BFF endpoint must exhaustively map `ActionPermissionDenied` to a declared `403` Problem Details schema and `ActionPermissionCheckError` to a declared `503` Problem Details schema. The denial exposes only its stable code and safe reason: `action_permission_denied` for a definite refusal and `action_approval_required` when the actor may propose but not run the Action. The check error covers an unavailable or indeterminate access decision; it must never be reclassified as a permission denial or an unconfigured-Action allow. Do not introduce a generic Action HTTP endpoint to perform this mapping.

## Problem Details

Every error response must contain a Problem Details body whose schema is declared in the endpoint contract. It must include:

- a stable URI reference in `type`;
- a human-readable `title`;
- a safe, useful `detail`; and
- `status`, equal to the actual HTTP response status.

Add structured extension members only when clients need them to recover, such as safe field issues, a retry hint, or a stable domain reason code. Keep those extensions typed in Effect Schema.

Contract modules construct these schemas with the browser-safe `makeProblemDetailsSchema` and `makeRetryableProblemDetailsSchema` helpers from `@app/shared-contracts/problem-details`. The dedicated package entrypoint has no owner-local handler, environment, JOSE, database, or runtime dependency. The helper couples the literal body status, HttpApi status annotation, and `application/problem+json` representation. The retryable constructor deliberately adds only `retryable: true`; other safe recovery data must be supplied as concrete Effect Schema fields. Reserved Problem Details fields, arbitrary records, `Schema.Unknown`, and `Schema.Any` are not extension points.

These helpers are transport-contract infrastructure, not a catalog of business errors. Every contract still chooses its endpoint-specific tag, status, typed extensions, and visibly ordered error collection. Do not derive universal tags or endpoint semantics from status codes.

## Generated Client Contract

Every generated BFF client operation is an Effect interface:

```text
Effect<Success, DeclaredBackendError | TransportError | DecodeError, Requirements>
```

The precise error union is operation-specific. Do not weaken it to `unknown`, `Error`, a string, or an unchecked JSON object.

Frontend loaders and feature/data hooks compose the client Effect and map its typed errors exhaustively. Reusable presentation components receive plain UI states and semantic callbacks; they do not receive or execute BFF client Effects.

If a framework integration requires a Promise, bridge to it only at a thin outer adapter after deciding how every typed failure is retained or mapped. Do not redesign the BFF client itself as an untyped Promise interface.

## Review Checklist

Before completing backend or BFF client work, verify:

1. Every expected failure is represented in an Effect error channel.
2. Every returned backend error is declared by the endpoint schema.
3. Every declared error has the correct status annotation.
4. The HTTP response status and Problem Details `status` are identical.
5. Unexpected defects become a typed, safe `500` response after the full cause is logged.
6. The generated client decodes backend, transport, and decoding failures into typed errors.
7. Frontend integration handles the client error union exhaustively before rendering.
8. Action endpoints exhaustively translate `ActionPolicyDenied` and `ActionPolicyEvaluationError`, choosing denial status by Policy semantics rather than applying one universal Policy status.

## Single-use gateway assertions

The receiving owner verifies signature, issuer, audience, expiry, version, `jti`, and trusted principal claims before attempting redemption. Atomic duplicate redemption is a typed unusable credential and maps to the same sanitized `401` family as another invalid Bearer assertion, with `WWW-Authenticate: Bearer`. A storefront search read, and a module's repeatable read within its window, is accepted again without redemption ([ADR-0034](../../../docs/adr/0034-commerce-storefront-api-edge.md#amendment-30-december-2026-a-modules-repeatable-read)); Core refuses both for every Action. Redemption storage failure is a typed unavailable result and maps to retryable `503`. Neither response exposes the assertion, `jti`, principal, tenant, or storage diagnostic.
