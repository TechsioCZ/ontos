# Commerce Application Boundaries

App-local implementation rules for OntOS Commerce application surfaces. The product decision, application inventory, realm split, implementation identities, delivery model and Integration Routes are in [ADR-0017](../../../docs/adr/0017-commerce-application-boundaries.md); vocabulary is in [`docs/contexts/commerce/CONTEXT.md`](../../../docs/contexts/commerce/CONTEXT.md).

Shell/Core remains business-neutral. Do not add commerce orchestration, Commerce Portal Account lifecycle, Storefront rendering, provider mapping, or Commerce Operations workflows to Shell/Core merely because several modules or channels need them.

## Storefront request boundary

The Storefront Client credential stays in the storefront-local BFF/proxy and never enters a browser bundle. A Tenant, Storefront Client, Commerce Portal Account, Party Relationship, selected context, Commerce Customer Profile, or Counterparty ResourceRef alone is not authorization. B2B requests require the exact current Principal-to-Counterparty Commerce Access Permission. Guest Purchase Context cannot read durable portal history or Counterparty-specific commercial facts.

The Commerce Storefront API aggregates bounded public reads while retaining provenance and typed partial degradation, and invokes Actions only through the same generated/gateway path used by other callers. It must not:

- own canonical commerce tables or a duplicate read/write model presented as truth;
- own durable workflow, retry, reconciliation, or provider state;
- infer customer identity or Permission from Contact Points, Party Relationships, selected context, or account state; or
- become a universal BFF for staff, integrations, or future agents.

## Payment Term consumer boundary

A material semantic replacement receives a different immutable `PaymentTermRef`. Source code reuse, successors and alias resolution must never rewrite customer assignments or returned snapshot identity. Billing owns concrete due dates.

## Medusa compatibility

For every compatibility route, record:

- the native read/Action contracts it invokes;
- supported request/response fields and deliberate semantic differences;
- authentication and error mapping;
- cache and idempotency behavior;
- telemetry identifying compatibility traffic; and
- retirement criteria and the native replacement.

The facade cannot introduce an administration component or owner-specific business rule. New native Storefront or Agentic Shopping clients must target native contracts unless a reviewed delivery exception says otherwise.

## Commerce Portal Account realm

The realm has its own configuration, schema/migrations, cookies, session namespace, signing/secrets, origin, rate limits, account verification/recovery, and lifecycle. Commerce Portal Accounts never enter the staff Auth schema or receive staff session semantics. Publish only non-secret lifecycle facts for authorized Contacts, support/ticketing, and analytics projections. Never emit credentials, tokens, cookies, password material, claim secrets, or unrestricted identity payloads.

## Commerce Operations

Commerce Operations is separate from Shell navigation/layout. It must preserve owner-local validation, Permission, Business Policy, Action, audit, evidence, and failure semantics. It cannot directly edit module tables, bypass module state/dependency closure, or silently impersonate a Commerce Portal Account or customer Principal.

## Customer Configuration and implementations

Current V0 supports one implicit `standard` implementation per `moduleId`; it does not yet serialize or select `implementationId`. Once that target exists, the catalog rejects missing, duplicate, ambiguous, incompatible, or invisible implementation identities. Implement the target only by extending Codesmith, Effect Schemas, serialized contracts, topology/allowlist validation, Customer Configuration resolution, and tests together. Do not hand-author fields or customer branches as a substitute.

Prefer shared behavior plus Business Policy. Add an implementation alternative only when an ordinary reusable capability cannot express the required behavior without distorting its contract. Never patch an implementation per customer under the same identity, and never move the exception into Shell/Core.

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
