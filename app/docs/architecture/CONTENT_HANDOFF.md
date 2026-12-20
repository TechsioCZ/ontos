# Content handoff to D24 to D28

What Content (D23, #1448) hands to the Commerce Storefront API (D24), Storefront Application (D25), Search (D26), Channel Publication (D27) and the Admin CMS (D28, #1543): the contracts and their versions, what is done, what is missing and who owns it, and what each consumer must do because Content cannot. It is the handoff of #1462 (case C4-12). Mechanics are in [Content](CONTENT.md), the other owners' readiness in the [readiness matrix](CONTENT_READINESS.md), and every open gap in the [gap register](CONTENT_GAPS.md).

**Done** means built and exercised in the referenced composed or module test; **Built** means present in source, not a fresh test or deployment claim. **Blocked** means a required dependency is absent or not accepted. The D23 acceptance run is historical; this handoff records owner changes through 2026-12-19. No Content deployment or tenant activation is evidenced here; default module state is `inactive`.

## Contracts and versions

| Item                       | Value                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module, app, port, schema  | `commerce.content`, `content`, 4122, `content`                                                                                                                        |
| Published schemas          | `@app/content-contracts` 0.1.0 (document, domain, reads, resources)                                                                                                   |
| Entrypoint `schemaVersion` | `1` for every Action and read                                                                                                                                         |
| Document format version    | 1 (`CONTENT_DOCUMENT_FORMAT_VERSION`, `packages/content-contracts/src/document/document.ts:15`)                                                                       |
| Wording rendering version  | 1 (`WORDING_RENDERING_VERSION`, `verticals/content/src/domain/wording.ts:19`, answered as `renderingVersion`)                                                         |
| Set completeness revision  | `commerce.content.published:v1:position:<n>` (`verticals/content/src/api/published-content-set.read.ts:197`)                                                          |
| Change topics              | `commerce.content.{publication,reference-binding,selection,external-domain}-changed.v1`                                                                               |
| Outbox payload schemas     | `@app/content/outbox/commerce-content-*-changed-v1`                                                                                                                   |
| HTTP                       | `POST /content-api/content/actions/<name>` and `POST /content-api/reads/<name>`                                                                                       |
| Assertion                  | Shell gateway assertion for audience `content`; scope follows the operation, including the media and trusted storefront exceptions; `Idempotency-Key` on every Action |
| Owners Content calls       | Core Media `asset-current` (the media read) and Storefront Registry `current-storefront-application` (Storefront contexts), each relaying the requester               |

**Which client to call.** Use the governed clients described in [Content](CONTENT.md#calling-content). Explicit authorization is required for server-to-server relays. A browser session can operate Tenant-scoped Content through the governed runtime (G51); page admission is a separate Shell concern. The original composed run called 19 clients (8 Actions and 11 reads); later registrations are not covered by that count. Action schemas remain in `verticals/content/shared/action-contracts.ts`.

**The storefront client is relayed by the edge** ([D23-G53](CONTENT_GAPS.md)). The three published reads declare `accessActor` for the caller `commerce-storefront-api` and the subject workload `commerce.storefront-client`; no Action admits a module. The client's own API key is accepted only by the Shell token endpoint, so the edge takes the client's token, delegates a gateway assertion for audience `content` under its own module credential and calls Content with it. Since 2026-12-07 the edge serves five anonymous `B2C` Content routes, initially for the Tenant context and now with the explicit `contentScope` selector of #2231, and withholds every unit that names a Product or Variant the storefront does not show ([Commerce Storefront API](COMMERCE_STOREFRONT_API.md#content)). The other admitted callers include Commerce Search's dedicated `published-content-search` read and Channel Publication's registered build ([the publication build](CONTENT.md#the-publication-build-of-channel-publication)).

### Channel and Storefront reads by the storefront client

Built by #2230 (D25 Q4/B) and #2231 (D24 edge); the registration UUID amendment's Content and security review remains pending. The Content request and response schemas retain `schemaVersion` `1`; D24's compatible `contentScope` parameter selects the context. What an edge must do:

| Context asked for              | Delegate with company scope                    | The assertion then names               |
| ------------------------------ | ---------------------------------------------- | -------------------------------------- |
| `{}`                           | `tenant`                                       | no company and no Storefront           |
| `{ channel }`                  | `subject`                                      | the company and the trusted Storefront |
| `{ channel, storefrontAppId }` | `subject`, `storefrontAppId` = the trusted one | the company and the trusted Storefront |

A `subject` assertion is refused the Tenant context and a `tenant` assertion every other one, so an edge picks the scope per request. Which channel a request may name, and whether an anonymous visitor may read a `B2B` one, is the edge's decision: Content asks only whether the owner confirms the trusted Storefront for the channel, and Q4/B widens no public `B2C` route to `B2B` browsing.

| What happens                                                                  | Point read            | Set and change feed             |
| ----------------------------------------------------------------------------- | --------------------- | ------------------------------- |
| the assertion does not allow the context, or names another Storefront         | `403`                 | `403`                           |
| the owner confirms another registration than the assertion names              | `403`                 | `403`                           |
| the owner does not know the Storefront, or it is not active or not on channel | `200` `NOT_FOUND`     | `404`                           |
| the owner refuses the requester                                               | `403`                 | `403`                           |
| the owner cannot say or cannot be reached                                     | `503`, retryable      | `503`, retryable                |
| nothing usable is selected at the exact target                                | `200` with the reason | no entry, or the entry's reason |
| a set cursor of another target or filter                                      | not applicable        | `422` (set)                     |
| a change position ahead of every committed change                             | not applicable        | `409` (feed)                    |

Continuation: keep one change position and one cursor for each context, never carry either to another, and drop them when the context changes. The set refuses a foreign cursor; a position is the Tenant's bare number, which the feed cannot tell apart, so only the consumer keeps it with its context. `completeness` carries the owner's `nextApplicabilityBoundary` where one is stated. A channel's texts are the same for every Storefront confirmed for the channel; a Storefront's determinations are its registration's alone, and a re-registered application id reads none of the earlier registration's determinations ([Content](CONTENT.md#registration-of-a-storefront-application-id)). That registration check is newer than the product owner's approval of 14 December 2026.

## Permissions

The capability, risk and grant target of every Action and read are the tables in [Content](CONTENT.md#operations). Three rules matter to a consumer.

- The storefront client is the `commerce.storefront-client` workload. It needs an active workload binding and its own API key (accepted by the token endpoint only; the edge relays it), needs no grant, and reads [the contexts its assertion allows](CONTENT.md#the-storefront-client) ([D23-G16](CONTENT_GAPS.md), decided 2026-12-10).
- `published-wording` and `content-media-current` are not open to the storefront client or a module. The media read is for a person and needs that person's own `core.media.asset-current.read`, otherwise every placement answers `FORBIDDEN`.
- Core now publishes reviewed authorization catalogs and supports explicit tenant Adoption (#2249, merged PR #2261). Existing environments need a published compatible release, verified Full access follow for the unchanged template or authorized Role changes for other Roles, and current Principal assignment; publication alone grants nothing. See [ADR-0030](../../../docs/adr/0030-granular-authorization.md#accepted-amendment-full-access-follows-future-permissions) (19 December 2026). CMS-specific release/adoption/route evidence is still required. ([D23-G09, G34](CONTENT_GAPS.md)).

## What a consumer must handle

The outcomes of a published read and the problem statuses are tables in [Content](CONTENT.md#lifecycle-and-resolution). The rest:

- **A context reads only its own target.** A Channel context does not inherit the Tenant selection, and a Storefront context inherits neither ([D23-G01](CONTENT_GAPS.md), accepted). Ask for the exact context and treat `NO_SELECTION` there as nothing to show.
- **`NO_SELECTION` and `LANGUAGE_MISSING` need `expectedContentRef`.** Without it a language that does not exist for the Tenant answers `NO_SELECTION`. With it, a missing language answers `LANGUAGE_MISSING` only when that Content is published in other languages (`verticals/content/src/domain/resolution.ts:92-100`), and a use the Tenant selected for a different Content answers `NO_SELECTION`, the same answer as an explicit "none". So a consumer must already know the Content id to learn that a language is missing, and `NO_SELECTION` never means that the Tenant chose nothing.
- **`CONFIGURATION_CONFLICT` cannot occur in production.** One stored determination exists per exact target, enforced by the unique key `use_selection_key_uk` (`verticals/content/src/database/schema.ts:368`); only the pure resolution function can return it (`verticals/content/src/domain/resolution.ts:141-143`). Handle it as "serve nothing", not as a state to expect.
- **A link** is `usable: true` with its address or Content target, or `usable: false` with neither. A Content link states `contentRef` and `useKey`. A Catalog target states the stored reference and `verification: NOT_VERIFIED_BY_CONTENT`. A Variant link or subject carries the Variant reference only and no Product reference (`verticals/content/src/domain/public-projection.ts:83`), so D24 needs a Catalog step to decide Product-level visibility.
- **A placed named block** answers `PUBLISHED` or an empty slot with `NOT_PUBLISHED` or `WITHDRAWN`.
- **Status handling.** On 403 stop serving everything of the context. On 503 or no answer treat the state as unknown, serve nothing unconfirmed, and never read it as "no selection". On 422 of a published read serve nothing for that use. On 409 of the change feed bootstrap again. On 404 of `published-content-set` or `content-changes` for a Storefront context its owner no longer confirms the Storefront for the channel: stop serving the whole context, because no change and no signal announces it. An admitted storefront client and registered publication build can also read their exact allowed contexts; a refusal is never a fallback.
- **A refused read states only status and problem type**, never a reason code, and records none ([D23-G52](CONTENT_GAPS.md)); Action problems state a `code`.
- **Published wording is a derived rendering.** `published-wording` writes the title, the block texts, list and procedure markers (`- `, `1. `), `<address>` for an external link, `header (unit): cell` lines for tables, and blank lines between blocks (`verticals/content/src/domain/wording.ts:33-100`). It drops heading levels and block ids. It is stable only while `renderingVersion` is 1; a consumer that stores the wording stores that version with it. The Tenant's exact words are the revision's text; the wording is its plain-text rendering.
- **Withdrawal is not URL retirement.** Content has no URL, slug, redirect or canonical, so a withdrawal retires nothing and invalidates no cache ([D23-G45](CONTENT_GAPS.md)); the signals and the change feed say what to read again. Storefront Registry owns URL reservations. D24 checks disclosure.
- **Navigation.** Content has no menu structure. A navigation list is a `COLLECTION` (its items) or a `BANNER` link; D25 decides what is a menu.

### Recovery

1. Read `published-content-set` from the first page and keep that page's `changePosition`.
2. Follow `nextCursor` until `traversalFinished`.
3. Read `content-changes` after the kept position until `complete`, and read again what each change invalidates.
4. Delete held entries nobody names only when the last page carried `completeness`, and never after its `nextApplicabilityBoundary`.
5. Signals are hints: at-least-once, unordered, no backfill. A lost delivery is recovered by step 3. A 422 for a cursor of another context or filter means a new traversal without a cursor.

`verticals/content/tests/support/reference-consumer.ts` is a reference implementation for tests only.

## Duties that Content cannot do for a consumer

Content filters nothing and never reads prose to find products. Products are declared on the unit that carries them or typed as a link in it. These are the duties of D24, and of D28 for the editor.

- **Withhold a unit when any product bound to it is not `ELIGIBLE`.** A part naming products is one inseparable unit (`packages/content-contracts/src/document/block-base.ts:9`). Drop an inseparable block whole, never in part, and reveal no omitted entry through counts or cursors, as #1454 and #1455 require.
- **Check every place that carries products:** the top-level `subject` of a marketing copy, `titleSubjects`, each block, each table row and column, each collection item, each SEO entry and the attribution. The top-level `subject` of a marketing copy binds the whole text although its blocks answer `subjects: []`.
- **A comparison table's own `subjects`** hold only what is declared on the table or linked in its caption. Each row and each column states its own products and can be withheld on its own (`packages/content-contracts/src/document/subjects.ts:40-48`). A consumer that checks only the table's field can show a hidden product through a row or column.
- **A chart without `dataBlockId`** carries only the products declared on it; with it, it is also about every product of the block it names.
- **Never turn text into a link**, not even text that is an address (D23-G35). The allow list judges typed link targets only. A link's visible words stay readable after its host is disallowed.
- **`published-wording` writes external addresses whatever the allow list says**, for every kind. It is a staff read; a consumer must not make live links of its addresses.
- **`decorative: true` means an empty alternative text**; never invent one.
- **A published answer states no asset state** ([D23-G37](CONTENT_GAPS.md)): treat every asset as unverified. The one machine statement is public use (#2293): a `published-content` request with `mediaPublicUse` gets `publicId` on a placement whose asset has a current grant, and the marker `ANSWERED` or `UNAVAILABLE`. The media read is for a person.
- **Free text is not scanned for personal data or claims** ([D23-G50](CONTENT_GAPS.md)).
- **Content grants no visibility, price or stock.** It states none of them, and a consumer must not read one into a text.

## D24 Commerce Storefront API (#1412 tracking, #1422, #1427)

| Item                                                                                                       | State                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published read, set and change feed for the Tenant context under the storefront client                     | Done (composed cases C4-01, C4-04, C4-10)                                                                                                                                         |
| Channel and Storefront contexts for the storefront client                                                  | Built: #2230 + #2231; exact `contentScope` requests. Content/security review and deployment acceptance remain open.                                                               |
| Storefront targets, and Storefront contexts for staff, with the owner's boundary in the completeness proof | Composed C4-03s; Registry registration Actions now exist (#2244 / PR #2264); target environment registration and use still require proof (G55).                                   |
| Product bindings per block, table row, collection item, test and question                                  | Done (composed case C4-06)                                                                                                                                                        |
| Bindings per table column, title, SEO entry, attribution and top-level `subject`                           | Done at module level (`production-http-collections.test.ts`, `production-http-seo.test.ts`, `production-http-marketing.test.ts`); the composed case does not assert them          |
| Filtering a comparison or collection by `VISIBILITY`, counts and cursors                                   | Partly built: the edge withholds Content units about Products Assortment does not show; counts and cursors over an offer stay with D24 (#1422) ([D23-G05, G48](CONTENT_GAPS.md))  |
| Price, availability, first-visit product outcomes                                                          | Blocked: Pricing #895 and #896, Availability #874 ([D23-G06, G07, G46](CONTENT_GAPS.md))                                                                                          |
| Reading Catalog, Pricing and other owners as the storefront client                                         | Missing ([D23-G46](CONTENT_GAPS.md))                                                                                                                                              |
| A module identity for D24 server-side reads                                                                | Built 2026-12-07: the edge relays the storefront client ([D23-G53](CONTENT_GAPS.md)); composed through the real Shell, edge, Content, Storefront Registry, Assortment and Catalog |

## D25 Storefront Application

Since #2244 (merged PR #2264), OntOS Storefront Registry owns hosts, languages, typed address assignments, canonical, aliases, history and inventory. The Storefront is stateless; consumers use Registry-owned authorized Reads, not a reverse Storefront endpoint or shared Storefront Client credentials. Address assignment is not disclosure. The legacy import #1578 stays PARK. This supersedes conflicting implementation assumptions in historical closed #1573, #1575 and #1576.

| Issue | Item                                                                                                                                   | State                                                                                                                                                |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1569 | Content has no URL, slug, redirect or canonical; identity is `contentRef`, `useKey`, language and target                               | Registry reserves URLs for exact typed targets                                                                                                       |
| #1572 | `403`, `503` and absence are distinct outcomes; unavailability is never absence                                                        | Done (composed outage case)                                                                                                                          |
| #1574 | Structured blocks (no HTML), optional SEO entries per field with subjects, optional attribution and publisher                          | Done (composed case C4-09). HTML, title, canonical, hreflang and structured data are D25's                                                           |
| #1575 | A Content link states `contentRef` and `useKey`; a Catalog link states the stored reference; see G49 for the separate Catalog read gap | Registry owns exact typed address resolution (#2244); no link without confirmed exact target and current disclosure.                                 |
| #1576 | Withdrawal is not URL retirement or cache invalidation (G45)                                                                           | Registry-owned address inventory/history and Current owner revalidation; consumers reconcile, never reconstruct slugs.                               |
| #1577 | Real URLs, HTML, access and redirects                                                                                                  | D25/Registry routes built (#2264); some #2244 acceptance rows remain blocked/not run; D23 C4-08 delivery remains `NOT_RUN`, image delivery is #2293. |

**Content images ([D23-G08](CONTENT_GAPS.md)).** #1866 covers authorized grant management. Since #2293 the D24 page response carries `publicId` and `mediaPublicUse`, and D25 addresses the image as `<ONTOS_CORE_MEDIA_PUBLIC_BASE_URL>/core/media/public/<publicId>`, never from the asset id. Verify the application's registration even for Tenant Content. On missing identity, missing grant or failed verification, keep the text alternative. See [ADR-0038](../../../docs/adr/0038-storefront-registry-owns-public-addresses.md#public-image-audience-accepted-19-december-2026).

D25 still lacks SEO texts from placed named blocks and receives the subject reference without the Product's name ([D23-G39](CONTENT_GAPS.md)). Content publishes all unbound SEO entries for a field without declaring a preference ([D23-G40](CONTENT_GAPS.md)). The staff Read `content-revision-preview` supplies no public page.

## D26 Commerce Search

Content exposes `published-content-search` to Commerce Search relaying the admitted B2C storefront client (Tenant pages, not an exact scoped inventory). It also registers its own Tenant-scoped, permission-governed OntOS staff index units. Neither proves deployed Commerce Search or CMS search/page acceptance. The current Commerce Search Content hit lacks an exact scope and page use for a Registry URL; no inferred link is allowed.

| Item                                                                                   | State                                                                                                                                                        |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Bootstrap, change feed and the four change signals with stable ids and positions       | Done (composed case C4-04: one delivery of each topic through the Outbox worker entry)                                                                       |
| Indexable text: `published-content` per use and language; the set lists determinations | Done                                                                                                                                                         |
| Visibility in search results                                                           | Missing: Search and Assortment; Content grants none                                                                                                          |
| Which uses to index                                                                    | Missing: D26 decides; Content has no index flag                                                                                                              |
| A Search caller admitted to Content reads                                              | Built: dedicated `published-content-search` read with Commerce Search relaying the B2C storefront client. Does not grant arbitrary inventory/changes access. |

Index only what a read confirmed. A `PUBLISHED` set entry does not promise that the published read can answer it: a page whose placed block grew after it was published, above the 4 MiB bound, is refused with 422 ([D23-G31, G38](CONTENT_GAPS.md)); publishing a page that is already too large is refused with 422 when it is published.

## D27 Channel Publication

| Item                                                                 | State                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Revision, change position and the `reference-binding-changed` signal | Done (composed case C4-04)                                                     |
| Storefront URL identity for a sitemap or feed                        | Registry supplies addresses. Content confirms publication.                     |
| Product feed text                                                    | A marketing copy is keyed by its subject; whether it may enter a feed is D27's |
| A Publication workload admitted to Content reads                     | Done: the registered build, for one confirmed publication (#2230)              |
| The last significant change of a page, for a sitemap `lastmod`       | Missing: Content records publication times and judges no significance          |

## D28.1 Admin CMS (#1543, activated; `status:tracking`)

The PO activated D28.1 on 2026-12-03. Its own `status:now` leaves govern the Launch scope of 2026-12-14 independently of D28.2. Both require the same Shell admission rules ([ADR-0030](../../../docs/adr/0030-granular-authorization.md#staff-pages-and-operation-scope), #1845/#1846 and #1855/#1857). C4-01 covers a browser-session Content create. Core already omits the selected company for Tenant-only operations, but Content still has no Shell navigation or page contribution and Shell still requires a company for ordinary protected pages. Verify navigation and direct entry with and without a selected company, then the actual authorized Read and Action. A `tenantActionKey` assertion is limited to its one named Action and cannot admit a Read. See [G51](CONTENT_GAPS.md).

| Item                                                                                                     | State                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authoring, preview, publish, withdraw, selection, external hosts and history as public contracts         | Done (composed cases C4-01 to C4-07)                                                                                                                                                 |
| `rename-content`, the management list and detail, the selection list                                     | Done: one successful call each in the composed run; paging, filters and refusals at module level                                                                                     |
| Optimistic versions and stale refusals on every write                                                    | Done: `409` with the refused attempt audited. a preview reads one exact revision, so Content offers no side-by-side of two competing drafts and resolving a conflict is the editor's |
| Restricted editors by record                                                                             | Done at module level. Show an editor that the selection right covers the use, not the chosen variant ([D23-G20](CONTENT_GAPS.md))                                                    |
| Per-Storefront selection and reading it back                                                             | Done (composed case C4-03s), with a personal API key and a registered Storefront                                                                                                     |
| Media availability of the Current publication for an editor (`content-media-current`)                    | Done (module level and composed C4-08b, C4-08c); needs the person's `core.media.asset-current.read`                                                                                  |
| **Duty of the editor UI:** declare products on a banner's image, paragraphs, SEO entries and attribution | Missing: D28. Content binds only what is declared or typed as a link in that unit ([D23-G36](CONTENT_GAPS.md))                                                                       |
| Preview of a draft with its file bytes                                                                   | Not provided by the Content preview; protected asset bytes require the separate Core Media download permission. No picker/editor integration is established.                         |
| Editorial quality advice                                                                                 | Missing: D28 ([D23-G12](CONTENT_GAPS.md))                                                                                                                                            |
| Detection of personal data in free text                                                                  | No automatic scanner in the Launch CMS: PO excluded #1897. Existing privacy/owner rules remain.                                                                                      |
| CMS screens, editor, UX                                                                                  | Missing from the Content manifest; active D28.1 work under its own leaves.                                                                                                           |
| Capabilities in existing environments                                                                    | Built: explicit release/Adoption lifecycle (#2249 / #2261); no implicit grants. Verify actual CMS capabilities and scoped grants in the target environment.                          |

## Other owners

| Owner               | Handover                                                                                                                                                                                                                                                                                                                 | State                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core Media          | `content` admitted to `asset-current` ([approval trail](CONTENT_GAPS.md#approval-trail))                                                                                                                                                                                                                                 | Done. A real object store provider was not run (emulator only)                                                                                                                |
| Operator            | `ONTOS_GATEWAY_MODULE_API_KEY_CONTENT` and Content's entry in `ONTOS_GATEWAY_MODULE_BINDINGS` ([Deployment](DEPLOYMENT.md#module-credentials-and-bindings))                                                                                                                                                              | Missing: issued by a human before the first deploy; until then the media read of a page with media, and every Storefront context or target but `UNSET`, answer `503`          |
| Operator            | Storefront Registry in the published composition, built from a commit that holds D23 and active per Tenant; deploy it with or before Content (an older build refuses Content with `403`)                                                                                                                                 | Missing: no deployment yet                                                                                                                                                    |
| Operator            | the Core Media integrity principal enrolled per Tenant ([Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal))                                                                                                                                                                                                   | Missing; Content does not create it                                                                                                                                           |
| Storefront Registry | `content` admitted to `current-storefront-application` and its operation reference published ([approval trail](CONTENT_GAPS.md#approval-trail))                                                                                                                                                                          | Done                                                                                                                                                                          |
| Storefront Registry | Governed application-registration and revision Actions; hosts, languages and address lifecycle (#2244 / #2264)                                                                                                                                                                                                           | Built; verify the installed composition, grants and actual registration.                                                                                                      |
| Privacy             | `published-wording`, then `create-notice-version`: shown once in the composed run with an interrupted reply. The language pattern is narrower than Content's and wording above 100,000 characters needs an Evidence Artifact ([D23-G11, G23](CONTENT_GAPS.md)); presentation is unavailable ([D23-G47](CONTENT_GAPS.md)) | Handoff done by a person; presentation missing                                                                                                                                |
| Core, platform      | [D23-G09, G14, G19, G34, G51](CONTENT_GAPS.md)                                                                                                                                                                                                                                                                           | Release and tenant-operation scope mechanisms built; residual CMS page admission and target-specific adoption/authorization proof remain; other gaps retain their own owners. |

A repeat of a committed Action by a caller who has lost the permission answers `409 action_already_committed` without the result (Core's contract), not `403`.

## Open behaviour the consumers should know

| Gap                             | What it means                                                                            | Class and state                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [D23-G01](CONTENT_GAPS.md)      | a broader selection does not cover a narrower context                                    | `HITL_PO`, accepted as built 2026-12-02                                    |
| [D23-G16](CONTENT_GAPS.md)      | which channel and Storefront the storefront client may read                              | `HITL_PO`, decided 2026-12-10, review pending                              |
| [D23-G17](CONTENT_GAPS.md)      | history is append-only; a revision with personal data cannot be erased                   | `HITL_PO`, accepted as built 2026-12-02                                    |
| [D23-G21, G24](CONTENT_GAPS.md) | restricted-editor visibility of other records; wording of placed blocks through the page | `HITL_PO`, accepted as built 2026-12-02                                    |
| [D23-G51](CONTENT_GAPS.md)      | Tenant operation scope works; CMS page admission remains separate                        | Historical acceptance 2026-12-02; superseded in Core, CMS integration open |
| [D23-G31, G38](CONTENT_GAPS.md) | a block that grows after pages placing it were published can make them unreadable        | `DEV_DECISION`, accepted                                                   |
| [D23-G52](CONTENT_GAPS.md)      | refused reads state no reason code                                                       | `DEV_DECISION`, stated in the contract                                     |
| [D23-G53, G55](CONTENT_GAPS.md) | Edge routes incl. exact scoped reads; Registry registration Actions exist                | Built (#2230/#2231, #2244); rollout and acceptance separate                |
