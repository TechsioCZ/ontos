// AREA: imports (C03, C04) — owned by the crm-imports lane.
// CSV import batches, imported external orders (projection, never edited), state history, row errors, dedup,
// approved external-customer links and the manual pairing history.
// Adding fields: make them Schema.optionalKey (persisted JSON from older revisions must still decode).
import { DateTime, Schema } from 'effect';
import { canSeeEverything } from './access.ts';
import type { CrmViewer } from './access.ts';

import {
  CalendarDateSchema,
  EntityIdSchema,
  IsoTimeSchema,
  LongTextSchema,
  PrincipalIdSchema,
  ShortTextSchema,
} from './common.ts';

/** External order dates may be civil days or actual instants; the source determines which. */
export const OrderDateSchema = Schema.Union([CalendarDateSchema, IsoTimeSchema]);
export type OrderDate = typeof OrderDateSchema.Type;
export function orderDateText(value: OrderDate): string;
export function orderDateText(value: OrderDate | undefined): string | undefined;
export function orderDateText(value: OrderDate | undefined): string | undefined {
  return DateTime.isDateTime(value) ? DateTime.formatIso(value) : value;
}

/** Exact decimal as a string ("1234.50"); never a float. Always paired with a currency. */
export const DecimalStringSchema = Schema.String.check(Schema.isPattern(/^-?\d{1,15}(?:\.\d{1,4})?$/u));

/** Canonical columns of the crm-orders-csv-v1 template (header aliases resolve to these). */
export const CsvColumnKeySchema = Schema.Literals([
  'zdroj',
  'id_objednavky',
  'cislo_objednavky',
  'datum_objednavky',
  'id_zakaznika',
  'nazev_zakaznika',
  'ico_zakaznika',
  'email_zakaznika',
  'castka',
  'mena',
  'stav',
  'cas_udalosti',
  'id_udalosti',
  'polozky',
]);
export type CsvColumnKey = typeof CsvColumnKeySchema.Type;

/** Longest accepted text cell (ShortTextSchema); quoted back to the person who fixes the file. */
export const CSV_TEXT_MAX_LENGTH = 200;

const CsvRowSchema = Schema.Int;
/** 1-based position of a cell in its CSV line, for cells that have no canonical column. */
const CsvPositionSchema = Schema.Int;

/**
 * Why the parser refused a file or a row: a language-free code with its parameters. Screens translate it; the
 * parser never produces sentences. Values are echoed only after they passed the text-length check.
 */
export const CsvProblemSchema = Schema.Union([
  Schema.TaggedStruct('AmountWithoutCurrency', { row: CsvRowSchema }),
  Schema.TaggedStruct('DuplicateHeader', { column: CsvColumnKeySchema }),
  Schema.TaggedStruct('EmptyFile', {}),
  Schema.TaggedStruct('InvalidAmount', { row: CsvRowSchema, value: ShortTextSchema }),
  Schema.TaggedStruct('InvalidCurrency', { row: CsvRowSchema, value: ShortTextSchema }),
  Schema.TaggedStruct('InvalidHeaderCell', { maxLength: Schema.Int, position: CsvPositionSchema }),
  Schema.TaggedStruct('InvalidLine', { item: Schema.Int, maxLength: Schema.Int, row: CsvRowSchema }),
  Schema.TaggedStruct('InvalidText', { column: CsvColumnKeySchema, maxLength: Schema.Int, row: CsvRowSchema }),
  Schema.TaggedStruct('InvalidTime', {
    column: Schema.Literals(['cas_udalosti', 'datum_objednavky']),
    row: CsvRowSchema,
  }),
  Schema.TaggedStruct('LineAmountWithoutCurrency', { row: CsvRowSchema }),
  Schema.TaggedStruct('MissingColumns', { columns: Schema.Array(CsvColumnKeySchema) }),
  Schema.TaggedStruct('MissingValue', { column: CsvColumnKeySchema, row: CsvRowSchema }),
  Schema.TaggedStruct('SurplusCells', { position: CsvPositionSchema, row: CsvRowSchema }),
  Schema.TaggedStruct('UnterminatedQuote', { position: CsvPositionSchema, row: CsvRowSchema }),
]);
export type CsvProblem = typeof CsvProblemSchema.Type;

/** A refused row. `message` keeps the server's Czech sentence; `problem` lets screens render it in any language. */
export const ImportRowErrorSchema = Schema.Struct({
  message: LongTextSchema,
  problem: Schema.optionalKey(CsvProblemSchema),
  row: Schema.Int,
});

export const ImportRowOutcomeSchema = Schema.Literals(['created', 'updated', 'duplicate', 'review', 'error']);
export type ImportRowOutcome = typeof ImportRowOutcomeSchema.Type;

