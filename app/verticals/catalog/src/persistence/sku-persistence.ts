import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { codeHolderTargets, writeSellableStaffEntries } from '../services/catalog-sellable-staff-index.service.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';

import { normalizeSku } from '../../shared/domain/commercial-code.ts';
import type { SkuTarget } from '../../shared/domain/commercial-code.ts';
import type { CatalogSourceCorrelation } from '../../shared/domain/catalog-source-correlation.ts';
import { SkuTargetSchema } from '../../shared/actions/assign-sku.ts';
import type { CorrectSkuPayload } from '../../shared/actions/correct-sku.ts';
import { sourceRecordKey, sourceRecordsWhere } from './catalog-source-record-lookup.ts';
import { resolveEffectiveRevision } from './package-persistence.ts';
import { lockProductOfVariant } from './variant-product-lock.ts';
import {
  catalogSourceCorrelations,
  commercialSkuAssignmentRevisions,
  commercialSkuReservations,
  packageContentRevisions,
  packageDefinitions,
  packageOptionRoleRevisions,
  productVariants,
  productUnits,
  products,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
/* oxlint-disable effect-native/no-nullable-schema-field, effect-native/no-unbranded-identifier-schema -- Exact scope: internal Drizzle result identity. Evidence: package_definition_id is nullable by target kind and these owner-local strings never cross a decode boundary. Owner/tracking: Catalog #398. Remove when SKU target reads return the approved branded owner value object; expires: 2027-03-31. */
const ResolvedTargetSchema = Schema.Struct({
  packageDefinitionId: Schema.NullOr(Schema.String),
  productId: Schema.String,
  variantId: Schema.String,
});
/* oxlint-enable effect-native/no-nullable-schema-field, effect-native/no-unbranded-identifier-schema */
type ResolvedTarget = typeof ResolvedTargetSchema.Type;

const SkuTargetResolutionSchema = Schema.Union([
  Schema.TaggedStruct('RESOLVED', { target: ResolvedTargetSchema }),
  Schema.TaggedStruct('SUPERSEDED_SOURCE', {}),
  Schema.TaggedStruct('NOT_FOUND', { reason: Schema.Literals(['PACKAGE_OPTION_NOT_FOUND', 'VARIANT_NOT_FOUND']) }),
  Schema.TaggedStruct('INVALID_CURRENT', {
    reason: Schema.Literals([
      'CONTENT_NOT_ACTIVE',
      'PACKAGE_DEFINITION_NOT_ACTIVE',
      'PACKAGE_OPTION_NOT_ACTIVE',
      'PACKAGE_OPTION_NOT_INDEPENDENT',
      'PRODUCT_NOT_ACTIVE',
      'UNIT_NOT_ACTIVE',
      'VARIANT_NOT_ACTIVE',
    ]),
  }),
  Schema.TaggedStruct('INDETERMINATE', {
    reason: Schema.Literals([
      'CONTENT_PROOF_INCOMPLETE',
      'CURRENT_SNAPSHOT_CONTRADICTORY',
      'PRODUCT_PROOF_INCOMPLETE',
      'ROLE_PROOF_INCOMPLETE',
      'UNIT_PROOF_INCOMPLETE',
      'VARIANT_PROOF_INCOMPLETE',
    ]),
  }),
]);
type SkuTargetResolution = typeof SkuTargetResolutionSchema.Type;

const resolvedTarget = (target: ResolvedTarget): SkuTargetResolution => ({ _tag: 'RESOLVED', target });

/**
 * Who asks decides which Variant may take a code. A staff change needs an Active Product and an Active Variant. The
 * source route that created the Variant may also name a draft one (a DRAFT Product, a WORK_IN_PROGRESS Variant),
 * since an imported Product stays a draft. A Retired Product or Variant never takes a code.
 */
export const SkuTargetAdmissionSchema = Schema.Literals(['CURRENT', 'SOURCE_ROUTE']);
export type SkuTargetAdmission = typeof SkuTargetAdmissionSchema.Type;
export const variantSkuLifecycleRefusal = (
  admission: SkuTargetAdmission,
  productLifecycle: string,
  variantLifecycle: string,
): 'PRODUCT_NOT_ACTIVE' | 'VARIANT_NOT_ACTIVE' | undefined => {
  const admitted = (lifecycle: string, draft: string) =>
    lifecycle === 'ACTIVE' || (admission === 'SOURCE_ROUTE' && lifecycle === draft);
  if (!admitted(productLifecycle, 'DRAFT')) {
    return 'PRODUCT_NOT_ACTIVE';
  }
  return admitted(variantLifecycle, 'WORK_IN_PROGRESS') ? undefined : 'VARIANT_NOT_ACTIVE';
};

export interface SkuCurrentOptionSnapshot {
  readonly content: Pick<
    typeof packageContentRevisions.$inferSelect,
    'effectiveAt' | 'lifecycleState' | 'productId' | 'unitResourceType' | 'variantId'
  >;
  readonly contentRevision: number;
  readonly definition: Pick<
    typeof packageDefinitions.$inferSelect,
    | 'currentOptionRevision'
    | 'currentRevision'
    | 'lifecycleState'
    | 'optionState'
    | 'packageDefinitionId'
    | 'productId'
    | 'variantId'
  >;
  readonly effectiveContentRevision: number;
  readonly now: Date;
  readonly productLifecycle: string;
  readonly role: Pick<
    typeof packageOptionRoleRevisions.$inferSelect,
    | 'contentRevision'
    | 'effectiveAt'
    | 'independentlyRequested'
    | 'looseUnitsSubstitutable'
    | 'productId'
    | 'revision'
    | 'state'
    | 'variantId'
  >;
  readonly unitLifecycle: string;
  readonly variantLifecycle: string;
}

/* oxlint-disable eslint/complexity -- Exact scope: package-option Current proof. Evidence: every branch preserves a distinct revision, lifecycle, or requestability outcome required by #398 tests. Owner/tracking: Catalog #398. Remove when the proof is represented by an approved owner value object without flattening outcomes; expires: 2027-03-31. */
export const assessCurrentPackageOptionSnapshot = (snapshot: SkuCurrentOptionSnapshot): SkuTargetResolution => {
  const { content, definition, now, role } = snapshot;
  if (
    definition.currentRevision < 1 ||
    definition.currentOptionRevision < 1 ||
    snapshot.effectiveContentRevision < 1 ||
    snapshot.effectiveContentRevision > definition.currentRevision ||
    snapshot.contentRevision !== snapshot.effectiveContentRevision ||
    content.productId !== definition.productId ||
    content.variantId !== definition.variantId ||
    content.unitResourceType !== 'commerce.catalog.product-unit' ||
    role.revision !== definition.currentOptionRevision ||
    role.contentRevision !== snapshot.effectiveContentRevision ||
    role.productId !== definition.productId ||
    role.variantId !== definition.variantId ||
    content.effectiveAt.getTime() > now.getTime() ||
    role.effectiveAt.getTime() > now.getTime()
  ) {
    return { _tag: 'INDETERMINATE', reason: 'CURRENT_SNAPSHOT_CONTRADICTORY' };
  }
  if (definition.lifecycleState !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_DEFINITION_NOT_ACTIVE' };
  }
  if (definition.optionState !== 'ACTIVE' || role.state !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_OPTION_NOT_ACTIVE' };
  }
  if (content.lifecycleState !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'CONTENT_NOT_ACTIVE' };
  }
  if (!role.independentlyRequested || role.looseUnitsSubstitutable) {
    return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_OPTION_NOT_INDEPENDENT' };
  }
  if (snapshot.productLifecycle !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'PRODUCT_NOT_ACTIVE' };
  }
  if (snapshot.variantLifecycle !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'VARIANT_NOT_ACTIVE' };
  }
  if (snapshot.unitLifecycle !== 'ACTIVE') {
    return { _tag: 'INVALID_CURRENT', reason: 'UNIT_NOT_ACTIVE' };
  }
  return resolvedTarget({
    packageDefinitionId: definition.packageDefinitionId,
    productId: definition.productId,
    variantId: definition.variantId,
  });
};

