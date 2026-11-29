# Communications context (D21 / D22)

Canonical domain vocabulary for transactional communications. The business owner of preparation, Current release and delivery history is D21 Communications; D22 Messaging Adapter owns provider-specific transport and provider evidence. The following terms describe the approved target, not claims about existing code, execution activation, or new resources. Authority: [D21 #1392](https://github.com/TechsioCZ/ontos/issues/1392), [D22 #1598, R1–R9](https://github.com/TechsioCZ/ontos/issues/1598#issuecomment-7253679446), [domain-modeling decisions](https://github.com/TechsioCZ/ontos/issues/1598#issuecomment-7254145639), and [ADR-0022](../../adr/0022-optional-provider-neutral-email-delivery.md).

## Ownership and message preparation

**Communications** — D21 coordination of authorized transactional communication, from owner Communication Request through decision, original bindings, preparation, Current release, attempts, recovery and history. It is not the owner of the source domain's business state, Privacy policy, Auth secrets, or document permissions.

**Messaging Adapter** — D22 transport boundary. It validates prepared transport input, pins provider route/account/environment, submits, captures provider evidence and supports reconciliation. It neither creates Message Intents nor independently resolves recipients, renders business templates, retrieves owner secrets, makes Privacy decisions or authorizes another send. Shared transport is optional and introduces no second business ledger.

**Transactional Message Type** — approved type of owner-requested communication with declared purpose and approved policy, content/language and recovery behavior. A type is not authorization to send an individual message.

**Communication Request** — request from the authoritative source owner for a specific original business occurrence and scope. It is not a provider request or automatically a Message Intent.

**Communication Decision** — Communications-owned evaluation of the request and its permitted communication outcome. Current eligibility is evaluated again at the applicable release boundary.

**Message Intent** — stable identity of a particular communication under the approved decision and original bindings, distinct from an individual Delivery Attempt. Retrying does not create a new intent; an independently authorized Explicit Resend does.

**Original Message Recipient** — the exact recipient of the original intent in the authoritative source scope. Recipient identity, Original Delivery Endpoint and Privacy legal role holder are distinct.

**Original Delivery Endpoint** — the original owner-bound destination for the intent, not the recipient's latest profile/contact value. Obtain it only through the authorized owner contract. Changes to profile data do not silently redirect an existing intent.

**Template Pin** — exact approved template revision and associated language/scope bound to the intent. Current publication of a new revision does not rewrite it.

**DocumentPin** — the original exact document selection and delivery form bound to the intent, preserving the authoritative document-owner and Core Media references. It is not permission to read or disclose the document. The document owner coordinates its Media access; D21 coordinates Current release. The existence of this term does not activate attachments or any new document producer.

**Owner Protected Release** — authoritative owner-controlled release of the original protected value for the exact authorized Current context. It does not delegate lifecycle, verification or authorization to Communications or Messaging Adapter.

**Safe Auth Assessment** — non-secret owner evidence of Auth validity/eligibility and the relevant original bindings. It is not the protected value or permission to obtain it.

**Protected Auth Release** — the Auth owner's narrow Current release of the original bound endpoint and authorized protected slot values for the same context. D21 coordinates this release; D22 consumes prepared input and never regenerates the values.

For Counterparty Access Invitation, the Commerce owner owns committed issuance, protected staging and Current release. The owner atomically commits sealed work and its outbox reference, or provides a reviewed equivalent. D21 coordinates the public owner release, not a replay of private staging; D22 transports only the prepared result. Pending or unknown owner commit is not definitive invalidity, and neither permits premature disclosure.

**Prepared transport input / coordinated handoff** — transient protected, materially exact content plus safe identities and evidence required by D22, produced by D21 in the authorized context. These phrases describe a boundary, not a new domain aggregate or durable secret-bearing envelope. D22 validates and serializes the prepared content; it does not reacquire owner facts or reproduce business rendering.

## Attempts, transport and evidence

**Delivery Attempt** — one authorized attempt under a Message Intent, with its own durable identity and pinned provider scope before the possible external effect. An attempt can exist without a provider request.

**Provider Submission** — the actual provider-facing request of an attempt; neither its existence nor an acknowledgement proves acceptance or delivery.

**Provider Acceptance** — provider evidence of acceptance of the submission for processing. Not evidence of delivery to the mailbox, recipient access or recipient reading.

**Delivery Evidence** — qualified evidence of the provider-reported delivery outcome; interpret only according to the proven semantics of that provider. Never infer inbox arrival, reading or legal completion from provider acceptance.

**Provider Observation** — authenticated, correlated, qualified evidence from a callback, lookup or another supported provider observation mechanism. Raw callback receipt or callback acknowledgement is not itself a qualified observation. Preserve scope, identity and historical meaning; duplicates and contradictions must not silently overwrite evidence.

**Proven No-request** — sufficient evidence that the provider-facing request did not occur. A timeout, missing observation or expired lease alone is not such evidence.

**Proven Non-acceptance** — sufficient correlated evidence that the relevant submission was not accepted. This does not by itself prove absence of all provider-side processing or copies.

**Unknown Submission Effect** — a possible external submission effect that cannot yet be classified from authoritative evidence. No blind resend, failover or recreation of the original attempt is authorized by uncertainty.

**Reconciliation** — use the OntOS meaning for resolving uncertain outcomes from evidence. In this context reconcile the original pinned attempt/provider scope; retain the unknown outcome until qualified evidence resolves it.

**Technical Retry** — a further specifically permitted attempt under the same Message Intent after proven admissible prior outcome and fresh required Current checks; preserve original bindings. It is never a mechanism for bypassing approved recovery policy or creating new Auth/invitation secrets.

**Explicit Resend** — separately authorized new communication request and Message Intent under the source-owner and message-type policy; not redelivery of an existing attempt. The original intent/history remain intact. Approved NONE / NOT_ALLOWED recovery policies remain binding.

The provider idempotency key and scope protect only within demonstrated provider guarantees. D21 owns business attempt authorization and recovery; D22 owns provider binding and transport evidence. Durable pre-effect authorization, exclusive submission authority and no blind retry on uncertainty are required without pretending a database transaction can guarantee exactly-once external delivery.

## Privacy and other contexts

Use the [Privacy context](../privacy/CONTEXT.md) for Processing Scope, Processing Eligibility, Eligibility Currentness, Canonical Intended-use Reference, Privacy Subject Binding, Privacy Responsibility Assignment, Owner Execution Outcome and execution receipt. A reference is not Current ALLOWED or a Permission. Provider route, account, environment and provider key are transport identities, not legal role holders. D22 reports actual or possible disclosure and external-copy evidence; the Privacy owner resolves its legal meaning, obligations and actual authorized owner outcomes. Preserve the historical original provider/account/environment and qualified evidence across rotations; no automatic destructive operation is implied.

Use the [Commerce context](../commerce/CONTEXT.md) for Counterparty Access Invitation and commerce identities; the [OntOS context](../ontos/CONTEXT.md) for Current, Permission, Execution Context, ResourceRef, Action, Evidence Artifact, Reconciliation and module ownership.

Auth DIRECT and COMMUNICATIONS are distinct paths. Pin the path to the original operation; temporary credential loss, restart or later activation must not trigger an implicit switch, reissue or blind send. Current route/provider configuration does not rewrite the history or original binding of an attempt.

Execution-status labels and the approved issue scope govern activation independently of these definitions. No future channels, bulk/marketing delivery, attachments, migration or downstream document producers are activated by this context.
