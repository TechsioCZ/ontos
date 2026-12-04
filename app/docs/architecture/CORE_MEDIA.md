# Core Media

Implementation mechanics of Core Media, the Core-owned system capability that stores one file as a Media Asset and returns the same verified bytes to an authorized caller. The decision (one logical version `V1`, automatically Current, `revision = 1`) is [ADR-0031](../../../docs/adr/0031-core-media-launch-single-version-current.md); authorization is [ADR-0030](../../../docs/adr/0030-granular-authorization.md) and [Granular Authorization](AUTHORIZATION.md). Vocabulary (Core Media, Media Asset, Media Link, ResourceRef, Reconciliation) is defined once in the [OntOS context](../../../docs/contexts/ontos/CONTEXT.md) and is not restated here. Core Media is not a MicroVertical, has no UI, no delete, no version history and no second permission store.

Code lives in `packages/core-runtime/src/media/` and the `*asset*` Actions and Reads; the HTTP byte edges and the hosted Current operation live in the Shell. Entrypoints, declaration keys and carriers are in `topology/authorization-catalog.json`.

## Capabilities and origin

An upload needs two capabilities, `core.media.asset.upload` to reserve and `core.media.asset.confirm` to seal, so grant them together: a holder of upload alone gets `403` at confirm. Metadata read, download and rename carry a declaration only, so a bound machine principal is refused there (`deny.workload_forbidden`): an integration can upload and confirm but not read. The access gate refuses an agent upload, confirm, metadata read and rename today, even with a role that grants them (`deny.agent_forbidden`).

