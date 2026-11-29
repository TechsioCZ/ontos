// Staff edits go to the owners before the merchandise row is saved. Pricing revises the current base price under
// the staff source authority; Inventory either accepts a staff assertion or records a receipt/issue of the difference.
import { catalogApi } from '@app/catalog/api';
import { executeCatalogVariantOnHandPage } from '@app/inventory/api/catalog-variant-on-hand-page-client';
import { GrantStaffStockSourceAuthorityPayloadSchema } from '@app/inventory/api/grant-staff-stock-source-authority';
import { executeGrantStaffStockSourceAuthority } from '@app/inventory/api/grant-staff-stock-source-authority-action-client';
import { executeImportSourceAssertion } from '@app/inventory/api/import-source-assertion-action-client';
import { InventoryEffectOutcomeRequestSchema } from '@app/inventory/api/inventory-effect-outcome';
import type { InventoryEffectOutcomeRequest } from '@app/inventory/api/inventory-effect-outcome';
import { executeInventoryEffectOutcome } from '@app/inventory/api/inventory-effect-outcome-client';
import { executeStockIssue } from '@app/inventory/api/stock-issue-action-client';
import { executeStockReceipt } from '@app/inventory/api/stock-receipt-action-client';
import { CustomerConfigurationIdSchema } from '@app/inventory/launch-scope';
import { InventorySourceAssertionProposalSchema, SourceCoverageEvidenceSchema } from '@app/inventory/source-assertion';
import { ImportSourceAssertionPayloadSchema } from '@app/inventory/source-import';
import { pricingApi } from '@app/pricing/api';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import { executeCatalogPagePrices } from '@app/pricing-contracts/catalog-page-prices/client';
import { GrantExternalPriceSourceAuthorityPayloadSchema } from '@app/pricing-contracts/grant-external-price-source-authority';
import { executeGrantExternalPriceSourceAuthority } from '@app/pricing-contracts/grant-external-price-source-authority/client';
import { executePriceSchedule } from '@app/pricing-contracts/price-schedule/client';
import { RevisePricePayloadSchema } from '@app/pricing-contracts/revise-price';
import { executeRevisePrice } from '@app/pricing-contracts/revise-price/client';
import { issueGatewayContext, makeOperationGateway, releaseGone } from '@app/shared-contracts';
import type { DocumentCompositionRevisionError, GatewayContextClientError } from '@app/shared-contracts';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { DateTime, Effect, Match, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import type { StockProjection } from './products-api.ts';
import type { RecordStockMovementPayload } from '../../../../../shared/actions/record-stock-movement.ts';
import {
  applyStockDelta,
  exactStockDelta,
  hasQuantityPrecision,
  isStockQuantity,
  QUANTITY_DECIMAL_PLACES,
  stockAlignment,
} from '../../../../../shared/domain/order-quantity.ts';
import { newUuid as uuid } from './browser-crypto.ts';

interface VariantEdit {
  readonly catalogProductId: string;
  readonly catalogVariantId: string;
  /** The new base price without VAT as a decimal text (e.g. `7.33`); omitted when unchanged. */
  readonly priceNet?: string;
  /** The staff member's reason, kept in the owners' audit. */
  readonly reason: string;
}

/** One stock submission, kept by the form until Merchandise commits. Only owner evidence confirms it. */
export interface SymmyStockSave {
  command?: RecordStockMovementPayload['command'];
  movement?: PhysicalMovement | ExternalMovement;
  /** The exact Merchandise request, also for products without an Inventory owner. */
  projection?: StockProjection;
}

export const checkpointedStockCommand = (save: SymmyStockSave | undefined) =>
  save?.movement === undefined ? save?.projection?.command : save.command;
export const pendingStockCommand = (save: SymmyStockSave | undefined) =>
  save?.movement?.rejected === true ? undefined : checkpointedStockCommand(save);

export const changedStockDraft =
  'Nové údaje nelze obnovit spolu s původním pohybem. Otevřete formulář znovu až po poznamenání nových údajů, nebo vraťte původní údaje.';

interface MovementIdentity {
  readonly input: string | number;
  rejected?: true;
  readonly variantId: string;
}
interface PhysicalMovement extends MovementIdentity {
  readonly delta: number;
  lookup?: InventoryEffectOutcomeRequest;
  readonly payload: Parameters<typeof executeStockIssue>[0];
}
interface ExternalMovement extends MovementIdentity {
  assertion?: Parameters<typeof executeImportSourceAssertion>[0];
  readonly assertionId: string;
  readonly grant: Parameters<typeof executeGrantStaffStockSourceAuthority>[0];
  readonly grantKey: string;
  readonly quantity: Parameters<typeof executeStockIssue>[0]['quantity'];
  readonly result: SymmyStockResult;
}

export const stockCheckpointFailed = 'Stav zápisu skladu nelze uchovat pro obnovení stránky. Zkuste to znovu.';
const checkpoint = (persist: () => boolean) => (persist() ? Effect.void : Effect.fail(stockCheckpointFailed));

export type SymmyWriteThroughInput = VariantEdit &
  (
    | { persistStock?: never; stockDelta?: never; stockOnHand?: never; stockSave?: never }
    | {
        /** Current Merchandise balance for the same product or variant as the staff movement. */
        readonly merchandiseOnHand: number;
        /** The parent product balance, which folds every movement even when a variant is selected. */
        readonly merchandiseTotalOnHand: number;
        readonly persistStock: () => boolean;
        /** A signed change applied to Inventory's current on-hand, never to the potentially older merchandise figure. */
        readonly stockDelta?: number;
        /** The new absolute on-hand as a decimal text (e.g. `37`); exclusive with stockDelta. */
        readonly stockOnHand?: string;
        readonly stockSave: SymmyStockSave;
      }
  );

const staffSource = 'ontos-staff-erp-editor';
const staffAuthority = { sourceAuthorityRef: staffSource, sourceAuthorityVersion: '1' } as const;
const staffMapping = { mappingContractRef: staffSource, mappingContractVersion: '1' } as const;
/** A fixed grant start, so a repeated grant for the same key is the same grant. */
const grantFrom = '2020-01-01T00:00:00.000Z';

type OwnerFailure =
  | GatewayContextClientError
  | DocumentCompositionRevisionError
  | {
      readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 428 | 500 | 503;
    };

const stepFailure = (label: string) => (problem: OwnerFailure) => {
  let reason: string;
  if (releaseGone(problem)) {
    reason = 'načtěte novou verzi stránky';
  } else if ('status' in problem) {
    reason = Match.value(problem.status).pipe(
      Match.when(401, () => 'je potřeba se přihlásit'),
      Match.when(403, () => 'přístup byl odepřen'),
      Match.when(429, () => 'příliš mnoho požadavků'),
      Match.when(400, () => 'neplatný požadavek nebo odpověď'),
      Match.whenOr(404, 409, 422, 428, 500, 503, () => 'služba není dostupná'),
      Match.exhaustive,
    );
  } else {
    reason = Schema.isSchemaError(problem) ? 'neplatný požadavek nebo odpověď' : 'služba není dostupná';
  }
  return `${label} se nepodařil (${reason})`;
};

// These three reads are published in the owners' aggregate APIs, not as standalone package clients.
// Use their declared endpoint groups unchanged, including the exact success and Problem Details schemas.
const scopeApi = HttpApi.make('StaffPriceScopes').add(pricingApi.groups.externalPriceSourceScopes);
const sourceApi = HttpApi.make('StaffStockSources').add(symmyIntegrationApi.groups.symmyCompanyStockSource);
const pageApi = HttpApi.make('StaffProductPage').add(catalogApi.groups.productPage);
const pricingGateway = makeOperationGateway('pricing');
const catalogGateway = makeOperationGateway('catalog');
// A shop operator can read the stock source without access to Integrace. Ask Shell directly; Symmy authorizes the read.
const symmyGateway = makeOperationGateway('symmy-integration', (payload, options) =>
  issueGatewayContext(payload, options),
);

const priceScopes = uuid.pipe(
  Effect.flatMap((requestCorrelation) =>
    pricingGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
      makeGovernedEffectBffClient(
        { api: scopeApi, credential: Redacted.make(credential), defaultApiPrefix: '/pricing-api', requestCorrelation },
        { baseUrl: apiBaseUrl, compositionRevision },
      ).pipe(Effect.flatMap((client) => client.externalPriceSourceScopes.execute({ payload: {} }))),
    ),
  ),
  Effect.mapError(stepFailure('Čtení cenového rozsahu')),
);
const stockSources = uuid.pipe(
  Effect.flatMap((requestCorrelation) =>
    symmyGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
      makeGovernedEffectBffClient(
        {
          api: sourceApi,
          credential: Redacted.make(credential),
          defaultApiPrefix: '/symmy-integration-api',
          requestCorrelation,
        },
        { baseUrl: apiBaseUrl, compositionRevision },
      ).pipe(Effect.flatMap((client) => client.symmyCompanyStockSource.execute({ payload: {} }))),
    ),
  ),
  Effect.mapError(stepFailure('Čtení skladového zdroje')),
);