export const currentPackageOptionSnapshotMatches = (snapshot: SkuCurrentOptionSnapshot): boolean =>
  Match.value(assessCurrentPackageOptionSnapshot(snapshot)).pipe(
    Match.tag('RESOLVED', () => true),
    Match.orElse(() => false),
  );
/* oxlint-enable eslint/complexity */

const invalidCurrentReason = (resolution: Extract<SkuTargetResolution, { _tag: 'INVALID_CURRENT' }>): string =>
  Match.value(resolution.reason).pipe(
    Match.when('CONTENT_NOT_ACTIVE', () => 'Package Option effective content is not Active'),
    Match.when('PACKAGE_DEFINITION_NOT_ACTIVE', () => 'Package Definition is not Active'),
    Match.when('PACKAGE_OPTION_NOT_ACTIVE', () => 'Package Option role is not Active'),
    Match.when('PACKAGE_OPTION_NOT_INDEPENDENT', () => 'Package Option is not independently requestable'),
    Match.when('PRODUCT_NOT_ACTIVE', () => 'Product is not Active'),
    Match.when('UNIT_NOT_ACTIVE', () => 'Product Unit is not Active'),
    Match.when('VARIANT_NOT_ACTIVE', () => 'Variant is not Active'),
    Match.exhaustive,
  );

export class SkuPersistenceUnavailable extends Schema.TaggedError<SkuPersistenceUnavailable>()(
  'SkuPersistenceUnavailable',
  { code: Schema.Literal('sku_persistence_unavailable'), reason: Schema.String },
) {}

export interface SkuChangeInput {
  readonly actionInvocationId: string;
  readonly code: string;
  readonly evidenceRefs: readonly string[];
  /** Zero means this is a new tenant-wide reservation. */
  readonly expectedRevision: number;
  readonly principalId: string;
  readonly reason: string;
  readonly target: SkuTarget;
}

export interface SkuCorrectionInput extends SkuChangeInput {
  /** The original mistaken target is preserved in the preceding revision. */
  readonly previousTarget: SkuTarget;
  readonly sourceContinuation?: NonNullable<CorrectSkuPayload['sourceContinuation']>;
}

export interface SkuRenameInput extends SkuChangeInput {
  readonly oldCode: string;
}

const SkuChangeOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('applied', { revision: Schema.Int }),
  /** The source sent the code the Variant already holds: nothing is written. */
  Schema.TaggedStruct('unchanged', { revision: Schema.Int }),
  Schema.TaggedStruct('conflict', {}),
  Schema.TaggedStruct('invalid', { reason: Schema.String }),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('stale', { actualRevision: Schema.Int }),
]);
export type SkuChangeOutcome = typeof SkuChangeOutcomeSchema.Type;

type SkuReservation = Pick<
  typeof commercialSkuReservations.$inferSelect,
  'currentRevision' | 'displayCode' | 'normalizedCode' | 'packageDefinitionId' | 'state' | 'tenantId' | 'variantId'
>;
type SkuRevision = Pick<
  typeof commercialSkuAssignmentRevisions.$inferSelect,
  'normalizedCode' | 'packageDefinitionId' | 'revision' | 'state' | 'tenantId' | 'variantId'
>;

const SkuLookupOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('found', {
    displayCode: Schema.String,
    revision: Schema.Int,
    state: Schema.Literals(['CURRENT', 'HISTORICAL']),
    target: SkuTargetSchema,
  }),
  Schema.TaggedStruct('ambiguous', {}),
  Schema.TaggedStruct('not_found', {}),
  Schema.TaggedStruct('invalid', {}),
]);
export type SkuLookupOutcome = typeof SkuLookupOutcomeSchema.Type;

const validSkuLookupCode = (normalizedCode: string): boolean =>
  normalizedCode.length > 0 && normalizedCode.length <= 240;

