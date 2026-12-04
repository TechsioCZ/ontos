# Effect Error and HTTP Contracts

This document defines the error contract from backend Effect programs, through HTTP, into generated Backend for Frontend (BFF) clients and frontend feature code.

An endpoint is incomplete when any path can return an undeclared error shape, an incorrect status, a thrown expected error, or an untyped Promise rejection.

## Mapping to the public contract

Internal domain and infrastructure errors may be more detailed than the public contract. Map them at the BFF endpoint to the smallest useful public error union. Never expose secrets, stack traces, internal identifiers, authorization details, or persistence errors. Problem Details never include keys, hashes, cookies, provider diagnostics, identifiers, or signature details.

Unexpected defects are not expected failures. At the outer HTTP seam, log the full Effect cause with correlation context, then convert it to a declared, non-sensitive typed `500`. No defect may escape as an unstructured backend response.

`ActionPolicyDenied` carries a stable Policy reason code and safe human-readable reason, but Core deliberately assigns no HTTP status: the endpoint maps the Policy's declared semantics to the correct public Problem Details schema, such as `403` for authorization-like denial, `409` for current-state conflict, or `422` for semantic ineligibility. `ActionPermissionCheckError` covers an unavailable or indeterminate access decision; it must never be reclassified as a permission denial or an unconfigured-Action allow. Do not introduce a generic Action HTTP endpoint to perform this mapping.

A verified assertion supplies authentication context only; SpiceDB denial remains `403` and Policy failures retain their endpoint-specific semantics.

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

Use other RFC 9110 statuses when they are a more accurate semantic match. Do not disguise authentication or authorization failures as validation errors, and do not use `500` for declared business rejections.

## Problem Details

Add structured extension members only when clients need them to recover, such as safe field issues, a retry hint, or a stable domain reason code.

The `@app/shared-contracts/problem-details` helpers are transport-contract infrastructure, not a catalog of business errors. Every contract still chooses its endpoint-specific tag, status, typed extensions, and visibly ordered error collection. Do not derive universal tags or endpoint semantics from status codes.

## Frontend

Frontend loaders and feature/data hooks compose the client Effect and map its typed errors exhaustively. Reusable presentation components receive plain UI states and semantic callbacks; they do not receive or execute BFF client Effects.
