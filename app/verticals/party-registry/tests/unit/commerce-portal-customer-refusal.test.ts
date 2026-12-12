import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Cause, Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getReadHandler } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { createPartyAction } from '../../src/actions/create-party.action.ts';
import { acceptRetailEnrollmentEvidenceAction } from '../../src/actions/accept-retail-enrollment-evidence.action.ts';
import { noCommercePortalCustomerPolicy } from '../../src/access/commerce-portal-customer.ts';
import { counterpartyReadRead } from '../../src/api/counterparty-read.read.ts';
import { partyMatchRead } from '../../src/api/party-match.read.ts';

/*
 * The Shell relays a signed-in shop customer from Customer Context to Party Registry only for an invitation's contact
 * (ADR-0035, amendment of 8 December 2026). The other operations that admit Customer Context by identity alone refuse
 * that customer themselves, before anything is read or written; staff and workloads keep their way in.
 */

const tenantId = '40000000-0000-4000-8000-000000000003';
const counterpartyId = '40000000-0000-4000-8000-000000000005';
const principal = (fields: Readonly<Record<string, string>>) => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    principalId: '40000000-0000-4000-8000-000000000002',
    tenantId,
    ...fields,
  }),
  correlationId: 'commerce-portal-customer-refusal',
});
const portalCustomer = principal({
  authContextRef: 'portal-session:fictional',
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  authMethod: 'session',
});
const staff = principal({
  authContextRef: 'better-auth-session:fictional',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'session',
});
const workload = principal({ authContextRef: 'better-auth-api-key:fictional', authMethod: 'api_key' });

const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: counterpartyId,
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;

/** Every service of a refused read dies: nothing may be asked for a refused subject. */
const REACHED = 'a refused subject reached the owner data';
const unreachable = () => Effect.die(REACHED);

/** Whether a read reached the owner's services, which only an admitted subject does. */
const reachedOwnerData = <Value, Failure>(read: Effect.Effect<Value, Failure>) =>
  Effect.exit(read).pipe(Effect.map((exit) => Exit.isFailure(exit) && Cause.squash(exit.cause) === REACHED));

const counterpartyRead = (scope: typeof portalCustomer) =>
  getReadHandler(counterpartyReadRead)(
    { counterpartyRef },
    { readKey: counterpartyReadRead.descriptor.readKey, scope, services: { find: unreachable } },
  );

const partyMatch = (scope: typeof portalCustomer) =>
  getReadHandler(partyMatchRead)(
    // SAFETY: the refusal runs before the candidate is read, and an admitted subject's preview dies unread.
    { candidate: { partyType: 'PERSON' } } as never,
    { readKey: partyMatchRead.descriptor.readKey, scope, services: { preview: unreachable } },
  );

it.effect('refuses a relayed shop customer the Counterparty read and the Party match preview', () =>
  Effect.gen(function* refusedReads() {
    for (const refusal of [
      yield* counterpartyRead(portalCustomer).pipe(Effect.flip),
      yield* partyMatch(portalCustomer).pipe(Effect.flip),
    ]) {
      expect(Schema.is(ReadPermissionDenied)(refusal)).toBe(true);
    }
  }),
);

it.effect('still lets staff and workloads reach the Counterparty read and the Party match preview', () =>
  Effect.gen(function* admittedReads() {
    for (const scope of [staff, workload]) {
      // The refusal is not theirs: they reach the owner data, which this proof does not hold.
      expect(yield* reachedOwnerData(counterpartyRead(scope))).toBe(true);
      expect(yield* reachedOwnerData(partyMatch(scope))).toBe(true);
    }
  }),
);

it.effect(
  'refuses a relayed shop customer creation and enrollment evidence before their handlers, and nobody else',
  () =>
    Effect.gen(function* refusedCreate() {
      for (const { descriptor } of [createPartyAction, acceptRetailEnrollmentEvidenceAction]) {
        expect(descriptor.policies).toContain(noCommercePortalCustomerPolicy);
        const evaluate = (subject: typeof portalCustomer) =>
          noCommercePortalCustomerPolicy.evaluate({
            action: { actionKey: descriptor.actionKey, owningModuleKey: 'party.registry', schemaVersion: '1' },
            payload: {},
            principal: subject,
            target: {},
            transport: { correlationId: 'commerce-portal-customer-refusal' },
          });
        const denied = yield* evaluate(portalCustomer).pipe(Effect.flip);
        expect(denied.reasonCode).toBe('commerce_portal_customer_refused');
        yield* evaluate(staff);
        yield* evaluate(workload);
      }
    }),
);
