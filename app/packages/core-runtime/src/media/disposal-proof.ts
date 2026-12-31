import { Context, Schema } from 'effect';

import type { MediaDisposalStatus } from './disposal-contract.ts';
import { disposalStatusAfterStage, MediaDisposalStatusSchema } from './disposal-contract.ts';
import { MediaStorageKeySchema } from './storage-key.ts';

/**
 * What the disposal executor proved about the content under one key. `requested` says that nothing was erased yet: it
 * is what the host records before it erases, so that a caller who may not record never gets a byte removed.
 */
const MediaDisposalFindingSchema = Schema.Struct({
  status: MediaDisposalStatusSchema,
  storageKey: MediaStorageKeySchema,
  /** Set when nothing was sent to the store at all: the content is held by a provider the host does not compose. */
  storeNotReached: Schema.optionalKey(Schema.Literal(true)),
}).pipe(Schema.brand('MediaDisposalFinding'));
export type MediaDisposalFinding = typeof MediaDisposalFindingSchema.Type;
export const isMediaDisposalFinding = Schema.is(MediaDisposalFindingSchema);
export const decodeMediaDisposalFinding = Schema.decodeUnknownEffect(MediaDisposalFindingSchema);

/** Decide once under the disposed asset lock. Persistence, audit evidence and the Action result must agree. */
export const disposalRecording = (current: MediaDisposalStatus, finding: MediaDisposalFinding, pending: boolean) => {
  const evidence = disposalStatusAfterStage(finding.status, pending);
  const prior = disposalStatusAfterStage(current, pending);
  const learnedNothing = evidence === 'technical_failed' || finding.storeNotReached === true;
  return {
    evidence,
    persist: evidence === 'requested' || (prior === 'succeeded' && learnedNothing) ? null : evidence,
    status: evidence === 'requested' ? prior : evidence,
  };
};

/**
 * The proof the outcome Action decides on, handed to it as a request-scoped service by the trusted host that ran the
 * erasure: a payload field could be forged by any caller, a service only the composing host can provide.
 */
export class ProvenMediaDisposalFinding extends Context.Service<ProvenMediaDisposalFinding, MediaDisposalFinding>()(
  '@app/core-runtime/media/disposal-proof/ProvenMediaDisposalFinding',
) {}
