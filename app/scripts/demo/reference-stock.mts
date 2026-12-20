import { isDeepStrictEqual as same } from 'node:util';
import { Effect, Predicate, Schema } from 'effect';
import { StockCorrectionResultSchema } from '../../verticals/inventory/shared/domain/stock-correction.ts';
import { RecordOpeningCountPayloadSchema } from '@app/inventory/actions/record-opening-count';
import {
  CurrentStockEvidenceForAvailabilityRequestSchema,
  CurrentStockEvidenceForAvailabilityResponseSchema,
} from '../../verticals/inventory/shared/apis/current-stock-evidence-for-availability.ts';
import {
  CatalogVariantOnHandPageRequestSchema,
  CatalogVariantOnHandPageResponseSchema,
} from '../../verticals/inventory/shared/apis/catalog-variant-on-hand-page.ts';
import { demoId } from './fixture-ids.mts';
import { setupReferenceStock } from './reference-stock-setup.mts';
import { DemoSeedError } from './seed-client.mts';

const opening = Schema.toEncoded(RecordOpeningCountPayloadSchema);
const refuse = (reason: string) => new DemoSeedError({ reason });
type Setup = Parameters<typeof setupReferenceStock>;
type Stock = Effect.Success<ReturnType<typeof setupReferenceStock>>;
type Receipt = typeof StockCorrectionResultSchema.Encoded;
const checkCorrection = (result: Receipt, { configuration, position }: Stock, payload: typeof opening.Type) =>
  Effect.gen(function* check() {
    const { customerConfigurationId } = payload;
    const { correction, position: recorded } = result;
    if (
      result.outcome === 'RECONCILIATION_REQUIRED' ||
      !Predicate.isTagged(correction, 'APPLIED') ||
      correction.evidenceKind !== 'ONTOS_WMS_OWNER_EVIDENCE' ||
      correction.correctionId !== payload.countId ||
      correction.sourceEvidenceId !== payload.countId ||
      correction.ownerEvidenceRef !== `ontos-wms:opening-count:${payload.countId}` ||
      correction.sourceReference !== payload.countReference ||
      correction.reason.code !== 'OPENING_COUNT' ||
      correction.reason.reference !== payload.countReference ||
      correction.businessObservedAt !== payload.observedAt ||
      correction.issuer.backendKind !== 'ontos_wms' ||
      correction.issuer.backendId !== configuration.selection.backendId ||
      !same(correction.authorityConfigurationRef, position.onHand.ownerConfigurationRef) ||
      correction.customerConfigurationId !== customerConfigurationId ||
      !same(correction.positionRef, position.ref) ||
      !same(correction.previousOnHand, position.onHand) ||
      correction.expectedPositionRevision !== 1 ||
      correction.positionRevisionAfter !== 2 ||
      !same(correction.correctedQuantity, payload.quantity)
    ) {
      return yield* refuse('Invalid WMS opening correction');
    }
    return recorded;
  });
const readOwner = (
  client: Setup[1],
  { binding, configuration, position, stockItem, stockLocation }: Stock,
  recorded: Receipt['position'],
  payload: typeof opening.Type,
) =>
  Effect.gen(function* owner() {
    if (
      !same(recorded.ref, position.ref) ||
      !same(recorded.scope, position.scope) ||
      recorded.lifecycle !== 'CURRENT' ||
      recorded.revision !== 2 ||
      !Predicate.isTagged(recorded.onHand, 'CURRENT') ||
      !same(recorded.onHand.ownerConfigurationRef, position.onHand.ownerConfigurationRef) ||
      recorded.onHand.evidenceRef !== `ontos-wms:opening-count:${payload.countId}` ||
      recorded.onHand.observedAt !== payload.observedAt ||
      !same(recorded.onHand.quantity, payload.quantity)
    ) {
      return yield* refuse('Invalid WMS opening count receipt');
    }
    const { evidence } = yield* client.call(
      'inventory',
      '/reads/current-stock-evidence-for-availability',
      Schema.toEncoded(CurrentStockEvidenceForAvailabilityRequestSchema),
      { positionRef: position.ref },
      Schema.toEncoded(CurrentStockEvidenceForAvailabilityResponseSchema),
    );
    if (
      !same(evidence.position, recorded) ||
      !same(evidence.binding, binding) ||
      !same(evidence.stockItem, stockItem) ||
      !same(evidence.stockLocation, stockLocation) ||
      !Predicate.isTagged(evidence.sourceEvidence, 'OWNER_MANAGED') ||
      !same(evidence.sourceEvidence.ownerConfiguration, configuration) ||
      !same(evidence.sourceEvidence.onHand, recorded.onHand)
    ) {
      return yield* refuse('Opening count not current at the reference owner');
    }
    return recorded;
  });