/** What happened to one CSV row (import history detail). */
export const ImportRowResultSchema = Schema.Struct({
  externalId: Schema.optionalKey(ShortTextSchema),
  message: LongTextSchema,
  orderId: Schema.optionalKey(EntityIdSchema),
  outcome: ImportRowOutcomeSchema,
  problem: Schema.optionalKey(CsvProblemSchema),
  row: Schema.Int,
});
export type ImportRowResult = typeof ImportRowResultSchema.Type;

export const ImportBatchSchema = Schema.Struct({
  accepted: Schema.Int,
  duplicates: Schema.Int,
  errors: Schema.Array(ImportRowErrorSchema),
  fileName: ShortTextSchema,
  /** Template / format version, e.g. "crm-orders-csv-v1". */
  format: ShortTextSchema,
  id: EntityIdSchema,
  importedAt: IsoTimeSchema,
  importedBy: PrincipalIdSchema,
  rejected: Schema.Int,
  rowCount: Schema.Int,
  /** Source system, e.g. "E-shop" or "Účetní systém". */
  source: ShortTextSchema,
  status: Schema.Literals(['completed', 'completed_with_errors', 'failed']),
  /** New orders created by this batch. */
  created: Schema.optionalKey(Schema.Int),
  /** Status changes applied to existing orders. */
  updated: Schema.optionalKey(Schema.Int),
  /** Rows kept but flagged "vyžaduje kontrolu" (out-of-order event, cross-source duplicate). */
  results: ImportRowResultSchema.pipe(Schema.Array, Schema.optionalKey),
  review: Schema.optionalKey(Schema.Int),
  unknownColumns: ShortTextSchema.pipe(Schema.Array, Schema.optionalKey),
  /** New orders without an approved customer link. */
  unpaired: Schema.optionalKey(Schema.Int),
});
export type ImportBatch = typeof ImportBatchSchema.Type;

export const OrderStatusEventSchema = Schema.Struct({
  batchId: EntityIdSchema,
  eventAt: Schema.optionalKey(IsoTimeSchema),
  eventId: Schema.optionalKey(ShortTextSchema),
  importedAt: IsoTimeSchema,
  rawStatus: ShortTextSchema,
  /** Order of events unknown / older than the confirmed one: kept, flagged, not applied (C03). */
  review: Schema.optionalKey(Schema.Boolean),
  reviewReason: Schema.optionalKey(LongTextSchema),
  /** Manual decision on a flagged event. */
  resolution: Schema.optionalKey(
    Schema.Struct({
      at: IsoTimeSchema,
      by: PrincipalIdSchema,
      decision: Schema.Literals(['applied', 'dismissed']),
      reason: LongTextSchema,
    }),
  ),
  /** CSV line of the batch the event came from. */
  row: Schema.optionalKey(Schema.Int),
  source: Schema.optionalKey(ShortTextSchema),
});
export type OrderStatusEvent = typeof OrderStatusEventSchema.Type;

export const OrderLineSchema = Schema.Struct({
  amount: Schema.optionalKey(DecimalStringSchema),
  externalId: Schema.optionalKey(ShortTextSchema),
  name: ShortTextSchema,
  quantity: DecimalStringSchema,
  sku: Schema.optionalKey(ShortTextSchema),
});

export const PairingStateSchema = Schema.Literals(['paired', 'unpaired', 'review']);

/** Possible client for an order without an approved customer link. Never applied automatically (C03-04). */
export const PairingCandidateSchema = Schema.Struct({
  clientId: EntityIdSchema,
  reason: ShortTextSchema,
});
export type PairingCandidate = typeof PairingCandidateSchema.Type;

/** Manual review decision on an order (cross-source duplicate). */
export const OrderDecisionSchema = Schema.Struct({
  at: IsoTimeSchema,
  by: PrincipalIdSchema,
  decision: Schema.Literals(['confirmed_duplicate', 'distinct']),
  reason: LongTextSchema,
});
export type OrderDecision = typeof OrderDecisionSchema.Type;

export const ImportedOrderSchema = Schema.Struct({
  amount: Schema.optionalKey(DecimalStringSchema),
  /** Paired client; absent while unpaired / in review. */
  clientId: Schema.optionalKey(EntityIdSchema),
  currency: Schema.optionalKey(ShortTextSchema),
  customerName: Schema.optionalKey(ShortTextSchema),
  /** Another order this one duplicates across sources (kept out of confirmed totals). */
  candidates: PairingCandidateSchema.pipe(Schema.Array, Schema.optionalKey),
  customerEmail: Schema.optionalKey(ShortTextSchema),
  customerRegNo: Schema.optionalKey(ShortTextSchema),
  decisions: OrderDecisionSchema.pipe(Schema.Array, Schema.optionalKey),
  duplicateOf: Schema.optionalKey(EntityIdSchema),
  externalCustomerId: Schema.optionalKey(ShortTextSchema),
  externalId: ShortTextSchema,
  id: EntityIdSchema,
  lastEventAt: Schema.optionalKey(IsoTimeSchema),
  /** Present only when the source really sends lines (never invented). */
  lines: OrderLineSchema.pipe(Schema.Array, Schema.optionalKey),
  number: Schema.optionalKey(ShortTextSchema),
  orderedAt: Schema.optionalKey(OrderDateSchema),
  pairing: PairingStateSchema,
  rawStatus: ShortTextSchema,
  receivedAt: IsoTimeSchema,
  source: ShortTextSchema,
  statusHistory: Schema.Array(OrderStatusEventSchema),
  /** Why the order is flagged (e.g. the same number from another source). */
  reviewReason: Schema.optionalKey(LongTextSchema),
});
export type ImportedOrder = typeof ImportedOrderSchema.Type;

