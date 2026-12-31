import { trustedNow } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { RecordOpeningCountPayload } from '../../shared/actions/record-opening-count.ts';
import {
  AppliedStockCorrectionSchema,
  OntosWmsStockCorrectionSourceEvidenceSchema,
  StockCorrectionConflict,
  StockCorrectionRejected,
  StockCorrectionUnavailable,
} from '../../shared/domain/stock-correction.ts';
import type { StockCorrectionRecord } from '../../shared/domain/stock-correction.ts';
import { StockPositionRejected, UnknownOnHandEvidenceSchema } from '../../shared/domain/stock-position.ts';
import type { InventoryBackendConfiguration } from '../../shared/domain/inventory-backend-configuration.ts';
import type { StockPosition } from '../../shared/domain/stock-position.ts';
import type { openingCountPersistenceForScope } from '../persistence/opening-count-repository.ts';
import type { StockPositionPersistence } from '../persistence/stock-position-repository.ts';
import type { TrustedStockCorrectionSourceEvidencePersistence } from '../persistence/stock-correction-source-evidence-repository.ts';
import type { makeStockCorrectionService, StockCorrectionService } from './stock-correction.service.ts';

export type OpeningCountPorts = Pick<
  Parameters<typeof makeStockCorrectionService>[0],
  'backendConfigurations' | 'corrections'
> & {
  readonly correct: StockCorrectionService['correct'];
  readonly counts: ReturnType<typeof openingCountPersistenceForScope>;
  readonly positions: Pick<StockPositionPersistence, 'read' | 'lockEstablishmentTargets'>;
  readonly sourceEvidence: TrustedStockCorrectionSourceEvidencePersistence;
};
const sameRef = (a: { resourceId: string; tenantId: string }, b: { resourceId: string; tenantId: string }) =>
  a.resourceId === b.resourceId && a.tenantId === b.tenantId;
const sameScope = (position: StockPosition, payload: RecordOpeningCountPayload) =>
  sameRef(position.ref, payload.positionRef) &&
  position.scope.customerConfigurationId === payload.customerConfigurationId &&
  sameRef(position.scope.stockItemRef, payload.stockItemRef) &&
  sameRef(position.scope.stockLocationRef, payload.stockLocationRef) &&
  sameRef(position.scope.unitRef, payload.quantity.unitRef);
const ownerRef = (payload: RecordOpeningCountPayload) => `ontos-wms:opening-count:${payload.countId}`;
const sameCount = (record: StockCorrectionRecord, payload: RecordOpeningCountPayload) =>
  Schema.is(AppliedStockCorrectionSchema)(record) &&
  record.evidenceKind === 'ONTOS_WMS_OWNER_EVIDENCE' &&
  record.sourceEvidenceId === String(payload.countId) &&
  record.ownerEvidenceRef === ownerRef(payload) &&
  record.reason.code === 'OPENING_COUNT' &&
  record.reason.reference === payload.countReference &&
  record.businessObservedAt === payload.observedAt &&
  record.correctedQuantity.amount === payload.quantity.amount &&
  sameRef(record.correctedQuantity.unitRef, payload.quantity.unitRef) &&
  record.expectedPositionRevision === payload.expectedPositionRevision &&
  sameRef(record.positionRef, payload.positionRef) &&
  record.customerConfigurationId === payload.customerConfigurationId;
const millis = (time: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(time));
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new StockCorrectionUnavailable({
      code: 'stock_correction_unavailable',
      reason: 'Opening count owner evidence unavailable',
      retryable: true,
    }),
    'cause',
    { value: cause },
  );

const invalidOwner = (
  authorityConfiguration: InventoryBackendConfiguration,
  position: StockPosition,
  payload: RecordOpeningCountPayload,
  tenantId: string,
) =>
  authorityConfiguration.tenantId !== tenantId ||
  authorityConfiguration.customerConfigurationId !== payload.customerConfigurationId ||
  authorityConfiguration.configurationId !== position.onHand.ownerConfigurationRef.resourceId ||
  authorityConfiguration.selection.backend !== 'ontos_wms' ||
  authorityConfiguration.selection.stockCorrectionCapability !== 'SUPPORTED';
const isCurrentObservation = (observedAt: string, selectedAt: string, now: DateTime.Utc) =>
  millis(observedAt) > millis(selectedAt) && millis(observedAt) <= DateTime.toEpochMillis(now);
const isInitial = (position: StockPosition) =>
  position.revision === 1 && Schema.is(UnknownOnHandEvidenceSchema)(position.onHand);
