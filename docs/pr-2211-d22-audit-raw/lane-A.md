# Lane A — issues #1598 (global rules), #1600, #1613, #1614, #1615, #1616, #1601, #1617, #1618, #1619, #1622

Worktree `$S/wt` at 24eeb00751. All paths are relative to the repository root. Static reading only.

## Coverage

| Issue | AC / requirement (short) | Verdict |
| --- | --- | --- |
| #1598 | Nothing is sent again blindly after an unclear answer | MET for the transport (`app/packages/email-delivery/src/resend.ts:224-246,282-288`), Communications (`app/verticals/communications/src/domain/recovery/retry-eligibility.ts:65-121`) and the Auth enrollment (`verification-replay.ts:193-245`). Residual: A-02 |
| #1598 | No second provider and no fallback | MET. There is one sender per Tenant, with no default sender and no fallback (`app/packages/messaging-adapter/src/transport.ts:174-187`, `configuration.ts:229-246`) |
| #1598 | No second queue of business intents or messaging platform | MET. The adapter has no DB, queue, ledger or retry (`transport.ts:20-25`). The boundary is pinned by `app/scripts/tests/email-delivery-transport-boundary.test.mts` |
| #1600 | A short use / modify / do-not-adopt list with links to code | MET (`app/docs/architecture/MESSAGING_ADAPTER.md:734-757,796-895`) |
| #1600 | Later D22 work builds on that list and does not rewrite the existing base | MET. The adapter uses `makeResendEmailDelivery` (`transport.ts:11,37-40`) |
| #1613 | The design points to the existing service, with no parallel mailer | MET (`MESSAGING_ADAPTER.md:16-45`; the guard test is `app/scripts/tests/communications-core-absence.test.mts`) |
| #1613 | It is shown that an available transport is not yet wired production Communications | MET (`MESSAGING_ADAPTER.md:8-14`). Stale wording elsewhere: A-05 |
| #1613 | Write down the real gaps for later D22 issues | PARTIAL: A-07 |
| #1614 | It is clear which transport is used now and which stays a candidate | MET (`MESSAGING_ADAPTER.md:796-800`) |
| #1614 | Real support for idempotency, attachments and outcome lookup, per candidate | MET as a table, but the Resend column is wrong: A-03 |
| #1614 | Selected parts carry no demo business logic and no exactly-once promise | MET. Nothing was adopted |
| #1615 | No direct reads of other domains' tables, no second send history | MET for D22 code (owner Reads only; Communications imports only `@app/*-contracts`, `@app/core-runtime`, `@app/messaging-adapter`, plus `@app/email-delivery` for types). Residual: an Auth-side send record was added, see A-01 |
| #1615 | Technical provider evidence supports D21 and does not take over its authority | MET (`MESSAGING_ADAPTER.md:770-774`; bindings and permits are Communications-owned routines) |
| #1616 AC1 | A provider-accepted scenario cannot trigger a blind new send | MET. Tests: transport `app/packages/email-delivery/tests/unit/unknown-outcome.test.ts`; Communications `.../tests/integration/unknown-outcome-redelivery.test.ts`; Auth `enrollment-journeys-http.test.ts` ("never repeats an unknown verification send…") |
| #1616 AC2 | The fix links to the affected code and its proof | MET (`MESSAGING_ADAPTER.md:897-1036`) |
| #1616 / OD-4 | Stop the automatic verification re-send of the enrollment continuation | MET in effect, but different from the approved exact change: A-01 |
| #1616 | A new attempt only under D21's existing recovery policy (#1403) | RULING-ACCEPTED deviation: A-02 |
| #1601 | Every boundary has an input, output, owner and unavailability behaviour | MET (`MESSAGING_ADAPTER.md:443-511` table) |
| #1601 | No integration bypasses the public interface, tenant scope or workload registration | MET in code. The binding writer is a production prerequisite (ruling 1 / 14). Leftover declarations: A-08 |
| #1617 | Exactly one tenant, intent and attempt without a private import | MET (`app/packages/communications-contracts/src/prepared-submission.ts:42-63`, exported in `package.json` `./prepared-submission`) |
| #1617 | A later attempt cannot switch the recipient, language or template revision on its own | MET at the contract level (pinned `template`, `recipientRef`, `CallAuthorization` = exact ids, `transport.ts:133-161`). Per-attempt re-release is lane 22.2's subject |
| #1617 | No persisted secret-bearing envelope; a reference is kept apart from the secret | MET. No Schema, all content is `Redacted` (`prepared-submission.ts:18-21,46-58`) |
| #1618 | Every input has an owner and uses no private import or cross-domain SQL | MET (`MESSAGING_ADAPTER.md:450-457`; Portal Auth assessment and release Reads in `app/packages/portal-auth-contracts/src/apis/*`). Production binding: ruling 1 |
| #1618 | Without valid inputs nothing reaches the provider, and the reason is traceable without secrets | MET (pre-handoff stops, closed codes) |
| #1618 | Tell the template review interface apart from the production pinned-revision handoff | MET in code (see the comment row for #1618 AC2 / BDD "Seed copy is not approved"). A-06 withdrawn |
| #1619 | A provable production wiring; capture/unavailable is not presented as done | MET (`app/verticals/communications/src/composition/owner-ports.ts:104-118` → `worker-host/layer.ts:14` → `worker-host/entry.ts:70,80-81`). Variables declared in `app/zerops.yaml` (+1225-1229, +1823-1827). Live run: ruling 6 |
| #1619 | Missing configuration creates no false accepted and bypasses no owner/processing check | MET (`transport.ts:193-203`, `configuration.ts:229-246`, diagnosis `domain/history/diagnosis.ts:86-95`) |
| #1619 | An unconfigured adapter is told apart from a provider outage after a possible send | MET (`NOT_ATTEMPTED/NO_ADAPTER_CONFIGURED` / `UNAVAILABLE configuration` vs `UNAVAILABLE provider_unavailable` / `INDETERMINATE`) |
| #1622 | The authorised workload can submit a minimal observation for its scope | MET (`app/verticals/communications/src/integrations/resend/resend-evidence-ingest.ts:74-109`, `registered-workload-calls.ts:19-21`; test `provider-callback-handoff.test.ts:659`) |
| #1622 | A foreign tenant or private path is refused and changes no foreign history | MET (`app/packages/messaging-adapter/src/resend-callback.ts:281-314`; tests `resend-callback.test.ts:204`, `provider-callback-handoff.test.ts:791`; `production-http-authorization.test.ts`) |
| #1622 | Unregistered calls, a spoofed tenant and direct writes outside ingest are refused | MET (ingest via Action only; routines refuse with 42501 per the D21 tests). Doc error: A-04 |