const unavailable = (cause?: unknown): SkuPersistenceUnavailable => {
  const failure = new SkuPersistenceUnavailable({
    code: 'sku_persistence_unavailable',
    reason: 'Authoritative SKU target or persistence is unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** A bare code cannot disambiguate pre-correction occurrences without source/time context. */
export const assessSkuLookupSnapshot = (
  tenantId: string,
  code: string,
  reservation: SkuReservation | undefined,
  revisions: readonly SkuRevision[],
): SkuLookupOutcome | SkuPersistenceUnavailable => {
  const normalizedCode = normalizeSku(code);
  if (!validSkuLookupCode(normalizedCode)) {
    return { _tag: 'invalid' };
  }
  if (reservation === undefined) {
    return revisions.length === 0 ? { _tag: 'not_found' } : unavailable();
  }
  if (
    reservation.tenantId !== tenantId ||
    reservation.normalizedCode !== normalizedCode ||
    revisions.length === 0 ||
    revisions.some((revision) => revision.tenantId !== tenantId || revision.normalizedCode !== normalizedCode)
  ) {
    return unavailable();
  }
  if (reservation.state === 'UNRESOLVED') {
    return { _tag: 'ambiguous' };
  }
  if (reservation.state !== 'CURRENT' && reservation.state !== 'HISTORICAL') {
    return unavailable();
  }
  const [latest] = revisions;
  if (
    latest === undefined ||
    latest.revision !== reservation.currentRevision ||
    latest.state !== reservation.state ||
    latest.variantId !== reservation.variantId ||
    latest.packageDefinitionId !== reservation.packageDefinitionId ||
    revisions.length !== reservation.currentRevision ||
    revisions.some((revision) => revision.revision < 1 || revision.revision > reservation.currentRevision)
  ) {
    return unavailable();
  }
  if (
    revisions.some(
      (revision) =>
        revision.variantId !== reservation.variantId ||
        revision.packageDefinitionId !== reservation.packageDefinitionId,
    )
  ) {
    return { _tag: 'ambiguous' };
  }
  const target: SkuTarget =
    reservation.packageDefinitionId === null
      ? { kind: 'VARIANT', tenantId, variantId: reservation.variantId }
      : { kind: 'PACKAGE_OPTION', packageDefinitionId: reservation.packageDefinitionId, tenantId };
  return {
    _tag: 'found',
    displayCode: reservation.displayCode,
    revision: reservation.currentRevision,
    state: reservation.state,
    target,
  };
};

export const validSkuChangeInput = (input: SkuChangeInput, tenantId: string): boolean =>
  input.target.tenantId === tenantId &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.actionInvocationId) &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.principalId) &&
  (input.target.kind === 'VARIANT'
    ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.target.variantId)
    : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.target.packageDefinitionId)) &&
  Number.isSafeInteger(input.expectedRevision) &&
  input.expectedRevision >= 0 &&
  normalizeSku(input.code).length > 0 &&
  normalizeSku(input.code).length <= 240 &&
  input.reason === input.reason.trim() &&
  input.reason.length > 0 &&
  input.reason.length <= 1000 &&
  input.evidenceRefs.length > 0 &&
  input.evidenceRefs.every((ref) => ref.length > 0 && ref.length <= 300 && ref === ref.trim());

const sameEvidence = (row: typeof commercialSkuAssignmentRevisions.$inferSelect, input: SkuChangeInput) =>
  row.reason === input.reason &&
  row.evidenceRefs.length === input.evidenceRefs.length &&
  row.evidenceRefs.every((ref, index) => ref === input.evidenceRefs[index]);

const sameTarget = (row: typeof commercialSkuReservations.$inferSelect, target: SkuTarget) =>
  target.kind === 'VARIANT'
    ? row.variantId === target.variantId && row.packageDefinitionId === null
    : row.packageDefinitionId === target.packageDefinitionId;

const unchangedCorrection = (row: typeof commercialSkuReservations.$inferSelect, input: SkuCorrectionInput) =>
  sameTarget(row, input.target) && row.displayCode === input.code;

type SourceBinding = typeof catalogSourceCorrelations.$inferSelect;
const sameSourceRoute = (left: SourceBinding, right: SourceBinding) =>
  left.issuerId === right.issuerId &&
  left.routeScope === right.routeScope &&
  left.recordNamespace === right.recordNamespace &&
  left.actingPrincipalId === right.actingPrincipalId;

const soleSource = (rows: readonly SourceBinding[], variantId: string, recordId: string) => {
  const product = rows.find((row) => row.variantId === variantId && row.entityKind === 'PRODUCT');
  const variant = rows.find((row) => row.variantId === variantId && row.entityKind === 'VARIANT');
  return product !== undefined && variant?.recordId === recordId && sameSourceRoute(product, variant)
    ? variant
    : undefined;
};

/** A staff correction is not a merger by SKU: prove both exact, single-item source bindings under the same owner. */
const sourcePair = Effect.fn('SkuPersistence.sourcePair')(function* sourcePair(
  transaction: ScopedTransaction,
  tenantId: string,
  input: SkuCorrectionInput,
) {
  const { previousTarget, sourceContinuation, target } = input;
  if (sourceContinuation === undefined || previousTarget.kind !== 'VARIANT' || target.kind !== 'VARIANT') {
    return null;
  }
  const variantIds = [previousTarget.variantId, target.variantId];
  // Serialize rekeys in either direction and exclude a concurrent new Variant before assessing cardinality.
  const parents = yield* transaction
    .select({ id: products.productId })
    .from(products)
    .where(
      and(
        eq(products.tenantId, tenantId),
        inArray(
          products.productId,
          transaction
            .select({ id: productVariants.productId })
            .from(productVariants)
            .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.variantId, variantIds))),
        ),
      ),
    )
    .orderBy(asc(products.productId))
    .for('update')
    .pipe(Effect.mapError(unavailable));
  if (parents.length !== 2) {
    return null;
  }
  const productIds = parents.map(({ id }) => id);
  const variants = yield* transaction
    .select({ id: productVariants.variantId })
    .from(productVariants)
    .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.productId, productIds)))
    .orderBy(asc(productVariants.variantId))
    .for('update')
    .limit(3)
    .pipe(Effect.mapError(unavailable));
  if (variants.length !== 2) {
    return null;
  }
  const rows = yield* transaction
    .select()
    .from(catalogSourceCorrelations)
    .where(
      and(eq(catalogSourceCorrelations.tenantId, tenantId), inArray(catalogSourceCorrelations.productId, productIds)),
    )
    .limit(5)
    .pipe(Effect.mapError(unavailable));
  const previous = soleSource(rows, previousTarget.variantId, sourceContinuation.previousRecordId);
  const next = soleSource(rows, target.variantId, sourceContinuation.recordId);
  return rows.length === 4 && previous !== undefined && next !== undefined && sameSourceRoute(previous, next)
    ? { next, previous }
    : null;
});

