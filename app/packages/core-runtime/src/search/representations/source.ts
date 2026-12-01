import { Match, Result, Schema } from 'effect';
import type { CoreSearchResourceRef } from '../projection.ts';
import { representationResourceKey, representationScopeKey, sameRepresentationSource } from './contracts.ts';
import type {
  ExtractedText,
  RepresentationIdentity,
  RepresentationLocator,
  RepresentationScope,
  RepresentationSourceBasis,
} from './contracts.ts';

/**
 * An observation supplied afresh by the governed host, not a permission token. The host must evaluate Current
 * owner, purpose, field and Privacy eligibility; this module neither performs nor grants those decisions.
 */
export type RepresentationUseObservation =
  | {
      readonly kind: 'eligible';
      readonly ownerEvidenceRef: string;
      readonly scope: RepresentationScope;
      readonly source: RepresentationSourceBasis;
    }
  | { readonly kind: 'denied' }
  | { readonly kind: 'unavailable' };

export interface RepresentationRestriction {
  readonly decisionRef: string;
  readonly measure: 'RESTRICT' | 'DELETE' | 'ANONYMIZE' | 'WITHDRAW';
  readonly resourceRef: CoreSearchResourceRef;
  readonly scope: RepresentationScope;
}

type SourceAdmission =
  | { readonly kind: 'current'; readonly ownerEvidenceRef: string }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'invalidated' }
  | { readonly kind: 'restricted'; readonly restriction: RepresentationRestriction };

/**
 * One exact source/consumer/purpose/fieldset owner. Persist this fence and sticky restriction together with
 * representation transitions using compare-and-set. Recreating it from an old index snapshot is not recovery.
 */
export interface RepresentationSourceState {
  readonly admission: SourceAdmission;
  readonly basis: RepresentationSourceBasis;
  readonly fence: number;
  readonly scope: RepresentationScope;
}

export const snapshotSourceData = (input: RepresentationSourceBasis): RepresentationSourceBasis => {
  const snapshot = structuredClone(input);
  for (const dependency of snapshot.ownerBasis) {
    Object.freeze(dependency.resourceRef);
    Object.freeze(dependency);
  }
  Object.freeze(snapshot.ownerBasis);
  Object.freeze(snapshot.media.resourceRef);
  Object.freeze(snapshot.media);
  Object.freeze(snapshot.resourceRef);
  return Object.freeze(snapshot);
};

const snapshotRestriction = (input: RepresentationRestriction): RepresentationRestriction => {
  const snapshot = structuredClone(input);
  Object.freeze(snapshot.scope);
  Object.freeze(snapshot.resourceRef);
  return Object.freeze(snapshot);
};

export const snapshotRepresentationIdentity = (identity: RepresentationIdentity): RepresentationIdentity =>
  Object.freeze({
    ...identity,
    generation: Object.freeze({ ...identity.generation }),
    scope: Object.freeze({ ...identity.scope }),
    source: snapshotSourceData(identity.source),
  });

const snapshotLocator = (locator: RepresentationLocator): RepresentationLocator => {
  if (locator.kind === 'image_region') {
    return Object.freeze({ ...locator, pixelRegion: Object.freeze({ ...locator.pixelRegion }) });
  }
  return Object.freeze({ ...locator });
};

export const snapshotExtractedText = (content: ExtractedText): ExtractedText =>
  Object.freeze({
    ...content,
    fragments: Object.freeze(
      content.fragments.map((fragment) =>
        Object.freeze({
          ...fragment,
          locator: snapshotLocator(fragment.locator),
        }),
      ),
    ),
  });

/** Durable suppression is keyed independently of source revision, extractor generation and derivative identity. */
const sourceStateKeyCodec = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
export const representationSourceStateKey = (source: Pick<RepresentationSourceState, 'scope' | 'basis'>): string =>
  Result.getOrThrow(
    Schema.encodeResult(sourceStateKeyCodec)([
      representationScopeKey(source.scope),
      representationResourceKey(source.basis.resourceRef),
    ]),
  );

export const createRepresentationSource = (
  scope: RepresentationScope,
  basis: RepresentationSourceBasis,
): RepresentationSourceState =>
  Object.freeze({
    admission: Object.freeze({ kind: 'unavailable' } satisfies SourceAdmission),
    basis: snapshotSourceData(basis),
    fence: 0,
    scope: Object.freeze({ ...scope }),
  });

type ResourceReferenceFields = Readonly<Record<keyof CoreSearchResourceRef, string>>;
const sameResource = (left: ResourceReferenceFields, right: ResourceReferenceFields): boolean =>
  left.tenantId === right.tenantId &&
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType &&
  left.resourceId === right.resourceId;

export type SourceTransition =
  | { readonly kind: 'updated'; readonly source: RepresentationSourceState }
  | {
      readonly kind: 'conflict' | 'scope_mismatch' | 'fence_exhausted' | 'immutable_media_changed';
      readonly source: RepresentationSourceState;
    };