const readOffer = Effect.gen(function* offer() {
  const [scopes, sources] = yield* Effect.all([priceScopes, stockSources], { concurrency: 2 });
  const [scope, ...otherScopes] = scopes.scopes;
  const [source, ...otherSources] = sources.customerConfigurationIds;
  if (scope === undefined || otherScopes.length > 0) {
    return yield* Effect.fail('Firma nemá jednoznačný cenový rozsah ERP');
  }
  if (source === undefined || otherSources.length > 0) {
    return yield* Effect.fail('Firma nemá jednoznačný skladový zdroj ERP');
  }
  const customerConfigurationId = yield* Schema.decodeEffect(CustomerConfigurationIdSchema)(source).pipe(
    Effect.mapError(stepFailure('Čtení skladového zdroje')),
  );
  return { ...scope, customerConfigurationId };
});

const pageSize = 100;
const readPage = (offset: number) =>
  uuid.pipe(
    Effect.flatMap((requestCorrelation) =>
      catalogGateway.invoke((credential, { apiBaseUrl, compositionRevision }) =>
        makeGovernedEffectBffClient(
          { api: pageApi, credential: Redacted.make(credential), defaultApiPrefix: '/catalog-api', requestCorrelation },
          { baseUrl: apiBaseUrl, compositionRevision },
        ).pipe(
          Effect.flatMap((client) =>
            client.productPage.execute({
              payload: { lifecycles: ['DRAFT', 'ACTIVE', 'RETIRED'], limit: pageSize, locale: 'cs', offset },
            }),
          ),
        ),
      ),
    ),
    Effect.mapError(stepFailure('Čtení produktu z ERP')),
  );

