import { DateTime, Effect, Schema } from 'effect';

import {
  CatalogSearchBasisSchema,
  CatalogSearchEpochSchema,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';

import type {
  DiscoveryAuthoritySnapshot,
  DiscoveryFieldGrant,
  DiscoveryFieldTarget,
  DiscoveryLocalizedLabel,
} from '../../shared/domain/discovery-field-use.ts';
import {
  DISCOVERY_PRODUCT_DESCRIPTION,
  DISCOVERY_PRODUCT_TITLE,
  DiscoveryAuthorityInvalid,
  DiscoveryAuthoritySnapshotSchema,
  DiscoveryExpectedRevisionSchema,
  DiscoveryFieldGrantSchema,
  DiscoveryFieldTargetSchema,
  DiscoveryFieldUseSchema,
  DiscoveryLocalizedFactSchema,
  DiscoveryLocalizedLabelSchema,
  DiscoverySetLocalizedFactSchema,
  discoveryFieldSemantics,
} from '../../shared/domain/discovery-field-use.ts';

export class DiscoveryAuthorityStale extends Schema.TaggedError<DiscoveryAuthorityStale>()('DiscoveryAuthorityStale', {
  actualRevision: Schema.Int,
}) {}

const strict = { onExcessProperty: 'error' } as const;
const invalidSnapshot = 'Discovery authority snapshot is inconsistent';
const invalidChange = 'Discovery authority change is invalid';
const displayUse = 'DISPLAY';
const matchUse = 'MATCH';
const grantedState = 'GRANTED';
const productFields = new Set<string>([DISCOVERY_PRODUCT_TITLE, DISCOVERY_PRODUCT_DESCRIPTION]);
const targetKey = (target: DiscoveryFieldTarget) =>
  [
    target.tenantId,
    target.scope,
    target.field,
    target.resourceType,
    target.resourceId,
    target.attributeDefinitionId ?? '',
    target.memberVariantId ?? '',
    target.language ?? '',
  ].join('/');
const fieldUseKey = (target: DiscoveryFieldTarget, use: string) => `${targetKey(target)}/${use}`;
const grantKey = (grant: DiscoveryFieldGrant) => fieldUseKey(grant.target, grant.use);
const labelKey = (label: DiscoveryLocalizedLabel) =>
  [label.tenantId, label.resourceType, label.resourceId, label.locale].join('/');
const distinct = (keys: readonly string[]) => new Set(keys).size === keys.length;
const validWindow = (grant: DiscoveryFieldGrant) =>
  grant.effectiveTo === undefined || DateTime.isLessThan(grant.effectiveFrom, grant.effectiveTo);

const validateSnapshot = Effect.fn('Catalog.validateDiscoveryAuthority')(function* validateSnapshot(
  input: DiscoveryAuthoritySnapshot,
) {
  const snapshot = yield* Schema.decodeUnknownEffect(DiscoveryAuthoritySnapshotSchema)(input, strict).pipe(
    Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: invalidSnapshot })),
  );
  if (
    snapshot.grants.some((grant) => grant.target.tenantId !== snapshot.tenantId || !validWindow(grant)) ||
    snapshot.labels.some((label) => label.tenantId !== snapshot.tenantId) ||
    !distinct(snapshot.grants.map(({ grantId }) => grantId)) ||
    !distinct(snapshot.grants.map(grantKey)) ||
    !distinct(snapshot.labels.map(({ labelId }) => labelId)) ||
    !distinct(snapshot.labels.map(labelKey))
  ) {
    return yield* new DiscoveryAuthorityInvalid({ reason: invalidSnapshot });
  }
  return snapshot;
});

/**
 * Pure owner view of bounded current heads, read on the same pinned Catalog basis. The grant, label
 * and unit-binding heads are fenced into the basis `sourceEpoch`, so that epoch is the profile
 * revision; a missing required join is unavailable, not an empty snapshot.
 */
export const readDiscoveryPublicProfile = Effect.fn('Catalog.readDiscoveryPublicProfile')(function* readProfile(
  input: DiscoveryAuthoritySnapshot,
  pin: CatalogSearchBasis,
  evaluatedAt: DateTime.Utc,
) {
  const snapshot = yield* validateSnapshot(input);
  const basis = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(pin, strict).pipe(
    Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: invalidSnapshot })),
  );
  if (basis.tenantId !== snapshot.tenantId) {
    return yield* new DiscoveryAuthorityInvalid({ reason: invalidSnapshot });
  }
  // Grant keys are distinct (validated above), so one lookup per field request replaces a scan of every grant.
  const grantsByKey: ReadonlyMap<string, DiscoveryFieldGrant> = new Map(
    snapshot.grants.map((grant) => [grantKey(grant), grant]),
  );
  return { ...snapshot, evaluatedAt, grantsByKey, revision: basis.sourceEpoch };
});
export type DiscoveryPublicProfile = Effect.Success<ReturnType<typeof readDiscoveryPublicProfile>>;

