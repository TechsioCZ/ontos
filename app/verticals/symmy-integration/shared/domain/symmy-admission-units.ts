import { Config, Effect, Option, Schema } from 'effect';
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
/**
 * The larger cut a products request may be saved in. No new request is admitted in it: a repeated one goes on in it when
 * the owner names it as the cut the request's key is saved in.
 */
export const SYMMY_PRODUCT_UNIT_ITEMS = 1024;

/** A customers request of at most this many customers is never held back by the open work of a bulk import. */
export const SYMMY_SMALL_CUSTOMERS_REQUEST = 3;

/**
 * How many customer effects of a Tenant may be open before a new bulk customers request waits. Pacing is off unless an
 * operator states a positive number: nobody has confirmed yet that Symmy repeats a refused request for as long as the
 * open work needs. The Shell then asks nothing of the owner, and the owner counts nothing.
 */
export const symmyCustomerOpenEffectsLimit = Config.Int('ONTOS_SYMMY_CUSTOMER_OPEN_EFFECTS_LIMIT').pipe(
  Effect.orElseSucceed(() => 0),
  Effect.map((limit) => (limit > 0 ? Option.some(limit) : Option.none<number>())),
);

type SymmyAdmissionUnitCut = <Row>(
  rows: EffectArray.NonEmptyReadonlyArray<Row>,
  planItems: (row: Row) => number,
  unitItems?: number,
) => EffectArray.NonEmptyReadonlyArray<EffectArray.NonEmptyReadonlyArray<Row>>;

/**
 * Cuts the rows of one request into the units OntOS admits separately, in request order. The cut depends only on
 * the rows, so a repeated request is cut the same way and every unit replays under its own key.
 */
export const symmyAdmissionUnits: SymmyAdmissionUnitCut = (rows, planItems, unitItems = SYMMY_ADMISSION_UNIT_ITEMS) => {
  const [first, ...rest] = rows;
  const units: EffectArray.NonEmptyArray<EffectArray.NonEmptyArray<typeof first>> = [[first]];
  let held = planItems(first);
  for (const row of rest) {
    const needed = planItems(row);
    const open = units.at(-1);
    if (open === undefined || held + needed > unitItems) {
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
 * A customer item costs more to admit than any other item. Privacy admits the subjects of a whole unit in one call and
 * its child records in a second one, but it still checks every use of a customer in a Read of its own, eight at a time
 * and inside the admission's transaction. At this weight a unit holds 16 customer items.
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

// A fixed tuple gives every request the same text independent of object property order.
const CallerIntentSchema = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.OptionFromNullOr(Schema.String), Schema.String, Schema.String]),
);
/**
 * The text whose digest binds an idempotency key to one intent: the route, its selected code, the contract and the rows
 * as one text. The admission saves that digest, and a repeated request is told from the saved one by it.
 */
export const encodeSymmyCallerIntent = (intent: {
  readonly code?: string | undefined;
  readonly contract: string;
  readonly payload: string;
  readonly routeKey: string;
}) =>
  Schema.encodeEffect(CallerIntentSchema)([
    intent.routeKey,
    Option.fromNullishOr(intent.code),
    intent.contract,
    intent.payload,
  ]);
/** The contract the rows of every public request are admitted under. */
export const SYMMY_PUBLIC_ROWS_CONTRACT = 'INTERNAL_C14';
