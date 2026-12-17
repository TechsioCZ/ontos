import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { sourceProcessingGrantFor } from '../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';
import {
  planSymmyDemoPrivacyAuthority,
  symmyDemoAuthorizationIntakeState,
  symmyDemoPrivacyAuthorityIds,
} from './symmy-demo-privacy-authority.mts';

const input = {
  governancePrincipalId: '72000000-0000-4000-8000-000000000031',
  integrationPrincipalId: '72000000-0000-4000-8000-000000000021',
  issuer: 'symmy-akros',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  namespace: 'akros-erp',
  privacyReceiverPrincipalId: '72000000-0000-4000-8000-000000000041',
  routeId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};
const intakeUse = {
  consumerModuleId: 'integration.symmy',
  operation: 'CUSTOMER_SOURCE_INTAKE',
  source: { issuer: input.issuer, namespace: input.namespace, recordType: 'CUSTOMER', routeRef: input.routeId },
  target: null,
} as const;

it.effect('plans an applicable CONTRACT authorization that grants the intake to both identities it runs as', () =>
  Effect.gen(function* plansAuthorization() {
    const planned = yield* planSymmyDemoPrivacyAuthority(input);
    expect(planned.decision.outcome).toBe('APPLICABLE');
    expect(planned.basis.basis).toBe('CONTRACT');
    expect(planned.authorization.source).toEqual({
      issuer: 'symmy-akros',
      namespace: 'akros-erp',
      recordTypes: ['CUSTOMER'],
      routeRef: input.routeId,
    });
    expect(planned.authorization.principals).toEqual([
      { authMethod: 'api_key', principalId: input.integrationPrincipalId },
      { authMethod: 'system', principalId: input.privacyReceiverPrincipalId },
    ]);
    expect(symmyDemoAuthorizationIntakeState(planned.authorization, input)).toBe('admits');
    // The eligibility Read signs as the native receiver and names the integration as the original: both are granted.
    for (const principal of planned.authorization.principals) {
      expect(sourceProcessingGrantFor(planned.authorization, intakeUse, principal)).toBeDefined();
    }
    // Another integration's key is not admitted by it.
    expect(
      symmyDemoAuthorizationIntakeState(planned.authorization, {
        ...input,
        integrationPrincipalId: input.governancePrincipalId,
      }),
    ).toBe('other');
    // Every boot plans the same records, so the second boot only verifies them.
    expect(symmyDemoPrivacyAuthorityIds(input)).toEqual(planned.ids);
    expect(Option.isNone(Option.fromNullishOr(planned.authorization.endedAt))).toBe(true);
  }),
);

it.effect('names an authorization that omits the native receiver, as operators created it on STABLE', () =>
  Effect.gen(function* missingReceiver() {
    const planned = yield* planSymmyDemoPrivacyAuthority(input);
    const operatorCreated = {
      ...planned.authorization,
      principals: [{ authMethod: 'api_key' as const, principalId: input.integrationPrincipalId }],
    };
    expect(symmyDemoAuthorizationIntakeState(operatorCreated, input)).toBe('missing-receiver');
    // Exactly why every contact and address was AUTHORITY_NOT_CURRENT: the receiver has no grant.
    expect(
      sourceProcessingGrantFor(operatorCreated, intakeUse, {
        authMethod: 'system',
        principalId: input.privacyReceiverPrincipalId,
      }),
    ).toBeUndefined();
    // Another receiver is a different authorization: its records get identities of their own.
    const other = symmyDemoPrivacyAuthorityIds({ ...input, privacyReceiverPrincipalId: input.governancePrincipalId });
    expect(other.authorizationId).not.toBe(planned.ids.authorizationId);
    expect(other.purposeId).toBe(planned.ids.purposeId);
    expect(symmyDemoAuthorizationIntakeState({ ...planned.authorization, grants: [] }, input)).toBe('other');
  }),
);
