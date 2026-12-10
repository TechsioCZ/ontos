import { Redacted, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CounterpartyInvitationAssessmentRequestSchema,
  CounterpartyInvitationAssessmentResponseSchema,
} from '../../src/apis/counterparty-invitation-assessment.ts';
import {
  CounterpartyInvitationHistoryVisibilityRequestSchema,
  CounterpartyInvitationHistoryVisibilityResponseSchema,
} from '../../src/apis/counterparty-invitation-history-visibility.ts';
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
  claimLinkTemplate: 'CONFIGURED',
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
  expect(Result.isSuccess(requestOf({ ...subject, binding }))).toBe(true);
  expect(Result.isSuccess(assessmentRequestOf({ ...subject, storefrontId: 'storefront-one' }))).toBe(true);
  for (const extra of ['tenantId', 'legalEntityId', 'proof', 'endpoint', 'intendedPermissions']) {
    expect(Result.isFailure(assessmentRequestOf({ ...subject, [extra]: 'x' }))).toBe(true);
  }
  for (const required of ['contactProofReference', 'invitationId', 'issueActionInvocationId', 'proofReference']) {
    const incomplete = Object.fromEntries(Object.entries(subject).filter(([key]) => key !== required));
    expect(Result.isFailure(assessmentRequestOf(incomplete))).toBe(true);
  }
});

it('keeps the safe assessment unable to carry a proof, an address, a link or a Permission', () => {
  expect(Result.isSuccess(assessmentOf(current))).toBe(true);
  for (const extra of ['endpoint', 'claimLink', 'proof', 'intendedPermissions', 'deliveryReference']) {
    expect(Result.isFailure(assessmentOf({ ...current, [extra]: 'x' }))).toBe(true);
  }
  expect(Result.isSuccess(assessmentOf({ ...current, claimLinkTemplate: 'MISSING' }))).toBe(true);
  expect(Result.isFailure(assessmentOf({ ...current, claimLinkTemplate: 'x' }))).toBe(true);
  expect(Result.isFailure(assessmentOf({ ...current, claimLinkTemplate: null }))).toBe(true);
  expect(Result.isSuccess(assessmentOf({ kind: 'REFUSED', reason: 'AUTHORITY_LOST' }))).toBe(true);
  expect(Result.isSuccess(assessmentOf({ kind: 'UNCONFIRMED' }))).toBe(true);
  expect(Result.isFailure(assessmentOf({ kind: 'REFUSED', reason: 'UNKNOWN_STATE' }))).toBe(true);
});

it('releases only complete values, redacted in memory', () => {
  const decoded = releaseOf(released);
  expect(Result.isSuccess(decoded)).toBe(true);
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
    expect(Result.isFailure(releaseOf({ ...released, [key]: unusable }))).toBe(true);
  }
  expect(Result.isFailure(releaseOf({ ...released, intendedPermissions: [] }))).toBe(true);
});

const visibilityRequestOf = Schema.decodeUnknownResult(CounterpartyInvitationHistoryVisibilityRequestSchema, strict);
const visibilityOf = Schema.decodeUnknownResult(CounterpartyInvitationHistoryVisibilityResponseSchema, strict);

it('asks about the visibility of one Counterparty scope for the calling person only, never naming another person', () => {
  expect(Result.isSuccess(visibilityRequestOf({ counterpartyId: 'counterparty-one' }))).toBe(true);
  expect(
    Result.isSuccess(visibilityRequestOf({ counterpartyId: 'counterparty-one', storefrontId: 'storefront-one' })),
  ).toBe(true);
  // the caller is the verified principal of the Read, and the Tenant and company its verified scope
  for (const extra of ['principalId', 'tenantId', 'legalEntityId', 'invitationId', 'profileId']) {
    expect(Result.isFailure(visibilityRequestOf({ counterpartyId: 'counterparty-one', [extra]: 'x' }))).toBe(true);
  }
  expect(Result.isFailure(visibilityRequestOf({}))).toBe(true);
  expect(Result.isFailure(visibilityRequestOf({ counterpartyId: '' }))).toBe(true);
  expect(Result.isFailure(visibilityRequestOf({ counterpartyId: 'counterparty-one', storefrontId: '' }))).toBe(true);
});

it('answers visible or not visible and nothing that could carry a fact about the Counterparty', () => {
  expect(Result.isSuccess(visibilityOf({ visibility: 'VISIBLE' }))).toBe(true);
  expect(Result.isSuccess(visibilityOf({ visibility: 'NOT_VISIBLE' }))).toBe(true);
  expect(Result.isFailure(visibilityOf({ visibility: 'UNKNOWN' }))).toBe(true);
  expect(Result.isFailure(visibilityOf({ grants: [], visibility: 'VISIBLE' }))).toBe(true);
});
