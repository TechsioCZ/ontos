import { Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CounterpartyInvitationAssessmentRequestSchema,
  CounterpartyInvitationAssessmentResponseSchema,
} from '../../src/apis/counterparty-invitation-assessment.ts';
import {
  CounterpartyInvitationReleaseRequestSchema,
  CounterpartyInvitationReleaseResponseSchema,
} from '../../src/apis/counterparty-invitation-release.ts';

const subject = {
  contactProofReference: 'proof-one',
  counterpartyId: 'counterparty-one',
  invitationId: '60000000-0000-4000-8000-000000000001',
  issueActionInvocationId: '70000000-0000-4000-8000-000000000001',
  proofReference: 'proof-one',
};
const binding = { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' };
const released = {
  binding,
  claimLink: 'https://portal.example.test/claim#FICTIONAL',
  endpoint: 'invitee@example.test',
  invitationId: subject.invitationId,
  invitingCompanyName: 'FICTIONAL Company',
  kind: 'RELEASED',
  proofReference: subject.proofReference,
};
const current = {
  endpointMask: 'i***@example.test',
  expiresAt: '2026-12-10T09:00:00.000Z',
  invitationId: subject.invitationId,
  invitingCompanyName: { kind: 'MISSING' },
  kind: 'CURRENT',
  proofReference: subject.proofReference,
};

const strict = { onExcessProperty: 'error' } as const;
const requestOf = Schema.decodeUnknownResult(CounterpartyInvitationReleaseRequestSchema, strict);
const releaseOf = Schema.decodeUnknownResult(CounterpartyInvitationReleaseResponseSchema, strict);
const assessmentOf = Schema.decodeUnknownResult(CounterpartyInvitationAssessmentResponseSchema, strict);
const assessmentRequestOf = Schema.decodeUnknownResult(CounterpartyInvitationAssessmentRequestSchema, strict);

it('asks about one exact operation by reference only, never naming a Tenant, company scope, proof or address', () => {
  expect(requestOf({ ...subject, binding })._tag).toBe('Success');
  expect(assessmentRequestOf({ ...subject, storefrontId: 'storefront-one' })._tag).toBe('Success');
  for (const extra of ['tenantId', 'legalEntityId', 'proof', 'endpoint', 'intendedPermissions']) {
    expect(assessmentRequestOf({ ...subject, [extra]: 'x' })._tag).toBe('Failure');
  }
  for (const required of ['contactProofReference', 'invitationId', 'issueActionInvocationId', 'proofReference']) {
    const incomplete = Object.fromEntries(Object.entries(subject).filter(([key]) => key !== required));
    expect(assessmentRequestOf(incomplete)._tag).toBe('Failure');
  }
});

it('keeps the safe assessment unable to carry a proof, an address, a link or a Permission', () => {
  expect(assessmentOf(current)._tag).toBe('Success');
  for (const extra of ['endpoint', 'claimLink', 'proof', 'intendedPermissions', 'deliveryReference']) {
    expect(assessmentOf({ ...current, [extra]: 'x' })._tag).toBe('Failure');
  }
  expect(assessmentOf({ kind: 'REFUSED', reason: 'AUTHORITY_LOST' })._tag).toBe('Success');
  expect(assessmentOf({ kind: 'UNCONFIRMED' })._tag).toBe('Success');
  expect(assessmentOf({ kind: 'REFUSED', reason: 'UNKNOWN_STATE' })._tag).toBe('Failure');
});

it('releases only complete values, redacted in memory', () => {
  const decoded = releaseOf(released);
  expect(decoded._tag).toBe('Success');
  const value = Schema.decodeUnknownSync(CounterpartyInvitationReleaseResponseSchema)(released);
  if (value.kind === 'RELEASED') {
    expect(Redacted.value(value.endpoint)).toBe(released.endpoint);
    expect(JSON.stringify(value)).not.toContain(released.endpoint);
    expect(JSON.stringify(value)).not.toContain(released.claimLink);
  }
  for (const [key, unusable] of [
    ['endpoint', ''],
    ['endpoint', ' invitee@example.test'],
    ['endpoint', 'invitee@example.test\r\n'],
    ['claimLink', ''],
    ['invitingCompanyName', '   '],
  ] as const) {
    expect(releaseOf({ ...released, [key]: unusable })._tag).toBe('Failure');
  }
  expect(releaseOf({ ...released, intendedPermissions: [] })._tag).toBe('Failure');
});
