import { MicroVerticalBuildMarkerSchema } from '@modern-js/bff-effect/microvertical-api';
import { Schema } from 'effect';

/** Host/code facts only: activationDefault is not an effective Tenant module-state decision. */
export const CommerceSearchInfrastructureHealthSchema = Schema.Struct({
  activationDefault: Schema.Literal('inactive'),
  marker: MicroVerticalBuildMarkerSchema,
  moduleId: Schema.Literal('commerce.search'),
  searchPublished: Schema.Literal(true),
  status: Schema.Literal('full_search_unavailable'),
});
export type CommerceSearchInfrastructureHealth = typeof CommerceSearchInfrastructureHealthSchema.Type;