### Coverage from the binding comments (GOLD / „Závazný dodatek“)

| Issue | AC / requirement (short) | Verdict |
| --- | --- | --- |
| #1598 (comment) BR-04 | One approved provider/sender in trusted scope; credentials out of payload/log; no automatic fallback; Lean Core independent | MET (`configuration.ts:229-246`, `transport.ts:174-203`; tracing off on the provider call; optional capability) |
| #1598 (comment) BR-05 | Binding kept before any effect; same attempt keeps its key and material; Technical Retry vs Explicit Resend told apart | MET (`delivery_attempt_bindings`; key `ontos-attempt-<attemptId>`; changed material refused, see #1617 BDD below). Explicit Resend: see A-09 |
| #1598 (comment) BR-06 | Truthful submission outcomes; unknown stays unknown; local id error does not lose acceptance (#1650) | MET (`resend.ts:224-246,282-288`; `NO_ADAPTER_CONFIGURED`, `UNAVAILABLE configuration` vs `provider_unavailable`). Latin-1 false unknown: A-07 |
| #1598 (comment) BR-08 | No blind resend; Technical Retry only under approved D21/source recovery policy; "prokazatelně žádný předchozí možný effect dovolí jen bezpečné pokračování dle existujících no-request pravidel"; Auth recovery `NONE`, resend `NOT_ALLOWED` | MET for unknown outcomes. RULING-ACCEPTED deviation for proven non-submission: A-02 |
| #1598 (comment) BR-12 | Route switch is no resend/reissue; historical route and recovery kept | MET for enrollment (route pin, `requireOriginalRoute` also in the public resend `verification-resend.ts:62-66`). Open static risk "DIRECT verification replay vrací ISSUE" (G-table, #1681): A-01 |
| #1600 (comment) AC1–AC2 | use / modify / do-not-adopt map with code links; four children with separate scope | MET (`MESSAGING_ADAPTER.md:734-757,796-895`) |
| #1600 (comment) AC3 | Reusable transport told apart from the missing production handoff; demo/contract tests not shown as live acceptance | MET (`MESSAGING_ADAPTER.md:8-14,976`). Stale wording: A-05 |
| #1600 (comment) AC4–AC5 | No planner, ledger, cross-owner SQL, demo scope or blind retry; extra providers not adopted just because they exist | MET (boundary test `app/scripts/tests/email-delivery-transport-boundary.test.mts`; SMTP/Cloudflare only assessed) |
| #1600 (comment) AC6 | Later D22 work builds on the inventory | MET |
| #1613 (comment) AC1–AC3 | Exports, Resend and tests inventoried; one handoff = one submission; no call without usable config; unknown never re-submits | MET (`transport.ts`, `unknown-outcome.test.ts`, `unknown-outcome-redelivery.test.ts`) |
| #1613 (comment) AC4 | "Pojmenované mezery mají konkrétní downstream owner/issue" (named gaps have a concrete owner/issue) | NOT MET for two shared-transport gaps with owner "none": A-07 |
| #1613 (comment) AC5 | Deployment without the capability needs no new mandatory provider runtime | MET (`NOT_CONFIGURED` → `NO_ADAPTER_CONFIGURED`, `transport.ts:193-203`) |
| #1614 (comment) AC1–AC2 | SMTP, Cloudflare Workers and REST each assessed with evidence; current vs candidate | MET as structure; Resend column wrong: A-03 |
| #1614 (comment) AC3–AC4 | No demo planner/ledger/scope, no exactly-once; unknown acceptance → Reconciliation, no retry/failover | MET (`MESSAGING_ADAPTER.md:860-895,947`) |
| #1614 (comment) AC5 | Gaps handed to existing D22 issues | MET (#1638, #1649, #1650, #1612 referenced) |
| #1614 (comment) BDD "An SMTP message identifier is stable" | A stable Message-ID proves neither non-acceptance nor dedupe | MET (`MESSAGING_ADAPTER.md:865,947`) |
| #1615 (comment) AC1–AC2 | Transport parts vs not-adopted planner/dispatcher/ledger/SQL; no private reads, no second history | MET for D22. Auth-side send record: A-01 |
| #1615 (comment) AC3 | Every owner input has a public boundary or a recorded gap; owner unavailability does not bypass it | MET (`MESSAGING_ADAPTER.md:443-511`) |
| #1615 (comment) AC4–AC5 | Evidence bound to one attempt; capability optional per ADR-0022; no autonomous retry | MET; retry deviation RULING-ACCEPTED: A-02 |
| #1616 (comment) AC1–AC2 | Blanket `EmailDeliveryUnavailable → RETRY` excluded and proven in code; 5xx/timeout/lost answer → no second submission, no fallback | MET (`resend.ts:224-246,282-288`; `unknown-outcome.test.ts`, `unknown-outcome-redelivery.test.ts`) |
| #1616 (comment) AC3 | "Prokazatelná absence submission a doložené odmítnutí … nejsou automaticky považovány za oprávnění k retry" (proven non-submission is not automatically a permission to retry) | Distinction MET; automatic CONTINUE after `NOT_ATTEMPTED`: A-02 (RULING-ACCEPTED) |
| #1616 (comment) AC4 | "Případný Technical Retry je rozhodnut D21 dle #1403, zachovává původní intent a pinned obsah, revaliduje Current podmínky" | Intent, pin and Current re-validation MET (`protected-release.ts:10-15`, new release per attempt). Admission without a #1403 rule: A-02 |
| #1616 (comment) AC5–AC6 | Uncertainty recorded truthfully, no D22 resend policy; gaps handed to #1605, acceptance proof to #1612 | MET (`MESSAGING_ADAPTER.md:477,976`) |
| #1617/#1618/#1619/#1601 (comment) "Nemění se … Auth recovery NONE/resend NOT_ALLOWED" | Auth recovery stays `NONE`, resend `NOT_ALLOWED` | Catalog unchanged MET; automatic new attempt for Auth types after `NOT_ATTEMPTED`: A-02 |
| #1617 (comment) addendum AC1/AC2 | One tenant/intent/attempt; original binding, purpose, channel, language, exact pin | MET (`prepared-submission.ts:42-63`) |
| #1617 (comment) addendum AC5/AC6 | Protected data not exposed through the common contract; missing binding stops; D21 outcome semantics kept | MET (`Redacted`, no Schema; `CALL_NOT_AUTHORIZED`) |
| #1617 (comment) BDD "Připravený obsah se po release změnil" | Changed content after release is refused | MET (keyed content digest checked before the call) |
| #1617 (comment) BDD "Stejné ID není oprávnění" | Matching ids are not authority | MET (`transport.ts` `sameCall`, call permit `worker_authorize_call`) |
| #1618 (comment) addendum AC1/AC2 | Owner inputs over public boundaries; pinned revision, never seed/current replacement | MET (`built-in-template-defaults.ts:9-15` feed only the review Read; `tests/unit/portal-auth-copy-draft.test.ts:254-274`) |
| #1618 (comment) addendum AC3/AC6 | Auth releases only the allowed value for a Current issuance and original binding; gaps handed to owners | MET (`app/packages/portal-auth-contracts/src/apis/portal-auth-issuance-source.ts:22-66`, mask only, `FOREIGN_RECIPIENT`, `NOT_CURRENT`) |
| #1618 (comment) BDD "Assessment je bezpečné i pro oprávněného konzumenta" | Assessment carries no address/secret | MET (`portal-auth-issuance-source.ts:18-25`) |
| #1618 (comment) BDD "Revokace mezi assessment a protected release" | Revocation before release stops the send | MET (release re-checks Current; refused release stops) |
| #1619 (comment) AC1–AC3 | Real production composition; no adapter / config stop ≠ unknown; scope/NOT_ALLOWED/INDETERMINATE stop | MET (`owner-ports.ts:104-118`, `entry.ts:70,80-81`) |
| #1619 (comment) AC4 | Auth DIRECT/COMMUNICATIONS not doubled or auto-switched on failure/unknown | MET (`email-routes.ts`, one route per deployment) |
| #1619 (comment) AC5–AC6 | Each production blocker handed to its owner (#1396, #1617/#1618, #1638, #1622, #1612); capability optional | MET (`MESSAGING_ADAPTER.md:346,646,976`) |
| #1619 (comment) BDD "Zapojení providera nenahrazuje owner release" / "Produkční cestou projde připravená zpráva" | Provider wiring does not replace owner release; prepared message passes the production path | MET (`messaging-adapter-submission.test.ts`) |
| #1622 (comment) AC1 | Supported Core enrolment, not test-only SQL | MET (system enrolment, `resend-evidence-ingest.ts:74-109`; test `provider-callback-handoff.test.ts:659`) |
| #1622 (comment) AC2 / BDDs (human admin, Legal Entity, foreign Tenant) | Refused without touching foreign history | MET (`resend-callback.ts:281-314`; `production-http-authorization.test.ts`) |
| #1622 (comment) AC3–AC4 / BDD "same event twice", "account does not identify a unique attempt" | Minimal payload; duplicate/conflict no new submission; uncorrelated ignored | MET |
| #1622 (comment) AC5–AC6 | No direct write outside ingest; Core gaps marked as prerequisites | MET in code; runbook claims ingest is blocked: A-04 |
| #1601 (comment) addendum AC1/AC2/AC3/AC5 | Unambiguous boundaries; exact bindings; truthful stop; D21 sole owner | MET. Stale "only production composition": A-05 |
| #1601 (comment) BDD "Připravená zpráva projde jedinou koordinační cestou" | D22 checks binding/config only and fetches no business values | MET (`transport.ts:133-203`) |
| #1601 (comment) BDD "Restart ruší použití starého assessment jako oprávnění" | After restart a fresh decision; old ALLOWED or released secret authorises nothing | MET (`protected-release.ts:10-15`; `messaging-adapter-submission.test.ts:439-466`) |

