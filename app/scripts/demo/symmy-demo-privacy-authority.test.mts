import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { sourceProcessingGrantFor } from '../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';
import {
  planSymmyDemoPrivacyAuthority,
  symmyDemoAuthorizationState,
  symmyDemoCustomerPrivacyAuthority,
  symmyDemoMembershipPrivacyAuthority,
  symmyDemoPrivacyAuthorityIds,
} from './symmy-demo-privacy-authority.mts';

const issuer = 'symmy-akros';
const commerce = 'commerce.customer-context';
const symmy = 'integration.symmy';
const namespace = 'akros-erp';
const input = {
  commerceWriterPrincipalId: '72000000-0000-4000-8000-000000000041',
  governancePrincipalId: '72000000-0000-4000-8000-000000000031',
  integrationPrincipalId: '72000000-0000-4000-8000-000000000021',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  privacyReceiverPrincipalId: '72000000-0000-4000-8000-000000000051',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};
const customers = symmyDemoCustomerPrivacyAuthority({
  ...input,
  issuer,
  namespace,
  routeId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
});
const memberships = symmyDemoMembershipPrivacyAuthority({
  ...input,
  issuer,
  namespace: 'erp-membership-v1:akros-erp',
  routeId: '5a6fb39a-c26e-4186-9dc2-5e410210d36c',
});
const customerSource = { issuer, namespace, recordType: 'CUSTOMER', routeRef: customers.routeId };
const integration = { authMethod: 'api_key', principalId: input.integrationPrincipalId } as const;
const receiver = { authMethod: 'system', principalId: input.privacyReceiverPrincipalId } as const;

it.effect('plans an applicable CONTRACT authorization of the customers route for every identity it runs as', () =>
  Effect.gen(function* plansAuthorization() {
    const planned = yield* planSymmyDemoPrivacyAuthority(input, customers);
    expect(planned.decision.outcome).toBe('APPLICABLE');
    expect(planned.basis.basis).toBe('CONTRACT');
    expect(planned.authorization.source).toEqual({
      issuer,
      namespace,
      recordTypes: ['CUSTOMER'],
      routeRef: customers.routeId,
    });
    expect(planned.authorization.principals).toEqual([
      integration,
      receiver,
      { authMethod: 'system', principalId: input.commerceWriterPrincipalId },
    ]);
    expect(planned.authorization.scopeTemplate.recipientRefs).toEqual([commerce, symmy, 'party.registry']);
    expect(symmyDemoAuthorizationState(planned.authorization, customers)).toBe('covers');
    // The selected group's member read: Commerce's current profile read of the customer a membership names, of a
    // person and of an organisation, is signed as the native receiver for the integration. Both are granted.
    for (const kind of ['RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY_PURCHASING_PROFILE'] as const) {
      const memberRead = {
        consumerModuleId: commerce,
        operation: 'customer-profile-source.read',
        partySourceReference: { source: customerSource },
        source: customerSource,
        target: { kind },
      };
      for (const principal of [integration, receiver]) {
        expect(sourceProcessingGrantFor(planned.authorization, memberRead, principal)).toBeDefined();
      }
    }
    const intake = { consumerModuleId: symmy, operation: 'CUSTOMER_SOURCE_INTAKE', source: customerSource };
    expect(sourceProcessingGrantFor(planned.authorization, { ...intake, target: null }, receiver)).toBeDefined();
    // Every boot plans the same records, so the second boot only verifies them.
    expect(symmyDemoPrivacyAuthorityIds(customers)).toEqual(planned.ids);
    expect(Option.isNone(Option.fromNullishOr(planned.authorization.endedAt))).toBe(true);
  }),
);

it.effect('supersedes the owner decision recorded without the native receiver, as STABLE has it', () =>
  Effect.gen(function* missingReceiver() {
    const planned = yield* planSymmyDemoPrivacyAuthority(input, customers);
    const withoutReceiver = { ...planned.authorization, principals: [integration] };
    expect(symmyDemoAuthorizationState(withoutReceiver, customers)).toBe('incomplete');
    // Exactly why every member read was AUTHORITY_NOT_CURRENT: the receiver has no grant.
    expect(
      sourceProcessingGrantFor(
        withoutReceiver,
        {
          consumerModuleId: commerce,
          operation: 'customer-profile-source.read',
          source: customerSource,
          target: { kind: 'RETAIL_CUSTOMER_PROFILE' },
        },
        receiver,
      ),
    ).toBeUndefined();
    // The intake alone, as the first generation recorded it, does not cover the member read either.
    expect(
      symmyDemoAuthorizationState(
        { ...planned.authorization, grants: planned.authorization.grants.slice(0, 1) },
        customers,
      ),
    ).toBe('incomplete');
    // Another receiver is a different authorization; the purpose stays the route's.
    const other = symmyDemoPrivacyAuthorityIds({
      ...customers,
      principals: [integration, { authMethod: 'system', principalId: input.governancePrincipalId }],
    });
    expect(other.authorizationId).not.toBe(planned.ids.authorizationId);
    expect(other.purposeId).toBe(planned.ids.purposeId);
    // An authorization that does not grant the integration the intake is an operator's other decision.
    expect(symmyDemoAuthorizationState({ ...planned.authorization, grants: [] }, customers)).toBe('other');
  }),
);

it.effect('plans the membership source authorization of the intake, the Commerce write and its recovery', () =>
  Effect.gen(function* plansMembership() {
    const planned = yield* planSymmyDemoPrivacyAuthority(input, memberships);
    expect(planned.decision.outcome).toBe('APPLICABLE');
    expect(planned.authorization.source.recordTypes).toEqual(['CUSTOMER_GROUP_MEMBERSHIP']);
    expect(planned.authorization.principals).toEqual(customers.principals);
    expect(
      planned.authorization.grants.map(({ consumerModuleId, operation }) => [consumerModuleId, operation]),
    ).toEqual([
      [symmy, 'CUSTOMER_SOURCE_INTAKE'],
      [commerce, 'customer-group-membership.write'],
      [commerce, 'customer-group-membership.recover'],
    ]);
    expect(planned.ids.purposeId).not.toBe(symmyDemoPrivacyAuthorityIds(customers).purposeId);
  }),
);
