/**
 * The most plan items one Symmy write request may need, on every route. A plan item is one source record the
 * request writes: a product, a variant with effects of its own, a price, a price list, a stock row, a customer, a
 * contact, an address, a customer group or a membership. The Shell request contracts, the owner admission schemas
 * and the `pin_symmy_fixture_plan` database routine all enforce this one number; a test compares the routine's
 * literal with it.
 */
export const SYMMY_BATCH_MAX_PLAN_ITEMS = 500;
