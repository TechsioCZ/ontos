/*
 * The deployed Availability composition with the two owners that publish nothing for it controlled (#874). The
 * composed proof bundles this module in place of the Availability API entry and runs it as its own process.
 */
import {
  availabilityApiRuntime,
  productionGatewayAssertionRedemptionLive,
  productionReadRuntimeLive,
} from '../../../../verticals/availability/tests/support/availability-api-runtime.ts';
import { controlledEvidenceOwners } from './commerce-storefront-availability-owners.ts';

export default availabilityApiRuntime(
  productionReadRuntimeLive,
  productionGatewayAssertionRedemptionLive,
  controlledEvidenceOwners,
);
