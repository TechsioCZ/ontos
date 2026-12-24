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
