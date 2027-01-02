# Tax language

This context names the accepted Tax boundary within Commerce. Shared identities and purchase
meanings retain their owners in the [OntOS](../ontos/CONTEXT.md) and
[Commerce](../commerce/CONTEXT.md) contexts.

## Decisions and values

**Tax** — Domain owning Current tax applicability, jurisdiction, rate/exemption, taxable-basis
interpretation, tax amounts and decomposition, and tax rounding. It supplies tax inputs to Accepted
Order and Billing Documents Snapshots without owning Pricing, shared Party identity, the Accepted
Order, or Billing Document lifecycle.
_Avoid_: Pricing-owned tax calculation, Core tax policy, Tax as invoice owner.

**Launch Tax Coverage** — Closed-world activated Tax capability for ordinary domestic Czech taxable
B2C/B2B purchases in CZK with a Selling Legal Entity whose Seller VAT Regime Declaration at the
Tax-Relevant Time is VAT payer or non-payer, and explicit
supported domestic Tax Classifications/Tax Rules, including mixed-rate purchases with one shared
ancillary Shipping amount. OSS, reverse charge, export, foreign VAT regimes, generic
exemption/special-treatment flows, additional selling currencies, and generic multi-supply Set
monetary decomposition are not activated by Launch. TAX owner activation-ready is not full Commerce
production readiness. Activation requires, per activated Selling Legal Entity, a Seller VAT Regime
Declaration covering activation; legal, Billing and Catalog prerequisites are activation items owned
outside TAX.
_Avoid_: legacy feature breadth as Launch scope, implicit domestic fallback, future regime enabled
by data presence.

