import { Schema } from 'effect';

import type { OwnerReadBinding, OwnerReadConsistency, OwnerReadRow } from './contract.ts';

export interface OwnerCoverageAuthority {
  readonly kind: 'owner-coverage-authority';
}

export interface ContinuationState {
  readonly binding: OwnerReadBinding;
  readonly callName: string;
  readonly consistency: OwnerReadConsistency;
  readonly cursor: string;
  readonly cursors: readonly string[];
  readonly rows: readonly OwnerReadRow[];
}

/** An internal receipt belongs to exactly one reader; copying fields cannot copy its authority. */
export class OwnerReadContinuation {
  readonly #authority: OwnerCoverageAuthority;
  readonly #fingerprint: string;
  readonly #state: ContinuationState;

  constructor(authority: OwnerCoverageAuthority, state: ContinuationState, fingerprint: string) {
    this.#authority = authority;
    this.#state = state;
    this.#fingerprint = fingerprint;
    Object.freeze(this);
  }

  static owns(value: OwnerReadContinuation): boolean {
    return #authority in value && #state in value && #fingerprint in value;
  }

  static read(
    value: OwnerReadContinuation,
    authority: OwnerCoverageAuthority,
  ): Readonly<{ fingerprint: string; state: ContinuationState }> | undefined {
    return OwnerReadContinuation.owns(value) && value.#authority === authority
      ? { fingerprint: value.#fingerprint, state: value.#state }
      : undefined;
  }
}

export const OwnerReadContinuationSchema = Schema.instanceOf(OwnerReadContinuation).check(
  Schema.makeFilter((value) =>
    OwnerReadContinuation.owns(value) ? undefined : 'Invalid internal continuation receipt',
  ),
);