const nonlinguistic = 'NONLINGUISTIC';
const definitionValue = 'DEFINITION_VALUE';
export const DiscoveryFieldRequestSchema = Schema.Struct({
  fact: Schema.optionalKey(DiscoveryLocalizedFactSchema),
  target: DiscoveryFieldTargetSchema,
  use: DiscoveryFieldUseSchema,
  /** Owner attestation for a value of this exact definition, not an inference from missing locale. */
  valueLanguage: Schema.optionalKey(Schema.Literal(nonlinguistic)),
}).check(
  Schema.makeFilter(({ fact, target, valueLanguage }) => {
    const semantics = discoveryFieldSemantics(target.field);
    if (valueLanguage !== undefined) {
      return semantics === definitionValue && target.language === undefined && fact === undefined;
    }
    return (
      fact === undefined ||
      semantics === 'LOCALIZED_FACT' ||
      (semantics === definitionValue && target.language !== undefined)
    );
  }),
);
export type DiscoveryFieldRequest = typeof DiscoveryFieldRequestSchema.Type;
export const DiscoveryFieldGrantedSchema = Schema.TaggedStruct(grantedState, {
  authority: Schema.Literals(['AUTHORED', 'STATIC_PRODUCT_FACT']),
  revision: CatalogSearchEpochSchema,
  text: Schema.optionalKey(DiscoverySetLocalizedFactSchema),
  validUntil: Schema.optionalKey(Schema.DateTimeUtc),
});
export const DiscoveryFieldDeniedSchema = Schema.TaggedStruct('DENIED', {});
const DiscoveryFieldResolutionSchema = Schema.Union([DiscoveryFieldDeniedSchema, DiscoveryFieldGrantedSchema]);
export type DiscoveryFieldResolution = typeof DiscoveryFieldResolutionSchema.Type;
const denied: DiscoveryFieldResolution = { _tag: 'DENIED' };

const approvedText = (profile: DiscoveryPublicProfile, request: DiscoveryFieldRequest) => {
  const { fact, target } = request;
  if (discoveryFieldSemantics(target.field) === 'LABEL') {
    const label = profile.labels.find(
      (entry) =>
        entry.resourceType === target.resourceType &&
        entry.resourceId === target.resourceId &&
        entry.locale === target.language &&
        entry.state === 'APPROVED',
    );
    return label === undefined
      ? undefined
      : { locale: label.locale, revision: label.revision, state: 'SET' as const, target, text: label.label };
  }
  return fact?.state === 'SET' && fact.locale === target.language && targetKey(fact.target) === targetKey(target)
    ? fact
    : undefined;
};
const isStaticUse = ({ target, use }: DiscoveryFieldRequest) =>
  productFields.has(target.field) && (use === displayUse || use === matchUse);
const isActiveGrant = (grant: DiscoveryFieldGrant, at: DateTime.Utc) =>
  grant.state === grantedState &&
  !DateTime.isLessThan(at, grant.effectiveFrom) &&
  (grant.effectiveTo === undefined || DateTime.isLessThan(at, grant.effectiveTo));

/** Exact positive authority only. It never establishes lifecycle, lineage or Product inclusion. */
export const resolveDiscoveryFieldUse = Effect.fn('Catalog.resolveDiscoveryFieldUse')(function* resolveUse(
  profile: DiscoveryPublicProfile,
  input: DiscoveryFieldRequest,
): Effect.fn.Return<DiscoveryFieldResolution, DiscoveryAuthorityInvalid> {
  const request = yield* Schema.decodeUnknownEffect(DiscoveryFieldRequestSchema)(input, strict).pipe(
    Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: 'Discovery field request is invalid' })),
  );
  const { target, use } = request;
  if (target.tenantId !== profile.tenantId) {
    return denied;
  }
  const grant = profile.grantsByKey.get(fieldUseKey(target, use));
  if (grant !== undefined && !isActiveGrant(grant, profile.evaluatedAt)) {
    return denied;
  }
  const text = approvedText(profile, request);
  if (target.language !== undefined && text === undefined) {
    return denied;
  }
  if (
    discoveryFieldSemantics(target.field) === definitionValue &&
    text === undefined &&
    request.valueLanguage === undefined
  ) {
    return denied;
  }
  if (grant === undefined) {
    return isStaticUse(request) && text !== undefined
      ? { _tag: grantedState, authority: 'STATIC_PRODUCT_FACT', revision: profile.revision, text }
      : denied;
  }
  const result = { _tag: grantedState, authority: 'AUTHORED', revision: profile.revision } as const;
  const localized = text === undefined ? result : { ...result, text };
  return grant.effectiveTo === undefined ? localized : { ...localized, validUntil: grant.effectiveTo };
});

