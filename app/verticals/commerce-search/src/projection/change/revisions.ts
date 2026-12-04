import type { CoreSearchResourceRef } from '@app/core-runtime';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Match, Schema } from 'effect';

/** Revision ordering belongs to one source owner and Resource, never to arrival time. */
export interface ProjectionSourceBasis {
  readonly meaningFingerprint: string;
  readonly ref: CoreSearchResourceRef;
  readonly revision: string;
}

export const ProjectionRevisionOrderSchema = Schema.Literals(['OLDER', 'SAME', 'NEWER', 'INCOMPARABLE']);
export type ProjectionRevisionOrder = typeof ProjectionRevisionOrderSchema.Type;

export type ProjectionRevisionComparison = (
  previous: ProjectionSourceBasis,
  next: ProjectionSourceBasis,
) => ProjectionRevisionOrder;

export const ProjectionObservationOrderSchema = Schema.Literals(['APPLY', 'DUPLICATE', 'STALE', 'CONFLICT', 'REREAD']);
export type ProjectionObservationOrder = typeof ProjectionObservationOrderSchema.Type;

export const projectionSourceKey = (ref: CoreSearchResourceRef): string => representationResourceKey(ref);

const sameRevisionOrder = (previous: ProjectionSourceBasis, next: ProjectionSourceBasis): ProjectionObservationOrder =>
  previous.meaningFingerprint === next.meaningFingerprint ? 'DUPLICATE' : 'CONFLICT';

/** No timestamp, projection generation, or foreign owner's counter orders facts. */
export const classifyProjectionObservation = (
  previous: ProjectionSourceBasis | undefined,
  next: ProjectionSourceBasis,
  compare: ProjectionRevisionComparison,
): ProjectionObservationOrder => {
  if (previous === undefined) {
    return 'APPLY';
  }
  if (projectionSourceKey(previous.ref) !== projectionSourceKey(next.ref)) {
    return 'REREAD';
  }
  if (previous.revision === next.revision) {
    return sameRevisionOrder(previous, next);
  }
  return Match.value(compare(previous, next)).pipe(
    Match.when('OLDER', (): ProjectionObservationOrder => 'STALE'),
    Match.when('NEWER', (): ProjectionObservationOrder => 'APPLY'),
    Match.when('SAME', () => sameRevisionOrder(previous, next)),
    Match.when('INCOMPARABLE', (): ProjectionObservationOrder => 'REREAD'),
    Match.exhaustive,
  );
};