## Findings

Comment-pass delta (binding GOLD / „Závazný dodatek“ comments):
- No new findings.
- A-06 withdrawn: met in code.
- A-01, A-02, A-07 and A-09 extended with comment citations. Their tiers are unchanged.
- Totals now: T3 ×6 (A-01, A-02, A-03, A-04, A-05, A-07) and T4 ×2 (A-08, A-09).

### A-01 [T3][MISMATCH] OD-4 was implemented differently from the approved "exact change": the continuation can still call the provider, and Auth gained its own send record

- Issue/AC: #1616 — „Rozlišit prokázané neodeslání od neznámého výsledku“ (tell proven non-submission apart from an unknown outcome). OD-4, decided 2026-12-01: "STOP the automatic verification e-mail re-send of the enrollment continuation after an unknown outcome". The approved exact change was to replace `reissueVerificationEmail` with "a read-only observation that selects `user.id` and `user.emailVerified` … No provider call", returning `emailVerified` → FOUND and otherwise `reconciliationUnavailable`.
- Code:
  - `app/verticals/commerce-customer-context/src/portal-auth/persistence/portal-auth-account-creation-reconciliation.ts:51-77,100-111`: `settleCreatedAccount` still calls `provider.api.sendVerificationEmail` when `verificationReplay.begin(...)` answers `ISSUE`. It then returns `Some`, so the transition reads FOUND even though the user has not verified.
  - `app/verticals/commerce-customer-context/src/portal-auth/communications/verification-replay.ts:193-245` decides `ISSUE` from a new per-account record.
  - The new columns are `verification_possible_submissions`, `verification_refused_submissions` and `verification_send_claimed`, added by migrations `drizzle-portal-auth/20261201085647_portal-auth-verification-submission-record/migration.sql` and `20261201095128_portal-auth-verification-send-claim/migration.sql`. The counter is written by `api/portal-auth/provider/recovery/email-delivery.ts:86-109`.
  - On COMMUNICATIONS, `ISSUE` is also answered with no outcome check when Auth holds no issuance (`verification-replay.ts:219-227`).
