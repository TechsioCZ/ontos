# Party Registry

Current implementation rules for the `party.registry` Foundational Module. The durable decision is [ADR-0018](../../../docs/adr/0018-party-registry-operational-boundaries.md). General Action, governed Read, database, ResourceRef, event, outbox, authorization, and MicroVertical rules still apply. Resources, tables, enums and event shapes live in `verticals/party-registry/shared` and `src/db/schema.ts`; database identities and grants are in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md).

## Ownership

`party.registry` is the System of Record for tenant-scoped Party identity and type, Official Identifiers, Contact Points, Party Relationships, Counterparties and Counterparty Role periods, Party Matching decisions and Duplicate Candidate cases, Party Correction, and Party Merge records and Aliases once merge is enabled.

It does not own:

- Legal Entity scope identity or lifecycle;
- Principal, credentials, sessions, or authorization grants;
- Commerce purchasing profiles or Portal Accounts;
- employee, contract, order, invoice, procurement, or tax-profile lifecycle;
- provider-issued identifiers or transport state;
- physical search infrastructure;
- immutable snapshots owned by completed business documents.

## References

`PartyRef` and `LegalEntityRef` are different types. A handler must not construct one from the other. A public contract that can refer to either uses a tagged union (`{ kind: 'party', party }` | `{ kind: 'legal_entity', legalEntity }`). Do not add this union to a contract that only needs one side. Counterparty always uses a PartyRef and a LegalEntityRef explicitly.

## Action and Read scope

| Capability                            | Legal Entity scope | Permission target            | Required authority                  |
| ------------------------------------- | ------------------ | ---------------------------- | ----------------------------------- |
| Party create/update/archive/unarchive | optional           | Tenant                       | manage Party identity               |
| Official Identifier add/end/correct   | optional           | Tenant                       | manage Party identity               |
| Contact Point add/end/correct         | optional           | Tenant                       | manage Party identity/contact data  |
| Party Relationship create/end/correct | optional           | Tenant                       | manage Party relationships          |
| Party Matching review                 | optional           | Tenant                       | review Party identity               |
| Party Merge                           | optional           | Tenant                       | merge Party identity                |
| Party Read/Search                     | optional           | Tenant                       | read Party identity/contact data    |
| Counterparty create/read/search       | required           | Legal Entity or Counterparty | read/manage that commercial context |
| Counterparty Role add/end             | required           | Counterparty                 | manage that commercial context      |

`legalEntityScope: optional` means trusted session context may contain a selected Legal Entity. It does not scope the Party fact or grant authority. The Action payload never supplies or overrides trusted Tenant or Legal Entity context.

A caller authorized only for one Legal Entity does not receive tenant-wide Party Search. It reaches a Party through an authorized Counterparty Read and receives the explicitly declared minimum Party projection required by that contract. Adding a field to that projection is an authorization and privacy change, not a serializer convenience.

## Canonical persistence

No Party invariant depends on Core Search, Neo4j, a cache, or a consumer database.

Declared Official Identifiers nominate weak candidates; an equal IČO or DIČ never automatically establishes Party identity. There is no general Party verification state or verification-based exclusive claim table. Accepted identity review remains explicit and tenant-scoped. `VERIFIED`, `UNVERIFIED` or `REJECTED` are not a general truth classification for Party facts; authentication, channel-control proofs, Privacy verification and unrelated domain outcomes retain their own meanings.

## Party Candidate

A Party Candidate is an immutable request snapshot used before an existing or new Party is chosen. A Party Candidate is not a Party and has no Party ID. A Source Record Reference identifies a record inside one External Business System or migration dataset. It is neither an Official Identifier nor evidence that a new real-world subject exists.

When matching is ambiguous, the Duplicate Candidate case stores the canonical decoded Candidate snapshot and the evaluated evidence. It does not retain raw secrets or unbounded provider payloads.

## Party create and matching

Party create must be safe under concurrent requests and projection lag. CoreSDK owns the canonical transaction and Action idempotency anchor. The owner acquires the existing tenant identity-write advisory lock before evaluating current candidates and review state; competing Actions re-evaluate canonical state after acquiring it. Business handlers receive scoped services and never open, commit, roll back or retry transactions.

Declared identifiers and exact whole derived names can nominate candidates within the tenant. Candidates without an applicable accepted review yield `AMBIGUOUS` with a Duplicate Candidate case. A still-applicable reviewed match resolves to its canonical Party without changing the original acceptance of reused assertions. With sufficient subject evidence and no canonical candidates, Match returns `NO_MATCH` and Create commits a new Party after checking again inside the owner transaction.