type Offer = Effect.Success<typeof readOffer>;
type PageItem = Effect.Success<ReturnType<typeof readPage>>['items'][number];
interface Refs {
  readonly productRef: PageItem['productRef'];
  readonly variantRef: PageItem['variants'][number]['variantRef'];
}

/** Only the variant id decides: a shop product linked by SKU can hold variants of several Catalog products. */
const findCatalogRefs = (input: SymmyWriteThroughInput, offset = 0): Effect.Effect<Refs, string> =>
  readPage(offset).pipe(
    Effect.flatMap((page) => {
      for (const item of page.items) {
        const variant = item.variants.find(({ variantRef }) => variantRef.resourceId === input.catalogVariantId);
        if (variant !== undefined) {
          return Effect.succeed({ productRef: item.productRef, variantRef: variant.variantRef });
        }
      }
      return page.items.length < pageSize || offset + pageSize >= page.count
        ? Effect.fail('Produkt z ERP nebyl v katalogu nalezen')
        : findCatalogRefs(input, offset + pageSize);
    }),
  );

const decimalPattern = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;
/** A canonical decimal text (no leading zeros, no trailing fractional zeros); null when it is no decimal. */
const canonical = (value: string): string | null => {
  const trimmed = value.trim().replace(',', '.');
  if (!decimalPattern.test(trimmed)) {
    return null;
  }
  return trimmed.includes('.') ? trimmed.replace(/0+$/u, '').replace(/\.$/u, '') : trimmed;
};