- Gap: there is no blind re-send after an unknown outcome, so the ruling's intent holds. However:
  - The code is not the approved read-only observation. The continuation still sends automatically when the counter says "never submitted".
  - It adds a per-account count of verification e-mails sent, kept in Auth. This is a second technical send record outside D21, the kind #1615 asks to avoid. It is Auth-owned and DIRECT-only, but no ruling approved it.
  - The decision also rests on the reasoning that "issuance and request commit together" (`verification-replay.ts:219-226`), and no test against the store proves that for the crash window.
  - The approved test, "same count on both routes", is covered only on DIRECT (`enrollment-journeys-http.test.ts`). The COMMUNICATIONS variant is `enrollment-account-creation-correlation.test.ts:539-590`, which tests replay of the start, not the continuation.
- Comment pass: the #1598 FINAL GOLD G-table records exactly this risk as open: „DIRECT verification replay vrací ISSUE. Při změně route může obcházet historickou recovery, pokud není doložen safe transition; neprokázané statické riziko“ (DIRECT verification replay returns ISSUE and may bypass historical recovery on a route change unless a safe transition is shown; an unproven static risk, owner #1681). The route pin limits it for enrollment accounts (`verification-replay.ts`, `requireOriginalRoute`), but the `ISSUE` send path the G-table flags is still there. BR-08 allows only „bezpečné pokračování dle existujících no-request pravidel“ (safe continuation under the existing no-request rules), and the new Auth counter is not an existing rule. Tier unchanged.
- Fix for the follow-up PR:
  - Either get the product owner to confirm this variant (a send when nothing was proven submitted, plus the Auth send record and claim) and record it, or reduce `settleCreatedAccount` to the approved read-only observation.
  - Add a continuation test on the COMMUNICATIONS route asserting that exactly one provider request is made after a lost first answer, across repeated `advance` calls.
