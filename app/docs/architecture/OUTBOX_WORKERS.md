# Outbox Worker Architecture

Outbox Workers are module-owned asynchronous entrypoints for committed Outbox Messages. Core owns matching, delivery state, leases, attempts, retries, dead letters, and checkpoints. A MicroVertical owns only its generated descriptor and private Effect handler.

## Process and dependency ownership

Worker code stays physically inside its owner and may require the owner's Effect repositories and services. The owner composes those requirements in its worker layer, using the same server-side capabilities available to its Actions; Core never imports or publishes the private implementations. Each entry builds its own PostgreSQL pool from its own `DatabaseConfig`, so entries hosted in one process do not share credentials; see [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md) for the Party Registry worker role.

The same entries deploy two ways, chosen by the deploying environment's required `OUTBOX_WORKER_MODE` GitHub environment variable. The mode is independent of `DEPLOY_TARGET`: the Outbox Workers run on Zerops for both targets.

- `dedicated` (production): each owner hosts its one entry in its own `<owner>-worker` service, so owners deploy, scale and fail independently.
- `host` (stage, previews, demos): one Zerops service, `outbox-worker-host`, runs the reviewed release's worker owners in one cheap process. An available entry does not install or activate its owner.

The host compiles only owners in the reviewed application release intent (`COMPOSITION_INTENT_FILE`). Custom deployment intents must reach the **remote build**, not only the runner's environment. The planner conservatively marks all hosted owners for fresh builds, because the host compiles its selected owners at one source revision.

Excluding an entry from a new host does not prove that its old deliveries or completion debt are absent. The existing publication, migration, drain, and claim fences still account for historical work. Every included entry must match the current approved owner artifact and subscription catalog before claims; filtering build membership does not bypass those checks. Switching modes stops the inventoried workers of the other mode; that stop list is not evidence that excluded owners have no historical work.

Switching is one variable change followed by a deploy: set `OUTBOX_WORKER_MODE` on the environment and run its deploy. `active-composition:publish worker-mode-drift` reports that the other mode's workers still run, or that this mode's do not; a deploy that honours it deploys every worker of the new mode and stops the old mode's workers after the new ones are up. No workflow on `main` runs that deploy or the command. The `host` mode needs the `outbox-worker-host` service and its `ZEROPS_OUTBOX_WORKER_HOST_SERVICE_ID` variable; the `dedicated` mode needs each owner's worker service and variable.

Core's matcher receives the complete schema-free subscription snapshot from the validated installed-module deployment catalog and creates deliveries before independently deployed owner processes claim them; each hosted loop holds only its own owner's registrations. This split prevents the first polling process from marking a message with only its local handlers and starving other independently hosted consumers.

Multiple instances are safe because matching is idempotent and delivery claiming is lease-protected; handler effects remain at-least-once and must still be idempotent.

