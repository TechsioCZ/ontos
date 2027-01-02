import { decodeAccessWorkload } from '@app/core-runtime';
import { Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { commerceCustomerContextMcpContribution } from '../../shared/mcp/contribution.ts';
import { PORTAL_OWN_ACTOR, PORTAL_OWN_CARRIER } from '../../shared/portal-auth/own-session.ts';
import { changeOwnCustomerPasswordAction } from '../../src/actions/change-own-customer-password.action.ts';
import { updateOwnCustomerConsentAction } from '../../src/actions/update-own-customer-consent.action.ts';
import { updateOwnCustomerProfileAction } from '../../src/actions/update-own-customer-profile.action.ts';
import { customerOwnConsentRead } from '../../src/portal-auth/reads/customer-own-consent.read.ts';
import { customerOwnProfileRead } from '../../src/portal-auth/reads/customer-own-profile.read.ts';

const byKey = {
  changePassword: changeOwnCustomerPasswordAction.descriptor,
  readConsent: customerOwnConsentRead.descriptor,
  readProfile: customerOwnProfileRead.descriptor,
  updateConsent: updateOwnCustomerConsentAction.descriptor,
  updateProfile: updateOwnCustomerProfileAction.descriptor,
} as const;
it('each registered carrier is the public carrier table entry the Shell real-gate test decides', () => {
  for (const [key, carrier] of Object.entries(PORTAL_OWN_CARRIER)) {
    const descriptor = new Map<string, (typeof byKey)[keyof typeof byKey]>(Object.entries(byKey)).get(key);
    expect({ key, workload: descriptor?.accessWorkload }).toEqual({
      key,
      workload: Result.getOrThrow(
        decodeAccessWorkload(carrier.workload, {
          access: carrier.access,
          authorization: { kind: 'protected' },
          moduleKey: 'commerce.customer-context',
          role: carrier.role,
        }),
      ),
    });
    expect({ access: descriptor?.entrypoint.access, key, role: descriptor?.entrypoint.role }).toEqual({
      access: carrier.access,
      key,
      role: carrier.role,
    });
  }
});

it('each carrier admits only the Storefront API edge relaying the registered Storefront client, not a person or agent', () => {
  for (const descriptor of Object.values(byKey)) {
    expect(descriptor.accessActor).toEqual(PORTAL_OWN_ACTOR);
    expect(descriptor.accessDeclaration).toBeUndefined();
    expect(descriptor.accessWorkload?.workloads).toEqual(['commerce.storefront-client']);
  }
});

it('MCP offers none of them: the Actions are hidden and the reads are not module reads', () => {
  const actions = new Map<string, unknown>(Object.entries(commerceCustomerContextMcpContribution.actions));
  const reads = new Map<string, unknown>(Object.entries(commerceCustomerContextMcpContribution.reads));
  for (const slug of [
    'claim-company-by-verified-email',
    'change-own-customer-password',
    'update-own-customer-consent',
    'update-own-customer-profile',
  ]) {
    expect(actions.get(slug)).toBe('hidden');
  }
  for (const slug of ['customer-profile-read-own', 'customer-consent-read-own']) {
    expect(reads.has(slug)).toBe(false);
  }
});