- Confidence: HIGH (code facts) / MEDIUM (whether the variant goes beyond the ruling) · Ruling: RULING-ACCEPTED in part (OD-4: the stop itself). The extra send path and the Auth send record are not covered.

### A-02 [T3][MISMATCH] Automatic new attempts after a proven non-submission ignore the recovery policy, and the docs still call this unconfirmed

- Issue/AC: #1616 — „Rozhodnutí o novém pokusu vlastní D21 #1403; D22 nesmí zavést vlastní obchodní retry politiku“ (D21 #1403 decides any new attempt; D22 must not add its own retry policy), and #1403 „Nový pokus povoluje až existující recovery politika“ (a new attempt needs the existing recovery policy).
- Code:
  - `app/verticals/communications/src/domain/recovery/retry-eligibility.ts:81-92`: after `NOT_ATTEMPTED` (which includes `UNAVAILABLE configuration`), the code returns `CONTINUE` with `PRIOR_NOT_ATTEMPTED` and no recovery rule, including for the Auth types whose recovery is `NONE`. Each Core delivery, up to 5 per redrive, starts a new attempt and a new protected release.
  - Because `app/zerops.yaml` always references `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`, an uncreated secret arrives as `${...}`. This gives `UNAVAILABLE configuration` (`configuration.ts:229-246`), so this loop is the default production state until configuration exists.
  - `app/docs/architecture/MESSAGING_ADAPTER.md:931-938` still says "**Awaiting product-owner confirmation** … The product owner has not confirmed that reading", and `:968-971` says "See the open confirmation above".