Exact declared identifier or display-name equality cannot itself select an existing Party, authorize merge, grant access or prove Guest identity. Contact equality and Search do not establish Party identity; Search is a projection and cannot authorize a create or match. ARES lookup is optional read/prefill by `ico`; it does not create or match a Party. Required matching unavailability and ambiguity cannot be converted to `NO_MATCH`; an unavailable canonical check fails closed. Every decision records the Match Rule version and bounded evidence explanation.

Structured names are stored as owner assertions, and displayName is a derived projection.

### Commit, publication, and recovery

`PartyMatchDecision` is the durable result reference for Party Create and commits in the same transaction as the resulting Party or Duplicate Candidate case. Create's committed outcome is recorded independently of matching's MATCHED vocabulary. Legacy rows are explicitly LEGACY: do not infer whether an old MATCHED row came from Create or matching.

No search descriptor, projection update, consumer notification, or external publication occurs before commit. Party-owned state, Audit and Data Access evidence, Domain Events, linked Outbox Messages, the Party Match Decision and the invocation success marker commit atomically.

If the database acknowledgement is indeterminate, the caller uses the standard Action commit resolution operation with the Action Invocation identity. A `succeeded` invocation proves commit; the caller then performs a governed Party Match Decision Read by Action Invocation or caller idempotency identity to recover the same `partyRef`, `caseRef`, and outcome. It never reruns create because Party Search did or did not return a result.

## Party assertion semantics

1. `recordedAt` never substitutes for `validFrom`.
2. Ending a fact does not delete its assertion.
3. Correction retracts or supersedes a wrong assertion; it is not an in-place value overwrite.
4. A legitimate new real-world value ends the old period and adds a new assertion where the fact type is historical.
5. Formal validity, actual source observations, freshness and identity decisions remain separate. Acceptance does not assert factual truth.
6. Raw provider payloads stay with the adapter or Evidence Artifact boundary. Party Registry stores bounded normalized evidence and references.
7. A current projection is derived from accepted assertion state and effective time.

Use the same vocabulary in code, schemas, events, and user-facing audit explanations. Avoid generic `updated`, `removed`, or `verified` fields whose exact meaning cannot be determined from the type.

## Party Type

UNRESOLVED means one evidenced real-world subject whose person-versus-organization type is unknown. It is not an import staging row, anonymous Principal, missing-name placeholder, or Duplicate Candidate case. UNRESOLVED moves to PERSON or ORGANIZATION by enrichment; PERSON and ORGANIZATION change into each other only by correction.

Subject eligibility (`party-concrete-subject.v1`) and type support (`party-subject-type.v1`) are independent versioned decisions. Every Create and Matching Candidate, type enrichment and type Correction must include bounded typed subject evidence. The supported V1 manual boundary is an explicit ACTOR_ATTESTATION made through an authorized owner Action. The accepting Action supplies the authenticated Principal and invocation; caller provenance labels never establish a registry authority. A reference only locates supporting material. Document/registry records without such an attestation remain unsupported as standalone subject proof until their owner provides an authorized resolver. ARES prefill itself supplies no manual attestation or authoritative type evidence.

Eligibility requires evidence of exactly one concrete subject. Technical records and managed Legal Entities are rejected. PERSON requires an observation of a human, ORGANIZATION of an external organization; contradictory observations are rejected. CONCRETE_SUBJECT supports UNRESOLVED only. Neither display-name length nor an official identifier establishes existence or type. Reviewer selection cannot waive these thresholds. Historical cases lacking this evidence require material new evidence.

A Party Type change never creates a Principal, Counterparty, role, or module-owned profile.

## Official Identifiers

Connector IDs and Source Record References are never Official Identifiers. `CZ_DIC` is the Czech tax identifier. Current VAT registration, payer status, reverse-charge eligibility, and tax treatment remain outside Party Registry.

## Contact Points

Contact Points are contactability facts, not credentials or identity keys. The same normalized email or phone may belong to several Parties. Matching may use them only under explicit Match Rules.

A declared `REGISTERED` purpose may omit registry context and evidence reference with truthful non-authoritative provenance. A real ARES observation retains its registry context and authoritative evidence. `REGISTERED` does not automatically become `BILLING` or change address selection precedence.

BILLING and DELIVERY are reusable Party-level defaults only when independent of a Legal Entity, Counterparty, contract, or transaction. Context-specific preferences remain with that context. A completed document owns the exact address snapshot it used.

Any searchable Contact Point requires an explicit privacy classification and Read permission. Do not index inactive, retracted, or disputed values as current facts.

