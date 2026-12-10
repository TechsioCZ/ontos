# Lane G — issues #1598 (global rules), #1608 (#1666, #1667, #1668, #1669), #1611 (#1670, #1671, #1672, #1677)

Static reading of worktree `$S/wt` at 24eeb00751. Paths relative to repo root.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1598 | No automatic destructive action; Privacy stays owner of measures | MET (no delete/purge path added; obligations are Privacy Actions only) |
| #1608 | Exact Asset + approved form recoverable from message and safe evidence, no copy of the document in history | MET (pins in `intent_document_pins`; history and external copies carry pin refs, never link or bytes) |
| #1608 | Forbidden or unverifiable transfer ends with a truthful reason, no substitute link, recipient or file | MET, see G-04 and G-05 for two reason-attribution defects |
| #1608 | Production path | RULING-ACCEPTED (ruling 3): `unavailableDocumentLinkOwnerLayer` in production, see G-07 |
| #1666 AC1 | One transport input says which Asset and form, without lookup by name | MET (`PreparedDocumentLink` in `app/packages/communications-contracts/src/prepared-submission.ts:24-32`) |
| #1666 AC2 | New file or new active template does not change the pinned Asset | MET (`document-disclosure.test.ts:451`, `document-transport.test.ts:144`, `document-handoff.test.ts:95` for the template). Test title overclaims, see G-08 |
| #1666 AC3 | Type without documents or without owner consent sends neither attachment nor substitute link | MET (`document-disclosure.test.ts:109`, `document-handoff.test.ts:135`) |
| #1666 | Missing, contradictory or vague input refused; no "latest upload" choice | MET (contract refuses duplicates, max 4: `communication-request.ts:216-224`; policy mismatch stops in `disclosure.ts:102-112`) |
| #1667 AC1 | Right withdrawn before transfer stops the transport; owner unavailable and Privacy INDETERMINATE likewise | MET with double (`document-handoff.test.ts:186-257, 341-418`; `document-transport.test.ts:182-216`) |
| #1667 AC2 | Reading history alone exposes no document or bytes | MET (`document-handoff.test.ts:166`) |
| #1667 AC3 | Tenant isolation and right recipient proven at owner and Media boundaries; no fallback to a public storage URL | INCOMPLETE, G-07 (ruling 3) |
| #1667 AC4 | Stop causes no document deletion, grant change or history rewrite | MET (`document-handoff.test.ts:505-519`) |
| #1668 | Attachments (LATER) | Not built, as required. `DOCUMENT_ATTACHMENT_UNSUPPORTED` stop exists. Ordering defect G-05 |
| #1669 AC1 | Retry with a new Asset in between does not switch to the new content | MET (stop on a new Asset is what the comment GOLD table requires; G-06 withdrawn) |
| #1669 AC2 | Right change before retry stops disclosure and keeps the earlier result | MET (`document-handoff.test.ts:505`) |
| #1669 AC3 | Timeout does not produce another copy blindly | MET (`document-handoff.test.ts:521`, `document-transport.test.ts:228`) |
| #1669 AC4 | Restart and redelivery keep the document references | MET (append-only pin table, `document-disclosure.test.ts:471, 495`) |
| #1611 | Four sub-parts; provider changes do not erase duties; no automatic destructive action | MET apart from the sub-issue findings |
| #1670 AC1 | Real send: data holder and known scope traceable without reading the raw payload | MET with doubles (LIVE EVIDENCE ruling; `privacy-external-copies.test.ts:121`) |
| #1670 AC2 | Attachment scenario records the provider copy apart from the Media Asset | MET for LINK only (`privacy-external-copies.test.ts:365`). Attachments are LATER |
| #1670 AC3 | Unknown holder, unclear acceptance or unavailable provider gives partial or indeterminate, never complete or NO_DATA | MET (`privacy-owner-external-copies.ts:42-58`; tests 162, 178) |
| #1670 AC4 | Inventory only through owner contracts, Tenant-isolated | MET (existing owner coverage Read; gather filters by `tenantId`) |
| #1670 | Subprocessor chain, Privacy references | RULING-ACCEPTED (ruling 5): no relationships supplied in production, G-09 |
| #1671 AC1 | Switch A to B: new messages use B, old copies and attempts still point at A | MET (`privacy-external-copies.test.ts:394`) |
| #1671 AC2 | Late callback from A cannot change an unrelated B attempt or another Tenant | MET through #1641/#1652 (`messaging-adapter-submission.test.ts:188-197`, `PROVIDER_MISMATCH`). No test written as a switch scenario |
| #1671 AC3 | A unavailable reads as unresolved, never NO_DATA | MET |
| #1671 AC4 | Config change starts no cleanup and no resend | MET |
| #1671 | Tell "new integration path to the same holder" apart from "holder replaced" | INCOMPLETE, G-10 |
| #1672 AC1 | Authorized bounded list and detail show the real backlog and a safe blocking reason; foreign Tenant and scope refused | MET (`message-history-access.test.ts:899-1000`) |
| #1672 AC2 | Same test separates Privacy stop, provider suppression and unclear send | MET (`message-history-access.test.ts:853`) |
| #1672 AC3 | Logs and outputs contain no live secrets or content | MET (`diagnostics-scan.test.ts`, canary tests) |
| #1672 AC4 | Diagnostic read causes no retry, send, grant or delete | MET (`message-history-access.test.ts:803-850`) |
| #1672 | Responsible owner of each blocking reason | INCORRECT for two document codes, G-04 |
| #1672 / ruling 11 | Tenant-scoped, read-only Core delivery-state Read | MET (`app/packages/core-runtime/src/generated-reads/delivery-state.ts`; caller module bound by Core in `core-route.ts:78-90`; no error text or payload in the result) |
| #1677 AC1 | Provider acknowledgement in a test cannot create an achieved or complete outcome | INCORRECT, G-01 (sharpened by the comments) |
| #1677 AC2 | Missing subprocessor, historical provider or unavailable authority keeps partial or indeterminate | MET on the Communications side (external copies); the obligation ledger relies on Privacy recording every holder |
| #1677 AC3 | Evidence matches the original Measure and affected scope | MET (`external-obligations.ts` revision identity lock; postgres test 165) |
| #1677 AC4 | Expiry, callback, retry, switch or DSR trigger no destructive call | MET (no such call exists) |
| #1677 | Provider limits stated; send / receipt / in progress / done / refused / unverifiable kept apart per holder | INCOMPLETE, G-02 |
| #1677 AC-D3 | Approval and Legal Hold gate | RULING-ACCEPTED (ruling 8), G-11 |
| #1598 R5 (comment) | Shared Current reading; final admissibility before the last stoppable disclosure boundary | INCOMPLETE for documents, G-13 |
| #1598 R7 (comment) | Documents: exact Asset + form pinned, owner verdict before disclosure, no substitute | MET apart from G-05, G-12, G-13 |
| #1598 R8 / domain row 167 (comment) | "ack, lidské tvrzení či zápis receipt nejsou provedení"; inventory by providerKey | INCOMPLETE, G-01. Inventory by providerKey MET |
| #1608 addendum AC-D1..D2 (comment) | Pin exact Asset/form; truthful stop without substitute | MET |
| #1608 addendum AC-D3 / F (comment) | "čerstvé Current verdicts na poslední zastavitelné hranici" | INCOMPLETE, G-13 |
| #1608 addendum AC-D4 / H (comment) | Missing evidence reported as BLOCKED/NOT_RUN, never as passed | MET (`document-transport.test.ts:241`; gaps table `MESSAGING_ADAPTER.md:1040-1055`) |
| #1666 addendum AC-D1 (comment) | One prepared input names exact Asset (revision) and form | MET |
| #1666 addendum AC-D2 / BDD (comment) | "Připravený payload neodpovídá pinu → D22 ... neshodu odmítne bez provider effectu" | INCOMPLETE, G-12 |
| #1666 addendum AC-D3 (comment) | No "latest upload" or lookup by name | MET |
| #1667 addendum AC-D1..D2 (comment) | Every document gets its own owner verdict on one shared reading, before and at the end | MET (`process-intent-handoff.ts:1366, 1399`) |
| #1667 addendum AC-D3 (comment) | Proven refusal kept apart from unverifiable; NOT_ALLOWED not collapsed into INDETERMINATE | MET (`document-handoff.test.ts:186-257`); attachment ordering defect G-05 |
| #1667 addendum AC-D4 / GOLD (comment) | Final owner and Current check right before disclosure | INCOMPLETE, G-13 |
| #1668 LATER "Do not" (comment) | No attachment API; never claim a provider rejection when the provider was not asked | MET (`transport.ts:172-186` returns `PROVIDER_NOT_ASKED`) |
| #1669 addendum AC-D1..D3 / GOLD table (comment) | "Owner nově vrátí Asset B místo původního A → Zastavit"; form or recipient change is not a retry; restart keeps pins | MET (`document-disclosure-step.ts:90-94`, append-only pins) |
| #1611 addendum AC-D1 (comment) | D22 does not derive the legal holder from providerKey | MET (holder unresolved without relationships, G-09) |
| #1611 addendum AC-D2 (comment) | "Provider acknowledgement a lidské tvrzení bez skutečného efektu neuzavřou opatření" | INCOMPLETE, G-01 |
| #1611 addendum AC-D3..D4 / BDD (comment) | "D22 předá kvalifikovaný acknowledgement → owner jej eviduje jako přijetí"; no destructive call | INCOMPLETE (no D22 handoff path, G-02); no destructive call MET |
| #1670 addendum AC-D1..D4 / GOLD (comment) | Accepted / no request / non-acceptance / indeterminate kept apart; attachment branch LATER | MET (certainty ACCEPTED / POSSIBLE / TRANSMITTED_NOT_ACCEPTED; tests 121-178) |
| #1671 GOLD table (comment) | Late callback from A; "Jiná Integration Route, stejný role holder a Processing Scope → Stejná business povinnost" | Callback MET (`PROVIDER_MISMATCH`). Same-holder route INCOMPLETE, G-10 |
| #1672 addendum AC-D1..D3 (comment) | Diagnostics are a D21 projection, no parallel history; accepted kept apart from delivered | MET (message-history projection; separate `DELIVERED` status) |
| #1672 GOLD "Vyčerpaný technický recovery budget" (comment) | Exhausted budget shown with responsible owner | MET (`RECOVERY_LIMIT_REACHED`, `CORE_DELIVERY_DEAD`) |
| #1677 addendum AC-D1 / GOLD BDD (comment) | "Ack-only, human-confirmation-only a zapsaný receipt bez skutečné effect evidence nesmějí vést k achieved/succeeded" | INCORRECT, G-01 |
| #1677 addendum AC-D2 / GOLD (comment) | "HTTP 200 / queue receipt → Acknowledgement pouze dle skutečného doloženého kontraktu"; open obligation handed to owner when no provider procedure exists | INCOMPLETE, G-02 |
| #1677 addendum AC-D4 (comment) | No automatic destructive action | MET |