export const ReviseDiscoveryFieldGrantSchema = Schema.Struct({
  ...DiscoveryFieldGrantSchema.fields,
  expectedRevision: DiscoveryExpectedRevisionSchema,
});
export const SetDiscoveryLocalizedLabelSchema = Schema.Struct({
  ...DiscoveryLocalizedLabelSchema.fields,
  expectedRevision: DiscoveryExpectedRevisionSchema,
});

/**
 * Plan the next immutable head+decision. The governed authority writer locks the current head,
 * applies this CAS and appends the returned decision while advancing the head in the SAME commit.
 * The snapshot is never a cache or a substitute for that transaction's current owner read.
 */
export const reviseDiscoveryFieldGrant = Effect.fn('Catalog.reviseDiscoveryFieldGrant')(function* reviseGrant(
  current: DiscoveryAuthoritySnapshot,
  input: typeof ReviseDiscoveryFieldGrantSchema.Type,
): Effect.fn.Return<DiscoveryAuthoritySnapshot, DiscoveryAuthorityInvalid | DiscoveryAuthorityStale> {
  const snapshot = yield* validateSnapshot(current);
  const change = yield* Schema.decodeUnknownEffect(ReviseDiscoveryFieldGrantSchema)(input, strict).pipe(
    Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: invalidChange })),
  );
  const { expectedRevision, ...decision } = change;
  const existing = snapshot.grants.find(({ grantId }) => grantId === decision.grantId);
  if ((existing?.revision ?? 0) !== expectedRevision) {
    return yield* new DiscoveryAuthorityStale({ actualRevision: existing?.revision ?? 0 });
  }
  if (
    decision.revision !== expectedRevision + 1 ||
    decision.target.tenantId !== snapshot.tenantId ||
    !validWindow(decision) ||
    (existing !== undefined && grantKey(existing) !== grantKey(decision))
  ) {
    return yield* new DiscoveryAuthorityInvalid({ reason: invalidChange });
  }
  return yield* validateSnapshot({
    ...snapshot,
    grants: [...snapshot.grants.filter(({ grantId }) => grantId !== decision.grantId), decision],
  });
});

/** An actual-language label is a separate decision and never grants any use by itself. */
export const setDiscoveryLocalizedLabel = Effect.fn('Catalog.setDiscoveryLocalizedLabel')(function* setLabel(
  current: DiscoveryAuthoritySnapshot,
  input: typeof SetDiscoveryLocalizedLabelSchema.Type,
): Effect.fn.Return<DiscoveryAuthoritySnapshot, DiscoveryAuthorityInvalid | DiscoveryAuthorityStale> {
  const snapshot = yield* validateSnapshot(current);
  const change = yield* Schema.decodeUnknownEffect(SetDiscoveryLocalizedLabelSchema)(input, strict).pipe(
    Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: invalidChange })),
  );
  const { expectedRevision, ...decision } = change;
  const existing = snapshot.labels.find(({ labelId }) => labelId === decision.labelId);
  if ((existing?.revision ?? 0) !== expectedRevision) {
    return yield* new DiscoveryAuthorityStale({ actualRevision: existing?.revision ?? 0 });
  }
  if (
    decision.revision !== expectedRevision + 1 ||
    decision.tenantId !== snapshot.tenantId ||
    (existing !== undefined && labelKey(existing) !== labelKey(decision))
  ) {
    return yield* new DiscoveryAuthorityInvalid({ reason: invalidChange });
  }
  return yield* validateSnapshot({
    ...snapshot,
    labels: [...snapshot.labels.filter(({ labelId }) => labelId !== decision.labelId), decision],
  });
});