const readVariant = (
  client: Setup[1],
  selection: Setup[2],
  { binding, configuration, position, stockItem }: Stock,
  payload: typeof opening.Type,
) =>
  Effect.gen(function* variant() {
    const { customerConfigurationId, stockItemRef, stockLocationRef } = payload;
    const { unitRef } = selection;
    const page = yield* client.call(
      'inventory',
      '/reads/catalog-variant-on-hand-page',
      Schema.toEncoded(CatalogVariantOnHandPageRequestSchema),
      { customerConfigurationId, variantRefs: [selection.variantRef] },
      Schema.toEncoded(CatalogVariantOnHandPageResponseSchema),
    );
    const [item] = page.items;
    if (
      page.customerConfigurationId !== customerConfigurationId ||
      page.backend.kind !== 'ontos_wms' ||
      page.backend.backendId !== configuration.selection.backendId ||
      page.items.length !== 1 ||
      item?.outcome !== 'ON_HAND' ||
      !same(item.variantRef, selection.variantRef) ||
      !same(item.stockItem, {
        bindingRef: binding.bindingRef,
        exactSelectionMeaning: stockItem.exactSelectionMeaning,
        stockItemRef,
        unitRef,
      }) ||
      !same(item.total, payload.quantity) ||
      item.positions.length !== 1 ||
      !same(item.positions[0].positionRef, position.ref) ||
      !same(item.positions[0].stockLocation.ref, stockLocationRef) ||
      !same(item.positions[0].onHand, {
        _tag: 'OWNER_RECORDED',
        observedAt: payload.observedAt,
        quantity: payload.quantity,
      })
    ) {
      return yield* refuse('Reference variant does not show the owner opening count');
    }
    return position.ref;
  });
export const provisionReferenceStock = (
  input: Setup[0] & { customerConfigurationId: string },
  client: Setup[1],
  selection: Setup[2],
) =>
  Effect.gen(function* provision() {
    const { customerConfigurationId } = input;
    const setup = yield* setupReferenceStock(input, client, selection, customerConfigurationId);
    const { configuration, position } = setup;
    const { stockItemRef, stockLocationRef, unitRef } = position.scope;
    if (
      configuration.selection.backend !== 'ontos_wms' ||
      position.scope.customerConfigurationId !== customerConfigurationId ||
      !same(unitRef, selection.unitRef)
    ) {
      return yield* refuse('Not the reference WMS scope');
    }
    if (
      Predicate.isTagged(position.onHand, 'CURRENT') &&
      position.revision > 1 &&
      position.onHand.quantity.amount !== '0'
    ) {
      return position;
    }
    if (!Predicate.isTagged(position.onHand, 'UNKNOWN') || position.revision !== 1) {
      return yield* refuse('Cannot replace existing reference stock');
    }
    // The fixture begins at position creation. A rerun must send exactly the same observation, even after response loss.
    const payload = yield* Schema.decodeUnknownEffect(opening)({
      countId: demoId('ontos-demo-reference-v1', `opening:${customerConfigurationId}:${position.ref.resourceId}`),
      countReference: 'DEV Demo fixture opening balance: ONTOS-REFERENCE-01',
      customerConfigurationId,
      expectedPositionRevision: 1,
      observedAt: position.createdAt,
      positionRef: position.ref,
      quantity: { amount: '10', unitRef },
      stockItemRef,
      stockLocationRef,
    });
    const result = yield* client.call(
      'inventory',
      '/inventory/actions/record-opening-count',
      opening,
      payload,
      Schema.toEncoded(StockCorrectionResultSchema),
      true,
    );
    const recorded = yield* checkCorrection(result, setup, payload);
    const verified = yield* readOwner(client, setup, recorded, payload);
    yield* readVariant(client, selection, setup, payload);
    return verified;
  });