## Findings

### G-01 [T2][INCORRECT] A provider acknowledgement or a human claim can still be recorded as the evidence of an ACHIEVED obligation
- Issue/AC: #1677 AC1. "Provider acknowledgement v testu nemůže vytvořit achieved/complete outcome skutečného opatření." (A provider acknowledgement must not be able to produce an achieved outcome.) Also #1677: "Oddělit odeslání žádosti, její přijetí, ... doložený výsledek." (Keep sending, receipt and proven result apart.)
  - (comment) #1677 addendum AC-D1: "Ack-only, human-confirmation-only a zapsaný receipt bez skutečné effect evidence nesmějí vést k achieved/succeeded." (Ack-only, human-confirmation-only and a written receipt without real effect evidence must not lead to achieved.)
  - (comment) #1677 GOLD BDD: "A human confirms an action without enforcement evidence → not achieved."
  - (comment) #1611 addendum AC-D2: "Provider acknowledgement a lidské tvrzení bez skutečného efektu neuzavřou opatření." (An acknowledgement or a human claim without a real effect does not close a measure.)
  - (comment) #1598 R8: "ack, lidské tvrzení či zápis receipt nejsou provedení"; domain row 167: human evidence must not become achieved by being wrapped in a receipt.
- Code: `app/verticals/privacy/shared/domain/external-obligations.ts:88-125` (`effectRefsOf`, `invariantIssueOf`) and `:166-185` (`revisionIssueOf`). `ACHIEVED`/`PARTIAL` only needs one `evidenceRefs` entry that is not one of the obligation's own refs. On a later revision, the entry must also be new. Evidence refs are untyped strings. `MESSAGING_ADAPTER.md:219-224` admits: "References are opaque: nothing proves that a new one evidences an effect."
- Gap: The guard works only when the acknowledgement was first stored on an earlier PENDING revision (`external-obligation-revisions-postgres.test.ts:221-236`). A first record `{executionStatus: 'ACHIEVED', evidenceRefs: ['provider-ack-123']}` is accepted. So is a revision that adds a fresh acknowledgement ref, or a ref to a human confirmation. Nothing tells an acknowledgement, receipt or human-claim ref apart from an effect ref, so the AC holds only by recording convention. The comments forbid exactly these three cases outright, so this is a direct breach of a binding AC, not only a weak guard. No test covers a first-record ACHIEVED with only an acknowledgement or human-confirmation ref.
- Fix for the follow-up PR: type the evidence (for example `{kind: 'ACKNOWLEDGEMENT' | 'RECEIPT' | 'EFFECT', ref}`, or a separate `acknowledgementRefs` list) and require at least one `EFFECT` ref for `ACHIEVED`/`PARTIAL`, on the first record and on every revision. Add a test where a first record and a revision carry only an acknowledgement and are refused. The schema change sits in Privacy-owned code, so get the Privacy owner's sign-off.
- Confidence: HIGH (code and tier, after the comments) · Ruling: none. Rulings 5 and 8 cover Privacy values and the AC-D3 gate, not this invariant.