**Tax Decision** — Tax-owned purchase-scoped determination of tax applicability, Tax Jurisdiction,
Tax Treatment, rate or exemption, and taxable-basis interpretation for exact inputs and one exact
Tax-Relevant Time, preserving the exact Taxable Supply Units and their unit-specific meanings. A
prospective (preview) evaluation carries its own Tax-Relevant Time and is Current only under its
Currentness contract. For Launch final Order commitment, TAX establishes one immutable, recoverable
final Tax Decision for the exact frozen purchase candidate (Commerce-owned submission/candidate
identity) and its Commerce-owned Order Commitment Time. An evaluation candidate whose material
evidence was invalidated before finalization cannot become that final Tax Decision, and a failed or
uncommitted final result remains prospective evidence. The stored final Tax Decision may be
recovered historically under the current Permission, Selling Legal Entity scope and Application
Composition, even when the TAX module is inactive, suspended or archived (never when quarantined or without a
stored final), through the explicit recovery of the exact stored submission only; Module State Gate
availability is separate from authorization, and recovery is never a new evaluation or finalization
(gate matrix: [MODULE_ENTRYPOINTS](../../../app/docs/architecture/MODULE_ENTRYPOINTS.md#authoritative-matrix)).
_Avoid_: VAT identifier as tax decision, B2B Channel as tax treatment, retained preview as Accepted
tax, Pricing Quotation as tax guarantee, rate-only decision without exact subject/context, one
independent Tax Decision per UI/Pricing line by default, Tax commitment proof/TTL/renewal,
same-Bundle recomputation.

**Tax Result** — Tax-owned purchase-scoped tax amounts and decomposition for the exact inputs and
interpretation used by one successful Tax Decision. It preserves one authoritative published Tax
amount per exact Taxable Supply Unit under Tax Rounding and one purchase Tax total equal to the exact
sum of those published unit amounts; it does not perform a second purchase-level rounding. Its
Pricing inputs are the authoritative published rounded Line Commercial Values and required
breakdown/evidence, not an alternative reconstruction of the Pricing total. A non-success Tax outcome
does not fabricate a Tax Result.
_Avoid_: Pricing Result including tax, rate-bucket identity replacing Taxable Supply Units,
purchase-level re-rounding, tax revision alone as monetary result, frontend-computed tax.

**Customer-Safe Tax Projection** — Tax-owned, versioned, explicitly allowlisted presentation of one
authoritative Tax Outcome: amounts, currency, presentation-safe rate/treatment and only the
decomposition the view needs. It never recomputes Tax and is distinct from purpose-specific internal
Tax Evidence handoffs.
_Avoid_: frontend Tax calculation, internal evidence or source payloads in customer output,
projection as a second Tax truth.

**Tax Outcome** — Business result of one Tax evaluation: either a successful Tax Decision with its
Tax Result, or exactly one typed non-success meaning. Launch codes: `TAX_CASE_UNSUPPORTED` (scope
failure; never missing configuration), `TAX_RULE_MISSING` (supported case with a complete
authoritative empty applicable rule set), `TAX_RULE_OVERLAP` (complete rule state with
simultaneously applicable revisions where mutual exclusion is required), `TAX_RULE_CONFLICT`
(complete rule state with incompatible applicable meanings and no governing composition; explicit
permitted composition is not conflict), `TAX_INPUT_STALE` (required material evidence known
outside its usable Current validity), `TAX_DEPENDENCY_UNAVAILABLE` (required authority/dependency
cannot safely be used), `TAX_STATE_INDETERMINATE` (complete authoritative truth cannot safely be
concluded; an incomplete material set or unresolved authority conflict may yield it under its
owning contract; not declared is `TAX_STATE_INDETERMINATE`). Unknown, unavailable and stale are
never negative; none is represented as successful zero. For a correction/return (Accepted history),
a history owner that is temporarily unavailable yields `TAX_DEPENDENCY_UNAVAILABLE`; missing,
ambiguous or inconsistent history yields `TAX_HISTORICAL_INPUT_UNRESOLVED` — the two are distinct
Tax Outcomes with different Billing-side handling.
_Avoid_: generic ERROR, provider-specific timeout as public Tax meaning, null/zero as failure,
not declared seller VAT regime as a silent default, partial observation as `TAX_RULE_MISSING`.

**Taxable Basis** — Basis to which an applicable tax calculation relates, determined by Tax per
Taxable Supply Unit from authoritative owner-issued commercial amounts: published Line Commercial
Values with Discounts/Fees/Promotion contributions included exactly once, and the separately
owner-issued Shipping amount. Each owner-issued amount carries an explicit amount basis, GROSS
(VAT-inclusive, the price actually charged) or NET (pre-Tax); Pricing publishes Line Commercial
Values canonically NET, and the owner-issued Shipping charge carries its own explicit basis — NET or
GROSS, including for a VAT payer (907-Q05–Q07). The Shipping allocation is Tax-owned: the
owner-issued Shipping charge is split in proportion to the gross-equivalent value of the affected
Taxable Supply Units — a GROSS line weighs its amount, a NET line weighs its amount × (1 + rate) —
and the exact shares conserve the owner-issued, customer-charged Shipping charge in its own source
basis before rounding; they may be exact rational values rather than published Monetary Amounts. It
is not a second Pricing total or authority to change already published Line Commercial Values.
_Avoid_: Pricing total automatically treated as a universal taxable basis, duplicate Fee addition,
Shipping as Pricing Fee, missing Shipping as zero Shipping, equal/count-based split as default
allocation, rounding an allocation merely to force a decimal Monetary Amount, using a GROSS amount
unchanged as a net base, relabeling an explicit NET or GROSS Shipping charge into the other basis,
rounded display shares as Tax input.

**Shipping amount basis** — The explicit NET or GROSS amount basis Delivery attaches to one
owner-issued Shipping charge, distinct from and independently chosen from the Taxable Supply Units'
own line basis. Both bases are a supported Launch Shipping charge, including for a VAT payer; the
allocation weight comes from the affected lines, while the Shipping basis fixes how VAT is computed
from each share (share × rate for NET, share × rate/(1 + rate) for GROSS) and the control total the
exact shares conserve. Tax never relabels the charge into the other basis (907-Q05–Q07).
_Avoid_: NET Shipping as unsupported, a GROSS-only Shipping charge, inferring the Shipping basis from
the line basis.

**Tax exactly once** — The rule by which Commerce composes the customer payable from TAX outputs
(907-Q07, #921): every VAT amount is paid exactly once. TAX does not own the payable; Checkout
composes it (roadmap #253 step 33). Payable = every owner-issued amount once, in its own basis
(Line Commercial Values and the Shipping charge), + the VAT of the NET-basis amounts only; a GROSS
amount already holds its VAT. Launch Pricing is NET (#921), so the lines are the NET instance of
this rule. TAX publishes Shipping VAT rounded separately for each rate. Checkout and Order
use these whole hellers. For NET Shipping, add the published Purchase Tax Total. For GROSS Shipping,
subtract the published Shipping VAT from the Purchase Tax Total before adding the difference.
With NET lines of 100 at 21 % and 100 at 12 %, Shipping of 99 NET gives 200 + 99 + 49.51 = 348.51.
Shipping of 99 GROSS gives 200 + 99 + 47.02 − 14.02 = 332.00. A `NON_PAYER` adds the charge
once at zero Tax in either basis (1 000 + 99 = 1 099).
_Avoid_: "Pricing + Shipping + Tax" composed regardless of basis, adding VAT on top of a GROSS
charge, a TAX-owned payable, Pricing computing Tax.

**Tax Evidence** — Owner-qualified evidence supporting a stated tax determination for exact inputs
and an explicit use. Evidence about an Invoice Recipient is not by itself the Tax Result for a
purchase, and retaining evidence does not by itself prove Current validity.
_Avoid_: recipient validation as complete purchase tax, a timestamp or revision label as owner proof.

**Tax Classification** — Tax-owned interpretation of one exact Catalog Selection for a declared Tax
use, derived from the minimum complete set of authoritative Catalog evidence that can change that Tax
meaning. It is not a manually maintained Product/SKU tax flag and does not transfer Catalog ownership
into Tax.
_Avoid_: Product-level VAT field as universal classification, SKU/display name as Tax authority,
generic staff CRUD over Tax Classification.

**Tax Rule** — Tax-owned stable business rule identity whose immutable revisions carry the explicit
Tax treatment/rate or other governing meaning for an Effective Period. Applicable revision is chosen
from complete authoritative rule state and Tax-Relevant Time; historical revisions remain
addressable and are never overwritten by later Current meaning.
_Avoid_: mutable currentRate, newest/first row as rule selection, in-place correction of a historical
revision.

**Tax Rule Revision** — Immutable, separately addressable revision of one Tax Rule carrying its Tax
Treatment/rate meaning for one Effective Period `[effective_from, effective_to)`. It is selected by
Tax-Relevant Time from complete authoritative rule state, retained in Tax Evidence and Accepted Tax
Terms, and never overwritten: a confirmed-wrong revision stays addressable while a correction
records new Current meaning with explicit replacement/correction provenance. A revision confirmed
materially wrong already for an original Tax-Relevant Time differs from an ordinary later rule
change, which never reopens a finalized result; the wrong-at-T disposition is the PO decision
recorded on #907/#930.
_Avoid_: newest/highest revision or `created_at` as selector, deleting or editing a historical
revision, Tax Rule correction confused with a return/Billing correction.

**Tax Treatment** — Explicit Tax meaning carried by an applicable Tax Rule Revision and preserved
per Taxable Supply Unit in a Tax Decision; for Launch, supported ordinary domestic taxable treatment
with its rate. Zero-rate is an explicit treatment/rate meaning, exemption an explicit Tax Decision
meaning, and tax-not-applicable an explicit applicability Decision meaning; each may exist in the
language without being Launch-activated, and a purchase requiring an unactivated one is
`TAX_CASE_UNSUPPORTED`. A `0 CZK` amount never implies any of them.
_Avoid_: treatment inferred from amount, B2B Channel or buyer VAT status as treatment, missing rule
as zero-rate/exemption/not-applicable.

**Tax Jurisdiction** — Tax-owned determination of tax jurisdiction/place meaning for one Taxable
Supply Unit, derived only from authoritative owner-resolved purchase facts such as Selling Legal
Entity, Delivery Destination and Invoice Recipient. For Launch it is Czech domestic; any other
result is `TAX_CASE_UNSUPPORTED`.
_Avoid_: Commerce Market, Channel, Storefront, hostname, locale, IP or currency as jurisdiction;
jurisdiction as Permission authority.

**Seller VAT Regime Declaration** — Tax-owned, append-only, merchant-declared statement of one
Selling Legal Entity's VAT regime (VAT payer or non-payer) effective from a stated instant. Each
declaration is a new numbered revision; the revision live at an instant is the highest-numbered one
whose effective instant is at or before it, otherwise the regime is not declared. It is never
verified against VIES/ARES or any external registry; declaring it is an explicit merchant business
act, not a derived or inferred VAT-registration lookup. It is distinct from the Selling Legal Entity
identity and from Official Identifiers such as DIČ.
_Avoid_: DIČ as regime proof, Legal Entity existence as regime, inferring a regime from silence,
treating a declaration as System-of-Record-verified fact.

**merchant-declared** — Evidence provenance meaning that a Seller VAT Regime Declaration revision
was entered directly by the merchant through the governed declare Action, as opposed to `MIGRATED`
provenance carried by the governed import of the merchant's existing source declaration (907-Q08).
Neither provenance implies external verification.
_Avoid_: merchant-declared as a lesser-trust value, treating provenance as a correctness signal.

**Migrated declaration** — A Seller VAT Regime Declaration revision carrying `MIGRATED` provenance,
created by the import Action from the regime the merchant already declared in the source system. It
satisfies the declared-regime activation condition exactly like a direct declaration; `MIGRATED`
names how the revision was obtained, not a lower trust level, and import performs no external
verification of the merchant's declared regime (907-Q08/Q09).
_Avoid_: `MIGRATED` as unverified or provisional, requiring a repeat merchant confirmation after
import, deriving a regime from DIČ or from the absence of history.

**Migration start** — The stable instant a current-only imported declaration (no source-supplied
historical effective date) becomes effective: the import run's `migrationStartedAt`. It is the start
of usability in OntOS, not an assertion of the true historical registration date, and it stays the
same instant across a retried import of the same run (907-Q08).
_Avoid_: Migration start presented as a historical registration date, re-deriving it per retry,
blocking activation for a missing historical date.

**non-payer treatment** — Tax Decision Treatment `SELLER_NOT_VAT_PAYER` applied to every unit of a
Decision whose seller is a declared VAT non-payer at the Tax-Relevant Time, under the Czech § 50(1)
legal basis. It carries no rate, no classification, no governing Tax Rule and no VAT line; it is not
`ZERO_RATE`, `EXEMPTION` or `NOT_APPLICABLE`, and shipping allocation is not required for it.
_Avoid_: non-payer treatment as a zero-rate Tax Rule outcome, requiring shipping allocation evidence
for a non-payer unit, treating a non-payer Decision as exempt or not-applicable.

**Tax-Relevant Time** — Tax-owned business time used to select the legally/business-relevant Tax Rule
meaning for an exact Tax Decision. For the supported Launch Order use, it is the Commerce-owned
Order Commitment Time captured once for the exact frozen purchase; if commitment succeeds, Accepted
Tax Terms preserve that same instant. It is not automatically statutory DUZP or another VAT tax point.
_Avoid_: client/browser click time as authority, database commit time substituted after the fact,
Pricing Quotation time as VAT tax point, treating Order commitment as statutory DUZP by definition.

**Tax Evaluation Time** — Trusted operation time at which one Tax evaluation resolves Current material
facts and evidence. It is provenance/currentness time, not the business instant that selects the
applicable Tax Rule.
_Avoid_: Tax Evaluation Time as Tax-Relevant Time, client/request timestamp as authority.

**Tax Fact Currentness Evidence** — Owner-qualified Tax Evidence proving that one exact material Tax
fact is usable as Current at a stated Tax Evaluation Time under its owner contract: a revision that
does not cover T is not the regime at T. A retained assertion, latest timestamp, cache freshness, or
event silence is not this evidence by itself.
_Avoid_: latest row as Currentness proof, retained positive assertion as perpetual Current fact.

**Tax Materiality** — Tax-owned determination of whether a change can alter the exact Tax business
meaning for a declared purchase/use. Matching amount, rate, IDs or hashes do not prove equivalence;
preserved meaning is non-material only when TAX can support that conclusion with owner-qualified evidence.
_Avoid_: consumer-inferred Tax equivalence, same total as non-materiality proof, every context field as Tax-material.

**Taxable Supply Unit** — Tax-owned legal/business interpretation of one exact taxable-supply
meaning inside a supported purchase. It is traceable to the relevant Purchase Demand Occurrence(s),
Catalog evidence and owner-issued monetary inputs, but it is not identical by definition to a
Pricing Line, Cart line, Order line or Catalog component. For Launch, an ordinary non-Set occurrence
maps to one Taxable Supply Unit; a supported whole-treatment Set maps to one unit; cases requiring
generic multi-supply Set monetary decomposition remain unsupported. Ancillary Shipping is allocated
into affected units and is not a separate unit; a separate Shipping supply requires its own explicit
Tax meaning. A supported whole-treatment Set has one legally valid Tax Treatment for its whole
published amount; a Catalog Set is not by itself a statutory § 47 odst. 7 goods set.
_Avoid_: Pricing Line as statutory supply identity, rate bucket as canonical Tax identity, merging
equal occurrences, invented component prices, Catalog Set label as proof of the statutory goods-set
regime, one-treatment Set as a separate term.

## Monetary boundaries

**Unit VAT** — In the [#2482 scope](https://github.com/TechsioCZ/ontos/issues/2482#issuecomment-8305681196),
the VAT on one pricing Unit of merchandise, such as a piece or a metre, rounded before multiplying
by the quantity expressed in that Unit. One **Taxable Supply Unit** may cover many such pieces
or a fractional length. Its identity stays the same when a discount changes the basis of its VAT.
_Avoid_: VAT for the whole occurrence divided by quantity, one Taxable Supply Unit per physical piece.

**Tax Rounding** — Tax-owned rounding meaning for tax amounts, separate from Pricing's final line
rounding and Pricing Line Rounding Adjustment. Under [ADR-0029](../../adr/0029-tax-launch-seller-regime-and-shipping-basis.md)
revision 2, TAX rounds goods VAT per Taxable Supply Unit and Shipping VAT once per VAT rate,
both `ROUND_HALF_UP` at `0.01 CZK`. Exact Shipping shares are grouped by rate before rounding.
Only the rounded VAT enters monetary totals. TAX assigns whole hellers by largest remainder,
breaking ties by ascending unit identity. Purchase Tax Total sums published units. Exact fractions
and each unit's adjustment (published minus exact) remain Tax Evidence. A goods-only correction
preserves the assigned Shipping VAT. A Shipping correction uses the remaining proportion of that
assignment, with a full reversal removing exactly the original VAT. Accepted Tax Terms retain
their policy revision, including revision 1 combined rounding. This is an OntOS product decision.
_Legal_: [ZDPH § 36](https://www.zakonyprolidi.cz/cs/2004-235#p36),
[§ 37](https://www.zakonyprolidi.cz/cs/2004-235#p37), and
[Finanční správa — Výpočet DPH a zaokrouhlování od 1. 10. 2019](https://financnisprava.gov.cz/cs/financni-sprava/novinky/novinky-2019/vypocet-dph-a-zaokrouhlovani-od-1-10-2019).
_Avoid_: reusing Pricing rounding as an implicit Tax policy, rate-group or purchase-level re-rounding,
frontend balancing pennies, assigning an arbitrary balancing haler to another Taxable Supply Unit.

**Pre-Tax Source Normalization** — Authoritative normalization of a tax-inclusive source assertion
into canonical pre-Tax commercial input, preserving its original tax meaning and normalization
evidence. It belongs to the source/Integration Route boundary rather than Pricing's calculation of
a purchase.
_Avoid_: Pricing guessing a tax rate, reverse-calculating net inside Pricing, tax-inclusive canonical
Price mode.

## Accepted history

**Accepted Tax Terms** — Immutable Tax meaning actually used by one successful historical handoff,
including exact Taxable Supply Unit mapping, the Order Commitment Time used as Tax-Relevant Time,
Tax Rounding policy/revision, amounts, and safe source/rule evidence. For an Accepted Order they
preserve lineage to the exact final Tax Decision/Tax Result from the accepted Bundle and its
original Order Commitment Time, which is the Order's business acceptance time; actual
recording/proof times stay separate. Later Current changes never recompute that Order. An ordinary
supported return or correction gets no fresh Tax determination: it uses the fixed Tax and final
prices of the Authoritative Original Accepted Record and yields a Tax Correction Delta. Only a
genuinely independent supported Tax-relevant event (for example a later first supply) receives its
own declared-purpose Tax determination with its own Tax-Relevant Time, scoped to the affected subset
and retaining original unit lineage.
_Legal_: for later supply timing see [ZDPH § 20a](https://www.zakonyprolidi.cz/cs/2004-235#p20a),
[§ 21](https://www.zakonyprolidi.cz/cs/2004-235#p21), and rate timing in
[§ 47 odst. 2](https://www.zakonyprolidi.cz/cs/2004-235#p47); for supported corrections see
[§ 42](https://www.zakonyprolidi.cz/cs/2004-235#p42) and
[§ 45](https://www.zakonyprolidi.cz/cs/2004-235#p45).
_Avoid_: recomputing historical tax from today's rules, treating a prospective Tax Result as
Accepted, blindly copying Accepted Order Tax Terms into a later Billing/supply event with its own
Tax-relevant facts, sharing one mutable Order/Billing Tax snapshot, live re-evaluation of original
sale Tax inside a return, erroneous-document remediation performed inside an ordinary return.

**Authoritative Original Accepted Record** — The accepted purchase document/record whose recorded
Tax, final prices, basis, treatment, allocations and Taxable Supply Unit mapping are authoritative
for a supported return/correction. The accepted Billing Document is the only record for an invoiced
supply: once one exists, it is the baseline and the Order Snapshot is not. The Order Snapshot is
authoritative only within the confirmed pre-document boundary, and is never a correction baseline. A
missing or ambiguous record or unit mapping is an explicit unresolved historical-input outcome,
never Current reconstruction, equal-total matching or guessed zero.
_Avoid_: consumer choosing a baseline by matching total, live Catalog/Inventory/Pricing/Tax
Rule/registration lookup as baseline, an Order Snapshot used as the baseline of an invoiced sale's
return.

**Accepted Cumulative Correction State** — Billing-owned, versioned cumulative corrected published
Tax state of one original Taxable Supply Unit after all Accepted corrections, starting from the
Authoritative Original Accepted Record. TAX reads it as a baseline and proposes a next state; only
Billing accepts and advances it. The return scope, reason and authorized shipping delta it carries
are Order-issued, not a Fulfillment fact; remaining bases stay in each component's own recorded
amount basis.
_Avoid_: TAX-owned correction ledger, preview as an accepted state, state without an expected
version, return scope/reason sourced from Fulfillment.

**Tax Correction Delta** — Tax-owned purpose-specific result for one supported return/correction,
computed per original Taxable Supply Unit as the proposed new cumulative corrected published Tax
state minus the Accepted Cumulative Correction State, bound to that state's expected version. One
correction may combine a goods change (quantity or line value) and a shipping-share change for the
same unit; shipping is never derived from quantity. A full reversal is the exact negation of the
stored Tax. A non-payer original corrects to `0.00 CZK` under `SELLER_NOT_VAT_PAYER` with no rate.
A value reduction states its own amount basis; TAX converts it into the component's recorded basis
at the original unit's treatment. A Shipping reduction is converted into the Shipping component's
recorded amount basis (NET or GROSS) at the original unit's rate (907-Q07). Rounding remainder stays
within that unit's lineage; full exhaustion of the original basis leaves exactly `0.00 CZK`
remaining published Tax for that unit. It is neither a replacement Tax Result nor a new sale Tax
determination; a TAX preview advances no Accepted sequence.
_Avoid_: independently rounded negative sale, cross-unit balancing, Payment refund or Fulfillment
state alone as correction, TAX as a competing Billing ledger, 1/quantity shipping refund, a
VAT-inclusive refund used unchanged as a net reduction.

## Czech legal reference index — Launch

These references map OntOS Tax terms to the current Czech VAT-law concepts they rely on. They do not
turn OntOS product terms into statutory terminology, and they do not transfer ownership between
domains.

- **Taxable Supply Unit** — OntOS term mapped to the statutory concept of a `zdanitelné plnění`:
  [ZDPH § 2 odst. 2](https://www.zakonyprolidi.cz/cs/2004-235#p2), with supply meanings further
  defined for goods/services in [§ 13](https://www.zakonyprolidi.cz/cs/2004-235#p13) and
  [§ 14](https://www.zakonyprolidi.cz/cs/2004-235#p14). Basis/calculation/rate consequences are
  governed by [§ 36](https://www.zakonyprolidi.cz/cs/2004-235#p36),
  [§ 37](https://www.zakonyprolidi.cz/cs/2004-235#p37) and
  [§ 47](https://www.zakonyprolidi.cz/cs/2004-235#p47).
- **Taxable Basis** — statutory anchor:
  [ZDPH § 36](https://www.zakonyprolidi.cz/cs/2004-235#p36).
- **Tax Result** — monetary calculation anchor:
  [ZDPH § 37](https://www.zakonyprolidi.cz/cs/2004-235#p37); applicable rate meaning:
  [§ 47](https://www.zakonyprolidi.cz/cs/2004-235#p47).
- **Tax-Relevant Time** — OntOS product term. Statutory VAT timing remains a separate legal meaning;
  see [ZDPH § 21](https://www.zakonyprolidi.cz/cs/2004-235#p21) and rate timing in
  [§ 47 odst. 2](https://www.zakonyprolidi.cz/cs/2004-235#p47). Order Commitment Time is not
  declared by OntOS to be statutory DUZP merely because it is the Launch order-side Tax-Relevant
  Time. If commitment succeeds, it is the Accepted Order's business acceptance time; only actual
  proof-check, authorization and recording times are preserved separately.
- **Tax Rounding** — statutory calculation/basis anchors:
  [ZDPH § 36](https://www.zakonyprolidi.cz/cs/2004-235#p36) and
  [§ 37](https://www.zakonyprolidi.cz/cs/2004-235#p37). Supporting administrative guidance:
  [Finanční správa — Výpočet DPH a zaokrouhlování od 1. 10. 2019](https://financnisprava.gov.cz/cs/financni-sprava/novinky/novinky-2019/vypocet-dph-a-zaokrouhlovani-od-1-10-2019).
- **Accepted Tax Terms** — OntOS historical meaning, not a statutory snapshot object. Accepted Order
  Tax Terms do not by themselves establish a later Billing/supply event's statutory timing; see
  [ZDPH § 20a](https://www.zakonyprolidi.cz/cs/2004-235#p20a),
  [§ 21](https://www.zakonyprolidi.cz/cs/2004-235#p21) and
  [§ 47 odst. 2](https://www.zakonyprolidi.cz/cs/2004-235#p47).
  Supported correction lineage is anchored by
  [§ 42](https://www.zakonyprolidi.cz/cs/2004-235#p42) and corrective-document data by
  [§ 45](https://www.zakonyprolidi.cz/cs/2004-235#p45).
- **Tax Decision** and **Tax Evidence** are OntOS domain terms without a one-to-one statutory synonym.
  Their statutory substance is explained by the referenced applicability, supply, basis, calculation,
  rate and timing provisions above.
