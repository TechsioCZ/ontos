// PUBLISHED TEST-ONLY seam (`@app/merchandise/testing/state-evolution`): a suite outside this vertical applies a
// Merchandise command to a state the way the owner's persistence does, with the test VAT book's rates.
export { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
export type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
export { TEST_TAX } from './tax-fixtures.ts';