The origin a caller states (`user`, `system`, `integration`, `import`) is recorded provenance and grants nothing. It is cross-checked against the carrier, consistency only (BR-06 of #1430): a person or agent may state only `user`, a workload principal only `system`, `integration` or `import`. `system`, `integration` and `import` are not told apart: no principal kind identifies `import` and a `service` principal has no origin of its own. No origin gains or loses a permission.

`HEAD .../content` stats the stored object and reads no provider byte, so it answers `503` for a missing object, another size or an unavailable store even where `GET` would read the whole object and prove corruption with `422`. Status meanings are in [Effect Error and HTTP Contracts](ERRORS.md).

The confirm route is the recovery step for a client that sent its bytes and never learned the outcome. Only the principal that reserved the asset can cause a read-back of the stored object (anyone else gets the answer of an absent asset). Its key identifies one attempt: an attempt that ended uncertain (`503`) is retried under a new key, as the byte edge does for its own confirm.

## Reserve, stream, confirm

1. **Reserve**: creates the row in `uploaded` under the Action Invocation's own id. Until the row is sealed, the declared size and SHA-256 are the uploader's claim, which every reader ignores; the asset id exists from here but is usable only at `ready`. The storage key is derived from `(tenantId, mediaAssetId)` only, never from a file name, URL or revision. A declared size above what the object store's protocol can write is refused before any row exists; that is the provider's limit, and Core states no product size limit.
2. **Stream** (byte hop): no Core transaction, lock or connection is held while bytes move. The body is streamed into the provider, never buffered whole, and written create-only where the deployment states the provider honours `If-None-Match: *` (`CORE_MEDIA_S3_CONDITIONAL_CREATE=supported`; with `unsupported` a write can replace an object under the key).

   The byte PUT edge is a ratified boundary (see [Recorded decisions](#recorded-decisions)). It accepts bytes only for a reserved row in `uploaded`, bound to the principal and tenant that reserved it; another principal, another tenant and an unknown id are all `404`. A request on any row past `uploaded` first runs the confirm Action, so a caller without the confirm capability is refused before a byte is read or anything of the row is told. The accepted risk is that the byte hop is not a permission: the bytes (reserved size at most, unreadable, unsealed) are written before the confirm capability is decided, so a principal whose capability was revoked after reserve can still write them and then cannot seal them.

3. **Confirm**: runs under the caller's own principal after the stored object is read back and verified against the reserved identity. Only this Action seals the row (`ready`). A retry after an uncertain end completes the original asset, never a second one.

The storage key, provider id, version reference and any URL never reach a response, log or error. A new upload is always a new Media Asset id.

## Verified read and failed versus unavailable

`media/verified-read.ts` is the single place that classifies what a provider returns for a `ready` asset. `unavailable` means this request could not be judged: never durable, never promoted by time, never corruption. `missing_object` is neither an absent asset nor proof of corruption. `integrity_failed` is proven corruption only: the whole object was read, the stream ended with the length the provider declared, the object did not change meanwhile, and its size or SHA-256 differs from the sealed identity.

Proven corruption is handed to `core.media.record-asset-integrity-failure`, the only writer of `failed`. A read never changes status. The Shell runs that Action as the tenant's `system` principal bound to the workload `core.media.integrity` (see [Enrolling the integrity principal](#enrolling-the-integrity-principal)); because only this Action declares that workload, such a principal can mark an asset `failed` and nothing else.

**Same-length substitution that nobody downloaded.** Current reads no byte, so size alone cannot see it. Confirm records the technical pin of the object whose digest it verified (the provider's version id, or `etag:<ETag>` where the bucket is unversioned), and Current compares it with the provider's stat. A changed pin makes Current answer `CURRENT_UNVERIFIED` (`object_replaced`) and leaves the row `ready`; only a download that reads the bytes can prove corruption. The pin is integrity evidence only: never a revision, never exposed, never part of the sealed identity. **Not closed:** (1) a row confirmed without a pin is compared on size only; (2) a provider whose ETag is not derived from the content, or differs between a read and a stat, gives no guarantee, and an unstable one ends confirms and downloads as `unavailable`, never as corruption; (3) whoever can make the provider report the recorded ETag with other bytes (for example a same-length MD5 collision) is not detected until a download hashes the bytes; (4) a swap after Current answered is seen only by the next Current or download; (5) the same bytes written again by another path (another part size, a copy or a restore) change the ETag, so Current answers `CURRENT_UNVERIFIED` for a healthy asset, and nothing re-pins the row. That path has no owner.

## Enrolling the integrity principal

**What it is for.** When a download proves that a stored object no longer matches what was uploaded, Core Media must mark the asset `failed`. The person downloading may not hold that right, so the Shell does it as a machine identity of that tenant. Without it nothing breaks for users: the damaged download is still stopped, but the asset stays `ready` and is not recorded as damaged. It is needed once per tenant and per environment, and never for a person.

**What a correct enrolment is.** In the tenant: exactly one principal of kind `system`, status `active`, holding exactly one active workload binding, for `core.media.integrity` and no other key. Do not bind the same principal to other workloads: it would keep their reach. Two eligible principals make the tenant ambiguous and nothing is recorded. To check it, ask for a read-only listing of the tenant's principals bound to the key (`core.access_workload_bindings` joined to `core.principals` on tenant and principal): one row, `kind = system`, both statuses `active`, and that principal's only bound key is `core.media.integrity`.

**How it is made.** A tenant administrator runs the Core admin Action `core.identity.change-system-workload-enrollment` with `{ _tag: 'ENROLL', moduleKey: 'core.media', workloadKey: 'core.media.integrity', reason }` (capability `core.identity.system-workload-enrollment.change`, held by the "Plný přístup" role of a tenant owner). It creates exactly the correct enrolment above. `END` with the same key revokes the binding and archives the principal for good; a later `ENROLL` creates a new one. After it, verify with the read-only listing. The Action is the only writer of a `system` principal: the stage accounts file, `core.identity.create-non-human-principal` and the generic workload binding writer cannot make one. Locally, once the applications are up with an active Application Composition source (see [Deployment](DEPLOYMENT.md)), `pnpm local:enrol-integrity` runs the same `ENROLL`.

**How a missing or wrong enrolment shows up.** The reader sees a damaged download stop short. The operator sees a warning `core.media.integrity.unrecorded` with the annotation `failure`, preceded by an `integrity` event of `core.media.recovery` with category `unresolved`. `SystemPrincipalContextDeniedError` means the tenant has none, more than one, or a principal that is not an active `system` principal with an active binding. `SystemPrincipalContextUnavailableError` means the database could not be read, and `SystemPrincipalContextInvalidError` that the resolver refused its own input. Any other value names the refusal of the integrity Action itself. The asset stays `ready`, and the same download records it as `failed` once exactly one correct enrolment exists.

## Recovery

Recovery is client or workload driven; there is no scheduler, timer, retry loop, attempt count or deadline. The one exception is the digest step guard, a technical guard on a single platform call.

- An uncertain upload is settled against the original asset row: `completed`, `closed_failed` or `unresolved` (nothing proven; the same client may resend to the same asset).
- A new independent upload may start only after a confirmed failure. This is the client's obligation: Core cannot link two independent idempotency keys, so a reserve under a new key is a new asset.
- Core removes no object. **Abandoned temporary objects** are removed only by a separately approved operator procedure, and only when every condition holds for the one object: its key is the one derived from the named tenant and asset id; no Media Asset row (`ready`, `uploaded`, `scanning` or `failed`) holds that storage identity or id; no media link, evidence reference or Action invocation names it; the provider records no retention or hold, and that absence is confirmed rather than assumed; and the person acting holds the existing technical authority. Anything unproven keeps the object. Because every object Core writes belongs to a reserved asset row, this applies only to objects no Core intent ever created.
- The byte hop never stores bytes that differ from the reservation, so a mismatch at upload arises only from a change made at the provider. A row left `uploaded` whose reserving principal is gone never ends, and no operator path settles it.

## Download edge

Every `GET .../content` runs the governed download Read fresh, then streams the stored object through the verifier, withholding the last chunk until the verdict. A mismatch or failed read after the first byte aborts the response without a clean end; the client must treat a body that does not end cleanly as failed. Nothing (URL, ticket, token, cache entry, decision) outlives a request: a transfer authorized at its start may finish after the Permission is revoked, and the next request or a reconnect is a new decision.

## Current V1 and the Catalog binding

`core.media.asset-current.read` answers per requested reference, in request order: `AVAILABLE` only for a `ready`, sealed asset whose stored object the provider confirms by a stat (no bytes are read); `ABSENT` for no row or another tenant's id; `UNAVAILABLE` when the provider cannot answer; `CURRENT_UNVERIFIED` for everything else. The capability is tenant-wide, with no per-asset selector, so there is no per-asset `FORBIDDEN`: a holder who selected no company learns the availability of any asset id of the tenant.

The object store credential lives only in the Shell host. A module reaches Current by relaying its requester as an audience-scoped gateway assertion to `POST /core/operations/asset-current`; the Shell consumes the assertion once, checks that the calling module's installed release declares exactly this operation, and runs the Read as the requester. Catalog's binding judges each entry at the place of its own request and never promotes anything to `AVAILABLE` that Core did not mark so for that very reference. A Catalog assignment that Core answers nothing for keeps the whole Catalog read unavailable; the public Current response gains no `OWNER_CHECK_REQUIRED` value.

**The requester's selected company narrows Current.** Another company's asset answers `ABSENT`, exactly what an asset that never existed answers, so its availability is not revealed. A requester with no company selected is the whole tenant. The company is only a narrowing of rows, never an authorization input: the gate still decides on the requester's own Current right. Naming `catalog` in the Read's `accessActor` allow-list adds no permission: the requester must hold the capability themselves.

## S3 provider

**The provider identity is derived from the endpoint origin and the bucket name.** Renaming the bucket, moving to another domain or restoring into another bucket changes it, and every asset recorded under the old identity then answers `UNAVAILABLE`; no re-pointing path exists, so plan such a change before it is made. Rotating credentials does not change it.

The adapter has no retry or backoff, and its request timeout applies only when configured. The digest step guard (`media/content-digest.ts`) bounds one platform digest call (one chunk write or the final close), never the object, so it is not a maximum object size. A step that exceeds it is unavailable, never proven corruption: the asset stays as it was and the same request succeeds once the platform answers in time. A malformed `CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS` does not stop the host: it logs `core.media.digest-step-timeout.invalid` and the built-in default applies.

The R2-behaviour mock (`tests/support/r2-behaviour-mock.ts`) is built from Cloudflare's public documentation and is not R2; no result from it is evidence about R2. The opt-in REMOTE provider row (`CORE_MEDIA_S3_ALLOW_REMOTE=1`) writes to the bucket and cleans up only the keys it created: use a throwaway bucket created for it.

No product size limit, MIME allowlist or retry policy is defined by Core Media. If a product maximum object size is wanted it must be decided by its owner from a measurement on the real Worker and the real provider (the largest object that completes reserve, stream, confirm and a verified download within the deployed CPU and ingress limits).

## Recorded decisions

Approved by the person directing the D20 implementation:

- The reserve, stream, confirm upload; the client declares size and SHA-256 at reserve, and the id is returned while the asset is still `uploaded`.
- The byte `PUT` edge with its accepted risk; a byte `PUT` past `uploaded` is decided under the confirm capability; upload keeps two capabilities.
- The Shell-private redemption table `auth.gateway_assertion_redemptions` (see [Database Trust Boundaries](DATABASE_TRUST_BOUNDARIES.md)) and naming `catalog` in the Current read's allow-list.
- Download verification while streaming, with a different size recorded as `failed`.
- The `ingestionSource` consistency check.
- The digest step default; an unanswered digest step is a retryable `503`.
- An administrator-made enrollment of the integrity principal, local setup using the same Action.
- Current stays narrowed by the company the requester selected, as metadata and download treat it.
- A size the object store can never write is refused at reserve.
- A Catalog assignment that Core answers nothing for keeps the whole Catalog read at `503`.
- No cleanup code ships without a caller; CI runs the Core Media suites against an emulator and fails on a skip.
- Catalog's `CatalogDocumentOwnerAvailabilityPort` was removed rather than kept as #1443 asked: the read needs three steps (read the assignments, call Core with no transaction open, re-read and prove the assignment set unchanged), which one port call did not express.
- The real provider run and adoption by existing environments are follow-ups.

## Known gaps

- **No run against Cloudflare R2 or Wasabi.** Every provider behaviour was executed only against the MinIO emulator, which is never evidence for R2. No lifecycle rule for unfinished multipart uploads is configured or verified.
- **A tenant without an enrolled integrity principal records nothing, and nothing enrols it automatically**, neither the stage accounts file nor the local seed.
- **The real Catalog chain** (`scripts/integration/core-media-catalog-handoff.test.mts`) uses seeded identities, not a real sign-in journey; a company selection, a refused capability, an outage and a damaged object were not run through the Catalog server itself.
- **Existing environments do not receive the capabilities** because the published authorization release is pinned and no code publishes a later one; a fresh database does. The follow-up is not filed.
- **`scanning` has no producer.** The state is accepted and never presented as usable, but nothing moves an asset into it.
- **The client routes have no UI.** No page calls reserve, confirm or rename.
- **Other owners (UNVERIFIED):** production Privacy and retention assessment and physical deletion belong to their owners. Provider-side backup or replication needs a named operations owner; a backup copy extends retention beyond the primary object; and the Privacy owner must define, before production, what erasure means for the primary object and for every backup copy.