export const recordOpeningCount = Effect.fn('Inventory.recordOpeningCount')(function* recordCount(
  payload: RecordOpeningCountPayload,
  context: Parameters<StockCorrectionService['correct']>[1],
  owner: OpeningCountPorts,
) {
  const correctionId = payload.countId;
  const reject = (reason: StockCorrectionRejected['reason']) =>
    new StockCorrectionRejected({ code: 'stock_correction_rejected', correctionId, reason });
  const conflict = (reason: StockCorrectionConflict['reason']) =>
    new StockCorrectionConflict({ code: 'stock_correction_conflict', correctionId, reason });
  if (payload.positionRef.tenantId !== context.tenantId) {
    return yield* reject('TENANT_SCOPE_MISMATCH');
  }
  yield* owner.counts.lockIdentity(payload);
  const prior = yield* owner.corrections.read(correctionId);
  if (Option.isSome(prior) && !sameCount(prior.value, payload)) {
    return yield* conflict('CORRECTION_ID_CONFLICT');
  }
  const read = () =>
    owner.positions
      .read(payload.positionRef)
      .pipe(
        Effect.mapError(unavailable),
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(reject('POSITION_NOT_FOUND')), onSome: Effect.succeed }),
        ),
      );
  const initial = yield* read();
  if (!sameScope(initial, payload)) {
    return yield* Option.isSome(prior) ? conflict('CORRECTION_ID_CONFLICT') : reject('SOURCE_ASSERTION_SCOPE_MISMATCH');
  }
  yield* owner.positions
    .lockEstablishmentTargets(initial)
    .pipe(
      Effect.mapError((error) =>
        Schema.is(StockPositionRejected)(error) ? reject('POSITION_NOT_CURRENT') : unavailable(error),
      ),
    );
  if (!(yield* owner.counts.lockPosition(payload))) {
    return yield* reject('UNIT_MISMATCH');
  }
  const position = yield* read();
  if (position.lifecycle !== 'CURRENT' || !sameScope(position, payload)) {
    return yield* reject('POSITION_NOT_CURRENT');
  }
  const selected = yield* owner.backendConfigurations
    .findCurrent(payload.customerConfigurationId)
    .pipe(Effect.mapError(unavailable));
  if (Option.isNone(selected)) {
    return yield* reject('AUTHORITY_NOT_SELECTED');
  }
  const authorityConfiguration = selected.value;
  if (invalidOwner(authorityConfiguration, position, payload, context.tenantId)) {
    return yield* reject('CORRECTION_NOT_PERMITTED');
  }
  if (Option.isSome(prior)) {
    const stored = prior.value;
    if (stored.sourceEvidenceId === null) {
      return yield* conflict('CORRECTION_ID_CONFLICT');
    }
    return yield* owner.correct(
      {
        correctionId,
        customerConfigurationId: stored.customerConfigurationId,
        evidence: { _tag: 'ONTOS_WMS_OWNER_EVIDENCE', evidenceId: stored.sourceEvidenceId },
        expectedPositionRevision: stored.expectedPositionRevision,
        positionRef: stored.positionRef,
        reason: stored.reason,
      },
      context,
    );
  }
  if (!isInitial(position)) {
    return yield* conflict('POSITION_REVISION_CONFLICT');
  }
  const now = yield* trustedNow.pipe(Effect.orDie);
  if (!isCurrentObservation(payload.observedAt, authorityConfiguration.selectedAt, now)) {
    return yield* reject('SOURCE_ASSERTION_NOT_CURRENT');
  }
  if (Option.isSome(yield* owner.corrections.findOpenIndeterminate(position.ref))) {
    return yield* conflict('OPEN_RECONCILIATION_MISMATCH');
  }
  if ((yield* owner.corrections.listAppliedEffectsForPosition(position.ref)).length > 0) {
    return yield* conflict('POSITION_REVISION_CONFLICT');
  }
  if (yield* owner.counts.hasEvidence(payload)) {
    return yield* conflict('EVIDENCE_ALREADY_USED');
  }
  const evidence = yield* Schema.decodeUnknownEffect(OntosWmsStockCorrectionSourceEvidenceSchema)({
    authorityConfiguration,
    businessObservedAt: payload.observedAt,
    coverage: [],
    customerConfigurationId: position.scope.customerConfigurationId,
    evidenceId: correctionId,
    factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
    issuer: { backendId: authorityConfiguration.selection.backendId, backendKind: 'ontos_wms' },
    orderingEvidence: { _tag: 'OWNER_ORDER_KEY', key: String(position.revision).padStart(20, '0') },
    ownerEvidenceRef: ownerRef(payload),
    positionRef: position.ref,
    quantity: payload.quantity,
    receivedAt: DateTime.formatIso(now),
    sourceReference: payload.countReference,
    stockItemRef: position.scope.stockItemRef,
    stockLocationRef: position.scope.stockLocationRef,
  }).pipe(Effect.mapError(unavailable));
  yield* owner.sourceEvidence.appendTrusted(evidence);
  const result = yield* owner.correct(
    {
      correctionId,
      customerConfigurationId: payload.customerConfigurationId,
      evidence: { _tag: 'ONTOS_WMS_OWNER_EVIDENCE', evidenceId: evidence.evidenceId },
      expectedPositionRevision: payload.expectedPositionRevision,
      positionRef: position.ref,
      reason: { code: 'OPENING_COUNT', reference: payload.countReference },
    },
    context,
  );
  if (result.outcome !== 'APPLIED' || !sameCount(result.correction, payload)) {
    return yield* conflict('CORRECTION_ID_CONFLICT');
  }
  return result;
});
