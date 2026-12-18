import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  MediaDisposalDecisionSchema,
  MediaDisposalOutcomeSchema,
  MediaDisposalStatusSchema,
  RequestAssetDisposalPayloadSchema,
} from '../../src/media/disposal-contract.ts';

/*
 * The public shape of a disposal request and its outcome (ADR-0042, #1558): only a deletion, always with a blocker
 * assessment, references that are references, and an outcome that never claims the copies.
 */

const decision = {
  blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
  decisionRef: 'privacy-decision-1',
  decisionRevision: 1,
  disposition: 'DELETE',
} as const;

const decodesDecision = Schema.is(MediaDisposalDecisionSchema);
const decodesPayload = Schema.is(RequestAssetDisposalPayloadSchema);
const decodesOutcome = Schema.is(MediaDisposalOutcomeSchema);

it('accepts a deletion decision with an assessment, blockers included so that they can be refused by name', () => {
  expect(decodesDecision(decision)).toBe(true);
  for (const kind of ['LEGAL_HOLD', 'RETENTION_OBLIGATION'] as const) {
    const blockerAssessment = { ...decision.blockerAssessment, blockers: [{ blockerRef: 'blocker-1', kind }] };
    expect(decodesDecision({ ...decision, blockerAssessment })).toBe(true);
  }
  expect(decodesDecision({ ...decision, decisionRef: 'r'.repeat(500) })).toBe(true);
});

it('refuses a missing assessment, another disposition, a bad revision and a reference that is not one', () => {
  const { blockerAssessment, ...unassessed } = decision;
  for (const refused of [
    unassessed,
    { ...decision, blockerAssessment: { assessedByRef: 'assessment-1' } },
    { ...decision, blockerAssessment: { ...blockerAssessment, blockers: [{ blockerRef: 'b', kind: 'OTHER' }] } },
    { ...decision, disposition: 'ANONYMIZE' },
    { ...decision, disposition: 'RESTRICT' },
    { ...decision, decisionRevision: 0 },
    { ...decision, decisionRevision: 1.5 },
    { ...decision, decisionRevision: 2_147_483_648 },
    { ...decision, decisionRef: '' },
    { ...decision, decisionRef: ' padded ' },
    { ...decision, decisionRef: 'r'.repeat(501) },
    { ...decision, blockerAssessment: { ...blockerAssessment, assessedByRef: '' } },
  ]) {
    expect(decodesDecision(refused)).toBe(false);
  }
  expect(decodesPayload({ decision })).toBe(false);
});

it('closes the outcome vocabulary and never reports a copy as covered', () => {
  expect(MediaDisposalStatusSchema.literals).toEqual([
    'requested',
    'succeeded',
    'partial',
    'blocked',
    'technical_failed',
    'indeterminate',
  ]);
  expect(decodesOutcome({ copies: 'not_covered', status: 'succeeded' })).toBe(true);
  expect(decodesOutcome({ copies: 'covered', status: 'succeeded' })).toBe(false);
  expect(decodesOutcome({ status: 'succeeded' })).toBe(false);
});
