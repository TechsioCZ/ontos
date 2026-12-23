# Content

Implementation mechanics of Content, the Commerce MicroVertical that owns a Tenant's editorial texts: pages, articles, service and legal pages, named blocks, banners, marketing copy and collections, in exact languages, with an explicit choice of what each use shows. Content has no editorial UI, no pages of its own, no addresses and no file storage. Vocabulary is defined once in the [Commerce context](../../../docs/contexts/commerce/CONTEXT.md); authorization is [ADR-0030](../../../docs/adr/0030-granular-authorization.md) and [Granular Authorization](AUTHORIZATION.md).

This page describes what is implemented. What is not is under [Known gaps](#known-gaps). Other owners' readiness per operation is the [readiness matrix](CONTENT_READINESS.md), every gap with its class, owner and decision is the [gap register](CONTENT_GAPS.md), and what each consumer (D24 to D28) gets and must do is the [handoff](CONTENT_HANDOFF.md).

## Where it lives

| Concern                                                     | Place                                                                                                                        |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Deployment                                                  | `verticals/content` (`@app/content`), app id `content`, module `commerce.content`, API only                                  |
| Published request, response, document and reference schemas | `packages/content-contracts` (`@app/content-contracts`)                                                                      |
| Action clients                                              | `@app/content/api/client`                                                                                                    |
| Action payload and result schemas                           | `verticals/content/shared/action-contracts.ts`, not an exported subpath                                                      |
| Outbox payload schemas                                      | `@app/content/outbox/commerce-content-*-v1`                                                                                  |
| Storage                                                     | PostgreSQL schema `content`, journal `drizzle.__drizzle_migrations_content`, runtime role `ontos_runtime`, forced Tenant RLS |

Content is Tenant level: its records carry no company, and its staff Actions and tenant-scoped reads forbid a Legal Entity scope, which Core normalizes away. `content-media-current` accepts optional company narrowing; trusted scoped storefront reads and `published-content-search` have distinct company-bearing admission rules. It publishes Outbox messages and consumes none, so it has no worker. It depends on Core, the shared contracts, the Catalog identity schemas and the Storefront Registry contracts. It calls two operations of other owners: Core Media's [current-asset read](#media-availability) and Storefront Registry's [current Storefront application read](#storefront-contexts-and-targets). Both owners' allow-lists name Content with the product owner's recorded answer ([approval trail](CONTENT_GAPS.md#approval-trail)).

## Model

- A **Content** has one immutable kind: `PAGE`, `ARTICLE`, `SERVICE_PAGE`, `LEGAL_PAGE`, `NAMED_BLOCK`, `BANNER`, `MARKETING_COPY`, `COLLECTION`. Marketing copy also has one immutable subject (Product, Variant or Product Category); no other kind has one.
- A **variant** is one language (a canonical BCP 47 tag) for one scope: `TENANT`, `CHANNEL` or `STOREFRONT`. `(content, language, scope)` is unique.
- A **revision** is an immutable document of one variant. Publication and withdrawal move the variant's Current pointer; revisions and history are retained and nothing is physically deleted.
- A **use** (`useKey`, optionally with a subject) is a place where Content is shown. A **selection** states, for `(use, language, target)`, one variant or none.
- The document is structured plain text: blocks with ids (heading, paragraph, lists, procedure, comparison table, question and answer, test result, media placement, block reference, and the marketing, banner and collection blocks), optional SEO texts, optional attribution and, on legal and service pages, purpose and context. There is no HTML, Markdown or script field. Service and legal pages are two kinds, `SERVICE_PAGE` and `LEGAL_PAGE`, with an optional `legal` purpose and context of at most 1,000 characters each, in the Tenant's words; Content has no catalogue of page types and no field for who guarantees a text, and certifies nothing about it. Content has no menu structure: a `COLLECTION` (an ordered list of items) or a `BANNER` link is what carries navigation, and what counts as a menu is the consumer's decision. Product subjects are declared on the units they bind; Content never reads prose to find products. `editorialNote` is stored beside the document and is in no public answer, signal or log.

## Operations

Actions are `POST /content-api/content/actions/<name>`, reads `POST /content-api/reads/<name>`, each under a Shell-issued gateway assertion for audience `content`. Tenant-scoped staff operations run without a company even when a browser session selected one; Core normalizes the scope. `content-media-current` permits optional company scope; scoped storefront and dedicated Search reads require their own trusted context. Access decisions, explicit request scope and audience remain enforced.

Every Action requires an `Idempotency-Key`. A repeat of a committed key and payload answers the recorded result to a caller who may still run the Action, and otherwise only `409 action_already_committed`, without the result.

| Action                   | Capability (`commerce.content.`) | Risk      | Grant target             | Expected state                     |
| ------------------------ | -------------------------------- | --------- | ------------------------ | ---------------------------------- |
| `create-content`         | `content.create`                 | routine   | Tenant                   |                                    |
| `rename-content`         | `content.rename`                 | routine   | Content                  | `expectedVersion`                  |
| `create-variant`         | `variant.create`                 | routine   | Content                  |                                    |
| `save-revision`          | `revision.save`                  | routine   | variant                  | `expectedHeadRevisionId`           |
| `publish-revision`       | `publication.publish`            | sensitive | variant                  | `expectedPublicationVersion`       |
| `withdraw-publication`   | `publication.withdraw`           | sensitive | variant                  | `expectedPublicationVersion`       |
| `change-selection`       | `selection.change`               | sensitive | use, language and target | `expectedVersion`, 0 for a new one |
| `change-external-domain` | `external-domain.change`         | sensitive | canonical host           | `expectedVersion`, 0 for a new one |

| Read                        | Capability (`commerce.content.`) | Who                                                    | Answers                                                                     |
| --------------------------- | -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------- |
| `content-management-list`   | `content.list`                   | staff                                                  | keyset list, at most 100                                                    |
| `content-management-detail` | `content.read`                   | staff                                                  | variants, publication states, versions and their selections                 |
| `content-history`           | `history.read`                   | staff                                                  | publication and selection events with Principal, time, position             |
| `content-revision-preview`  | `revision.preview`               | staff                                                  | one exact revision marked `PREVIEW`, with its note                          |
| `content-selection-list`    | `selection.read`                 | staff                                                  | determinations, versions and events                                         |
| `content-external-domains`  | `external-domain.read`           | staff                                                  | host decisions, versions and events                                         |
| `published-content`         | `published.read`                 | staff, storefront client, registered Publication build | one use in one language: the published text or why there is none            |
| `published-content-set`     | `published-set.read`             | staff, storefront client, registered Publication build | every determination at a target, for a start from nothing                   |
| `content-changes`           | `published-changes.read`         | staff, storefront client, registered Publication build | changes after a position, at most 500                                       |
| `published-wording`         | `wording.read`                   | staff                                                  | the exact plain-text wording of a published revision                        |
| `content-media-current`     | `media.read`                     | a person                                               | per placed asset of what a variant publishes now: its Core Media state      |
| `published-content-search`  | `published-content-search.read`  | Commerce Search relaying B2C storefront client         | limited Tenant published-page hits, not a scoped inventory or address proof |

### Calling Content

A consumer calls the client functions that take an explicit authorization:

- Actions: `execute<Action>WithAuthorization` from `@app/content/api/client`, for example `executePublishRevisionWithAuthorization`.
- Reads: `execute<Read>WithAuthorization` from `@app/content-contracts/<read>/client`, for example `executePublishedContentWithAuthorization` from `@app/content-contracts/published-content/client`.

Each takes the payload, the authorization header value (`Bearer <assertion>`), a request correlation id and the options `baseUrl` and `compositionRevision`; an Action's options also carry `idempotencyKey`. The caller obtains an assertion for audience `content` with its own API key, naming no company (the media read may name one), for example with `issueApiKeyGatewayContext` from `@app/shared-contracts/server/gateway-context-api-key`. The variants without `WithAuthorization` use the browser session's assertion by default. Tenant-scoped operations normalize a selected company; this is not CMS page admission. Server-to-server callers use the explicit authorization path.

No read is public. The storefront client is the `commerce.storefront-client` workload; it needs the workload binding and no grant, and reads [the contexts its assertion allows](#the-storefront-client). Its own API key is accepted only by the Shell's token endpoint, never by a gateway: the client reaches Content through the Commerce Storefront API edge, which exchanges the client's token for a delegated assertion under its own module credential. The three published reads declare `accessActor` for the caller `commerce-storefront-api` and the subject workload `commerce.storefront-client`. The edge serves the Content routes since 2026-12-07 ([D23-G53](CONTENT_GAPS.md)); they read the Tenant context, or the Channel's or the Storefront's own when a request names it with `contentScope` ([Commerce Storefront API](COMMERCE_STOREFRONT_API.md), #2231). Action results and signals carry ids, versions and positions, never text.

### Search and staff index

Content exposes `published-content-search` to Commerce Search relaying the admitted B2C storefront client (Tenant pages, not an exact scoped inventory). It also registers its own Tenant-scoped, permission-governed OntOS staff index units. Neither proves deployed Commerce Search or CMS search/page acceptance. Commerce Search's projection runner reads the storefront overloads of `published_search_documents`, `published_search_changes` and `published_page_hits` (the Tenant, channel and Storefront targets one storefront registration reads, each row naming its target), so each Search Content hit carries its exact target and page use and its Registry link is asked for exactly that target; nothing is inferred. The current owner registration is in [`vertical.manifest.ts`](../../verticals/content/vertical.manifest.ts) and [`staff-search.registrations.ts`](../../verticals/content/src/staff-search.registrations.ts); the governed read is [`published-content-search.read.ts`](../../verticals/content/src/api/published-content-search.read.ts). The exact link limitation is in the [Search linker](../../verticals/commerce-search/src/query/storefront-links.ts). Staff index grants are distinct from public publication and discovery.

## Lifecycle and resolution

Saving a draft changes neither what is published nor the change feed. Publishing makes one revision Current and changes no selection. Publishing the already Current revision with the current version succeeds without a new event. Withdrawal leaves no Current revision, keeps the drafts, and restores and reselects nothing. A stale expected state answers 409 and the refused attempt is audited.

A context is exactly what the caller states (nothing, a channel, or a channel and Storefront application) and reads only its own target: a broader selection does not cover a narrower context. Content derives no context from a host name, address or locale. A Storefront context is answered only while [its owner confirms it](#storefront-contexts-and-targets).

| Outcome (200)            | Meaning                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLISHED`              | the selected variant's Current revision                                                                                           |
| `NO_SELECTION`           | nothing, or explicitly nothing, is selected; with `expectedContentRef`, also a use selected for another Content                   |
| `LANGUAGE_MISSING`       | with `expectedContentRef` and nothing determined in the language: that Content published for this context only in other languages |
| `SELECTED_NOT_PUBLISHED` | the selected variant has no publication yet                                                                                       |
| `SELECTED_WITHDRAWN`     | the selected variant was withdrawn                                                                                                |
| `NOT_FOUND`              | the expected Content does not exist, or the owner does not confirm the Storefront asked about for the channel                     |
| `CONFIGURATION_CONFLICT` | more than one determination exists                                                                                                |

No other variant, language, target or older revision ever stands in. A placed named block answers its own Current revision, or an empty slot with `NOT_PUBLISHED` or `WITHDRAWN` while the page stays.

## Problems

Actions state a `code` in the problem body. Reads state only the problem type and status. The reason of a refused read is neither sent nor recorded: whatever evidence Core keeps of it carries only a generic code.

| Status | Action codes                                                                                                                                                                                                                                                                                | A read answers it when (no code is sent)                                                                                                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | malformed input                                                                                                                                                                                                                                                                             | the input is malformed                                                                                                                                                                                                  |
| 403    | permission, module state or context refusal, the same for existing and missing targets; `content_context_forbidden` when Storefront Registry refuses the requester                                                                                                                          | the same                                                                                                                                                                                                                |
| 404    | `content_record_not_found`, for authorised callers                                                                                                                                                                                                                                          | a record asked for by id is missing; the set or change feed of a Storefront context whose owner no longer confirms it                                                                                                   |
| 409    | `stale_revision`, `stale_version`, `variant_already_exists`, `publication_state_conflict`, idempotency conflicts                                                                                                                                                                            | there is no complete published wording for what was asked; the change feed is asked after a position no change reaches; the media read of a variant that publishes nothing now                                          |
| 422    | `foreign_tenant_reference`, `subject_required_for_kind`, `subject_not_allowed_for_kind`, `block_not_allowed_for_kind`, `legal_not_allowed_for_kind`, `content_link_not_usable`, `named_block_not_usable`, `variant_limit_reached`, `published_content_too_large`, `storefront_not_eligible` | a reference names another Tenant; a set cursor belongs to another context or filter; a published text is too large to answer; a wording cannot be stated whole; the media read of a variant written for another context |
| 503    | `content_persistence_unavailable`, `storefront_context_unavailable`; retryable                                                                                                                                                                                                              | Content, or the owner of a Storefront context, cannot answer now; Core Media gives no answer to the media read, or what is published changed while it answered; retryable                                               |

A consumer treats 503 or no answer as unknown, never as an empty selection, and serves no held text it has not confirmed since.

## Signals and recovery

| Topic                                           | When                                                                       | Payload                                                               |
| ----------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `commerce.content.publication-changed.v1`       | publish or withdraw                                                        | Tenant, Content, variant, revision, change position                   |
| `commerce.content.reference-binding-changed.v1` | publish or withdraw changed the referenced assets, products, links, blocks | the same                                                              |
| `commerce.content.selection-changed.v1`         | a selection changed                                                        | Tenant, use, subject key, language, target, variants, change position |
| `commerce.content.external-domain-changed.v1`   | a host was allowed or disallowed                                           | Tenant, host key (SHA-256 of the host), change position               |

Delivery is at-least-once, unordered and without backfill. A signal grants nothing and carries no text: it says what to read again.

Every published fact has a per-Tenant change position, assigned in the writing transaction. A consumer with nothing stored keeps the position of the first `published-content-set` page, follows the cursor to the end, then applies `content-changes` after the kept position. A `completeness` proof exists only on the last page and only if nothing changed during the traversal; for a Storefront context it holds no longer than the `nextApplicabilityBoundary` its owner states. Without it a consumer deletes nothing on the traversal's strength. A change invalidates every held entry whose use, language and target, variant or dependency it names. The exact rules, including what each failure status means, are stated on the response schemas in `content-contracts`.

An answer is read at one position: if the position moved, the read retries once and otherwise answers 503. The position is the Tenant's, not the use's, so any publication, selection change or host decision of the Tenant while a read is being answered counts, and under steady change a read can answer 503 repeatedly; retry later. A published answer is bounded (4 MiB of stored text and of encoded answer); a read of a page above the bound is refused with 422. Publishing refuses a revision the read could not answer, with 422 `published_content_too_large` and nothing stored: it measures the text as the read would answer it at its widest (every link and host counted usable) with the named blocks it places as they are published now, and keeps 4 KiB for the answer around the text. A named block that grows after the page was published is not seen then (see [Known gaps](#known-gaps)).

## Media availability

`content-media-current` answers, for what one variant publishes now, each media placement of the page and of the named blocks it places, in page order, with the asset reference, the block, the revision and variant that hold it and one state:

| State               | Meaning                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `AVAILABLE`         | Core Media confirms the asset's Current now; it is no download right                          |
| `UNVERIFIED`        | the asset exists, but Core Media does not confirm it as usable                                |
| `ABSENT`            | no such asset for the requester, also one of another company than the one the requester named |
| `UNAVAILABLE`       | the object store cannot answer now                                                            |
| `FORBIDDEN`         | the call was refused: the requester may not ask, or the relayed request was not accepted      |
| `INVALID_REFERENCE` | the stored reference cannot be asked, or the answer was about another asset                   |

It is for a person only, who needs `commerce.content.media.read` for the variant and, for any answer but `FORBIDDEN`, `core.media.asset-current.read` of their own. Content relays the requester through the SDK `call` (`commerce.content.requirement.core-media-current`) to the Current read the Shell hosts, with the company the requester selected, which narrows Core Media's answer; Content keeps no object store credential and reads no Core table. No transaction is open during the call, and the read afterwards proves that the page and its blocks still publish the revisions asked about, otherwise it answers `503`. A missing, rejected or unanswered call, and a missing or surplus entry, answer `503` too: no failure is an empty or available answer. All distinct assets are asked in one time-limited call, so a page placing very many can answer `503` each time; Content sets no limit of its own. A published page that places nothing is answered with no placement without any call. The binding is `verticals/content/src/integrations/core-media-owner.ts`.

Nothing of this reaches a published read: those state the reference and its words, never a state, an address or a file fact, whatever the storage can answer.

## Storefront contexts and targets

Storefront Registry owns whether a Storefront application of the Tenant is Current and which channels it allows. Content asks its published `current-storefront-application` read (`@app/storefront-registry-contracts`), always about the Tenant of the trusted scope, the stated Storefront and channel and the present instant, and relays the requester themselves with no company. Nothing is cached or inferred, and no broader context answers instead.

It is asked by `published-content`, `published-content-set`, `content-changes` and `content-media-current` for a Storefront context, and by `change-selection` before it determines `VARIANT` or `NONE` for a Storefront target. `UNSET` asks nothing, so the determination of an ended Storefront can be removed. Neither saving a variant written for a Storefront nor previewing it asks the owner. Each of the five operations declares its own requirement, `commerce.content.requirement.<operation>-storefront-current`.

| The owner                                                                  | `change-selection`                   | `published-content` | set, change feed, media read |
| -------------------------------------------------------------------------- | ------------------------------------ | ------------------- | ---------------------------- |
| confirms it Current for the channel                                        | applies                              | resolves            | answers                      |
| has no such Storefront, or it is not active, or does not allow the channel | `422 storefront_not_eligible`        | `NOT_FOUND`         | `404`                        |
| refuses the requester                                                      | `403 content_context_forbidden`      | `403`               | `403`                        |
| cannot say, answers about something else, or cannot be reached             | `503 storefront_context_unavailable` | `503`               | `503`                        |

A refused requester is the owner's own answer, given before anything the request names is read. A relayed credential the owner does not accept is no answer to `change-selection` (`503`), while a read receives it from the Core SDK as a refusal (`403`). When the Shell delegates no credential for the call (Storefront Registry or Content is not usable by the Tenant, or Content's credential or binding is missing or stale), there is no answer of the owner at all: `503`, as for every call between modules.

A read asks through the SDK `call` with no transaction open, and then reads Content at one position. `change-selection` asks inside Core's Action transaction but before it locks any determination; the version and the variant are judged after the answer. It waits at most 10 seconds.

The binding is `verticals/content/src/integrations/storefront-context-verifier.ts`.

### Registration of a Storefront application id

A Storefront application id can be registered again. Storefront Registry's `storefrontApplicationId` tells the registrations apart, and Content takes it only from that owner: from the Current answer above and, for the storefront client, from the assertion too.

- A determination at a Storefront target, its change feed entry and its selection event store the confirmed registration. An ended Storefront's `UNSET`, which asks no owner, keeps the stored one.
- A Storefront context reads only the determinations of the confirmed registration. A later registration of the id starts with nothing determined; determining the same choice for it is a change, not `UNCHANGED`, and its feed entry names no previous Variant of the earlier registration. The set cursor belongs to the registration too.

### The storefront client

The client's workload binding is Tenant-wide and its request names no one: which context a published read answers comes from the assertion it is relayed under. The edge obtains it from the Shell with the company scope `tenant` for the Tenant context, and `subject` for a channel or Storefront context, which carries the company and the Storefront the Shell verified the client for.

| The relayed assertion names        | Tenant context | channel context                                          | Storefront context                                     |
| ---------------------------------- | -------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| the Tenant only                    | answers        | `403`                                                    | `403`                                                  |
| a company and a trusted Storefront | `403`          | once the owner confirms that Storefront for that channel | the same, for that Storefront only; any other is `403` |
| a company, no trusted Storefront   | `403`          | `403`                                                    | `403`                                                  |

Content takes the Storefront and its registration from the verified assertion, never from the request, and refuses a foreign Storefront before it looks anything up or asks anyone. The registration the owner confirms must be the one the assertion names, for a channel context too: otherwise `403`, and an assertion that names no registration reads the Tenant context only. A channel context names no application, so the owner is asked about the trusted Storefront: one channel's texts are shared by every Storefront the owner confirms for it. The call to the owner is relayed for the Tenant alone, so holding a client to its own Storefront is Content's check and not the owner's.

`published-content`, `published-content-set` and `content-changes` decide this on every request, page and continuation. A Storefront the owner no longer confirms gets the answers of the table above, for a channel context too; an ended workload binding gets `403`. No other scope, language or revision ever stands in. A set cursor belongs to one target and one filter, a Storefront cursor to its application, and is `422` for any other. A change position is the Tenant's number and names no context: a consumer keeps one for each context it reads. `published-wording` and `content-media-current` are not open to the client.

A person reads the published contexts in Tenant operation scope. Core normalizes a selected company for a tenant-scoped operation; this does not authorize an explicitly incompatible request scope or a machine caller.

### The publication build of Channel Publication

`published-content`, `published-content-set` and `content-changes` also admit the registered worker delivery of Channel Publication (`accessWorkload` `commerce.channel-publication.owner-reads`, #2230). Its request names the `publication` it reads for: the Channel, the Storefront key and the application identifier. Content answers only

- a worker delivery of that workload from `channel-publication`, with no company and no trusted Storefront;
- for a context inside the publication: the Tenant, its Channel or its Storefront;
- while the Storefront Registry, asked as that same build under Content's registered call, confirms exactly that application and publishes the Channel to anyone. This is asked on every read, page and continuation, for the Tenant context too.

An application or Channel that is not confirmed is no context: the set and the change feed answer `404`, the published read `NOT_FOUND`. Everything else of a workload is `403`: another source or mode, a recovery, a request with no publication or with another context, and every other read of Content. A holder of that workload binding is judged by this rule alone, however it called, so no person's or client's rule admits it. Owner and security review of this admission is open.

## Boundaries with other owners

- **Catalog.** Product, Variant and Product Category references are stored identities, answered as `NOT_VERIFIED_BY_CONTENT`. Content never calls Catalog and states no price, stock, visibility or offer. A collection is an ordered editorial list; a consumer filters it under its own authority.
- **Core Media.** A media placement keeps the exact asset reference and its words (alternative text or decorative flag, caption, summary, transcript). Content stores no byte and makes no address. Its only call is the [media read](#media-availability); upload, download and their permissions stay Core Media's, and another file is another asset placed by a new revision.
- **External links.** Only canonical `https` addresses are stored: at most 2,048 characters, with a plain host name (no IP literal, userinfo, percent-encoding in the authority or whitespace) and no port but the default 443, so a Tenant host on another port cannot be linked. A link is usable in a published answer only while the Tenant allows its exact host; otherwise its target carries neither the address nor the host, and only the page's `dependencies.hostKeys` names the host, as an unsalted SHA-256, so a consumer knows what to read again.
- **Content links** are usable only while their target use resolves to that Content for the same context.
- **Privacy.** `published-wording` answers the exact plain text of a published revision with its language, publication identity, change position and SHA-256, and flags text longer than a Notice Version holds. It is a staff read of the stored text: the external-host allow list is not applied to it, so an address the allow list refuses is still written in the wording, and a consumer must not turn its addresses into live links. Privacy, which owns these limits, takes a narrower language tag than Content (two or three letters, then subtags of two to eight letters or digits, so a single-character subtag such as `x` is refused) and wording of at most 100,000 characters, where Content accepts any canonical BCP 47 tag and flags only the length. Creating the Notice Version is the consumer's own second step in Privacy; Content calls nothing there and records nothing about it. A published page is not a Notice Provision, an acceptance or a consent.
- **Storefront Registry.** Content holds a Storefront application's identifier and channel and nothing else of it. Whether they may be used is [the owner's answer](#storefront-contexts-and-targets) every time; registering, activating and retiring Storefronts stay that owner's work.

## Operating it

- The module's default activation state is `inactive`; an operator activates `commerce.content` per Tenant.
- `mise exec -- pnpm db:migrate` applies the schema; `db:verify` checks grants, RLS and append-only protection.
- Capabilities reach a Tenant through the published authorization release, as for every module (see [Known gaps](#known-gaps)).
- Content does not create the Core Media integrity principal. Where a Tenant's Core Media downloads are served, verify that one `system` principal bound to `core.media.integrity` is enrolled for it ([Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal)); without it a damaged download stops but is not recorded.
- A storefront client needs a service Principal with an active `commerce.storefront-client` workload binding and its own API key, which only the Shell token endpoint accepts. Content is reached for it by the Commerce Storefront API edge, which must be in the installed composition and readable for the Tenant. A channel or Storefront context also needs the client bound to its company and Storefront in the Shell, as for the other storefront reads.
- The server needs the standard database, SpiceDB, gateway verification and composition configuration, and for its two owner calls its module credential and the Shell gateway base URL ([Deployment](DEPLOYMENT.md#module-credentials-and-bindings)). It needs no object store and no worker. While the credential or the Shell's binding is missing, the media read of a page that places media, and everything about a Storefront context or target but `UNSET`, answers `503`.
- A Storefront context or target also needs Storefront Registry in the installed composition and active for the Tenant, and the Storefront registered and active there.

## Acceptance run

`scripts/integration/content-acceptance.test.mts` runs the composed cases: the built Content, Privacy and Storefront Registry servers; the Shell's production runtime, hosted by its test fixture, issuing staff assertions from API keys and exercising a browser-session create in C4-01 and the storefront client's assertion by the edge relay (the client's key to the token endpoint, then a delegation under the edge's module credential, which this suite performs itself; the edge routes are composed in `commerce-storefront-content.test.ts`), delegating to Content's module credential and serving Core Media's upload, download and current-asset routes; PostgreSQL; SpiceDB; an S3-compatible object store emulator (MinIO, **not** a real provider); and Core's Outbox worker entry delivering to a reference consumer that the suite declares. Identities, module credentials, grants, module states, Storefront registrations (written through the Registry's own database routines as fixtures; the Registry now has governed registration Actions) and the composition are fixtures, and the reference consumer is not a deployed downstream consumer.

CI runs it as `whole:content-acceptance` (`scripts/ci/run-content-acceptance.sh`) when Content, its contracts, Privacy, Storefront Registry or its contracts, the Shell or Core runtime is affected, and uploads `content-acceptance-evidence-<attempt>`: the commit, the source revision of each compiled server, every case with its result, the cases the suite cannot execute with their reason, and the request and response of each step without credentials. A failed, skipped or unreported case fails the job. Locally, build the deployments from a clean commit as CI does, start the integration services and the emulator (`scripts/ci/start-core-media-object-store.sh`) and run the script from `app/` with `CONTENT_ACCEPTANCE_EVIDENCE_DIR` and the `ONTOS_CI_MINIO_*` and relay port settings of the workflow.

## Recorded decisions

- Content is Tenant level; one variant or none per use, language and exact target; no language, target or revision fallback.
- No second approver, scheduled publishing, quality gate, delete or rollback.
- Public reads are protected; none is anonymous.
- A text is refused rather than answered in part or with omissions.
- A link that cannot be used is answered without its address or host; the page's `dependencies.hostKeys` states an unsalted SHA-256 of every external host it names, usable or not.
- Media availability is a staff read of the Current publication, asked as the requesting person; no published read and no machine caller gets it.

## Known gaps

Each is classified, owned and decided in the [gap register](CONTENT_GAPS.md).

- **CMS route and page admission.** Core now normalizes a selected company away for a Tenant-scoped (`legalEntityScope: 'forbidden'`) operation; C4-01 asserts a successful browser-session Content create. This does not provide CMS page admission: Content declares no Shell navigation or page contribution, and non-access-administration protected contributions still use the Shell's company scope rule. D28.1 must prove the real governed page/Read/Action path and permission enforcement. See [Core scope](../../packages/core-runtime/src/operations/context.ts), [Shell admission](../../apps/shell-super-app/api/modules/shell-access-decisions.ts) and [C4-01](../../scripts/integration/content-acceptance.test.mts).
- **Downstream evidence.** D24 edge, Registry-owned D25 address delivery, D26 Search and D27 Publication have their own implementations and acceptance; the D23 suite's reference consumer cannot prove them. Content has no URL: withdrawal is not URL retirement or cache invalidation.
- **Scoped edge reads and rollout.** The D23 owner (#2230) and D24 edge (#2231) support the `contentScope` values `TENANT` (default), `CHANNEL` and `STOREFRONT` in trusted scope without fallback. Content/security review of the registration UUID amendment is still required before rollout (see [#2244 verification](../evidence/1562/2244-verification.md)). Before upgrading, check for existing Storefront rows. The [migration](../../verticals/content/drizzle/20261214095946_determination-storefront-registration/migration.sql) at `319a0cf8` adds registration checks without populating the new UUID on existing rows. Such rows with a Storefront key fail the checks. [PR #2292](https://github.com/TechsioCZ/ontos/pull/2292) proposes a correction. No deployment or Tenant activation is recorded here.
- **The storefront workload binding is Tenant-wide** ([D23-G14](CONTENT_GAPS.md)). What holds a client to one Storefront is the Storefront the Shell verified in its assertion and Content's check of it.
- **A Storefront confirmation can end at any time.** Without a stated end a set's `completeness` carries no boundary, and no Content change or signal tells that the owner no longer confirms the Storefront.
- **Public media delivery.** Core Media has explicit public-use grant/revoke and the anonymous public-id route (see [Core Media](CORE_MEDIA.md#public-use-and-the-anonymous-route)). A Content reference grants no bytes. Since #2293 a `published-content` request that states `mediaPublicUse` asks Core Media once, after the read's own transaction, for the first 100 distinct placed assets and answers `publicId` on their placements; without an answer the text is served and marked `UNAVAILABLE`. The question covers every placed asset, including those of units the D24 edge then withholds, which count toward the 100; the edge drops the id of a withheld placement with the placement, and the composed suite proves none leaves it. A page with more than 100 distinct assets can therefore leave a shown image without its id; the owner of the edge disclosure order may revisit this. The D24 edge states the application the Registry confirmed and relays both, and the reference Storefront builds the image address from `ONTOS_CORE_MEDIA_PUBLIC_BASE_URL`; without an id or that setting it stays `BLOCKED_UPSTREAM`. Evidence and its limits are in [the #1574 evidence](../evidence/1562/1574.md#public-images-of-content-2293-20-december-2026). One headless-browser run showed the image load and disappear (see the evidence for its real and substituted parts); no real object store provider, no TLS and no deployed host has been run. #1866 covers authorized audience selection and Registry validation. The Current media read has run against a storage emulator only.
- **Catalog references are not verified**, and a mistyped reference can be published. A marketing copy's subject cannot be changed.
- **A published page can become unreadable when a block it places grows.** The published read is bounded (4 MiB of stored text, counting a placed named block once per place, and of the encoded answer, which also states every product an image of data is about). Publishing refuses a revision that is already too large, but a named block published later can push pages that place it over the bound: the block's own publication does not look for its pages, the page stays `PUBLISHED` in the set, and the read answers 422 until a new revision of the page or of the block is published.
- **Existing-environment capability adoption.** Core now publishes reviewed authorization catalogs and supports explicit tenant Adoption (#2249, merged PR #2261). Existing environments need a published compatible release, verified Full access follow for the unchanged template or authorized Role changes for other Roles, and current Principal assignment; publication alone grants nothing. See [ADR-0030](../../../docs/adr/0030-granular-authorization.md#accepted-amendment-full-access-follows-future-permissions) (19 December 2026). CMS-specific release/adoption/route evidence is still required. See [authorization evidence](../evidence/2249.md).
- **Privacy**, which owns the limits (no open owner issue), accepts a narrower set of language tags than Content, takes wording up to 100,000 characters (longer needs an Evidence Artifact, which Content does not make), and its notice presentation is not available.
- **SEO.** Texts of placed named blocks are not merged into the page's, several unbound entries of one field are all published without a preference, and no quality advice is given.
