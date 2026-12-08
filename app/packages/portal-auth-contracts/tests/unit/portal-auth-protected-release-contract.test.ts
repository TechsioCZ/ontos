import { Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  PortalAuthProtectedReleaseRequestSchema,
  PortalAuthProtectedReleaseResponseSchema,
  portalAuthProtectedReleaseOperation,
} from '../../src/apis/portal-auth-protected-release.ts';
import {
  PortalAuthEmailFlowSchema,
  portalAuthOwnerSlotOf,
  PortalAuthOwnerSlotSchema,
} from '../../src/portal-auth-issuance.ts';

const binding = { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' };
const request = {
  binding,
  flow: 'otp',
  issuanceRef: 'issuance-1',
  recipientSubjectId: 'subject-1',
  slot: 'otp_code',
};
const released = {
  binding,
  endpoint: 'holder@example.test',
  issuanceRef: 'issuance-1',
  kind: 'RELEASED',
  recipientSubjectId: 'subject-1',
  slot: 'otp_code',
  value: '482913',
};

describe('Portal Auth protected release public contract', () => {
  it('owns exactly one slot per flow', () => {
    expect(PortalAuthEmailFlowSchema.literals.map(portalAuthOwnerSlotOf).toSorted()).toEqual(
      [...PortalAuthOwnerSlotSchema.literals].toSorted(),
    );
  });

  it('asks with references only: the attempt, the issuance, the account, the flow and the slot', () => {
    const decode = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema, { onExcessProperty: 'error' });
    expect(decode(request)).toEqual(request);
    for (const missing of ['binding', 'flow', 'issuanceRef', 'recipientSubjectId', 'slot']) {
      expect(() => decode(Object.fromEntries(Object.entries(request).filter(([key]) => key !== missing)))).toThrow();
    }
    expect(() => decode({ ...request, value: '482913' })).toThrow();
    expect(() => decode({ ...request, slot: 'password' })).toThrow();
    expect(() => decode({ ...request, issuanceRef: 'holder@example.test' })).toThrow();
  });

  it('protects the released address and value in memory and carries them only on the wire', () => {
    const decode = Schema.decodeUnknownSync(PortalAuthProtectedReleaseResponseSchema, { onExcessProperty: 'error' });
    const arrived = decode(released);
    expect(JSON.stringify(arrived)).not.toContain('holder@example.test');
    expect(JSON.stringify(arrived)).not.toContain('482913');
    expect(arrived.kind === 'RELEASED' && Redacted.value(arrived.value)).toBe('482913');
    expect(Schema.encodeSync(PortalAuthProtectedReleaseResponseSchema)(arrived)).toEqual(released);
    // a released answer without a value or an address is no release at all
    expect(() => decode({ ...released, value: '' })).toThrow();
    expect(() => decode({ ...released, endpoint: '' })).toThrow();
    const { value: _value, ...partial } = released;
    expect(() => decode(partial)).toThrow();
  });

  it('refuses only with a closed reason and carries nothing else', () => {
    const decode = Schema.decodeUnknownSync(PortalAuthProtectedReleaseResponseSchema, { onExcessProperty: 'error' });
    for (const reason of [
      'SOURCE_CONSUMED',
      'SOURCE_EXPIRED',
      'SOURCE_NOT_RESUMABLE',
      'SOURCE_REVOKED',
      'SOURCE_STATE_INELIGIBLE',
      'SOURCE_SUPERSEDED',
    ]) {
      expect(decode({ kind: 'REFUSED', reason })).toEqual({ kind: 'REFUSED', reason });
    }
    expect(() => decode({ kind: 'REFUSED', reason: 'because' })).toThrow();
    expect(() => decode({ kind: 'REFUSED', reason: 'SOURCE_EXPIRED', value: '482913' })).toThrow();
  });

  it('names the published Read of Auth as the typed operation a consumer calls', () => {
    expect(portalAuthProtectedReleaseOperation).toMatchObject({
      kind: 'read',
      provider: {
        entrypointKey: 'commerce.customer-context.api.portal-auth-protected-release',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
    });
    expect(portalAuthProtectedReleaseOperation.route).toMatchObject({ path: '/reads/portal-auth-protected-release' });
  });
});
