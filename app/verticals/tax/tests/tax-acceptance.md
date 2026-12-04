# TAX owner acceptance (#961-#963) and the activation gate (#964)

The acceptance evidence is the TAX test suite under `tests/unit/` and `tests/integration/`. A reference to a test does not record a run or a pass.

## What a green suite proves

A green suite is TAX owner acceptance only. It is not Pricing→Tax (#892), not Catalog→Tax (Catalog publishes no Tax-purpose contract yet), not Checkout, Order or Billing E2E, not production configuration and not cutover. No gated row is reported as passed.

Foreign owners' inputs (purchase, eligibility, Pricing amounts, places, Shipping charge) are contract-conforming test doubles and stay `CALLER_SUPPLIED_UNVERIFIED`. TAX's receiving checks do not authenticate their issuer or prove a real Catalog, Pricing, Places or Commerce integration. Tests that use controlled harness seams for authentication, Core admission or infrastructure records prove nothing about the seam they replace.

#893 is the Pricing external-source route. It is not a TAX route, TAX does not depend on it, and Launch has no external seller route.

## Production blockers

TAX receiving-side tests and owner-state persistence are separate from evidence supplied by a real foreign owner. A new owner regression or historical-read repair does not resolve these gaps:

- Core has Legal Entity identity and an authorized name/status Read, but no public versioned seller DIČ, registered-address and register-details producer with governed revise/CAS/recovery. The activation and Billing consumers must use the exact identity revision; Q10 also covers scheduled future payers. A seller regime declaration is not identity proof.
- Catalog's consumer-purpose vocabulary excludes TAX. Existing exact-selection and attribute persistence does not identify a governed `TAX_CATEGORY` or supply-meaning source. A real TAX-purpose Read must publish usable facts for exact configuration, package and Set composition. Neither a category label nor the provisional `eligibilityHandoff` proves that source, and it does not assign whole-purchase Tax authority to Catalog.
- Pricing publishes real NET values, but its TAX handoff is a schema without the required production producer and immutable TAX monetary result/revision Read. No Delivery/Shipping owner supplies the customer charge, and the available address-resolution external ports still fail unavailable where their owners are required. The real payable composer remains absent.
- New finalization accepts caller-provided foreign facts and labels them `CALLER_SUPPLIED_UNVERIFIED`. Actual owner retrieval/verification and source-currentness checks must precede any production commitment. Caller authentication, `CURRENT`, completeness strings and evidence hashes do not grant authority over those facts. Historical finals must retain their original trust label and recover without new live-source reads.
- Commerce owns submission/T, reconfirmation, commitment and predecessor recovery (#329-#331). TAX replay alone does not prove that lifecycle, including reconciliation of an unknown Order commit before wrong-at-T resubmission, nor Billing issuance, correction acceptance or refund entitlement.
- No actual adviser answer was found in the inspected authorities. Billing/later-event issuance, non-payer document wording, partial credit and the Q11.2 blocked-case matrix remain blocked on that input and the resulting approved owner work. Order T is not a universal later-event tax time.
- TAX owner-local Privacy coverage and declaration import do not establish downstream copy obligations or customer migration reconciliation. The Privacy collector still lacks an approved subject-to-TAX scope authority receipt. Seller-scoped `PARTIAL` and owner outages must survive aggregation; a local database test is not a customer-format rehearsal or cutover.
- Technical readiness and generic module activation do not enforce the #964 business evidence (`assessTaxActivationReadiness` in `src/domain/tax-activation-readiness.ts`). Production needs independently verified seller/environment/release evidence, rule coverage, permissions/audit, legal/PO conclusions, operations and deactivation/recovery; filling reference strings cannot activate a scope.
- Rehearsal #903/#879, production acceptance #904/#880 and cutover #905/#881 need their own execution approval and target-specific deployment, smoke, recovery and customer-path evidence, separate from TAX owner acceptance.