type SourcePair = NonNullable<Effect.Success<ReturnType<typeof sourcePair>>>;
const continuationOf = Effect.fn('SkuPersistence.continuation')(function* continuationOf(
  transaction: ScopedTransaction,
  pair: SourcePair,
) {
  const { next, previous } = pair;
  const history = commercialSkuAssignmentRevisions;
  const ids = [previous.variantId, next.variantId];
  const links = yield* transaction
    .select({ root: history.sourceRootProductId, variantId: history.variantId })
    .from(history)
    .where(
      and(
        eq(history.tenantId, previous.tenantId),
        isNotNull(history.previousSourceVariantId),
        or(inArray(history.variantId, ids), inArray(history.previousSourceVariantId, ids)),
      ),
    )
    .pipe(Effect.mapError(unavailable));
  // Only a terminal record may be continued, and only to a new one. Never fork, join or reverse a chain.
  if (links.some((link) => link.variantId !== previous.variantId)) {
    return null;
  }
  return {
    previousSourceProductId: previous.productId,
    previousSourceVariantId: previous.variantId,
    sourceRootProductId: links[0]?.root ?? previous.productId,
  };
});

const retainedSkuMatches = (
  input: SkuCorrectionInput,
  current: Pick<SkuReservation, 'displayCode' | 'currentRevision'> | undefined,
) => {
  const keep = input.sourceContinuation?.keepTargetSku;
  return keep === undefined
    ? current === undefined
    : current?.displayCode === keep.code && current.currentRevision === keep.expectedRevision;
};

const replayCorrection = (
  priorInvocation: typeof commercialSkuAssignmentRevisions.$inferSelect,
  input: SkuCorrectionInput,
  pair: SourcePair | undefined,
  target: ResolvedTarget,
) =>
  priorInvocation.changeKind === 'CORRECT' &&
  priorInvocation.normalizedCode === normalizeSku(input.code) &&
  priorInvocation.displayCode === input.code &&
  priorInvocation.revision === input.expectedRevision + 1 &&
  priorInvocation.previousSourceVariantId === (pair?.previous.variantId ?? null) &&
  priorInvocation.state === (input.sourceContinuation?.keepTargetSku === undefined ? 'CURRENT' : 'HISTORICAL') &&
  priorInvocation.variantId === target.variantId &&
  priorInvocation.packageDefinitionId === target.packageDefinitionId &&
  priorInvocation.actingPrincipalId === input.principalId &&
  sameEvidence(priorInvocation, input)
    ? ({ _tag: 'applied', revision: priorInvocation.revision } as const)
    : ({ _tag: 'conflict' } as const);

const checkedPrevious = (
  existing: typeof commercialSkuReservations.$inferSelect | undefined,
  input: SkuCorrectionInput,
) => {
  if (existing === undefined) {
    return { outcome: { _tag: 'not_found' } as const };
  }
  if (existing.currentRevision !== input.expectedRevision) {
    return { outcome: { _tag: 'stale', actualRevision: existing.currentRevision } as const };
  }
  if (
    !sameTarget(existing, input.previousTarget) ||
    existing.state !== 'CURRENT' ||
    (input.sourceContinuation !== undefined && existing.displayCode !== input.code)
  ) {
    return { outcome: { _tag: 'conflict' } as const };
  }
  if (unchangedCorrection(existing, input)) {
    return {
      outcome: { _tag: 'invalid', reason: 'Correction requires a changed exact target or display code' } as const,
    };
  }
  return { reservation: existing };
};

const currentSkuColumns = {
  currentRevision: commercialSkuReservations.currentRevision,
  displayCode: commercialSkuReservations.displayCode,
  normalizedCode: commercialSkuReservations.normalizedCode,
};
type CurrentSku = Pick<SkuReservation, keyof typeof currentSkuColumns>;

