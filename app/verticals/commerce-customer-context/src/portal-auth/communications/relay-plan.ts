import { Schema } from 'effect';

import type { PortalAuthEmailRouteDeclaration } from './email-route.ts';
import { portalAuthCommunicationRelayAdopted } from './request-relay.ts';
import type { PortalAuthCommunicationRelayAdoption } from './request-relay.ts';

/**
 * What a worker host runs over the Auth-local outbox (#1681):
 * - `RELAY`: the relay loop with its sweep and the decision callback, on either declared route, so committed work is drained;
 * - `SWEEP_ONLY`: a declared `DIRECT` deployment with no relay credential: expired protected values are still cleared;
 * - `RELAY_CREDENTIAL_MISSING`: declared `COMMUNICATIONS` without a credential: nothing is relayed, committed work stays
 *   pending and it is never sent directly instead;
 * - `ROUTE_INVALID` / `ROUTE_NOT_DECLARED`: blocked, nothing is relayed until the deployment declares its route;
 * - `NOTHING`: no realm, or a deployment that never adopted Communications.
 */
const PortalAuthRelayPlanSchema = Schema.Literals([
  'NOTHING',
  'RELAY',
  'RELAY_CREDENTIAL_MISSING',
  'ROUTE_INVALID',
  'ROUTE_NOT_DECLARED',
  'SWEEP_ONLY',
]);
export type PortalAuthRelayPlan = typeof PortalAuthRelayPlanSchema.Type;

export const portalAuthRelayPlanOf = (
  declaration: PortalAuthEmailRouteDeclaration,
  adoption: PortalAuthCommunicationRelayAdoption,
): PortalAuthRelayPlan => {
  if (!adoption.realmConfigured || declaration === 'DIRECT_UNLESS_REQUESTED') {
    return 'NOTHING';
  }
  if (declaration === 'ROUTE_INVALID' || declaration === 'ROUTE_NOT_DECLARED') {
    return declaration;
  }
  if (portalAuthCommunicationRelayAdopted(adoption)) {
    return 'RELAY';
  }
  return declaration === 'COMMUNICATIONS' ? 'RELAY_CREDENTIAL_MISSING' : 'SWEEP_ONLY';
};
