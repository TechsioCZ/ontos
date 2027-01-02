---
status: accepted
---

# ADR-0043 — Unit VAT and discounts on gross lines

The Product Owner accepted Q1–Q3 on 2027-01-02 for the scope of #2482.

The [product decision for #2482](https://github.com/TechsioCZ/ontos/issues/2482#issuecomment-8305681196)
and its [quantity examples](https://github.com/TechsioCZ/ontos/issues/2482#issuecomment-8305924418)
set the customer amounts. This decision defines the target calculation for that scope.
[ADR-0029](0029-tax-launch-seller-regime-and-shipping-basis.md) retains its revision 2 defaults.
Adoption as a platform default and activation for AKROS remain outside this decision.

## Context

A buyer sees a nail at CZK 2.55 including VAT and expects two to cost CZK 5.10. On CZK 2.11
before tax, rounding 21% VAT over both pieces yields CZK 0.89. Rounding CZK 0.4431 per piece
yields CZK 0.44 each. The same order line can therefore cost CZK 5.11 or CZK 5.10.

[Unit VAT](../contexts/tax/CONTEXT.md#monetary-boundaries) belongs to the unit of measure.
A Taxable Supply Unit identifies the supply. Splitting the purchase into a separate occurrence
per piece would change the scope of discounts and would fail for a fraction of a metre.

## Decision

### Q1 — Record the calculation version and when it takes effect

Version this calculation separately. Record the effective date and time of each version so the
history shows exactly when the rule changed. Keep the ADR acceptance date separate from the
effective time of the calculation. Each accepted order retains the version actually used and
the accepted amounts. A later rule change leaves earlier orders and their versions untouched.

### Q2 — Calculate unit VAT before discounts and verify the final split at commitment

Bind the price, quantity, discounts, tax treatment and final amounts to the same purchase and
original occurrences. Keep the existing rules for eligibility, quantity normalization and price
selection. Let `R` round half-up to CZK 0.01, `P` be the precise net price per pricing unit,
`q` the quantity in that unit and `r` the VAT rate in percent.

1. **Establish the gross line before discounts.** [Pricing](../contexts/commerce/CONTEXT.md#commerce-domains)
   selects the price and quantity tier. TAX supplies Pricing with the applicable treatment and
   Unit VAT `U = R(P × r / 100)`. Pricing calculates the original gross `G₀ = R((P + U) × q)`.
   For measured goods, `q` is the total length on the line. Use the full precision of `P` for
   both VAT and quantity. A [Display Price](0036-display-price-before-a-cart.md) cannot replace
   the calculation inputs.
2. **Apply discounts to gross amounts.** For B2B and B2C, Pricing rounds the individual
   discount on the eligible gross line and subtracts it once. [Promotion](../contexts/promotion/GLOSSARY.md#monetary-meaning)
   applies eligible product benefits before the selected cart benefit. Apply `R` to each discount
   amount on its target before subtraction. Each subsequent benefit uses the remaining eligible
   gross. Promotion allocates the cart benefit under Q3. An individual discount consumes no
   voucher slot. The ordinary pre-tax discount basis and
   [exact benefit convention](https://github.com/TechsioCZ/ontos/issues/1169#issuecomment-6033552848)
   still apply outside this scope.
3. **Preserve each final gross line amount.** Call the gross after all reductions `G`.
   If `G = G₀`, TAX keeps `VAT = R(U × q)`, including when the discount rounds to zero.
   If `G < G₀`, TAX extracts VAT once from the discounted line using `VAT = R(G × r / (100 + r))`.
   In both cases `NET = G − VAT`. This preserves the gross and VAT when a fractional quantity
   produces a one-heller difference. A fully discounted line has zero NET and VAT. A seller
   with non-payer treatment retains zero VAT. Sum the resulting bases and VAT by rate without
   re-rounding or transferring VAT between lines.
4. **Publish and verify the split.** TAX supplies the split to Pricing. Pricing publishes the
   matching Line Commercial Value in NET. Preserve the gross saving and explain the signed net
   change using `ΔNET + ΔVAT = G − G₀`. At [Order Commitment Time](0027-launch-order-tax-fixed-at-commitment-time.md),
   TAX verifies the treatment, inputs and final NET and VAT against the same gross line amount.
   A mismatch requires a consistent new calculation before acceptance. Only the final split
   enters the order. The unit VAT used before discounts is never added a second time.
5. **Keep the accepted amounts.** Shipping retains its separate source basis, allocation and
   per-rate VAT rounding under ADR-0029. Checkout adds VAT exactly once. Order checks the same
   NET, VAT and payable and retains the version under Q1. Payment, confirmations, administration
   and export consume the accepted amounts.

### Q3 — Allocate one rounded cart discount by largest remainder

Promotion rounds the cart discount once and distributes it in proportion to each eligible
line's remaining positive gross amount. Retain the exact shares. Assign the whole hellers in
each share first, then assign the remaining hellers in descending order of fractional remainder.
Break ties by ascending stable Purchase Demand Occurrence ID, independent of display order.

The shares must sum to the granted discount and stay within each line's remaining amount.
For a one-heller discount on two equal, undiscounted lines, only the recipient of the heller
switches to VAT calculated from the reduced gross. This allocation moves no VAT between lines.

## Consequences

For 1.5 metres at CZK 0.51 NET per metre and 21%, Unit VAT is 0.11. Gross is 0.93 and VAT
is `R(0.11 × 1.5) = 0.17`. The basis is 0.76. Adding VAT to the independently rounded net
of 0.77 would overcharge by one heller. For three pieces at CZK 0.333333333 NET and 21%,
Unit VAT is 0.07. The line totals `R((0.333333333 + 0.07) × 3) = 1.21`, including 0.21 VAT.
Multiplying a two-decimal display of 0.40 by three would lose a heller.

For 100 nuts at CZK 0.50 NET and 21%, Unit VAT is CZK 0.11. The following are amounts in CZK.

| Reduction | NET | VAT | Buyer pays |
| --- | ---: | ---: | ---: |
| None | 50.00 | 11.00 | 61.00 |
| 0.01 | 50.40 | 10.59 | 60.99 |
| 10% | 45.37 | 9.53 | 54.90 |
| 10% followed by 5% | 43.10 | 9.05 | 52.15 |

A saving of 0.01 increases NET by 0.40 and reduces VAT by 0.41. A signed change of basis explains
the difference. Treating it as a fee, a negative discount or a routine price-rounding adjustment
would misstate the transaction. Conversely, 499 nails at CZK 2.11 NET have VAT of 219.56 before
the same one-heller saving and 220.84 afterwards. The buyer's saving stays 0.01 in both cases.

The last row grants a further 2.75 on 54.90 because 5% is 2.745. Rounding only the resulting gross would
charge 52.16. Recomputing VAT on the final NET or converting the gross discount proportionally
to a NET discount can also change the payable. The split must therefore travel with the amount
and the calculation rule through acceptance.
