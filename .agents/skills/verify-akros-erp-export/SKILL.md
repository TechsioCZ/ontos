---
name: verify-akros-erp-export
description: Check the AKROS Comgate payment boundary before changing Merchandise order export, import decisions, gateway confirmation, or stored payment fields. Runs both production predicates over a bounded domain with offline PostgreSQL.
---

# Verify payment eligibility for Symmy

**Promise:** A card order cannot become eligible for its first ERP handoff until the owner records `PAID` from `COMGATE` with a valid transaction ID. An offline method or historical order with no payment does not wait on a card gateway.
**Harm:** Shipping an unpaid card order loses money; blocking an eligible order strands the buyer.

## Run

With dependencies installed and `postgres` and `initdb` from PostgreSQL 18 on PATH, run from the repository root as a non-root user:

```sh
(cd app && APP_ENV_PATH=/dev/null mise exec -- node ../.agents/skills/verify-akros-erp-export/verify.mjs)
```

Verified with the workspace toolchain (Node 26.15.1 and locked Drizzle) and PostgreSQL 18.7. On Homebrew, prepend `$(brew --prefix postgresql@18)/bin` to PATH. No database URL, migration, network, running service, customer data, or ABRA access is needed. A private disposable `initdb` directory is removed after invoking `postgres --single`.

## Bound and evidence

`verify.mjs` enumerates **577 cases**: one missing payment, plus 4 methods × 6 statuses (including absent) × 3 providers (including absent) × 8 transaction ID examples (absent, empty, whitespace, embedded space, non-ASCII, length 65, valid length 1 and valid length 64). It reads the actual method/status/provider vocabularies, checks the TypeScript owner decision and executes the real Drizzle predicate in PostgreSQL. Both must match an independent allow-list including the expected classification of each reference; SQL `NULL` is not a successful decision. This checks every combination in that finite set, not all strings or interleavings.

Last checked against **1995b590ecf3dcae7e8594414e0d91e9bc2a0370**. Check these files under `app/` for drift from that commit:

- `packages/merchandise-storefront-contracts/src/domain/merchandise-model.ts`: `OrderPaymentSchema` and the three literal schemas. Expand the input and independent expected outcomes on contract changes.
- `verticals/merchandise/shared/domain/erp-export-payment.ts`: `recordOrderErpImportReport` uses `paymentAllowsErpExport`; `storefrontPaymentConflict` validates the reference with `comgateTransactionId`. Both callers are in `verticals/merchandise/src/services/persistence.service.ts`.
- `verticals/merchandise/src/services/erp-export-payment.ts`: `paymentAllowsErpExportSql`. Check its use by `orderExportPage` and `waitingForErp` in `verticals/merchandise/src/services/merchandise-queries.ts` before counts and pagination. Already-imported history is deliberately readable for reconciliation and never re-enters `pending`.

The check assumes trusted persisted owner facts. The private attempt ledger is not an input: a late receipt on a cancelled order is for accounting, not an update to the order’s payment. This check does **not** prove callback authenticity, amount/currency matching, replay ordering, refunds, staff authorization, history preservation, pagination, or delivery to an external ERP. Keep `comgate-delayed-confirmation.test.ts`, `eshop-commands.test.ts`, `order-erp-import-display.test.tsx`, `order-export-page-snapshot-postgres.test.ts` and `ontos-comgate-payment-route.test.ts` as wiring checks in CI.

## Failure and maintenance

Read `Owner decision differs` or `first-difference` as a synthetic order and a decision. A missing proof result or tool error is not a pass. If a valid order would be sent too soon or suppressed, fix the predicate and its callers. If a documented contract changed, update the cases and expected relation explicitly; never copy a predicate into the oracle. Negative control on an isolated scratch change: remove only the SQL `PAID` condition, keep the TypeScript owner intact, and rerun. A card with a real-looking Comgate reference but no settled status must fail. Restore just that change, rerun and require the complete pass. Repeat with the owner provider check removed to catch simulated payments. Advance the sync commit only after reviewing all callers, checking the bound and proving the updated check still catches a broken implementation. Use `$pstack:maintain-formal-verification-skill` when the implementations have drifted.
