import { Schema } from 'effect';

import type { OwnerReadBinding, OwnerReadConsistency, OwnerReadRow } from './contract.ts';

export interface ContinuationState {
  readonly binding: OwnerReadBinding;
  readonly callName: string;
  readonly consistency: OwnerReadConsistency;
  readonly cursor: string;
  readonly cursors: readonly string[];
  readonly rows: readonly OwnerReadRow[];
}

/** Identity-only internal receipt. Retained evidence belongs to the reader's scoped session. */
export class OwnerReadContinuation {
  readonly #receipt = true;

  constructor() {
    Object.freeze(this);
  }

  static owns(value: OwnerReadContinuation): boolean {
    return #receipt in value && value.#receipt;
  }
}

export const OwnerReadContinuationSchema = Schema.instanceOf(OwnerReadContinuation).check(
  Schema.makeFilter((value) =>
    OwnerReadContinuation.owns(value) ? undefined : 'Invalid internal continuation receipt',
  ),
);
