import { Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  planSymmyDemoPrivacyAuthority,
  symmyDemoAuthorizationAdmitsIntake,
  symmyDemoPrivacyAuthorityIds,
} from './symmy-demo-privacy-authority.mts';

const input = {
  governancePrincipalId: '72000000-0000-4000-8000-000000000031',
  integrationPrincipalId: '72000000-0000-4000-8000-000000000021',
  issuer: 'symmy-akros',
  legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
  namespace: 'akros-erp',
  routeId: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
};

it.effect('plans an applicable CONTRACT authorization that grants the integration the customer intake', () =>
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
    expect(symmyDemoAuthorizationAdmitsIntake(planned.authorization, input.integrationPrincipalId)).toBe(true);
    // Another integration's key is not admitted by it.
    expect(symmyDemoAuthorizationAdmitsIntake(planned.authorization, input.governancePrincipalId)).toBe(false);
    // Every boot plans the same records, so the second boot only verifies them.
    expect(symmyDemoPrivacyAuthorityIds(input.routeId)).toEqual(planned.ids);
    expect(Option.isNone(Option.fromNullishOr(planned.authorization.endedAt))).toBe(true);
  }),
);
