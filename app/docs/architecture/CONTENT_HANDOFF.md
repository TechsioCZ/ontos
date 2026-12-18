# Content handoff to D24 to D28

What Content (D23, #1448) hands to the Commerce Storefront API (D24), Storefront Application (D25), Search (D26), Channel Publication (D27) and the Admin CMS (D28, #1543): the contracts and their versions, what is done, what is missing and who owns it, and what each consumer must do because Content cannot. It is the handoff of #1462 (case C4-12). Mechanics are in [Content](CONTENT.md), the other owners' readiness in the [readiness matrix](CONTENT_READINESS.md), and every open gap in the [gap register](CONTENT_GAPS.md).

**Done** means built (D23 is merged into `main`) and exercised in the composed [acceptance run](CONTENT.md#acceptance-run) or a module-level test. **Missing** means built by nobody yet, with the owner named. **Blocked** means it waits for a decision or another owner's change. No deployment of Content is recorded here; its module default is `inactive` per Tenant. The one product consumer is the Commerce Storefront API edge, which relays the three published reads and keeps no copy of its own; a consumer that stores Content is still a test fixture.

## Contracts and versions

| Item                       | Value                                                                                                                                                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module, app, port, schema  | `commerce.content`, `content`, 4122, `content`                                                                                                                                                                              |
| Published schemas          | `@app/content-contracts` 0.1.0 (document, domain, reads, resources)                                                                                                                                                         |
| Entrypoint `schemaVersion` | `1` for every Action and read                                                                                                                                                                                               |
| Document format version    | 1 (`CONTENT_DOCUMENT_FORMAT_VERSION`, `packages/content-contracts/src/document/document.ts:15`)                                                                                                                             |
| Wording rendering version  | 1 (`WORDING_RENDERING_VERSION`, `verticals/content/src/domain/wording.ts:19`, answered as `renderingVersion`)                                                                                                               |
| Set completeness revision  | `commerce.content.published:v1:position:<n>` (`verticals/content/src/api/published-content-set.read.ts:197`)                                                                                                                |
| Change topics              | `commerce.content.{publication,reference-binding,selection,external-domain}-changed.v1`                                                                                                                                     |
| Outbox payload schemas     | `@app/content/outbox/commerce-content-*-changed-v1`                                                                                                                                                                         |
| HTTP                       | `POST /content-api/content/actions/<name>` and `POST /content-api/reads/<name>`                                                                                                                                             |
| Assertion                  | Shell gateway assertion for audience `content`, with no company, except for the [storefront client's own channel and Storefront](#channel-and-storefront-reads-by-the-storefront-client); `Idempotency-Key` on every Action |
| Owners Content calls       | Core Media `asset-current` (the media read) and Storefront Registry `current-storefront-application` (Storefront contexts), each relaying the requester                                                                     |

**Which client to call.** Only the `execute<Name>WithAuthorization` functions, with `Bearer <assertion>` obtained by the caller's own API key, as [Content](CONTENT.md#calling-content) describes. The functions without that suffix use a browser session's assertion, which Content refuses ([D23-G51](CONTENT_GAPS.md)). The composed run calls all 19 authorised clients (8 Actions and 11 reads) against the built server. Action payload and result schemas are in `verticals/content/shared/action-contracts.ts`, which is not an exported subpath: a consumer derives the types from the client functions.

**The storefront client is relayed by the edge** ([D23-G53](CONTENT_GAPS.md)). The three published reads declare `accessActor` for the caller `commerce-storefront-api` and the subject workload `commerce.storefront-client`; no Action admits a module. The client's own API key is accepted only by the Shell token endpoint, so the edge takes the client's token, delegates a gateway assertion for audience `content` under its own module credential and calls Content with it. Since 2026-12-07 the edge serves five anonymous `B2C` Content routes for the Tenant context and withholds every unit that names a Product or Variant the storefront does not show ([Commerce Storefront API](COMMERCE_STOREFRONT_API.md#content)). The one other module admitted is Channel Publication's registered build ([the publication build](CONTENT.md#the-publication-build-of-channel-publication)).

### Channel and Storefront reads by the storefront client

Built by #2230 (D25 Q4/B); its owner and security review has not happened. The request and response schemas are unchanged, `schemaVersion` stays `1`, and the caller still states the context. What an edge must do:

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
- Existing environments do not receive new capabilities ([D23-G09, G34](CONTENT_GAPS.md)); a fresh database does.

## What a consumer must handle

The outcomes of a published read and the problem statuses are tables in [Content](CONTENT.md#lifecycle-and-resolution). The rest:

- **A context reads only its own target.** A Channel context does not inherit the Tenant selection, and a Storefront context inherits neither ([D23-G01](CONTENT_GAPS.md), accepted). Ask for the exact context and treat `NO_SELECTION` there as nothing to show.
- **`NO_SELECTION` and `LANGUAGE_MISSING` need `expectedContentRef`.** Without it a language that does not exist for the Tenant answers `NO_SELECTION`. With it, a missing language answers `LANGUAGE_MISSING` only when that Content is published in other languages (`verticals/content/src/domain/resolution.ts:92-100`), and a use the Tenant selected for a different Content answers `NO_SELECTION`, the same answer as an explicit "none". So a consumer must already know the Content id to learn that a language is missing, and `NO_SELECTION` never means that the Tenant chose nothing.
- **`CONFIGURATION_CONFLICT` cannot occur in production.** One stored determination exists per exact target, enforced by the unique key `use_selection_key_uk` (`verticals/content/src/database/schema.ts:368`); only the pure resolution function can return it (`verticals/content/src/domain/resolution.ts:141-143`). Handle it as "serve nothing", not as a state to expect.
- **A link** is `usable: true` with its address or Content target, or `usable: false` with neither. A Content link states `contentRef` and `useKey`. A Catalog target states the stored reference and `verification: NOT_VERIFIED_BY_CONTENT`. A Variant link or subject carries the Variant reference only and no Product reference (`verticals/content/src/domain/public-projection.ts:83`), so D24 needs a Catalog step to decide Product-level visibility.
- **A placed named block** answers `PUBLISHED` or an empty slot with `NOT_PUBLISHED` or `WITHDRAWN`.
- **Status handling.** On 403 stop serving everything of the context. On 503 or no answer treat the state as unknown, serve nothing unconfirmed, and never read it as "no selection". On 422 of a published read serve nothing for that use. On 409 of the change feed bootstrap again. On 404 of `published-content-set` or `content-changes` for a Storefront context its owner no longer confirms the Storefront for the channel: stop serving the whole context, because no change and no signal announces it. A Storefront context is answered to a person only.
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
- **A published answer states no asset state**, and carries no marker saying so ([D23-G37](CONTENT_GAPS.md)): treat every asset as unverified. The only machine path to media availability does not exist; the media read is for a person.
- **Free text is not scanned for personal data or claims** ([D23-G50](CONTENT_GAPS.md)).
- **Content grants no visibility, price or stock.** It states none of them, and a consumer must not read one into a text.

## D24 Commerce Storefront API (#1412 tracking, #1422, #1427)

| Item                                                                                                       | State                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published read, set and change feed for the Tenant context under the storefront client                     | Done (composed cases C4-01, C4-04, C4-10)                                                                                                                                         |
| Channel and Storefront contexts for the storefront client                                                  | Content admits them since #2230 (review pending); no edge route asks for them (#2231), so a machine consumer through the edge is `BLOCKED_UPSTREAM`, not `PASS`                   |
| Storefront targets, and Storefront contexts for staff, with the owner's boundary in the completeness proof | Done (composed case C4-03s). A Storefront must be registered, and no deployed way to register one exists ([D23-G55](CONTENT_GAPS.md))                                             |
| Product bindings per block, table row, collection item, test and question                                  | Done (composed case C4-06)                                                                                                                                                        |
| Bindings per table column, title, SEO entry, attribution and top-level `subject`                           | Done at module level (`production-http-collections.test.ts`, `production-http-seo.test.ts`, `production-http-marketing.test.ts`); the composed case does not assert them          |
| Filtering a comparison or collection by `VISIBILITY`, counts and cursors                                   | Partly built: the edge withholds Content units about Products Assortment does not show; counts and cursors over an offer stay with D24 (#1422) ([D23-G05, G48](CONTENT_GAPS.md))  |
| Price, availability, first-visit product outcomes                                                          | Blocked: Pricing #895 and #896, Availability #874 ([D23-G06, G07, G46](CONTENT_GAPS.md))                                                                                          |
| Reading Catalog, Pricing and other owners as the storefront client                                         | Missing ([D23-G46](CONTENT_GAPS.md))                                                                                                                                              |
| A module identity for D24 server-side reads                                                                | Built 2026-12-07: the edge relays the storefront client ([D23-G53](CONTENT_GAPS.md)); composed through the real Shell, edge, Content, Storefront Registry, Assortment and Catalog |

## D25 Storefront Application

| Issue | Item                                                                                                                                                             | State                                                                                      |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| #1569 | Content has no URL, slug, redirect or canonical; identity is `contentRef`, `useKey`, language and target                                                         | Registry reserves URLs for exact typed targets                                             |
| #1572 | `403`, `503` and absence are distinct outcomes; unavailability is never absence                                                                                  | Done (composed outage case)                                                                |
| #1574 | Structured blocks (no HTML), optional SEO entries per field with subjects, optional attribution and publisher                                                    | Done (composed case C4-09). HTML, title, canonical, hreflang and structured data are D25's |
| #1575 | A Content link states `contentRef` and `useKey`; a Catalog link states the stored reference; a bare Variant or Category has no read ([D23-G49](CONTENT_GAPS.md)) | Partly: no reference-to-URL resolution                                                     |
| #1576 | A withdrawal is not URL retirement or cache invalidation ([D23-G45](CONTENT_GAPS.md))                                                                            | Recheck current disclosure before releasing a URL                                          |
| #1577 | Real URLs, HTML, access and redirects                                                                                                                            | Missing (D25); the delivery case of C4-08 is `NOT_RUN`                                     |

Also for D25: the SEO texts of placed named blocks do not reach the page and Content gives the subject reference, not the Product's name ([D23-G39](CONTENT_GAPS.md)); several unbound SEO entries of one field are all published without a preference ([D23-G40](CONTENT_GAPS.md)); public image delivery and the gallery are `UNVERIFIED` ([D23-G08](CONTENT_GAPS.md)); a preview is a staff read (`content-revision-preview`), not a page.

## D26 Commerce Search

| Item                                                                                   | State                                                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Bootstrap, change feed and the four change signals with stable ids and positions       | Done (composed case C4-04: one delivery of each topic through the Outbox worker entry)  |
| Indexable text: `published-content` per use and language; the set lists determinations | Done                                                                                    |
| Visibility in search results                                                           | Missing: Search and Assortment; Content grants none                                     |
| Which uses to index                                                                    | Missing: D26 decides; Content has no index flag                                         |
| A Search workload admitted to Content reads                                            | Missing: only `commerce.storefront-client` (relayed by the edge) and staff are admitted |

Index only what a read confirmed. A `PUBLISHED` set entry does not promise that the published read can answer it: a page whose placed block grew after it was published, above the 4 MiB bound, is refused with 422 ([D23-G31, G38](CONTENT_GAPS.md)); publishing a page that is already too large is refused with 422 when it is published.

## D27 Channel Publication

| Item                                                                 | State                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Revision, change position and the `reference-binding-changed` signal | Done (composed case C4-04)                                                     |
| Storefront URL identity for a sitemap or feed                        | Registry supplies addresses. Content confirms publication.                     |
| Product feed text                                                    | A marketing copy is keyed by its subject; whether it may enter a feed is D27's |
| A Publication workload admitted to Content reads                     | Done: the registered build, for one confirmed publication (#2230)              |
| The last significant change of a page, for a sitemap `lastmod`       | Missing: Content records publication times and judges no significance          |

## D28 Admin CMS (#1543, `status:park`)

An administration UI inside a Shell browser session cannot operate Content today. The session assertion carries the selected company and every Content operation is Tenant level, so it answers `403 operation_context_invalid` ([D23-G51](CONTENT_GAPS.md), accepted). A person's own API key works and is what the acceptance run uses.

| Item                                                                                                     | State                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authoring, preview, publish, withdraw, selection, external hosts and history as public contracts         | Done (composed cases C4-01 to C4-07)                                                                                                                                                 |
| `rename-content`, the management list and detail, the selection list                                     | Done: one successful call each in the composed run; paging, filters and refusals at module level                                                                                     |
| Optimistic versions and stale refusals on every write                                                    | Done: `409` with the refused attempt audited. a preview reads one exact revision, so Content offers no side-by-side of two competing drafts and resolving a conflict is the editor's |
| Restricted editors by record                                                                             | Done at module level. Show an editor that the selection right covers the use, not the chosen variant ([D23-G20](CONTENT_GAPS.md))                                                    |
| Per-Storefront selection and reading it back                                                             | Done (composed case C4-03s), with a personal API key and a registered Storefront                                                                                                     |
| Media availability of the Current publication for an editor (`content-media-current`)                    | Done (module level and composed C4-08b, C4-08c); needs the person's `core.media.asset-current.read`                                                                                  |
| **Duty of the editor UI:** declare products on a banner's image, paragraphs, SEO entries and attribution | Missing: D28. Content binds only what is declared or typed as a link in that unit ([D23-G36](CONTENT_GAPS.md))                                                                       |
| Preview of a draft with its file bytes                                                                   | Missing: preview media is out of scope; Core Media's download route is the only way to bytes                                                                                         |
| Editorial quality advice                                                                                 | Missing: D28 ([D23-G12](CONTENT_GAPS.md))                                                                                                                                            |
| Detection of personal data in free text                                                                  | Missing ([D23-G50](CONTENT_GAPS.md))                                                                                                                                                 |
| CMS screens, editor, UX                                                                                  | Missing: D28                                                                                                                                                                         |
| Capabilities in existing environments                                                                    | Missing: Core publishes no later authorization release ([D23-G09, G34](CONTENT_GAPS.md))                                                                                             |

## Other owners

| Owner               | Handover                                                                                                                                                                                                                                                                                                                 | State                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core Media          | `content` admitted to `asset-current` ([approval trail](CONTENT_GAPS.md#approval-trail))                                                                                                                                                                                                                                 | Done. A real object store provider was not run (emulator only)                                                                                                       |
| Operator            | `ONTOS_GATEWAY_MODULE_API_KEY_CONTENT` and Content's entry in `ONTOS_GATEWAY_MODULE_BINDINGS` ([Deployment](DEPLOYMENT.md#module-credentials-and-bindings))                                                                                                                                                              | Missing: issued by a human before the first deploy; until then the media read of a page with media, and every Storefront context or target but `UNSET`, answer `503` |
| Operator            | Storefront Registry in the published composition, built from a commit that holds D23 and active per Tenant; deploy it with or before Content (an older build refuses Content with `403`)                                                                                                                                 | Missing: no deployment yet                                                                                                                                           |
| Operator            | the Core Media integrity principal enrolled per Tenant ([Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal))                                                                                                                                                                                                   | Missing; Content does not create it                                                                                                                                  |
| Storefront Registry | `content` admitted to `current-storefront-application` and its operation reference published ([approval trail](CONTENT_GAPS.md#approval-trail))                                                                                                                                                                          | Done                                                                                                                                                                 |
| Storefront Registry | publish register and revise Actions: it serves none, so no deployed environment can create a registration through it ([D23-G55](CONTENT_GAPS.md))                                                                                                                                                                        | Missing: none yet (owner to open)                                                                                                                                    |
| Privacy             | `published-wording`, then `create-notice-version`: shown once in the composed run with an interrupted reply. The language pattern is narrower than Content's and wording above 100,000 characters needs an Evidence Artifact ([D23-G11, G23](CONTENT_GAPS.md)); presentation is unavailable ([D23-G47](CONTENT_GAPS.md)) | Handoff done by a person; presentation missing                                                                                                                       |
| Core, platform      | [D23-G09, G14, G19, G34, G51](CONTENT_GAPS.md)                                                                                                                                                                                                                                                                           | Missing: none yet (owner to open)                                                                                                                                    |

A repeat of a committed Action by a caller who has lost the permission answers `409 action_already_committed` without the result (Core's contract), not `403`.

## Open behaviour the consumers should know

| Gap                             | What it means                                                                                   | Class and state                                       |
| ------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [D23-G01](CONTENT_GAPS.md)      | a broader selection does not cover a narrower context                                           | `HITL_PO`, accepted as built 2026-12-02               |
| [D23-G16](CONTENT_GAPS.md)      | which channel and Storefront the storefront client may read                                     | `HITL_PO`, decided 2026-12-10, review pending         |
| [D23-G17](CONTENT_GAPS.md)      | history is append-only; a revision with personal data cannot be erased                          | `HITL_PO`, accepted as built 2026-12-02               |
| [D23-G21, G24](CONTENT_GAPS.md) | restricted-editor visibility of other records; wording of placed blocks through the page        | `HITL_PO`, accepted as built 2026-12-02               |
| [D23-G51](CONTENT_GAPS.md)      | a Shell browser session cannot operate Content                                                  | `HITL_PO`, accepted as built 2026-12-02               |
| [D23-G31, G38](CONTENT_GAPS.md) | a block that grows after pages placing it were published can make them unreadable               | `DEV_DECISION`, accepted                              |
| [D23-G52](CONTENT_GAPS.md)      | refused reads state no reason code                                                              | `DEV_DECISION`, stated in the contract                |
| [D23-G53, G55](CONTENT_GAPS.md) | edge Content routes built 2026-12-07; no way to register a Storefront in a deployed environment | G53 built, acceptance open; G55 `OWNER_HANDOFF`, open |