const writePrice = Effect.fn('SymmyWriteThrough.writePrice')(function* price(
  offer: Offer,
  refs: Refs,
  amount: string,
  reason: string,
) {
  const readId = yield* uuid;
  const answer = yield* Schema.decodeEffect(CatalogPagePricesRequestSchema)({
    channelId: offer.channelId,
    currencyCode: offer.currencyCode,
    items: [
      {
        catalogSelection: refs,
        unitBasis: {
          quantity: offer.unitQuantity,
          unitRef: {
            moduleId: 'commerce.catalog',
            resourceId: offer.unitId,
            resourceType: 'commerce.catalog.product-unit',
            tenantId: refs.productRef.tenantId,
          },
        },
      },
    ],
    marketId: offer.marketId,
  }).pipe(
    Effect.flatMap((request) => executeCatalogPagePrices(request, readId)),
    Effect.mapError(stepFailure('Čtení ceny')),
  );
  const found = Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED')
    ? answer.prices.find((entry) => Predicate.isTagged(entry, 'PRICE_FOUND'))
    : undefined;
  if (found === undefined) {
    return yield* Effect.fail('Varianta nemá v Cenách žádnou cenu, kterou by šlo změnit');
  }
  if (canonical(found.priceRevision.monetaryAmount.amount) === amount) {
    return yield* Effect.void;
  }
  const { priceRef } = found;
  const schedule = yield* executePriceSchedule({ priceRef }, yield* uuid).pipe(
    Effect.mapError(stepFailure('Rozvrh ceny')),
  );
  if (schedule.outcome !== 'PRICE_SCHEDULE_CURRENT' || schedule.schedule.current === undefined) {
    return yield* Effect.fail(`Cena nemá platnou aktuální revizi (${schedule.outcome})`);
  }
  const { current, scheduleRevision } = schedule.schedule;
  const { identityKey } = current.definition;
  const [grantKey, grantId] = yield* Effect.all([uuid, uuid], { concurrency: 1 });
  const grant = yield* Schema.decodeEffect(GrantExternalPriceSourceAuthorityPayloadSchema)({
    authority: staffAuthority,
    effectivePeriod: { effectiveFrom: grantFrom },
    exactIdentityKey: identityKey,
    mapping: staffMapping,
    reason,
    verificationRef: staffSource,
  }).pipe(
    Effect.flatMap((payload) =>
      executeGrantExternalPriceSourceAuthority(payload, grantId, { idempotencyKey: grantKey }),
    ),
    Effect.mapError(stepFailure('Oprávnění zdroje ceny')),
  );
  if ('proposalId' in grant) {
    return yield* Effect.fail('Oprávnění zdroje ceny čeká na schválení');
  }
  // Business time must equal effectiveFrom: not after the operation (5 s clock skew), not before this revision.
  const skewed = DateTime.subtract(yield* DateTime.now, { seconds: 5 });
  const currentFrom = DateTime.make(current.effectivePeriod.effectiveFrom);
  const at = DateTime.formatIso(
    Option.isSome(currentFrom) && DateTime.isLessThanOrEqualTo(skewed, currentFrom.value)
      ? DateTime.add(currentFrom.value, { milliseconds: 1 })
      : skewed,
  );
  const [sourceAssertionId, version, revisionKey, reviseId] = yield* Effect.all([uuid, uuid, uuid, uuid], {
    concurrency: 1,
  });
  const monetaryAmount = { amount, currencyCode: identityKey.currencyCode };
  const revised = yield* Schema.decodeEffect(RevisePricePayloadSchema)({
    effectiveFrom: at,
    expectedCurrent: {
      effectivePeriod: current.effectivePeriod,
      priceRef,
      revision: current.definition.revision.revision,
      revisionId: current.definition.revision.revisionId,
      scheduleRevision,
    },
    intent: 'VALUE_ONLY_CURRENT',
    monetaryAmount,
    priceRef,
    reason,
    sourceAssertion: {
      lineage: { kind: 'INITIAL' },
      mapping: staffMapping,
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: identityKey.unitBasis },
      sourceAssertionId,
      sourceAuthority: staffAuthority,
      sourceRecord: {
        sourceChangeCorrelation: `ontos-admin:${version}`,
        sourceRecordRef: priceRef.resourceId,
        sourceRecordVersion: version,
        sourceSystem: { ownerModuleId: 'commerce.catalog', sourceSystemRef: staffSource },
      },
      timing: { importedAt: at, ownerBusinessEffectiveAt: at, sourceEffectiveAt: at },
    },
  }).pipe(
    Effect.flatMap((payload) => executeRevisePrice(payload, reviseId, { idempotencyKey: revisionKey })),
    Effect.mapError(stepFailure('Změna ceny')),
  );
  if ('proposalId' in revised) {
    return yield* Effect.fail('Změna ceny čeká na schválení');
  }
  return yield* Effect.void;
});

/** `after` is the confirmed Inventory balance. Removing this staff delta gives `before`, which may be negative
 * when another issue consumed a receipt before its Merchandise projection. */
export interface SymmyStockResult {
  readonly after: number;
  readonly before: number;
}

const stockIncludingMovement = (after: number, delta: number): SymmyStockResult => ({
  after,
  before: applyStockDelta(after, -delta),
});

