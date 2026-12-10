import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  PortalAuthIssuanceSourceRequestSchema,
  PortalAuthIssuanceSourceResponseSchema,
  portalAuthIssuanceSourceOperation,
} from '../../src/apis/portal-auth-issuance-source.ts';
import {
  PORTAL_AUTH_ISSUANCE_REVISION,
  PortalAuthIssuanceRefSchema,
  PortalAuthIssuanceStopReasonSchema,
} from '../../src/portal-auth-issuance.ts';

const issuanceRef = 'issuance-2026-11-19.1';
const decodeRef = Schema.decodeUnknownSync(PortalAuthIssuanceRefSchema);

describe('Portal Auth issuance source public contract', () => {
  it('accepts only an opaque issuance reference, never a link-, token- or address-shaped value', () => {
    expect(decodeRef(issuanceRef)).toBe(issuanceRef);
    for (const refused of [
      '',
      ' padded',
      'holder@example.test',
      'https://portal.example.test/x?token=t',
      'a'.repeat(121),
    ]) {
      expect(() => decodeRef(refused)).toThrow();
    }
  });

  it('decodes the request naming the issuance and the recipient account, and nothing else', () => {
    const decode = Schema.decodeUnknownSync(PortalAuthIssuanceSourceRequestSchema, { onExcessProperty: 'error' });
    expect(decode({ issuanceRef })).toEqual({ issuanceRef });
    expect(decode({ issuanceRef, recipientSubjectId: 'subject-1' })).toEqual({
      issuanceRef,
      recipientSubjectId: 'subject-1',
    });
    expect(() => decode({ address: 'holder@example.test', issuanceRef })).toThrow();
    expect(() => decode({ issuanceRef, recipientSubjectId: '' })).toThrow();
  });

  it('answers a verdict with the binding and mask, never an address or an Auth state name', () => {
    const decode = Schema.decodeUnknownSync(PortalAuthIssuanceSourceResponseSchema, { onExcessProperty: 'error' });
    expect(decode({ kind: 'NO_FACTS' })).toEqual({ kind: 'NO_FACTS' });
    expect(decode({ kind: 'FOREIGN_RECIPIENT' })).toEqual({ kind: 'FOREIGN_RECIPIENT' });
    const facts = {
      binding: { issuanceRef, recipientSubjectId: 'subject-1' },
      kind: 'FACTS',
      latestRevision: PORTAL_AUTH_ISSUANCE_REVISION,
      originalEndpoint: { kind: 'CURRENT', mask: 'h***@example.test' },
      verdict: { kind: 'CURRENT' },
    };
    expect(decode(facts)).toEqual(facts);
    for (const reason of PortalAuthIssuanceStopReasonSchema.literals) {
      expect(decode({ ...facts, verdict: { kind: 'STOPPED', reason } })).toMatchObject({ verdict: { reason } });
    }
    expect(() => decode({ ...facts, latestRevision: 2 })).toThrow();
    expect(() => decode({ ...facts, address: 'holder@example.test' })).toThrow();
    expect(() => decode({ ...facts, state: 'commerce.customer-context.portal-auth.issuance-current' })).toThrow();
    expect(() => decode({ ...facts, verdict: { kind: 'STOPPED', reason: 'CONSUMED' } })).toThrow();
    expect(() => decode({ ...facts, originalEndpoint: { kind: 'CURRENT', mask: '' } })).toThrow();
    expect(() => decode({ kind: 'FOREIGN_RECIPIENT', verdict: { kind: 'CURRENT' } })).toThrow();
  });

  it('names the published Read of Auth as the typed operation a consumer calls', () => {
    expect(portalAuthIssuanceSourceOperation).toMatchObject({
      kind: 'read',
      provider: {
        entrypointKey: 'commerce.customer-context.api.portal-auth-issuance-source',
        moduleId: 'commerce.customer-context',
        // the reshaped answer (state -> verdict, FOREIGN_RECIPIENT, issuanceRef moved) is a new version (AD-7)
        schemaVersion: '2',
      },
      request: PortalAuthIssuanceSourceRequestSchema,
      response: PortalAuthIssuanceSourceResponseSchema,
    });
    expect(portalAuthIssuanceSourceOperation.route).toMatchObject({ path: '/reads/portal-auth-issuance-source' });
  });
});
