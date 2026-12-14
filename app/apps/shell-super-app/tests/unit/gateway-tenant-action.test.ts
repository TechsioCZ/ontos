import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { tenantActionAssertionPrincipal } from '../../api/auth/gateway-tenant-action.ts';

const named = 'communications.core.record-owner-execution-evidence';
const person = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:session-1',
  authenticationNamespaceId: 'ontos.staff.better-auth.v1',
  authMethod: 'session',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '40000000-0000-4000-8000-000000000001',
  tenantId: '50000000-0000-4000-8000-000000000001',
});
const declared = { declaredLegalEntityScope: 'forbidden', tenantActionKey: named };

it('binds the company-free assertion to the one Action it was asked for, without a company', () => {
  const asserted = tenantActionAssertionPrincipal(person, declared);

  expect(asserted).toBeDefined();
  expect(asserted?.tenantActionKey).toBe(named);
  expect(asserted?.tenantContextOnly).toBe(true);
  expect(asserted?.legalEntityId).toBeUndefined();
  expect(asserted?.principalId).toBe(person.principalId);
  // Core accepts exactly this shape: a bound principal is Tenant-context-only and carries no company.
  expect(Schema.is(TrustedPrincipalContextSchema)(asserted)).toBe(true);
});

it('refuses an Action the release does not declare company-free, and a named company', () => {
  for (const scope of ['optional', 'required', undefined]) {
    expect(tenantActionAssertionPrincipal(person, { ...declared, declaredLegalEntityScope: scope })).toBeUndefined();
  }
  expect(tenantActionAssertionPrincipal(person, { ...declared, legalEntityId: person.legalEntityId })).toBeUndefined();
});

it('refuses a support impersonation session', () => {
  const impersonation = Schema.decodeSync(TrustedPrincipalContextSchema)({
    ...person,
    authMethod: 'support_impersonation',
    impersonatedByPrincipalId: '40000000-0000-4000-8000-000000000009',
  });

  expect(tenantActionAssertionPrincipal(impersonation, declared)).toBeUndefined();
});