### G-02 [T2][INCOMPLETE] #1677 has no D22 part: no provider privacy-request statuses, and the provider's limits are not documented
- Issue/AC: #1677: "D22 musí do existujícího Privacy procesu vracet to, co konkrétní provider skutečně provedl" (D22 returns what the provider actually did), "Pro každého známého relevantního role holdera evidovat vlastní rozsah a outcome" (own scope and outcome per holder), and "Pokud provider výsledek neumí doložit, přiznat omezení a odpovědnou další práci" (if the provider cannot prove a result, say so and name the next owner).
  - (comment) #1677 D–E: "Pokud chybí schválený provider-supported postup, předat otevřenou povinnost s odpovědným ownerem." (Without an approved provider procedure, hand over an open obligation with a responsible owner.)
  - (comment) #1677 GOLD: "HTTP 200 / queue receipt | Acknowledgement pouze dle skutečného doloženého kontraktu." (A 200 or queue receipt counts as acknowledgement only under a documented contract.)
  - (comment) #1611 addendum BDD: "D22 předá kvalifikovaný acknowledgement → owner jej eviduje jako přijetí." (D22 hands over a qualified acknowledgement, and the owner records it as receipt.)
- Code: The PR's #1677 work is all in the Privacy vertical (`external-obligations.ts`, `record-external-obligation.action.ts`, repository). The Action admits no module or workload (`app/verticals/privacy/tests/unit/external-obligations.test.ts:282-287`), so no D22 path feeds provider facts into an obligation. The only provider-side statement is the constant `providerSideDispositionEvidence: 'NOT_HELD_BY_COMMUNICATIONS'` (`app/packages/communications-contracts/src/apis/privacy-owner-coverage.ts`). `app/docs/integrations/resend.md` says nothing about what Resend keeps (sent e-mail, logs, retention period), whether a deletion or restriction can be requested, or whether a result can be proven. `MESSAGING_ADAPTER.md` §"External copies" (695-733) does not either.
- Gap: The issue asks D22 to state per provider and holder what can and cannot be proven about a Privacy measure, and to keep request sent / accepted / in progress / proven / refused / unverifiable apart. None of that exists on the D22 side. The comments add a concrete handoff: D22 passes a qualified acknowledgement, or an open obligation with a responsible owner, to Privacy. There is no such path, and no documented Resend contract says what a 200 or a queue receipt means for a Privacy request. The "admit the limit" part has no provider-specific content. #1677 is counted met (ruling of 2026-12-04, item 8), but that ruling covers only AC-D3.
- Fix for the follow-up PR: add a "Privacy requests at the provider" section to `resend.md` that cites Resend documentation: retention of sent messages and logs, any deletion or restriction capability, what can be proven, and the stated limit "no provider-side measure can be executed or proven by D22; responsible next step: Privacy owner, manual". Add a closed per-holder status the coverage Read can return (for example `providerMeasureCapability: 'NONE_DOCUMENTED'`), so Privacy gets an explicit limit instead of a constant.
- Confidence: MEDIUM-HIGH (raised by the comments) · Ruling: partly RULING-ACCEPTED (5: stand-in Privacy values). The missing provider-capability statement and handoff are not covered.

