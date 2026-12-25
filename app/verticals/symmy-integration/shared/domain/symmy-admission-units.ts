import { Schema } from 'effect';
import type { Array as EffectArray } from 'effect';

import { symmyCustomerPlanSize } from './symmy-customer-batch.ts';
import type { SymmyCustomerRow } from './symmy-customer-batch.ts';
import { symmyPriceListPlanItems } from './symmy-price-list-batch.ts';
import type { SymmyPriceListRow } from './symmy-price-list-batch.ts';
import { symmyProductPlanSize } from './symmy-product-batch.ts';
import type { SymmyProductRow } from './symmy-product-batch.ts';

/**
 * How many plan items OntOS packs into one job. It is a tuning value of OntOS and nothing a caller can meet: a
 * request of any size is accepted and cut into jobs here, and a single row that needs more than this is a job of
 * its own. Larger jobs cost fewer admissions per request; smaller jobs spread over more workers at once.
 */
export const SYMMY_ADMISSION_UNIT_ITEMS = 128;

type SymmyAdmissionUnitCut = <Row>(
  rows: EffectArray.NonEmptyReadonlyArray<Row>,
  planItems: (row: Row) => number,
) => EffectArray.NonEmptyReadonlyArray<EffectArray.NonEmptyReadonlyArray<Row>>;

/**
 * Cuts the rows of one request into the units OntOS admits separately, in request order. The cut depends only on
 * the rows, so a repeated request is cut the same way and every unit replays under its own key.
 */
export const symmyAdmissionUnits: SymmyAdmissionUnitCut = (rows, planItems) => {
  const [first, ...rest] = rows;
  const units: EffectArray.NonEmptyArray<EffectArray.NonEmptyArray<typeof first>> = [[first]];
  let held = planItems(first);
  for (const row of rest) {
    const needed = planItems(row);
    const open = units.at(-1);
    if (open === undefined || held + needed > SYMMY_ADMISSION_UNIT_ITEMS) {
      units.push([row]);
      held = needed;
    } else {
      open.push(row);
      held += needed;
    }
  }
  return units;
};

/** What each row of a public body needs in a plan: the weight its request is cut by. */
export const symmyProductPlanItems = (row: SymmyProductRow): number => symmyProductPlanSize(row).items;
/**
 * A customer item costs more to admit than any other item. Before the job is written, Privacy admits the subject of
 * every customer item in a call of its own, one after another: about half a second each on STABLE while a products
 * import runs, and a repeated request walks them all again. At this weight a unit holds 16 customer items, which admit
 * well inside the 25 seconds a request has; at the plain weight a unit held 128 and never did.
 */
const SYMMY_CUSTOMER_ITEM_WEIGHT = 8;
export const symmyCustomerPlanItems = (row: SymmyCustomerRow): number =>
  symmyCustomerPlanSize(row).items * SYMMY_CUSTOMER_ITEM_WEIGHT;
export const symmyPriceListRowPlanItems = (row: SymmyPriceListRow): number => symmyPriceListPlanItems(row);
/** A stock row, a price, a customer group and a group customer are one plan item each. */
export const symmySinglePlanItem = (): number => 1;

/**
 * The key one unit of a cut request is admitted under: its index, the number of units and the digest of the caller's
 * key. The names of this shape are OntOS's own, so no caller key may have it.
 */
export const SymmyAdmissionUnitKeySchema = Schema.String.check(Schema.isPattern(/^u\d+-\d+-[0-9a-f]{64}$/u)).pipe(
  Schema.brand('SymmyAdmissionUnitKey'),
);
export const isSymmyAdmissionUnitKey = Schema.is(SymmyAdmissionUnitKeySchema);

/**
 * Names one unit of a cut request. A request that is one unit keeps the caller's key. The count is part of the key,
 * so a unit never replays one of another cut: the admission refuses a request key that already names a request cut
 * differently.
 */
export const symmyAdmissionUnitKey = (requestKeyDigest: string, index: number, units: number) =>
  SymmyAdmissionUnitKeySchema.make(`u${index}-${units}-${requestKeyDigest}`);
