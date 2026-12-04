# Availability owner acceptance (#1022)

The `unit/availability-owner-acceptance-*.test.ts` scenarios execute the real Availability evaluator, Launch policy, Currentness and public consumer handoff against controlled owner contracts. They do not run private Inventory behavior or downstream application orchestration.

## Limits

- Owner validity is an explicit input, never inferred from successful query completion. Availability never infers completeness from known Position IDs, completed pagination, row counts or private data.
- Controlled downstream delivery/Search/Checkout/Order/Reservation observations establish ownership boundaries; those applications are not implemented here.
- Passing service-unit or controlled evaluator tests does not demonstrate registered production service/repository composition. Successful exact-mode service tests with controlled verification are not a live exact-mode capability claim; exact mode fails closed in the current production composition.
- Passing controlled owner tests does not establish live cross-domain orchestration (#874) or production acceptance (#880).
