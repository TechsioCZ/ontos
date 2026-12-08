import { ReadPermissionDenied, defineMicroverticalPolicy, denyPolicy } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { Effect } from 'effect';

/*
 * The Shell relays a signed-in shop customer from Customer Context to this module for one question only: whether an
 * e-mail Contact Point belongs to a Counterparty's company, when that customer invites a person (ADR-0035, amendment of
 * 8 December 2026). A delegated context is addressed to the module, not to one operation, so every other operation
 * that admits Customer Context by identity alone refuses that customer itself. Customer Context asks those operations
 * as its Storefront workload (an enrolment `Originator`) or as the subject of the request it serves, which the Shell
 * relayed to Party Registry for no Commerce Portal session before the invitation pair.
 */

/** Customer Context's canonical namespace, held here as deployment data as `api/auth/action-principal.ts` holds it. */
const COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID = 'ontos.commerce.portal.better-auth.v1';

/** A shop customer's own Commerce Portal session, however a module relays it. */
export const isCommercePortalCustomer = (
  principal: Pick<TrustedPrincipalContext, 'authMethod' | 'authenticationNamespaceId'>,
): boolean =>
  principal.authMethod === 'session' &&
  principal.authenticationNamespaceId === COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID;

const REFUSAL = 'A signed-in shop customer may not ask this Party Registry operation';

/** A Read a relayed shop customer may not ask: refused before anything is read. */
export const refuseCommercePortalCustomer = (
  principal: Pick<TrustedPrincipalContext, 'authMethod' | 'authenticationNamespaceId'>,
): Effect.Effect<void, ReadPermissionDenied> =>
  isCommercePortalCustomer(principal)
    ? Effect.fail(new ReadPermissionDenied({ code: 'read_permission_denied', reason: REFUSAL }))
    : Effect.void;

/** An Action a relayed shop customer may not run: refused before its handler. */
export const noCommercePortalCustomerPolicy = defineMicroverticalPolicy<unknown, 'party.registry'>({
  evaluate: ({ principal }) =>
    isCommercePortalCustomer(principal)
      ? Effect.fail(denyPolicy('commerce_portal_customer_refused', REFUSAL))
      : Effect.void,
  owningModuleKey: 'party.registry',
  policyKey: 'party.registry.no-commerce-portal-customer.v1',
});