/**
 * Approved correlation external customer id -> Party Registry Counterparty (C04-01, CRM.md §3). The link names the
 * Counterparty of the client it was approved for; imports resolve it to whichever CRM client holds that Party
 * today, `clientId` stays as the fallback for clients not yet linked to the registry.
 */
export const CustomerLinkSchema = Schema.Struct({
  clientId: EntityIdSchema,
  counterpartyId: Schema.optionalKey(EntityIdSchema),
  createdAt: IsoTimeSchema,
  createdBy: PrincipalIdSchema,
  externalCustomerId: ShortTextSchema,
  partyId: Schema.optionalKey(EntityIdSchema),
  source: ShortTextSchema,
});
export type CustomerLink = typeof CustomerLinkSchema.Type;

interface PartyHolder<Id extends string> {
  readonly id: Id;
  readonly partyRef?: { readonly counterpartyId?: string | undefined } | undefined;
}

/** The CRM client an approved link pairs orders to: the current holder of its Counterparty, else `clientId`. */
export const linkTargetClientId = <Id extends string>(
  clients: readonly PartyHolder<Id>[],
  link: { readonly clientId: Id; readonly counterpartyId?: string | undefined },
): Id => {
  const counterpartyId =
    link.counterpartyId ?? clients.find((client) => client.id === link.clientId)?.partyRef?.counterpartyId;
  if (counterpartyId === undefined) {
    return link.clientId;
  }
  // Clients with the same IČO may share a Counterparty: the link's own client keeps its orders while it holds it.
  const holders = clients.filter((client) => client.partyRef?.counterpartyId === counterpartyId);
  return (holders.find((client) => client.id === link.clientId) ?? holders[0])?.id ?? link.clientId;
};

export const PairingChangeSchema = Schema.Struct({
  at: IsoTimeSchema,
  by: PrincipalIdSchema,
  fromClientId: Schema.optionalKey(EntityIdSchema),
  id: EntityIdSchema,
  orderId: EntityIdSchema,
  reason: LongTextSchema,
  toClientId: Schema.optionalKey(EntityIdSchema),
  via: Schema.Literals(['manual', 'customer_link']),
});
export type PairingChange = typeof PairingChangeSchema.Type;

export const ImportsSliceSchema = Schema.Struct({
  batches: Schema.Array(ImportBatchSchema),
  customerLinks: Schema.Array(CustomerLinkSchema),
  orders: Schema.Array(ImportedOrderSchema),
  pairingHistory: Schema.Array(PairingChangeSchema),
});
export type ImportsSlice = typeof ImportsSliceSchema.Type;

export const initialImportsSlice: ImportsSlice = { batches: [], customerLinks: [], orders: [], pairingHistory: [] };

/**
 * Read projection. A full reader sees everything (batches, unpaired queue). A salesperson sees only orders
 * paired to visible clients and their pairing history; never batches or the unpaired queue.
 */
export const projectImportsSlice = (
  slice: ImportsSlice,
  visible: ReadonlySet<string>,
  viewer: CrmViewer,
): ImportsSlice => {
  if (canSeeEverything(viewer)) {
    return slice;
  }
  const orders: ImportedOrder[] = [];
  for (const { candidates: _candidates, ...order } of slice.orders) {
    if (order.clientId !== undefined && visible.has(order.clientId)) {
      orders.push(order);
    }
  }
  const orderIds = new Set(orders.map((order) => order.id));
  return {
    batches: [],
    customerLinks: slice.customerLinks.filter((link) => visible.has(link.clientId)),
    orders,
    pairingHistory: slice.pairingHistory.filter((change) => orderIds.has(change.orderId)),
  };
};

/** Open status events waiting for a manual decision. */
export const openReviewEvents = (order: ImportedOrder) =>
  order.statusHistory.flatMap((event, index) =>
    event.review === true && event.resolution === undefined ? [{ event, index }] : [],
  );

/** A cross-source duplicate nobody has decided yet. */
export const isOpenDuplicate = (order: ImportedOrder) =>
  order.duplicateOf !== undefined && (order.decisions ?? []).length === 0;

/** Order flagged "vyžaduje kontrolu": an undecided status event or cross-source duplicate. */
export const needsReview = (order: ImportedOrder) => openReviewEvents(order).length > 0 || isOpenDuplicate(order);