### G-03 [T3][FALSE-CLAIM] MESSAGING_ADAPTER.md says #1670 external-copy facts are "not delivered", although they are
- Issue/AC: #1670 (documentation accuracy)
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:226-227`: "Not delivered here: provider, account and environment facts about actual or possible copies and their historical holders (#1670) ...". The same document's §"External copies and provider changes (#1670, #1671)" (`:695-733`) and the code (`app/verticals/communications/src/services/privacy-owner-external-copies.ts`) deliver exactly those facts.
- Gap: A stale sentence contradicts the delivered behaviour and the issue status.
- Fix for the follow-up PR: drop the #1670 clause from line 226, or say what is still missing: the owner-supplied Processing Relationships and role holders.
- Confidence: HIGH · Ruling: none

### G-04 [T3][INCORRECT] The diagnostic names the wrong responsible owner for two document stops
- Issue/AC: #1672: "Pro konkrétní položku uvést ... odpovědnou capability" (name the responsible capability per item); the example "ukáže ... odpovědného vlastníka".
- Code: `app/verticals/communications/src/domain/history/diagnosis.ts:31-41, 58-63`. `DOCUMENT_OWNER_ANSWERS` leaves out `DOCUMENT_RECIPIENT_MISMATCH`, which is the document owner's own answer (`disclosure.ts:178-179`: the owner approved the document for another recipient). The history therefore names `COMMUNICATIONS` as responsible. `DOCUMENT_LINK_SLOT_OMITTED` (`prepare-submission.ts:240`) is caused by the source owner releasing a blank value, but it is also attributed to `COMMUNICATIONS`. The test table `message-history-projection.test.ts:791-803` checks neither code.
- Gap: Operators are sent to the wrong owner for these stops.
- Fix for the follow-up PR: add `DOCUMENT_RECIPIENT_MISMATCH` to `DOCUMENT_OWNER_ANSWERS`. Map `DOCUMENT_LINK_SLOT_OMITTED` to `SOURCE_OWNER`, or document why it is Communications'. Add both codes to the `stoppedBy` table test.
- Confidence: HIGH · Ruling: none

### G-05 [T3][INCORRECT] An approved attachment asks the document owner before stopping, and an owner outage hides the final reason
- Issue/AC: #1608 / #1668 (LATER): "žádná nová attachment capability"; #1667: "Rozlišit doložené zamítnutí od neověřitelného stavu" (proven refusal vs. unverifiable state).
- Code: `app/verticals/communications/src/handoff/process-intent-handoff.ts:1366-1376`. `documentGate` first calls `DocumentLinkOwner.resolve` with `form: 'ATTACHMENT'`. Only after it answers does `preparedLinksOf` (`prepare-submission.ts:135-148`) find a non-link and stop with `DOCUMENT_ATTACHMENT_UNSUPPORTED`.
- Gap: (a) The owner is asked to approve an irreversible attachment disclosure that can never happen. (b) If the owner is unavailable or forbids, the stop is `DOCUMENT_OWNER_UNAVAILABLE` (unproven), so Core keeps redelivering a message that can never be sent, or `DOCUMENT_OWNER_FORBIDDEN`, instead of the proven, final `DOCUMENT_ATTACHMENT_UNSUPPORTED`. The recorded reason then differs from the real cause.
- Fix for the follow-up PR: in `assessDocumentDisclosure` (`app/verticals/communications/src/domain/documents/disclosure.ts:195-210`), stop an `ATTACHMENT` form with `DOCUMENT_ATTACHMENT_UNSUPPORTED` right after the policy checks and before the owner call. Add a test where the owner is in an outage and the stop is still the proven `DOCUMENT_ATTACHMENT_UNSUPPORTED` with zero owner calls.
- Confidence: HIGH · Ruling: none

### G-06 WITHDRAWN (was [T3] retry stops on a new Asset)
- Reason: the binding comments require exactly this behaviour. #1669 GOLD table: "Owner nově vrátí Asset B místo původního A | Zastavit" (owner now returns Asset B instead of A: stop). #1669 addendum §2.3: "nelze poslat B ani staré A bez aktuálního owner potvrzení původního pinu" (neither B nor the old A may be sent without the owner's current confirmation of the original pin). The code stops with `DOCUMENT_PIN_NOT_CURRENT` (`document-disclosure-step.ts:90-94`), which matches. Verdict: MET.

### G-07 [T3][INCOMPLETE] The document boundary is proven only against a double: no Tenant echo, and any https URL is accepted
- Issue/AC: #1667 AC3: "Veřejné owner a Media hranice prokážou izolaci Tenantu a správného příjemce; nedojde k fallbacku na veřejnou storage URL." (The owner and Media boundaries prove Tenant isolation and the right recipient; no fallback to a public storage URL.)
- Code: Production composes `unavailableDocumentLinkOwnerLayer` (`app/verticals/communications/src/composition/owner-ports.ts:69`; `document-owner.ts:101-103`). The `Approved` answer echoes the attempt and recipient but not the Tenant (`document-owner.ts:71-76`). The link check accepts any single https URL (`disclosure.ts:151-152`). No document test uses a second Tenant (`tests/support/document-owner-double.ts`).
- Gap: Tenant isolation of the owner answer and the "no public storage URL" rule depend entirely on a future owner. Communications cannot tell a protected owner link from a public storage URL.
- Fix for the follow-up PR: add `tenantId` to the `Approved` echo and refuse a mismatch, with a test. Before a production owner is composed, record the owner-side obligations (per-open authorization, no public URL) in the owner contract.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 3, stand-in document owner for #1666/#1667). The missing Tenant echo goes beyond what the ruling covers.

### G-08 [T3][FALSE-CLAIM] The test title says "a new Asset" but the test never assigns one
- Issue/AC: #1666 AC2
- Code: `app/verticals/communications/tests/integration/document-handoff.test.ts:95-110`. The title is "a new Asset or a new active text never changes what a pinned message hands off", but the body only calls `activateDocumentText`. `doc-1` is never reassigned to another Asset.
- Gap: The title claims coverage the test does not give. The Asset case is covered elsewhere (`document-disclosure.test.ts:451`, `document-transport.test.ts:144`).
- Fix for the follow-up PR: add `world.documents.assign('doc-1', assetRef('asset-2'))` with the expected `DOCUMENT_PIN_NOT_CURRENT`, or rename the test to the template case only.
- Confidence: HIGH · Ruling: none

### G-09 [T3][INCOMPLETE] In production every external-copy holder is unresolved, because no Processing Relationship source exists
- Issue/AC: #1670: "Privacy určí relevantní Recipient/Processor role holders"; "Zahrnout známý relevantní subprocessor chain".
- Code: `app/verticals/communications/src/services/privacy-owner-inputs.ts:42-57`. Production supplies only `currentTransportProviderKey`; `externalRelationships` is never set, so `externalCopyInventoryOf` (`app/packages/communications-contracts/src/privacy-owner/outcome.ts`) marks every holder `unresolvedHolder: true`, and the copy part can never be COMPLETE in production.
- Gap: The behaviour is correct (fail-closed and stated in the doc). The subprocessor chain exists only in tests with fictional relationships.
- Fix for the follow-up PR: none in D22 beyond a handoff entry. Keep it in the gaps table (`MESSAGING_ADAPTER.md:1045`).
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 5)

### G-10 [T3][INCOMPLETE] A new integration path to the same holder looks the same as a replaced provider
- Issue/AC: #1671: "Odlišit pouhou změnu integrační cesty ke stejnému držiteli od nahrazení držitele jiným providerem." (Tell a new integration path to the same holder apart from a replaced holder.)
- Code: `app/packages/communications-contracts/src/privacy-owner/outcome.ts` (`factsByProvider`, `relationshipOf`, `holdersOfProvider`). Holders are keyed by `providerKey = resend:<account>:<environment>` (`app/packages/messaging-adapter/src/configuration.ts:89-90`). Any other account, including another account of the same provider and legal holder, becomes a separate holder labelled `PRIOR_PROVIDER`. A credential or configuration rotation on the same account is handled correctly (`privacy-external-copies.test.ts:456`).
- Gap: The distinction exists only for the same account. Moving to another account of the same legal holder (a path change) is reported as a provider replacement. Even if Privacy supplies one relationship for both accounts, they stay two holders, and one of them is labelled `PRIOR_PROVIDER`.
- Fix for the follow-up PR: derive the relationship label from the supplied `processingRelationshipRef` when present, so two accounts under one relationship read as one holder with a changed route. Rename the account-level label to `PRIOR_ACCOUNT` or similar. Add a test with two accounts and one relationship.
- Confidence: MEDIUM · Ruling: none (ruling 5 covers the missing values, not the labelling)

### G-11 [T3][INCOMPLETE] #1677 AC-D3: no approval or Legal Hold gate on the obligation receipt
- Issue/AC: #1677: "Případné skutečné opatření smí využít jen samostatně schválený a konkrétně autorizovaný existující postup s požadovaným lidským potvrzením." (A real measure may use only a separately approved, authorized procedure with human confirmation.)
- Code: `app/verticals/privacy/src/actions/record-external-obligation.action.ts` checks no approval or Legal Hold. E25-07 is not proven.
- Gap: As recorded by the owner. Kept here as a residual.
- Fix for the follow-up PR: handoff only (HR-47, HR-09).
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 8, 2026-12-04)

### G-12 [T3][INCOMPLETE] D22 does not check that the prepared documents match a valid pin before submission (comment)
- Issue/AC: (comment) #1666 addendum AC-D2 and BDD: "Připravený payload neodpovídá pinu — When D22 ověří technickou vazbu před submission Then neshodu odmítne bez provider effectu." (The prepared payload does not match the pin: when D22 checks the technical link before submission, it refuses the mismatch with no provider effect.)
- Code: `app/packages/messaging-adapter/src/transport.ts:171-186`. `linksOnly` checks only that every `form` is `LINK`. `bindWith` checks nothing else about `documents`: not revision 1, not a `core.media.asset` reference, not `recipientScope: ORIGINAL_RECIPIENT`, not unique slot positions, and not that the link belongs to the pinned Asset. `PreparedSubmission` has no runtime Schema on the adapter side. All consistency rejection happens in D21 preparation (`prepare-submission.ts:135-148, 240`).
- Gap: The BDD gives D22 the duty to verify the technical binding before submission. D22 trusts the prepared input. A mismatch from a future caller or a D21 regression reaches the provider. Today the only caller is D21, so the practical risk is low.
- Fix for the follow-up PR: in `bindWith`, validate each prepared document (revision 1, Asset ref shape, original-recipient scope, unique slot, one https link) and return `MESSAGE_INVALID` / `PROVIDER_NOT_ASKED` on a mismatch. Add a transport test with a payload whose Asset differs from its pin.
- Confidence: MEDIUM · Ruling: none (ruling 3 covers the stand-in owner, not the adapter check)

### G-13 [T3][INCOMPLETE] No final Current or document recheck between the last reading and the provider call (comment)
- Issue/AC:
  - (comment) #1608 addendum F: "čerstvé Current verdicts na poslední zastavitelné hranici" (fresh Current verdicts at the last stoppable boundary).
  - (comment) #1598 R5: "finální Current přípustnost před poslední zastavitelnou disclosure hranicí" (final Current admissibility before the last stoppable disclosure boundary).
  - (comment) #1667 GOLD and addendum §2.3: a right withdrawn before the transfer stops it.
- Code: `app/verticals/communications/src/handoff/process-intent-handoff.ts:1384-1404`. The final Current reading and the final `documentGate` both run in `planAttempt`, before `beginAttempt` (`:1216`, called at `:1472`) and the call-permit transaction. That transaction rechecks only the pinned revision and the language mode. `app/docs/architecture/MESSAGING_ADAPTER.md:135` admits it: "What changes after that is not detected before the call."
- Gap: A document right, a Privacy measure or a recipient right revoked after the final reading but before the provider call is not seen. The window is short but real: it covers the attempt transaction and the call permit. The comments put the final check at the last stoppable boundary, which is the call permit, not the planning step.
- Fix for the follow-up PR: move the final Current and document verdicts into the call-permit step, or record the residual window as an accepted limit with an owner ruling. Add a test that revokes the right between `planAttempt` and the call permit and expects a stop with no provider call.
- Confidence: MEDIUM · Ruling: none. Ruling 2 covers #1633 Auth only, not documents or Privacy.

## Notes (verified, no finding)
- The Core delivery-state Read (ruling 11) is read-only and Tenant-scoped. The caller module is bound by Core, not by the request (`core-route.ts:78-90`), and the result has no error text or payload. Its backlog form without `subjectResourceIds` is unindexed. This is documented in the source, and no request path uses it.
- `currentTransportProviderKey` comes from the API host's own sender variables, which `app/zerops.yaml:1228` provides to the `communications` service. So the CURRENT/PRIOR labels work in production.
- No new automatic delete, purge or anonymize path was found in the lane's scope.