type StockChange = { readonly absolute: string } | { readonly delta: number };
const impreciseStock = 'Skladové množství nelze přesně vyjádřit v šesti desetinných místech.';
const stockChange = (
  absolute: string | undefined,
  delta: number | undefined,
): Effect.Effect<Option.Option<StockChange>, string> => {
  const invalidQuantity = 'Skladové množství není platné. Lze zadat nejvýše šest desetinných míst.';
  if (delta !== undefined) {
    if (absolute !== undefined) {
      return Effect.fail('Sklad lze zapsat jen jako nový stav, nebo jako pohyb.');
    }
    return isStockQuantity(delta) ? Effect.succeed(Option.some({ delta })) : Effect.fail(invalidQuantity);
  }
  if (absolute === undefined) {
    return Effect.succeed(Option.none());
  }
  const stock = canonical(absolute);
  if (
    stock === null ||
    !hasQuantityPrecision(Number(stock)) ||
    canonical(String(Number(stock))) !== stock ||
    (stock.split('.')[1]?.length ?? 0) > QUANTITY_DECIMAL_PLACES
  ) {
    return Effect.fail(invalidQuantity);
  }
  return Effect.succeed(Option.some({ absolute: stock }));
};
const readStockPosition = Effect.fn('SymmyWriteThrough.readStockPosition')(function* readStock(
  offer: Offer,
  refs: Refs,
) {
  const page = yield* executeCatalogVariantOnHandPage(
    { customerConfigurationId: offer.customerConfigurationId, variantRefs: [refs.variantRef] },
    yield* uuid,
  ).pipe(Effect.mapError(stepFailure('Čtení skladu')));
  const [answer] = page.items;
  if (answer === undefined || (answer.outcome !== 'ON_HAND' && answer.outcome !== 'ON_HAND_UNKNOWN')) {
    return yield* Effect.fail(`Varianta nemá skladovou pozici (${answer?.outcome ?? 'bez odpovědi'})`);
  }
  const [position, ...otherPositions] = answer.positions;
  if (otherPositions.length > 0) {
    return yield* Effect.fail('Varianta má více skladových pozic. Bez výběru skladu nelze stav změnit.');
  }
  let known: number | undefined;
  if (!Predicate.isTagged(position.onHand, 'NOT_ESTABLISHED')) {
    const { amount } = position.onHand.quantity;
    const decimal = canonical(amount);
    known = Number(amount);
    if (
      decimal === null ||
      (decimal.split('.')[1]?.length ?? 0) > QUANTITY_DECIMAL_PLACES ||
      !hasQuantityPrecision(known) ||
      canonical(String(known)) !== decimal
    ) {
      return yield* Effect.fail(impreciseStock);
    }
  }
  return {
    backend: page.backend.kind,
    known,
    position,
    stockItem: answer.stockItem,
  };
});
type StockPosition = Effect.Success<ReturnType<typeof readStockPosition>>;
const stockGrantFailure = stepFailure('Oprávnění zdroje skladu');
const stockImportFailure = stepFailure('Zápis skladu');
const prepareAssertion = Effect.fn('SymmyWriteThrough.prepareAssertion')(function* prepareAssertion(
  movement: ExternalMovement,
  persist: () => boolean,
) {
  const { assertionId, grantKey } = movement;
  const { customerConfigurationId, expectedCurrentAssertionId, positionRef } = movement.grant;
  yield* checkpoint(persist);
  const grant = yield* executeGrantStaffStockSourceAuthority(movement.grant, grantKey, {
    idempotencyKey: grantKey,
  }).pipe(
    Effect.mapError((problem) => {
      if ('code' in problem && problem.code === 'staff_stock_source_authority_rejected') {
        movement.rejected = true;
        return 'Sklad odmítl změnu této pozice. Načtěte aktuální stav a zkuste to znovu.';
      }
      return stockGrantFailure(problem);
    }),
  );
  if (!('issuer' in grant)) {
    return yield* Effect.fail('Oprávnění zdroje skladu čeká na schválení');
  }
  const selectedAt = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(grant.selectedAt).pipe(
    Effect.mapError(stockGrantFailure),
  );
  const now = DateTime.subtract(yield* DateTime.now, { seconds: 5 });
  const at = DateTime.formatIso(DateTime.isLessThan(now, selectedAt) ? selectedAt : now);
  const evidence = yield* uuid;
  return yield* Schema.decodeEffect(ImportSourceAssertionPayloadSchema)({
    authorizationTargetRef: positionRef,
    expectedCurrentAssertionId,
    items: [
      {
        assertionId,
        businessObservedAt: at,
        coverage: grant.coverageEffectIds.map((effectId) => ({
          assertionId,
          effectId,
          ownerEvidenceRef: `ontos-staff:${evidence}`,
          relation: 'INCLUDES',
        })),
        customerConfigurationId,
        factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
        issuer: grant.issuer,
        itemExternalKey: grant.itemExternalKey,
        locationExternalKey: grant.locationExternalKey,
        orderingEvidence: grant.orderingEvidence,
        ownerEvidenceRef: `ontos-staff:${evidence}`,
        positionRef,
        quantity: movement.quantity,
        receivedAt: at,
        sourceReference: `ontos-staff:${assertionId}`,
      },
    ],
  }).pipe(Effect.mapError(stockImportFailure));
});