## Party Relationships

A Party Relationship joins two Party Resources and never grants authorization.

`EMPLOYEE_OF` remains deferred until a concrete external-organization use case proves it is not a second employee/HR lifecycle. `BRANCH_OF` and `OTHER` are not production types.

Relationship endpoints and type are immutable. Changing either ends or corrects the old assertion and creates a new relationship.

## Counterparty

A Counterparty is one durable commercial or contractual context, `Party × Legal Entity`, unique per Tenant. A Counterparty is created only from provenance-backed evidence of a commercial or contractual relationship. Knowing or displaying a Party is insufficient.

Each role is a separate time-bounded period. Several roles may coexist. Ending one role does not end another, the Counterparty, or the Party. A Counterparty may have no current role when the underlying commercial context is still evidenced or retained historically.

`BUSINESS_PARTNER` is not a role. The Counterparty already represents the generic commercial or contractual context. Future distributor, reseller, accounting-office, or other capacities require named types with their own preconditions.

## Duplicate Candidate cases

`MATCH_EXISTING` consumes an explicit canonical `selectedPartyRef`; the resolution Action checks case revision, tenant, selection, lifecycle and evidence under the owner transaction and records a new Match Decision. `CREATE_NEW` is a separate governed resolution for a concrete subject that the reviewer determines requires its own Party, rechecked in the same tenant identity write boundary. Equal declared identifiers can still describe separate Parties.

Creating or reusing the case and its AMBIGUOUS Party Match Decision is a committed successful Action outcome. Resolution is a separate Action. Repeated identical evidence reuses the prior open or resolved case unless a new fact, policy version, or Candidate meaning changes the decision input.

## Correction

Correction applies only when a previously accepted Party-owned assertion was wrong at the time it was asserted. Enrichment of a previously unknown value and legitimate real-world change are not corrections. Correction does not merge two Parties.

## Merge

Production merge remains disabled. No merge Action is published as executable until the following behavior is tested end to end:

1. same-Tenant duplicate confirmation;
2. deterministic survivor selection;
3. Party-owned assertion conflict resolution;
4. Counterparty collision resolution;
5. alias-chain flattening and cycle rejection;
6. consumer dry-run collision detection;
7. atomic merge record, aliases, events, and outbox;
8. idempotent consumer reconciliation;
9. failure and wrong-merge recovery without dangling ResourceRefs.

`PartyMerged` contains identities, not mutable Party payload copies. Consumers resolve current state through public Party Registry contracts.

A consumer that owns at most one profile per Party must provide real behavior for collision detection and reconciliation. A descriptor or marker without tested behavior does not make merge safe.

## Search

OntOS Core Search owns the physical projection and query runtime. Party Registry publishes safe search descriptors and lifecycle events. Search remains eventually consistent. Reads by ResourceRef, matching and Create decisions, correction, and merge resolution use the canonical Party Registry store.

## External evidence

ARES is an External Evidence Provider reached through an owner-local Direct Provider Adapter or an approved Symmy Connector and an explicit Integration Route. The read side returns bounded normalized evidence with source and observed time. It does not mutate Party state. Applying evidence invokes Party Registry Actions fact by fact.

Enrichment requires explicit user confirmation. A policy decision is not a committed receipt; each successful standard Action has its own receipt and failed multi-fact application stops with the completed subset. Automatic conflict correction, merge, or bulk field overwrite is excluded.

Canonical ARES application excludes Create. Candidate prefill returns proposed data for a separate explicit Matching/Create call, without manufacturing subject attestation. For historical-error suspicion, a governed current assertion may carry prior ARES provenance for the same ICO and same non-null provider revision, observed at or before the assertion's validFrom. A conflicting fresh observation on that unchanged revision can nominate the exact assertion for Correction review. A newer provider revision or a difference alone cannot. This bounded suspicion never proves error or executes Correction: a reviewer must establish the historical error through the existing Correction Action. Unsupported historical address correction stays review-only.

ARES dispatch preserves the original confirmed observation and uses its `servedAt` as the logical as-of `decidedAt` in the command provenance envelope. This keeps the command payload and idempotency hash stable across delivery attempts; it is not the execution timestamp. Assertion `recordedAt` and Core invocation/audit time record actual acceptance. Both the original confirmation and refreshed observation must remain fresh; a new refresh cannot revive an expired confirmation. Failed or indeterminate receipts require standard commit resolution before retry.

Connector Registry owns provider-issued record correlations. It does not own ICO, CZ_DIC, Party identity, or the accepted Party state.
