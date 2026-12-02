import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { Schema } from 'effect';

/** Provenance reference only; neither source revision nor index generation grants disclosure. */
export const CommerceSearchSourceRevisionSchema = Schema.Struct({
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
  sourceRef: CoreSearchResourceRefSchema,
});
export type CommerceSearchSourceRevision = typeof CommerceSearchSourceRevisionSchema.Type;

/** Explicit engineering dependencies, not public outage reasons or an activation policy. */
export const CommerceSearchFoundationDependencySchema = Schema.Literals([
  'd24_current_customer_admission',
  'assortment_public_discovery_disclosure',
  'content_public_current_selection',
  'd25_public_current_route',
]);
export type CommerceSearchFoundationDependency = typeof CommerceSearchFoundationDependencySchema.Type;

export const decodeCommerceSearchSourceRevision = Schema.decodeUnknownEffect(CommerceSearchSourceRevisionSchema, {
  onExcessProperty: 'error',
});