- Gap: the behaviour was confirmed by the owner (ruling "#1634 / OD … CONFIRMED by the user, keep"), but the docs are stale. Each new attempt also asks Auth's protected release again, so Auth secrets are released into memory up to 5 times per redrive with no request made.
- Comment pass (sharper conflict, tier unchanged because the ruling covers it literally):
  - #1616 AC3 (comment): „Prokazatelná absence submission a doložené odmítnutí zůstávají odlišitelné od nejistoty a nejsou automaticky považovány za oprávnění k retry“ (proven non-submission is not automatically a permission to retry). The code does exactly that automatically.
  - #1616 AC4 (comment): a Technical Retry „je rozhodnut D21 dle #1403“. `retry-eligibility.ts:81-92` applies no #1403 rule.
  - Every addendum (#1617:172, #1618:182, #1619:185, #1601:182): „Nemění se … Auth recovery NONE/resend NOT_ALLOWED“ (Auth recovery stays NONE). The CONTINUE also runs for Auth types.
  - #1598 BR-08 is the only text that could support it: „prokazatelně žádný předchozí možný effect dovolí jen bezpečné pokračování dle existujících no-request pravidel“ (proven absence of any prior effect allows only safe continuation under the existing no-request rules).
  - So the ruling (#1634 OD confirmed, ruling 10) is the only basis. It must be recorded where the specs are read, or it will read as a violation of four binding addenda.
- Fix for the follow-up PR:
  - Replace the "Awaiting…" paragraph and the `:971` reference with the recorded decision (date and ruling).
  - Optionally, skip the protected release while the adapter's own configuration is known to be unusable, so no secret is released for a call that cannot happen.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (#1634 OD confirmed, ruling 10). The doc fix is still needed.

### A-03 [T3][FALSE-CLAIM] The #1614 assessment table's "Resend (current)" column contradicts the current classification

- Issue/AC: #1614 — „U každého kandidáta uvést skutečnou podporu…“ (state each candidate's real behaviour). The Resend column is the comparison baseline.
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:807,815-816` says that for Resend (current), `Rejected` = "429 and any other 4xx" and `Unavailable` = "5xx". The current code `app/packages/email-delivery/src/resend.ts:224-246` refuses only 400, 401, 403, 404, 405, 422 and 429. Every other 4xx, including 408 and 409, is `EmailDeliveryUnavailable provider_unavailable`. That is also what the same document says at `:58-60`.
- Gap: the comparison table describes the old demo/base classification under the label "current". A reader comparing candidates against it gets the refusal range wrong, which is exactly the point the document warns about for #1649.
- Fix for the follow-up PR: change the Resend column to "400/401/403/404/405/422 → `provider_rejected`; 429 → `rate_limited`" and "every other 4xx and 5xx → `provider_unavailable` (unknown effect)". Alternatively, rename the column "Resend (demo/base)" and add a current one.
- Confidence: HIGH · Ruling: none

### A-04 [T3][FALSE-CLAIM] DEPLOYMENT.md still says ingest is blocked by the missing binding writer

- Issue/AC: #1622 — „Použít registraci a oprávnění pro communications.core.messaging-adapter … navázat na existující workload enrollment“ (use the registration and permission for the messaging-adapter workload, building on existing workload enrollment).
- Code: `app/docs/architecture/DEPLOYMENT.md:380` says: "Until Core provides one … The same holds for the Portal Auth relay **and for ingest**." The ingest actually runs under a system principal from Core's supported system enrolment (`app/verticals/communications/src/integrations/resend/resend-evidence-ingest.ts:76-82`; `DEPLOYMENT.md:370` step 1; `MESSAGING_ADAPTER.md:497-499` "Ingest needs neither"). The OD-6 amendment of 2026-12-01 agrees.
- Gap: the operator runbook wrongly tells operators that provider-evidence ingest cannot work in production. It contradicts the adapter documentation and the code.
- Fix for the follow-up PR: delete "and for ingest" from `DEPLOYMENT.md:380`, and point to step 1 (system enrolment of `communications.core.messaging-adapter`).
- Confidence: HIGH · Ruling: none (OD-6 amendment supports the fix)

### A-05 [T3][FALSE-CLAIM] Stale statements that production has no adapter / submits nothing

- Issue/AC: #1619 — „testovací capture nebo unavailable se nevydává za dokončený transport“ (capture or unavailable must not pass for a finished transport); the reverse must also be accurate. #1613 — it must be shown what is wired.
- Code:
  - `app/verticals/communications/src/domain/handoff/message-handoff.ts:16-19`, unchanged by the PR, still says of `unavailableMessageHandoffLayer`: "The only production composition today. Step 22 provides the Messaging Adapter; until it does, every handoff fails closed…". Production now composes `resendMessageHandoffLayerFrom` (`app/verticals/communications/src/composition/owner-ports.ts:110-118`). The unavailable layer is used only in tests.
  - `app/docs/architecture/MESSAGING_ADAPTER.md:83` says "`COMMUNICATIONS`: Auth hands them to Communications, which submits nothing today". This conflicts with `:8-14`, where the worker composes the adapter and only the deployment values are missing.
- Gap: the code comment and the documentation misstate the production composition. Future reviewers could assume the adapter is not wired.
- Fix for the follow-up PR:
  - Rewrite the comment: the unavailable layer is an explicit test/fallback double, not the production composition.
  - Change `:83` to "submits only once the deployment has provider values; none has today".
- Confidence: HIGH · Ruling: none

### A-06 [WITHDRAWN] #1618: the template review interface is not distinguished from the production pinned-revision handoff

- WITHDRAWN in the comment pass. #1618 AC2 (comment) asks for „schválenou pinned revision … nikdy seed/current replacement místo pinu“ (the approved pinned revision, never a seed/current replacement), and its BDD "Seed copy is not approved" asks that seed copy is not sent. The code meets this: the seed copy in `app/verticals/communications/src/domain/catalog/built-in-template-defaults.ts:9-15` feeds only the review Read and the review script, and activates nothing. `tests/unit/portal-auth-copy-draft.test.ts:254-274` proves it. The distinction is enforced in code. The missing doc sentence alone is below T4. The original text is kept below for the record.

- Issue/AC: #1618 — „Odlišit existující review rozhraní pro texty šablon od produkčního předání přesně připnuté revize“ (tell the existing template review interface apart from the production handoff of the exact pinned revision).
- Code:
  - `app/verticals/communications/scripts/review-portal-auth-copy-draft.mts` was modified by the PR to add an invitation copy review at `:56-57`, but no D22 document or contract states its relation to the production path.
  - `MESSAGING_ADAPTER.md:95-104,450-452` describes only the production pin ("Pinned revision and language | Communications | own store").
- Gap: the required distinction is not written down. A reader cannot tell that the review/preview script is not an input of the prepared handoff.
- Fix for the follow-up PR: add one row or paragraph to the "Composition and workload authority" table. It should say that the review script and preview are operator tooling only, and that the handoff uses only the stored pinned revision and its verified digest (`MESSAGING_ADAPTER.md:114-116`).
- Confidence: MEDIUM (the distinction may exist in D21 docs outside this PR) · Ruling: none

### A-07 [T3][INCOMPLETE] Known defects of the shared transport are left without an owner

- Issue/AC: #1613 — „Sepsat skutečné mezery pro další D22 issues“ (write down the real gaps for further D22 issues).
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:1048-1049` lists two defects of `@app/email-delivery` with owner "none":
  - a missing sender is reported as reason `api_key`;
  - an API key or idempotency key outside Latin-1 passes validation, and then on Node no request is made but the outcome reads as unknown.
- Gap: the second defect gives a false `INDETERMINATE` when nothing was submitted. For the Auth DIRECT enrollment, that would leave `verification_possible_submissions > 0`, so no automatic send would follow even though none happened. The gaps are recorded but assigned to no issue.
- Fix for the follow-up PR: in `resend.ts`, check `validApiKey` and the idempotency key against the HTTP ByteString range and return `EmailDeliveryUnavailable configuration` / `EmailDeliveryInvalidMessage` before any request, and report a missing sender as `from`. Alternatively, assign both rows to a named issue.
- Comment pass: #1613 AC4 (comment) makes this a direct AC miss: „Pojmenované mezery mají konkrétní downstream owner/issue“ (named gaps have a concrete downstream owner/issue). Two named gaps with owner "none" fail that literally. #1598 BR-06 (comment) adds that unknown is only for an unproven effect, and the Latin-1 case is a proven no-request read as unknown. Tier unchanged.
- Confidence: HIGH (owner "none" against AC4) / MEDIUM (the runtime defect is stated by the docs and was not re-proven by running) · Ruling: none

### A-08 [T4][EXTRA] Requirement declarations for an ask the reconcile worker never makes, one of them newly added

- Issue/AC: #1601 — „Žádná integrace neobchází … registraci workloadu“ (no integration bypasses workload registration); the declared authority should match the real calls.
- Code: `app/verticals/communications/src/handoff/requirement-keys.ts:56-57,75-76,107-108` declare `reconcile-evidence-auth-issuance-source`, `reconcile-evidence-invitation-assessment` (new in this PR) and `reconcile-evidence-privacy-pre-verification`. The documentation (`MESSAGING_ADAPTER.md:483-487,1051`) says that "The reconcile worker asks no owner".
- Gap: these declarations widen the declared authority surface for no caller. They are harmless today because the reconcile worker has no registered call, but they are inconsistent with "asks no owner".
- Fix for the follow-up PR: remove the three `RECONCILE_EVIDENCE` keys and their manifest entries. The documented reason for keeping them was a conflict with the unmerged invitation lane, and that lane is now merged.
- Confidence: HIGH · Ruling: none. Harmless.

### A-09 [T4][EXTRA] A public endpoint for requesting a new verification e-mail

- Issue/AC: no D22 issue asks for a public Auth endpoint. It was added on a user ruling ("Verification resend (review lane L): keep the stop and ADD a public resend request (address only, same answer for every address, rate limited)").
- Code:
  - `app/verticals/commerce-customer-context/api/portal-auth/provider/recovery/verification-resend.ts:47-112`
  - `api/portal-auth/provider/recovery/http.ts:194-215`
  - `shared/portal-auth/recovery-api.ts:167`
- Gap: it matches the ruling (address only, same answer, budget per address, trusted origin). It has two documented limits:
  - The send is detached (`Effect.forkDetach`, `:100-107`), so it does not survive a process stop after the answer.
  - It sends a fresh link on the deployment's current route outside any Communications intent replay, which is acceptable because it is user-initiated.
- Comment pass: #1598 BR-08 says „Explicit Resend respektuje per-type owner approval a originální recovery admission“ (an Explicit Resend respects per-type owner approval and the original recovery admission), and the addenda keep Auth „resend NOT_ALLOWED“. The endpoint does not use D21 Resend of an existing intent. It makes a new Auth source request (a fresh issuance), which BR-05 calls „nový legitimní source request/intent“. It also keeps an enrollment account on its original route (`verification-resend.ts:62-66`, BR-12). So I read it as consistent, and the ruling covers it. If the product owner reads `NOT_ALLOWED` as covering any user-requested re-send of Auth verification, this becomes a T3 conflict. Confidence on that reading: MEDIUM.
- Fix for the follow-up PR: none required. Optionally, add a durability note to the runbook.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (verification resend ruling). Harmless.
