/**
 * The deployed Availability composition for a composed proof that controls only the evidence owners. A re-export keeps
 * the constructor's own name out of the consumer's import list.
 */
export {
  makeAvailabilityApiRuntime as availabilityApiRuntime,
  productionGatewayAssertionRedemptionLive,
  productionReadRuntimeLive,
} from '../../api/index.ts';
