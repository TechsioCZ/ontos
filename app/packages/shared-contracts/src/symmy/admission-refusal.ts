import { Schema } from 'effect';

/**
 * Which gate refused an integration admission, as a fixed code the caller may read and the service log names. It never
 * carries a value of the request, a principal, a route id or an owner's reason text.
 *
 * - `principal_not_allowed`: the calling principal is not the route's integration principal, or not an API key.
 * - `route_not_enrolled`: no active route of this key enrolls the request (or a new admission on it).
 * - `route_operation_not_enrolled`: the route is enrolled, but not for every owner operation the rows plan.
 * - `source_record_not_proven`: a customer id names a source record whose provenance is not proven.
 * - `request_outside_route`: the request names a plan, selector or replay the route does not admit.
 * - `intake_plan_not_classifiable`: the planned records do not form one customer per subject for Privacy.
 * - `privacy_subject_refused`: Privacy refused to admit a customer record as its subject.
 * - `privacy_use_refused`: Privacy refused a planned use of a customer, contact or address.
 * - `privacy_authority_not_current`: no current Privacy authorization of the route covers a planned use.
 */
export const SymmyAdmissionRefusalSchema = Schema.Literals([
  'principal_not_allowed',
  'route_not_enrolled',
  'route_operation_not_enrolled',
  'source_record_not_proven',
  'request_outside_route',
  'intake_plan_not_classifiable',
  'privacy_subject_refused',
  'privacy_use_refused',
  'privacy_authority_not_current',
]);
export type SymmyAdmissionRefusal = typeof SymmyAdmissionRefusalSchema.Type;

/** The refusals an admission answers as unavailable rather than forbidden: an operator can make them current. */
export const SymmyAdmissionUnavailableRefusalSchema = Schema.Literal('privacy_authority_not_current');

/** Which field of a stock row names something the route's source policy does not enroll. */
export const SymmyStockInputRefusalSchema = Schema.Literals(['LOCATION_NOT_ENROLLED', 'UNIT_NOT_ENROLLED']);

/**
 * Why one row of a synchronous batch was not applied while the other rows of its request were. Nothing is saved for
 * such a row, so the same request with the same key applies it once the reason is gone.
 *
 * - `ITEM_NOT_PROVISIONED`: no stock item has the row's item key yet. Send the product first, then this row again.
 * - `POSITION_NOT_FOUND`: the stock item has no position in the row's warehouse yet.
 * - `ITEM_CORRELATION_AMBIGUOUS`: the item key names more than one stock item.
 * - `STOCK_ITEM_RETIRED`: the item key names a retired stock item.
 * - `POSITION_NOT_CURRENT`: the position of the item in the row's warehouse has ended.
 * - `POSITION_CONFIGURATION_MISMATCH`: the item or its position is not kept in the unit or configuration of the source.
 * - `LOCATION_NOT_ALLOWED`: Inventory does not take stock of this source in the row's warehouse.
 * - `GROUP_OF_ANOTHER_ROUTE`: the customer group code was stored through another route, which alone may change it.
 */
export const SymmyRowRefusalReasonSchema = Schema.Literals([
  'GROUP_OF_ANOTHER_ROUTE',
  'ITEM_CORRELATION_AMBIGUOUS',
  'ITEM_NOT_PROVISIONED',
  'LOCATION_NOT_ALLOWED',
  'POSITION_CONFIGURATION_MISMATCH',
  'POSITION_NOT_CURRENT',
  'POSITION_NOT_FOUND',
  'STOCK_ITEM_RETIRED',
  'ITEM_UNIT_MISMATCH',
  'STOCK_UNIT_CHANGE_BLOCKED',
  'WHOLE_UNIT_REQUIRED',
  'UNIT_NOT_ENROLLED',
]);