/** Only the current bound position is a projection target; a prior receipt is proof of commitment, not balance. */
const stockForCurrentPosition = (
  movement: PhysicalMovement | ExternalMovement,
  state: StockPosition,
  change: StockChange,
) => {
  const external = 'grant' in movement;
  const { onHand } = state.position;
  const originalPosition = external ? movement.grant.positionRef : movement.payload.positionRef;
  const { unitRef } = external ? movement.quantity : movement.payload.quantity;
  return 'delta' in change &&
    state.backend === (external ? 'external_business_system' : 'ontos_wms') &&
    state.position.positionRef.resourceId === originalPosition.resourceId &&
    state.position.positionRef.tenantId === originalPosition.tenantId &&
    state.known !== undefined &&
    Number.isFinite(state.known) &&
    Predicate.isTagged(onHand, external ? 'SOURCE_REPORTED' : 'OWNER_RECORDED') &&
    unitRef.resourceId === onHand.quantity.unitRef.resourceId &&
    unitRef.tenantId === onHand.quantity.unitRef.tenantId
    ? Effect.succeed(stockIncludingMovement(state.known, change.delta))
    : Effect.fail('Sklad nepotvrdil aktuální stav původní pozice.');
};

const importStock = Effect.fn('SymmyWriteThrough.importStock')(function* importStock(
  offer: Offer,
  refs: Refs,
  movement: ExternalMovement,
  persist: () => boolean,
) {
  movement.assertion ??= yield* prepareAssertion(movement, persist);
  yield* checkpoint(persist);
  const imported = yield* executeImportSourceAssertion(movement.assertion, movement.assertionId, {
    idempotencyKey: movement.assertionId,
  }).pipe(Effect.mapError(stockImportFailure));
  if (!('items' in imported)) {
    return yield* Effect.fail('Zápis skladu čeká na schválení');
  }
  const [outcome] = imported.items;
  if (outcome?.assertionId !== movement.assertionId) {
    return yield* Effect.fail('Sklad nepotvrdil původní hlášení.');
  }
  if (outcome.status !== 'ACCEPTED') {
    if (outcome.status === 'REJECTED' || outcome.status === 'STALE') {
      movement.rejected = true;
    }
    return yield* Effect.fail(`Sklad nepřijal nový stav (${outcome.status})`);
  }
  const observed = outcome.postEffectOnHand;
  if (
    observed.unitRef.resourceId !== movement.quantity.unitRef.resourceId ||
    observed.unitRef.tenantId !== movement.quantity.unitRef.tenantId
  ) {
    return yield* Effect.fail('Sklad potvrdil stav v jiné měrné jednotce.');
  }
  // Replays return the original accepted outcome. It proves this assertion committed, not the current balance.
  const current = yield* readStockPosition(offer, refs);
  const delta = applyStockDelta(movement.result.after, -movement.result.before);
  return yield* stockForCurrentPosition(movement, current, { delta });
});
const prepareMovement = Effect.fn('SymmyWriteThrough.prepareMovement')(function* prepareMovement(
  offer: Offer,
  { position, stockItem }: StockPosition,
  delta: number,
  why: string,
) {
  const label = delta > 0 ? 'Příjem na sklad' : 'Výdej ze skladu';
  const amount = String(Math.abs(delta));
  const effectId = yield* uuid;
  const payload = {
    customerConfigurationId: offer.customerConfigurationId,
    effectId: yield* Schema.decodeEffect(SourceCoverageEvidenceSchema.fields.effectId)(effectId).pipe(
      Effect.mapError(stepFailure(label)),
    ),
    positionRef: position.positionRef,
    quantity: yield* Schema.decodeEffect(InventorySourceAssertionProposalSchema.fields.quantity)({
      amount,
      unitRef: stockItem.unitRef,
    }).pipe(Effect.mapError(stepFailure(label))),
    reason: { code: delta > 0 ? 'STAFF_RECEIPT' : 'STAFF_ISSUE', reference: why },
    stockItemRef: stockItem.stockItemRef,
  };
  return payload;
});

