import { createHash } from 'node:crypto';

import { expect } from 'effect-rstest';

import type { Observation } from '../../ci/core-media-evidence.mts';

/*
 * The recorder of the Core Media evidence (#1446 BR-19). Each call keeps what a case expected beside what the system
 * answered on that case's own report entry, then asserts the two are equal, so the record cannot drift from the
 * assertion and a mismatch is kept as well. Only sizes, SHA-256 fingerprints and outcome names are kept: the bytes
 * are digested here and go nowhere. scripts/ci/core-media-evidence.mts decides what of it reaches the record.
 */

/** The part of the Rstest context the evidence is kept on. */
export interface EvidenceContext {
  readonly task: { meta: { coreMediaEvidence?: Observation[] } };
}

export interface ContentFingerprint {
  readonly byteSize: number;
  readonly sha256: string;
}

export const fingerprintOf = (bytes: Uint8Array): ContentFingerprint => ({
  byteSize: bytes.byteLength,
  sha256: createHash('sha256').update(bytes).digest('hex'),
});

const keep = (ctx: EvidenceContext, observation: Observation): void => {
  const { meta } = ctx.task;
  meta.coreMediaEvidence = [...(meta.coreMediaEvidence ?? []), observation];
};

/** `observed` is what the system answered: the bytes it returned, or the size and digest it recorded or reported. */
export const observeContent = (
  ctx: EvidenceContext,
  label: string,
  expected: Uint8Array,
  observed: Uint8Array | ContentFingerprint,
): void => {
  const observation = {
    expected: fingerprintOf(expected),
    kind: 'content' as const,
    label,
    observed: ArrayBuffer.isView(observed) ? fingerprintOf(observed) : observed,
  };
  keep(ctx, observation);
  expect(observation.observed, label).toEqual(observation.expected);
};

/** A permission or availability answer: an HTTP status, a stable failure code or an owner state. */
export const observeOutcome = (
  ctx: EvidenceContext,
  label: string,
  expected: number | string,
  observed: number | string,
): void => {
  keep(ctx, { expected: String(expected), kind: 'outcome', label, observed: String(observed) });
  expect(String(observed), label).toBe(String(expected));
};