/** Core owns the transaction and permissions. This owner service cannot open or commit one. */
export const skuPersistenceForScope = (transaction: ScopedTransaction, scope: OperationalScope) => {
  const { tenantId } = scope;
  const reservationWhere = (normalizedCode: string) =>
    and(eq(commercialSkuReservations.tenantId, tenantId), eq(commercialSkuReservations.normalizedCode, normalizedCode));
  const lookup = Effect.fn('SkuPersistence.lookup')(function* lookup(code: string) {
    const normalizedCode = normalizeSku(code);
    if (!validSkuLookupCode(normalizedCode)) {
      return { _tag: 'invalid' } as const;
    }
    const [reservations, revisions] = yield* Effect.all(
      [
        transaction
          .select({
            currentRevision: commercialSkuReservations.currentRevision,
            displayCode: commercialSkuReservations.displayCode,
            normalizedCode: commercialSkuReservations.normalizedCode,
            packageDefinitionId: commercialSkuReservations.packageDefinitionId,
            state: commercialSkuReservations.state,
            tenantId: commercialSkuReservations.tenantId,
            variantId: commercialSkuReservations.variantId,
          })
          .from(commercialSkuReservations)
          .where(reservationWhere(normalizedCode))
          .limit(2),
        transaction
          .select({
            normalizedCode: commercialSkuAssignmentRevisions.normalizedCode,
            packageDefinitionId: commercialSkuAssignmentRevisions.packageDefinitionId,
            revision: commercialSkuAssignmentRevisions.revision,
            state: commercialSkuAssignmentRevisions.state,
            tenantId: commercialSkuAssignmentRevisions.tenantId,
            variantId: commercialSkuAssignmentRevisions.variantId,
          })
          .from(commercialSkuAssignmentRevisions)
          .where(
            and(
              eq(commercialSkuAssignmentRevisions.tenantId, tenantId),
              eq(commercialSkuAssignmentRevisions.normalizedCode, normalizedCode),
            ),
          )
          .orderBy(desc(commercialSkuAssignmentRevisions.revision)),
      ],
      { concurrency: 1 },
    ).pipe(Effect.mapError(unavailable));
    if (reservations.length > 1) {
      return { _tag: 'ambiguous' } as const;
    }
    const outcome = assessSkuLookupSnapshot(tenantId, code, reservations[0], revisions);
    return Schema.is(SkuPersistenceUnavailable)(outcome) ? yield* outcome : outcome;
  });
  const readInvocation = (actionInvocationId: string, normalizedCode: string) =>
    transaction
      .select()
      .from(commercialSkuAssignmentRevisions)
      .where(
        and(
          eq(commercialSkuAssignmentRevisions.tenantId, tenantId),
          eq(commercialSkuAssignmentRevisions.actionInvocationId, actionInvocationId),
          eq(commercialSkuAssignmentRevisions.normalizedCode, normalizedCode),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
  const readAnyInvocation = (actionInvocationId: string) =>
    transaction
      .select()
      .from(commercialSkuAssignmentRevisions)
      .where(
        and(
          eq(commercialSkuAssignmentRevisions.tenantId, tenantId),
          eq(commercialSkuAssignmentRevisions.actionInvocationId, actionInvocationId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
  /* oxlint-disable eslint/complexity -- Exact scope: authoritative SKU target resolution. Evidence: focused #398 outcome tests require separate missing, invalid, and indeterminate branches. Owner/tracking: Catalog #398. Remove when Variant and Package Option expose one approved typed Current-read contract; expires: 2027-03-31. */
  const resolveTarget = Effect.fn('SkuPersistence.resolveTarget')(function* resolveTarget(
    target: SkuTarget,
    admission: SkuTargetAdmission,
  ) {
    if (target.kind === 'PACKAGE_OPTION') {
      const [definition] = yield* transaction
        .select()
        .from(packageDefinitions)
        .where(
          and(
            eq(packageDefinitions.tenantId, tenantId),
            eq(packageDefinitions.packageDefinitionId, target.packageDefinitionId),
          ),
        )
        .for('update')
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (definition === undefined) {
        return { _tag: 'NOT_FOUND', reason: 'PACKAGE_OPTION_NOT_FOUND' } as const;
      }
      if (definition.lifecycleState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_DEFINITION_NOT_ACTIVE' } as const;
      }
      if (definition.optionState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_OPTION_NOT_ACTIVE' } as const;
      }
      const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
      const [contents, [role], [product], [variant]] = yield* Effect.all(
        [
          transaction
            .select()
            .from(packageContentRevisions)
            .where(
              and(
                eq(packageContentRevisions.tenantId, tenantId),
                eq(packageContentRevisions.packageDefinitionId, definition.packageDefinitionId),
              ),
            )
            .for('update'),
          transaction
            .select()
            .from(packageOptionRoleRevisions)
            .where(
              and(
                eq(packageOptionRoleRevisions.tenantId, tenantId),
                eq(packageOptionRoleRevisions.packageDefinitionId, definition.packageDefinitionId),
                eq(packageOptionRoleRevisions.revision, definition.currentOptionRevision),
              ),
            )
            .for('update')
            .limit(1),
          // The Product before its Variant, as every write that needs both rows locks them.
          lockProductOfVariant(transaction, tenantId, definition.variantId),
          transaction
            .select()
            .from(productVariants)
            .where(
              and(
                eq(productVariants.tenantId, tenantId),
                eq(productVariants.productId, definition.productId),
                eq(productVariants.variantId, definition.variantId),
              ),
            )
            .for('update')
            .limit(1),
        ] as const,
        { concurrency: 1 },
      ).pipe(Effect.mapError(unavailable));
      const effective = resolveEffectiveRevision(contents, now);
      const effectiveRevision = Match.value(effective).pipe(
        Match.tag('resolved', (resolved) => resolved.revision),
        Match.tag('invalid', () => null),
        Match.exhaustive,
      );
      const content = contents.find((row) => row.revision === effectiveRevision);
      if (content === undefined || contents.length !== definition.currentRevision) {
        return { _tag: 'INDETERMINATE', reason: 'CONTENT_PROOF_INCOMPLETE' } as const;
      }
      if (role === undefined) {
        return { _tag: 'INDETERMINATE', reason: 'ROLE_PROOF_INCOMPLETE' } as const;
      }
      if (variant === undefined) {
        return { _tag: 'INDETERMINATE', reason: 'VARIANT_PROOF_INCOMPLETE' } as const;
      }
      if (product === undefined) {
        return { _tag: 'INDETERMINATE', reason: 'PRODUCT_PROOF_INCOMPLETE' } as const;
      }
      if (content.lifecycleState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'CONTENT_NOT_ACTIVE' } as const;
      }
      if (role.state !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_OPTION_NOT_ACTIVE' } as const;
      }
      if (!role.independentlyRequested || role.looseUnitsSubstitutable) {
        return { _tag: 'INVALID_CURRENT', reason: 'PACKAGE_OPTION_NOT_INDEPENDENT' } as const;
      }
      if (product.lifecycleState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'PRODUCT_NOT_ACTIVE' } as const;
      }
      if (variant.lifecycleState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'VARIANT_NOT_ACTIVE' } as const;
      }
      const [unit] = yield* transaction
        .select()
        .from(productUnits)
        .where(and(eq(productUnits.tenantId, tenantId), eq(productUnits.unitId, content.unitResourceId)))
        .for('update')
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (unit === undefined) {
        return { _tag: 'INDETERMINATE', reason: 'UNIT_PROOF_INCOMPLETE' } as const;
      }
      if (unit.lifecycleState !== 'ACTIVE') {
        return { _tag: 'INVALID_CURRENT', reason: 'UNIT_NOT_ACTIVE' } as const;
      }
      return assessCurrentPackageOptionSnapshot({
        content,
        contentRevision: content.revision,
        definition,
        effectiveContentRevision: effectiveRevision ?? 0,
        now,
        productLifecycle: product.lifecycleState,
        role,
        unitLifecycle: unit.lifecycleState,
        variantLifecycle: variant.lifecycleState,
      });
    }
    const [variant] = yield* transaction
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.tenantId, tenantId), eq(productVariants.variantId, target.variantId)))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (variant === undefined) {
      return { _tag: 'NOT_FOUND', reason: 'VARIANT_NOT_FOUND' } as const;
    }
    // After taking the Variant lock, even a racing import sees the handover and cannot revive its old source.
    const [product] = yield* transaction
      .select({ lifecycleState: products.lifecycleState, successor: commercialSkuAssignmentRevisions.variantId })
      .from(products)
      .leftJoin(
        commercialSkuAssignmentRevisions,
        and(
          eq(commercialSkuAssignmentRevisions.tenantId, products.tenantId),
          eq(commercialSkuAssignmentRevisions.previousSourceVariantId, variant.variantId),
        ),
      )
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, variant.productId)))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (product === undefined) {
      return { _tag: 'INDETERMINATE', reason: 'PRODUCT_PROOF_INCOMPLETE' } as const;
    }
    if (admission === 'SOURCE_ROUTE' && product.successor !== null) {
      return { _tag: 'SUPERSEDED_SOURCE' } as const;
    }
    const refusal = variantSkuLifecycleRefusal(admission, product.lifecycleState, variant.lifecycleState);
    if (refusal !== undefined) {
      return { _tag: 'INVALID_CURRENT', reason: refusal } as const;
    }
    return resolvedTarget({
      packageDefinitionId: null,
      productId: variant.productId,
      variantId: variant.variantId,
    });
  });
  /* oxlint-enable eslint/complexity */
  /**
   * The Current code of each Variant as `readSourcesAhead` found it, or that there is none, by the id PostgreSQL writes.
   * It is true until a command of the same call may change the Variant's code, and is forgotten before that one starts.
   */
  const currentAhead = new Map<string, CurrentSku | undefined>();
  const forgetCurrentSku = (target: SkuTarget) =>
    Effect.sync(() => target.kind === 'VARIANT' && currentAhead.delete(target.variantId.toLowerCase()));
  /** Every change of a code resolves its target here first, whoever asks for it. */
  const resolveChangeTarget = (target: SkuTarget, admission: SkuTargetAdmission = 'CURRENT') =>
    forgetCurrentSku(target).pipe(
      Effect.andThen(resolveTarget(target, admission)),
      Effect.flatMap((resolution) =>
        Match.value(resolution).pipe(
          Match.tag('RESOLVED', ({ target: resolvedValue }) => Effect.succeed({ target: resolvedValue })),
          Match.tag('SUPERSEDED_SOURCE', () =>
            Effect.succeed({ outcome: { _tag: 'conflict' as const }, target: null }),
          ),
          Match.tag('NOT_FOUND', () => Effect.succeed({ outcome: { _tag: 'not_found' as const }, target: null })),
          Match.tag('INVALID_CURRENT', (invalid) =>
            Effect.succeed({
              outcome: { _tag: 'invalid' as const, reason: invalidCurrentReason(invalid) },
              target: null,
            }),
          ),
          Match.tag('INDETERMINATE', () => Effect.fail(unavailable())),
          Match.exhaustive,
        ),
      ),
    );
  const appendRevision = (
    input: SkuChangeInput,
    target: ResolvedTarget,
    revision: number,
    changeKind: string,
    now: Date,
    code = input.code,
    state = 'CURRENT',
    continuation?: NonNullable<Effect.Success<ReturnType<typeof continuationOf>>>,
  ) =>
    transaction.insert(commercialSkuAssignmentRevisions).values({
      ...continuation,
      actingPrincipalId: input.principalId,
      actionInvocationId: input.actionInvocationId,
      changeKind,
      displayCode: code,
      effectiveAt: now,
      evidenceRefs: [...input.evidenceRefs],
      normalizedCode: normalizeSku(code),
      packageDefinitionId: target.packageDefinitionId,
      productId: target.productId,
      reason: input.reason,
      revision,
      state,
      tenantId,
      variantId: target.variantId,
    });

  const assign = Effect.fn('SkuPersistence.assign')(function* assign(
    input: SkuChangeInput,
    admission: SkuTargetAdmission = 'CURRENT',
  ) {
    if (!validSkuChangeInput(input, tenantId) || input.expectedRevision !== 0) {
      return { _tag: 'invalid', reason: 'Invalid SKU assignment or initial revision' } as const;
    }
    const targetDecision = yield* resolveChangeTarget(input.target, admission);
    const { target } = targetDecision;
    if (target === null) {
      return targetDecision.outcome;
    }
    const [priorInvocation] = yield* readAnyInvocation(input.actionInvocationId);
    if (priorInvocation !== undefined) {
      return priorInvocation.changeKind === 'ASSIGN' &&
        priorInvocation.normalizedCode === normalizeSku(input.code) &&
        priorInvocation.displayCode === input.code &&
        priorInvocation.variantId === target.variantId &&
        priorInvocation.packageDefinitionId === target.packageDefinitionId &&
        priorInvocation.actingPrincipalId === input.principalId &&
        sameEvidence(priorInvocation, input)
        ? ({ _tag: 'applied', revision: priorInvocation.revision } as const)
        : ({ _tag: 'conflict' } as const);
    }
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    // The unique keys refuse a code that is already reserved and a target that already holds a current code; a code
    // another transaction is reserving is waited for.
    const [inserted] = yield* transaction
      .insert(commercialSkuReservations)
      .values({
        currentRevision: 1,
        displayCode: input.code,
        normalizedCode: normalizeSku(input.code),
        packageDefinitionId: target.packageDefinitionId,
        productId: target.productId,
        state: 'CURRENT',
        tenantId,
        updatedAt: now,
        variantId: target.variantId,
      })
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (inserted === undefined) {
      return { _tag: 'conflict' } as const;
    }
    yield* appendRevision(input, target, 1, 'ASSIGN', now).pipe(Effect.mapError(unavailable));
    // The record the SKU now names changes its staff search entry in this same transaction.
    yield* writeSellableStaffEntries(transaction, scope, codeHolderTargets([target]), unavailable);
    return { _tag: 'applied', revision: 1 } as const;
  });

  const correct = Effect.fn('SkuPersistence.correct')(function* correct(input: SkuCorrectionInput) {
    if (
      !validSkuChangeInput(input, tenantId) ||
      input.expectedRevision < 1 ||
      input.previousTarget.tenantId !== tenantId
    ) {
      return { _tag: 'invalid', reason: 'Invalid documented SKU correction' } as const;
    }
    // A correction takes the code from one record and gives it to another.
    yield* forgetCurrentSku(input.previousTarget);
    const pair = input.sourceContinuation === undefined ? undefined : yield* sourcePair(transaction, tenantId, input);
    if (pair === null) {
      return { _tag: 'conflict' } as const;
    }
    const targetDecision = yield* resolveChangeTarget(input.target);
    const { target } = targetDecision;
    if (target === null) {
      return targetDecision.outcome;
    }
    const [priorInvocation] = yield* readAnyInvocation(input.actionInvocationId);
    if (priorInvocation !== undefined) {
      return replayCorrection(priorInvocation, input, pair, target);
    }
    const [reservation] = yield* transaction
      .select()
      .from(commercialSkuReservations)
      .where(reservationWhere(normalizeSku(input.code)))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const previous = checkedPrevious(reservation, input);
    if (previous.reservation === undefined) {
      return previous.outcome;
    }
    const existing = previous.reservation;
    // The reservation being corrected is the expected Current row for a display-only correction.
    const [targetCurrent] = yield* transaction
      .select({
        currentRevision: commercialSkuReservations.currentRevision,
        displayCode: commercialSkuReservations.displayCode,
      })
      .from(commercialSkuReservations)
      .where(
        and(
          eq(commercialSkuReservations.tenantId, tenantId),
          ...(target.packageDefinitionId === null
            ? [
                eq(commercialSkuReservations.variantId, target.variantId),
                isNull(commercialSkuReservations.packageDefinitionId),
              ]
            : [eq(commercialSkuReservations.packageDefinitionId, target.packageDefinitionId)]),
          ne(commercialSkuReservations.normalizedCode, normalizeSku(input.code)),
          eq(commercialSkuReservations.state, 'CURRENT'),
        ),
      )
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (!retainedSkuMatches(input, targetCurrent)) {
      return { _tag: 'conflict' } as const;
    }
    const continuation = pair === undefined ? undefined : yield* continuationOf(transaction, pair);
    if (continuation === null) {
      return { _tag: 'conflict' } as const;
    }
    const state = targetCurrent === undefined ? 'CURRENT' : 'HISTORICAL';
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    const [updated] = yield* transaction
      .update(commercialSkuReservations)
      .set({
        currentRevision: existing.currentRevision + 1,
        displayCode: input.code,
        packageDefinitionId: target.packageDefinitionId,
        productId: target.productId,
        state,
        updatedAt: now,
        variantId: target.variantId,
      })
      .where(
        and(
          reservationWhere(normalizeSku(input.code)),
          eq(commercialSkuReservations.currentRevision, input.expectedRevision),
        ),
      )
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (updated === undefined) {
      return { _tag: 'stale', actualRevision: existing.currentRevision } as const;
    }
    yield* appendRevision(input, target, updated.currentRevision, 'CORRECT', now, input.code, state, continuation).pipe(
      Effect.mapError(unavailable),
    );
    // The records the SKU named before and names now change their staff search entries in this same transaction.
    yield* writeSellableStaffEntries(transaction, scope, codeHolderTargets([existing, target]), unavailable);
    return { _tag: 'applied', revision: updated.currentRevision } as const;
  });

  /* oxlint-disable eslint/complexity -- One transaction coordinates two reservations, CAS, and two append-only revisions. expires: 2027-03-31. */
  const rename = Effect.fn('SkuPersistence.rename')(function* rename(
    input: SkuRenameInput,
    admission: SkuTargetAdmission = 'CURRENT',
  ) {
    const oldNormalized = normalizeSku(input.oldCode);
    const newNormalized = normalizeSku(input.code);
    if (
      !validSkuChangeInput(input, tenantId) ||
      input.expectedRevision < 1 ||
      oldNormalized.length === 0 ||
      oldNormalized === newNormalized
    ) {
      return { _tag: 'invalid', reason: 'Invalid SKU rename or unchanged comparison code' } as const;
    }
    const targetDecision = yield* resolveChangeTarget(input.target, admission);
    const { target } = targetDecision;
    if (target === null) {
      return targetDecision.outcome;
    }
    const [anyInvocation] = yield* readAnyInvocation(input.actionInvocationId);
    if (anyInvocation !== undefined) {
      const [[newRevision], [oldRevision]] = yield* Effect.all(
        [
          readInvocation(input.actionInvocationId, newNormalized),
          readInvocation(input.actionInvocationId, oldNormalized),
        ],
        { concurrency: 2 },
      );
      return newRevision?.changeKind === 'RENAME' &&
        oldRevision?.changeKind === 'RENAME' &&
        newRevision.displayCode === input.code &&
        oldRevision.normalizedCode === oldNormalized &&
        newRevision.variantId === target.variantId &&
        oldRevision.variantId === target.variantId &&
        newRevision.packageDefinitionId === target.packageDefinitionId &&
        oldRevision.packageDefinitionId === target.packageDefinitionId &&
        newRevision.actingPrincipalId === input.principalId &&
        sameEvidence(newRevision, input) &&
        sameEvidence(oldRevision, input)
        ? ({ _tag: 'applied', revision: newRevision.revision } as const)
        : ({ _tag: 'conflict' } as const);
    }
    const [old] = yield* transaction
      .select()
      .from(commercialSkuReservations)
      .where(reservationWhere(oldNormalized))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (old === undefined) {
      return { _tag: 'not_found' } as const;
    }
    if (old.currentRevision !== input.expectedRevision) {
      return { _tag: 'stale', actualRevision: old.currentRevision } as const;
    }
    if (!sameTarget(old, input.target) || old.state !== 'CURRENT') {
      return { _tag: 'conflict' } as const;
    }
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    // Reserve the new code before changing the old one. A concurrent claimant
    // loses at the tenant-wide PK, leaving this transaction without partial changes.
    const [newReservation] = yield* transaction
      .insert(commercialSkuReservations)
      .values({
        currentRevision: 1,
        displayCode: input.code,
        normalizedCode: newNormalized,
        packageDefinitionId: target.packageDefinitionId,
        productId: target.productId,
        state: 'HISTORICAL',
        tenantId,
        updatedAt: now,
        variantId: target.variantId,
      })
      .onConflictDoNothing()
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (newReservation === undefined) {
      return { _tag: 'conflict' } as const;
    }
    const [oldHistorical] = yield* transaction
      .update(commercialSkuReservations)
      .set({ currentRevision: old.currentRevision + 1, state: 'HISTORICAL', updatedAt: now })
      .where(
        and(reservationWhere(oldNormalized), eq(commercialSkuReservations.currentRevision, input.expectedRevision)),
      )
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (oldHistorical === undefined) {
      return yield* unavailable();
    }
    const [newCurrent] = yield* transaction
      .update(commercialSkuReservations)
      .set({ state: 'CURRENT', updatedAt: now })
      .where(reservationWhere(newNormalized))
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (newCurrent === undefined) {
      return yield* unavailable();
    }
    yield* appendRevision(
      input,
      target,
      oldHistorical.currentRevision,
      'RENAME',
      now,
      old.displayCode,
      'HISTORICAL',
    ).pipe(Effect.mapError(unavailable));
    yield* appendRevision(input, target, 1, 'RENAME', now).pipe(Effect.mapError(unavailable));
    // The renamed record's staff search entry shows the new SKU from this same transaction.
    yield* writeSellableStaffEntries(transaction, scope, codeHolderTargets([target]), unavailable);
    return { _tag: 'applied', revision: 1 } as const;
  });
  /* oxlint-enable eslint/complexity */

  const sourceRecordColumns = {
    actingPrincipalId: catalogSourceCorrelations.actingPrincipalId,
    variantId: catalogSourceCorrelations.variantId,
  };
  type SourceRecordOwner = Pick<typeof catalogSourceCorrelations.$inferSelect, keyof typeof sourceRecordColumns>;
  /** What `readSourcesAhead` found of each source record, or that there is none. */
  const recordsAhead = new Map<string, SourceRecordOwner | undefined>();
  /**
   * Reads what several `assignFromSource` commands ask before they lock anything, in two statements. A source record is
   * never changed. A Current code serves the first command of its Variant only, because that one may change it, with a
   * source or without one. No other call changes either meanwhile: every governed write holds the Tenant row until it
   * commits.
   */
  const readSources = Effect.fn('SkuPersistence.readSourcesAhead')(function* readSources(
    named: readonly {
      readonly key: string;
      readonly source: CatalogSourceCorrelation;
      readonly variantId: string;
    }[],
  ) {
    const variantIds = [...new Set(named.map(({ variantId }) => variantId))];
    const [records, reservations] = yield* Effect.all(
      [
        transaction
          .select({
            ...sourceRecordColumns,
            issuerId: catalogSourceCorrelations.issuerId,
            recordId: catalogSourceCorrelations.recordId,
            recordNamespace: catalogSourceCorrelations.recordNamespace,
            routeScope: catalogSourceCorrelations.routeScope,
          })
          .from(catalogSourceCorrelations)
          .where(
            sourceRecordsWhere(
              tenantId,
              'VARIANT',
              named.map(({ source }) => source),
            ),
          ),
        transaction
          .select({ ...currentSkuColumns, variantId: commercialSkuReservations.variantId })
          .from(commercialSkuReservations)
          .where(
            and(
              eq(commercialSkuReservations.tenantId, tenantId),
              inArray(commercialSkuReservations.variantId, variantIds),
              isNull(commercialSkuReservations.packageDefinitionId),
              eq(commercialSkuReservations.state, 'CURRENT'),
            ),
          ),
      ],
      { concurrency: 1 },
    ).pipe(Effect.mapError(unavailable));
    const recordByKey = new Map(records.map((record) => [sourceRecordKey(record), record]));
    const currentByVariant = new Map(reservations.map((reservation) => [reservation.variantId, reservation]));
    for (const { key, variantId } of named) {
      recordsAhead.set(key, recordByKey.get(key));
      currentAhead.set(variantId, currentByVariant.get(variantId));
    }
  });
  const readSourcesAhead = (
    commands: readonly {
      readonly sourceCorrelation?: CatalogSourceCorrelation | undefined;
      readonly target: SkuTarget;
    }[],
  ) => {
    const named = commands.flatMap(({ sourceCorrelation, target }) =>
      sourceCorrelation === undefined || target.kind !== 'VARIANT'
        ? []
        : [
            {
              key: sourceRecordKey(sourceCorrelation),
              source: sourceCorrelation,
              variantId: target.variantId.toLowerCase(),
            },
          ],
    );
    return {
      read: readSources(named),
      reads: 2,
      // Every command asks for its record, the first of a Variant also for the Current code.
      replaces: named.length + new Set(named.map(({ variantId }) => variantId)).size,
    };
  };
  const sourceRecordOf = Effect.fnUntraced(function* sourceRecordOf(source: CatalogSourceCorrelation) {
    const key = sourceRecordKey(source);
    if (recordsAhead.has(key)) {
      return recordsAhead.get(key);
    }
    const [record] = yield* transaction
      .select(sourceRecordColumns)
      .from(catalogSourceCorrelations)
      .where(sourceRecordsWhere(tenantId, 'VARIANT', [source]))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return record;
  });
  const currentSkuOf = Effect.fnUntraced(function* currentSkuOf(variantId: string) {
    const ahead = currentAhead.get(variantId.toLowerCase());
    if (currentAhead.delete(variantId.toLowerCase())) {
      return ahead;
    }
    const [current] = yield* transaction
      .select(currentSkuColumns)
      .from(commercialSkuReservations)
      .where(
        and(
          eq(commercialSkuReservations.tenantId, tenantId),
          eq(commercialSkuReservations.variantId, variantId),
          isNull(commercialSkuReservations.packageDefinitionId),
          eq(commercialSkuReservations.state, 'CURRENT'),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return current;
  });

  /**
   * The code the source route that created a Variant sends for it. Catalog first proves the route: its qualified
   * source record names this Variant and was written by this same principal. The Variant may then be a draft: a first
   * code is assigned, and a different code replaces the Current one by the rename rule, so the old code stays reserved
   * as Historical. The code the Variant already holds is the assignment it has.
   */
  const assignFromSource = Effect.fn('SkuPersistence.assignFromSource')(function* assignFromSource(
    input: SkuChangeInput,
    source: CatalogSourceCorrelation,
  ) {
    const { target } = input;
    if (target.kind !== 'VARIANT') {
      return { _tag: 'invalid', reason: 'A source SKU names a Variant' } as const;
    }
    const record = yield* sourceRecordOf(source);
    if (record?.variantId !== target.variantId || record.actingPrincipalId !== input.principalId) {
      return { _tag: 'invalid', reason: 'The source record does not name this Variant for this principal' } as const;
    }
    // This read only chooses the operation. Taking the reservation here would invert the handover's lock order.
    // An actual rename locks the Variant first, then rechecks the reservation's target, state and revision under lock.
    const current = yield* currentSkuOf(target.variantId);
    if (current === undefined) {
      return yield* assign(input, 'SOURCE_ROUTE');
    }
    if (current.normalizedCode === normalizeSku(input.code)) {
      return current.displayCode === input.code
        ? ({ _tag: 'unchanged', revision: current.currentRevision } as const)
        : ({ _tag: 'conflict' } as const);
    }
    return yield* rename(
      { ...input, expectedRevision: current.currentRevision, oldCode: current.displayCode },
      'SOURCE_ROUTE',
    );
  });

  return { assign, assignFromSource, correct, lookup, readSourcesAhead, rename };
};