const confirmMovement = Effect.fn('SymmyWriteThrough.confirmMovement')(function* confirmMovement(
  movement: PhysicalMovement,
  persist: () => boolean,
) {
  yield* checkpoint(persist);
  const { delta, payload } = movement;
  const { effectId } = payload;
  const label = delta > 0 ? 'Příjem na sklad' : 'Výdej ze skladu';
  if (movement.lookup === undefined) {
    const submit = delta > 0 ? executeStockReceipt : executeStockIssue;
    const done = yield* submit(payload, effectId, { idempotencyKey: effectId }).pipe(
      Effect.mapError(stepFailure(label)),
    );
    if ('proposalId' in done) {
      return yield* Effect.fail(`${label} čeká na schválení`);
    }
    const { request } = done.effect;
    if (request.effectId !== effectId) {
      return yield* Effect.fail(`${label}: sklad vrátil jiný pohyb.`);
    }
    movement.lookup = yield* Schema.decodeEffect(InventoryEffectOutcomeRequestSchema)({
      effectId,
      intent: { _tag: delta > 0 ? 'PHYSICAL_RECEIPT' : 'PHYSICAL_ISSUE', request },
    }).pipe(Effect.mapError(stepFailure(label)));
    yield* checkpoint(persist);
  }
  const result = yield* executeInventoryEffectOutcome(movement.lookup, yield* uuid).pipe(
    Effect.mapError(stepFailure(label)),
  );
  if (result.effectId !== movement.lookup.effectId || !Predicate.isTagged(result, 'RESOLVED')) {
    return yield* Effect.fail(`${label} dosud není potvrzen. Zkuste znovu ověřit tento pohyb.`);
  }
  const { resolution } = result;
  if (
    (!Predicate.isTagged(resolution, 'PHYSICAL_RECEIPT') && !Predicate.isTagged(resolution, 'PHYSICAL_ISSUE')) ||
    resolution.effect.request.effectId !== effectId
  ) {
    return yield* Effect.fail(`${label}: sklad nepotvrdil tento pohyb.`);
  }
  if (result.currentState === 'REJECTED' && Predicate.isTagged(resolution.effect, 'REJECTED')) {
    movement.rejected = true;
    return yield* Effect.fail(`${label} sklad odmítl (${resolution.effect.reason}).`);
  }
  if (
    result.currentState !== 'SUCCEEDED' ||
    !Predicate.isTagged(resolution.effect, 'APPLIED') ||
    resolution.effect.evidence.effectId !== effectId
  ) {
    return yield* Effect.fail(`${label}: provedení pohybu není potvrzeno.`);
  }
  return yield* Effect.void;
});

const confirmedStock = Effect.fn('SymmyWriteThrough.confirmedStock')(function* confirmedStock(
  offer: Offer,
  refs: Refs,
  movement: PhysicalMovement,
  persist: () => boolean,
) {
  yield* confirmMovement(movement, persist);
  const confirmed = yield* readStockPosition(offer, refs);
  if (
    confirmed.backend !== 'ontos_wms' ||
    confirmed.position.positionRef.resourceId !== movement.payload.positionRef.resourceId ||
    confirmed.position.positionRef.tenantId !== movement.payload.positionRef.tenantId ||
    confirmed.known === undefined
  ) {
    return yield* Effect.fail('Sklad potvrdil pohyb, ale aktuální stav pozice není znám.');
  }
  return stockIncludingMovement(confirmed.known, movement.delta);
});

const sameStockIntent = (
  movement: PhysicalMovement | ExternalMovement,
  state: StockPosition,
  offer: Offer,
  refs: Refs,
  intent: string | number,
  reason: string,
) => {
  const source = 'grant' in movement ? movement.grant : movement.payload;
  return (
    movement.variantId === refs.variantRef.resourceId &&
    movement.input === intent &&
    source.positionRef.resourceId === state.position.positionRef.resourceId &&
    source.positionRef.tenantId === state.position.positionRef.tenantId &&
    source.customerConfigurationId === offer.customerConfigurationId &&
    ('grant' in movement
      ? state.backend === 'external_business_system' && movement.grant.reason === reason
      : state.backend === 'ontos_wms' && movement.payload.reason.reference === reason)
  );
};

const planStock = Effect.fn('SymmyWriteThrough.planStock')(function* planStock(
  state: StockPosition,
  change: StockChange,
  merchandiseOnHand: number,
  merchandiseTotalOnHand: number,
) {
  const { known } = state;
  const { onHand } = state.position;
  if (known === undefined || Predicate.isTagged(onHand, 'NOT_ESTABLISHED')) {
    return yield* Effect.fail('Stav skladu v ERP není známý, pohyb nelze zapsat.');
  }
  const before = known;
  const targetNumber = 'delta' in change ? applyStockDelta(before, change.delta) : Number(change.absolute);
  if (targetNumber < 0) {
    return yield* Effect.fail(`Na skladě v ERP je jen ${before}, pohyb by stav snížil pod nulu.`);
  }
  const target = canonical(String(targetNumber));
  if (target === null) {
    return yield* Effect.fail('Nový stav skladu nelze vyjádřit jako skladové množství.');
  }
  const delta = 'delta' in change ? change.delta : applyStockDelta(targetNumber, -before);
  if (!exactStockDelta(onHand.quantity.amount, target, [delta])) {
    return yield* Effect.fail(impreciseStock);
  }
  if (Option.isNone(stockAlignment(merchandiseOnHand, targetNumber, delta, merchandiseTotalOnHand))) {
    return yield* Effect.fail(
      'Rozdíl mezi evidencí produktu a skladem v ERP nelze vyrovnat jedním pohybem. Srovnejte zásoby a načtěte aktuální stav.',
    );
  }
  return { delta, result: { after: targetNumber, before }, target };
});