An owner entry may also run one scoped maintenance loop next to its Outbox loops (today Payment's gateway reconciliation driver). `/ready` does not cover this loop. A defect that ends the loop ends it silently: the host keeps running and stays ready. Operators must watch the loop's log lines.

## Published Contract Boundary

- Producer, consumer, and worker ownership use dotted OntOS module IDs. Deployment app IDs are not Outbox business identities.
- Generated worker registries stay server-side and are not Module Federation or BFF surfaces.

## Immutable Matching

An Outbox Message is an immutable broadcast source linked to one committed Domain Event. Deploying a new worker does not backfill already matched messages in V0.

Each Worker declares a structured tenant `worker`/`background` entrypoint governed by [Module Entrypoints and Tenant State](./MODULE_ENTRYPOINTS.md). Only `active` consumers are eligible; every other or missing state leaves work unattempted and retryable. The producer's current module state never authorizes the consumer entrypoint, and handler resolution occurs only after an eligible claim.

Intrinsic provider eligibility is derived from the same admitted Composition as the hosted owner registration and folded into the existing claim SQL. Handler-side operation requirements use Core's attestation of the actual native returned claim and its revision, not a caller's cycle metadata or a copied claim object. A worker's conditional port call may use the key-only requirement facade only inside this genuine claimed execution. Persisted originating actor IDs are audit context; they do not mint a fresh delegated end-user Principal. Owner-outcome reporting retains its independently authorized service/owner authority and retained-outcome checks.

## Claims and Attempts

Payload decoding and handler execution happen outside the claim transaction.

Tenant-wide maintenance handlers that must observe owner data in every Legal Entity use Core's verified Legal Entity scope fan-out; at-least-once retries therefore require idempotent owner routines.

### Registered cross-owner effects

A worker that calls a published owner client may acquire a fresh registered-workload assertion through the existing typed Shell delegated gateway. `RegisteredWorkload` accepts only the Core-verified handler context. Shell independently proves the native processing delivery, claim identity, live lease, source module, original succeeded admission and current Composition. The issuer-owned rule names the exact destination operation and scope; the source manifest declares its exact intrinsic or conditional operation contract. The receiving owner independently checks current original and system workload bindings as described in [Authorization](./AUTHORIZATION.md#registered-workload-gateway-authority).

For a conditional call, `readWorkerModuleOperationRequirement(key, context)` exposes a factual contract witness only within the actual registered worker execution. The frozen worker fact identifies the worker, consuming entrypoint, provider, Composition and Tenant; it does not invent a consuming schema version. Shell still validates the durable claim and exact conditional contract independently.

The assertion carries the claim identity as well as the delivery. The receiver's Core gate checks current lease ownership through a scoped factual trust routine, so a token cannot outlive a completed, expired or replaced claim even though its signed token window remains 300 seconds. Request roles receive no direct dispatch-ledger access. A lost claim cannot acquire or use fresh effect authority.

A worker ledger may remain tenant-only while a remote operation has a separately attested Legal Entity scope. The company comes from the durable original admission, not an arbitrary worker argument. System enrollment is resolved per Tenant and exact workload; a global configured Principal is not a substitute, and multiple active eligible enrollments fail closed. A Tenant administrator enrolls or ends the Tenant's Principal for a declared system workload through `core.identity.change-system-workload-enrollment`, which binds the job key together with the owner workloads the module's published registered-workload calls declare for that job on receivers installed and active in the Tenant (it reports the rest as pending), and whose end revokes them all and archives the Principal. Before an end, drain or cancel the module's outstanding jobs: effects pinned to the archived Principal never run and are reconciled by the module's own tooling, never repeated as the Principal a later enrollment creates; re-verify the module's routes after that enrollment. Registered owner-to-owner follow-up calls use `RegisteredAssertion` with an exact approved downstream rule, preserving the original evidence rather than relaying unrestricted system authority.

Persist the original command, effect/idempotency identity and effective executor before attempting the owner write. After an uncertain result, retain those facts and request assertions pinned to that executor; never repeat under a replacement Principal or invent a different ordinary command. Each attempt obtains fresh audience-bound authority. Raw ingress API keys and incoming assertions are never persisted as retry credentials. A synchronous operation uses `RegisteredAdmission` only after its real admission Action commits; it does not create a fake worker delivery to obtain this capability.

For reconciliation after original write authority is withdrawn, the worker may use the narrow `RegisteredRecovery` path described in [registered workload gateway authority](./AUTHORIZATION.md#registered-workload-gateway-authority). Missing facts remain bounded uncertainty; no recovery branch executes an Action, changes the saved command, or substitutes a new executor. Source cancellation and erasure close Core's admission execution fence before purging source state. A worker claim or request-local continuation cannot outlive cancellation into a new owner effect.

An explicitly enrolled `HistoricalDelivery` recovery Read proves history, not a live worker or claim. The versioned public job payload must agree with the event subject and registered subscription. Conditional recovery derives its consuming worker from that native chain and current subscription; synchronous admission derives its consuming Action from the succeeded native admission and current public descriptor. Neither path borrows an ended local execution lease or invents a historical schema version. It never reactivates a claim, substitutes the admission identifier for the delivery run, or grants another write attempt.

The targeted Privacy dispatch consumer uses the separate finite human capability described in [Authorization](./AUTHORIZATION.md#finite-privacy-dispatch-authority). Its genuine handler context and native claim attest the delivery, while the original human and governance company remain the acting identity. A durable coordinator receipt lookup uses its explicit dispatch witness rather than recreating that handler context. Neither mode grants a general human Symmy gateway capability.

## Outcomes, Safety, and Observability

Worker execution is at-least-once. Handlers must be idempotent because a process can complete an external side effect and die before durable finalization. OntOS does not claim exactly-once external effects.

Only an operator moves a `dead` delivery on. A redrive returns it to `pending` with a fresh attempt budget; a release marks it `released`, which settles its composition completion debt without delivery. See [Dead Outbox deliveries during a composition drain](./DEPLOYMENT.md#dead-outbox-deliveries-during-a-composition-drain).

### Durable external-projection completion

An owner may use the narrow worker completion publisher only to finish an external-projection saga
that a previously committed Action explicitly requested.

The self-consuming owner Worker loads the intent by its opaque persisted identity under Core's
verified Legal Entity scope, applies the exact idempotent external mutation, then finalizes owner
state through a scoped routine. The lifetime-bound publisher accepts
only the persisted mutation UUID as completion identity and verifies that the originating Action is
durably succeeded in the same Tenant and Legal Entity. It persists the terminal Domain Event and
Outbox Message in the same transaction as the owner routine.

The mutation UUID is the idempotent completion Domain Event identity. After an ambiguous external
acknowledgement the Worker repeats only the same exact idempotent mutation. If the process stops
after the external mutation but before transaction commit, the durable pending intent remains. If
delivery acknowledgement is lost after commit, redelivery observes terminal owner state and the
existing identical completion; a different event, topic, scope, source Action, subject, timestamp,
or payload under that identity is a non-retryable conflict. The publisher does not make arbitrary
Worker state changes an Action substitute: it is limited to completing the already authorized,
durably requested external projection.

## Checkpoints

`worker_checkpoints` is mutable cursor state, not audit evidence.

Checkpoint advancement must not skip an earlier matching delivery in `pending`, `processing`, `dead`, or `released` state. Delivery finalization and checkpoint advancement are one transaction so neither can be observed without the other.

## Authorization inventory

Worker execution remains independently gated by the active tenant module state and exact owner-local registration. Report-only rollout never turns a missing owner, disabled module, unavailable state check, or foreign deployment into an allow.