/** Expected fence is the caller's CAS basis, not an ordering inferred from an opaque owner revision. */
export const observeRepresentationSource = (
  source: RepresentationSourceState,
  expectedFence: number,
  observation: RepresentationUseObservation,
): SourceTransition => {
  if (expectedFence !== source.fence) {
    return { kind: 'conflict', source };
  }
  if (source.admission.kind === 'restricted') {
    return { kind: 'updated', source };
  }
  if (
    observation.kind === 'eligible' &&
    (representationScopeKey(observation.scope) !== representationScopeKey(source.scope) ||
      !sameResource(observation.source.resourceRef, source.basis.resourceRef) ||
      observation.source.resourceRef.tenantId !== source.scope.tenantId)
  ) {
    return { kind: 'scope_mismatch', source };
  }
  if (
    observation.kind === 'eligible' &&
    sameResource(observation.source.media.resourceRef, source.basis.media.resourceRef) &&
    (observation.source.media.contentSha256 !== source.basis.media.contentSha256 ||
      observation.source.media.byteSize !== source.basis.media.byteSize)
  ) {
    return {
      kind: 'immutable_media_changed',
      source: {
        ...source,
        admission: { kind: 'invalidated' },
        fence: Math.min(source.fence + 1, Number.MAX_SAFE_INTEGER),
      },
    };
  }
  const admission: SourceAdmission =
    observation.kind === 'eligible'
      ? { kind: 'current', ownerEvidenceRef: observation.ownerEvidenceRef }
      : { kind: observation.kind === 'denied' ? 'invalidated' : 'unavailable' };
  const basis = observation.kind === 'eligible' ? snapshotSourceData(observation.source) : source.basis;
  if (
    sameRepresentationSource(basis, source.basis) &&
    admission.kind === source.admission.kind &&
    (admission.kind !== 'current' ||
      (source.admission.kind === 'current' && admission.ownerEvidenceRef === source.admission.ownerEvidenceRef))
  ) {
    return { kind: 'updated', source };
  }
  if (source.fence === Number.MAX_SAFE_INTEGER) {
    return { kind: 'fence_exhausted', source: { ...source, admission: { kind: 'invalidated' } } };
  }
  return { kind: 'updated', source: { ...source, admission, basis, fence: source.fence + 1 } };
};

/** Scoped restriction never changes canonical bytes and cannot be undone by an upsert, retry or rebuild. */
export const restrictRepresentationSource = (
  source: RepresentationSourceState,
  expectedFence: number,
  restriction: RepresentationRestriction,
): SourceTransition => {
  if (expectedFence !== source.fence) {
    return { kind: 'conflict', source };
  }
  if (
    representationScopeKey(restriction.scope) !== representationScopeKey(source.scope) ||
    !sameResource(restriction.resourceRef, source.basis.resourceRef)
  ) {
    return { kind: 'scope_mismatch', source };
  }
  if (
    source.admission.kind === 'restricted' &&
    source.admission.restriction.decisionRef === restriction.decisionRef &&
    source.admission.restriction.measure === restriction.measure
  ) {
    return { kind: 'updated', source };
  }
  if (source.fence === Number.MAX_SAFE_INTEGER) {
    return {
      kind: 'fence_exhausted',
      source: { ...source, admission: { kind: 'restricted', restriction: snapshotRestriction(restriction) } },
    };
  }
  return {
    kind: 'updated',
    source: {
      ...source,
      admission: { kind: 'restricted', restriction: snapshotRestriction(restriction) },
      fence: source.fence + 1,
    },
  };
};

export const RepresentationUnreadyReasonSchema = Schema.Literals([
  'source_unavailable',
  'source_invalidated',
  'source_restricted',
  'scope_mismatch',
  'source_changed',
  'authority_unavailable',
  'authority_denied',
  'authority_changed',
]);
export type RepresentationUnreadyReason = typeof RepresentationUnreadyReasonSchema.Type;

export const representationUseBarrier = (
  source: RepresentationSourceState,
  scope: RepresentationScope,
  basis: RepresentationSourceBasis,
  observation: RepresentationUseObservation,
): RepresentationUnreadyReason | undefined => {
  if (representationScopeKey(scope) !== representationScopeKey(source.scope)) {
    return 'scope_mismatch';
  }
  return Match.value(source.admission).pipe(
    Match.discriminatorsExhaustive('kind')({
      current: (admission): RepresentationUnreadyReason | undefined => {
        if (!sameRepresentationSource(source.basis, basis)) {
          return 'source_changed';
        }
        if (observation.kind !== 'eligible') {
          return observation.kind === 'denied' ? 'authority_denied' : 'authority_unavailable';
        }
        if (representationScopeKey(observation.scope) !== representationScopeKey(scope)) {
          return 'scope_mismatch';
        }
        if (!sameRepresentationSource(observation.source, basis)) {
          return 'source_changed';
        }
        return observation.ownerEvidenceRef === admission.ownerEvidenceRef ? undefined : 'authority_changed';
      },
      invalidated: (): RepresentationUnreadyReason => 'source_invalidated',
      restricted: (): RepresentationUnreadyReason => 'source_restricted',
      unavailable: (): RepresentationUnreadyReason => 'source_unavailable',
    }),
  );
};