const writeStock = Effect.fn('SymmyWriteThrough.writeStock')(function* stock(
  offer: Offer,
  refs: Refs,
  state: StockPosition,
  change: StockChange,
  reason: string,
  save: SymmyStockSave,
  persist: () => boolean,
  plan: Effect.Success<ReturnType<typeof planStock>> | { movement: PhysicalMovement | ExternalMovement },
) {
  const intent = 'delta' in change ? change.delta : change.absolute;
  const why = reason.slice(0, 300).trim();
  if ('movement' in plan) {
    const { movement } = plan;
    if (!sameStockIntent(movement, state, offer, refs, intent, why)) {
      return yield* Effect.fail('Nejprve dokončete ověření původního skladového pohybu.');
    }
    if (save.projection !== undefined) {
      return yield* save.projection.revisionRejected === true
        ? stockForCurrentPosition(movement, state, change)
        : Effect.fail('Nejprve dokončete ověření původního skladového pohybu.');
    }
    return yield* 'grant' in movement
      ? importStock(offer, refs, movement, persist)
      : confirmedStock(offer, refs, movement, persist);
  }
  delete save.movement;
  const { delta, result, target } = plan;
  if (delta === 0) {
    return result;
  }
  if (state.backend === 'external_business_system') {
    if (!Predicate.isTagged(state.position.onHand, 'SOURCE_REPORTED')) {
      return yield* Effect.fail('Stav skladu v ERP není doložen aktuálním hlášením.');
    }
    const grant = yield* Schema.decodeEffect(GrantStaffStockSourceAuthorityPayloadSchema)({
      customerConfigurationId: offer.customerConfigurationId,
      expectedCurrentAssertionId: state.position.onHand.assertionId,
      positionRef: state.position.positionRef,
      reason: why,
    }).pipe(Effect.mapError(stockGrantFailure));
    const quantity = yield* Schema.decodeEffect(InventorySourceAssertionProposalSchema.fields.quantity)({
      amount: target,
      unitRef: state.stockItem.unitRef,
    }).pipe(Effect.mapError(stockImportFailure));
    save.movement = {
      assertionId: yield* uuid,
      grant,
      grantKey: yield* uuid,
      input: intent,
      quantity,
      result,
      variantId: refs.variantRef.resourceId,
    };
    return yield* importStock(offer, refs, save.movement, persist);
  }
  const payload = yield* prepareMovement(offer, state, delta, why);
  save.movement = { delta, input: intent, payload, variantId: refs.variantRef.resourceId };
  return yield* confirmedStock(offer, refs, save.movement, persist);
});

/** What a write-through answers: Inventory's figures when it wrote stock. */
export interface SymmyWriteThroughResult {
  readonly stock?: SymmyStockResult;
}
const noStock: SymmyWriteThroughResult = {};

/** Write the price first, then stock. Only after both succeed may the caller save the merchandise row. */
export const writeThroughSymmyVariant = Effect.fn('SymmyWriteThrough.variant')(function* writeThrough(
  input: SymmyWriteThroughInput,
) {
  const price = input.priceNet === undefined ? undefined : canonical(input.priceNet);
  if (price === null) {
    return yield* Effect.fail('Cena musí být nezáporné číslo.');
  }
  const change = yield* stockChange(input.stockOnHand, input.stockDelta);
  if (price === undefined && Option.isNone(change)) {
    return noStock;
  }
  const reason = input.reason.trim() === '' ? 'Úprava ceny a skladu v Produktech' : input.reason.trim();
  const [offer, refs] = yield* Effect.all([readOffer, findCatalogRefs(input)], { concurrency: 2 });
  const savePrice = price === undefined ? Effect.void : writePrice(offer, refs, price, reason);
  if (Option.isNone(change)) {
    yield* savePrice;
    return noStock;
  }
  if (input.stockSave === undefined) {
    return yield* Effect.fail('Chybí identita ukládaného skladového pohybu.');
  }
  const state = yield* readStockPosition(offer, refs);
  const { movement } = input.stockSave;
  // A persisted owner intent may already be included in the balance. Resume it rather than planning a new write.
  const plan =
    movement !== undefined && movement.rejected !== true
      ? { movement }
      : yield* planStock(state, change.value, input.merchandiseOnHand, input.merchandiseTotalOnHand);
  yield* savePrice;
  const written: SymmyWriteThroughResult = {
    stock: yield* writeStock(offer, refs, state, change.value, reason, input.stockSave, input.persistStock, plan),
  };
  return written;
});
