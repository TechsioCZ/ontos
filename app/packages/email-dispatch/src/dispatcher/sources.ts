import {
  availableOrderEmails,
  defaultOrderEmails,
  OrderEmailEventSchema,
  OrderEmailsSchema,
} from '@app/shared-contracts/order-email-policy';
// Committed-state readers. Which e-mails are due is decided once, by demo_email.pending_deliveries() (ids only, the
// dispatcher's sole cross-tenant read). Content is read here, only inside inDeliveryScope (RLS) and only for those ids.
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import type { AgendaRecipientInput, AkrosOrderInput, EmailDeliverySource, RentReminderInput } from './contract.ts';
import {
  AKROS_LEGAL_ENTITY_ID,
  DEMO_TENANT_ID,
  StorefrontInquiryTaskSchema,
  AkrosOrderInputSchema,
  RentReminderInputSchema,
  AgendaNotificationInputSchema,
  AgendaPreferenceInputSchema,
  EmailDeliverySourceSchema,
  StorefrontWithdrawalInputSchema,
} from './contract.ts';
import type { DeliveryScope } from './scope.ts';

const StoredOrderSchema = Schema.Union([
  Schema.toEncoded(AkrosOrderInputSchema),
  AkrosOrderInputSchema.pipe(Schema.toEncoded, Schema.fromJsonString),
]);
const StoredReminderSchema = Schema.Union([
  Schema.toEncoded(RentReminderInputSchema.fields.reminder),
  RentReminderInputSchema.fields.reminder.pipe(Schema.toEncoded, Schema.fromJsonString),
]);
const StoredInvoiceDirectionSchema = Schema.toEncoded(RentReminderInputSchema.fields.invoiceDirection);
const StoredNotificationsSchema = Schema.Union([
  AgendaNotificationInputSchema.pipe(Schema.toEncoded, Schema.Array),
  AgendaNotificationInputSchema.pipe(Schema.toEncoded, Schema.Array, Schema.fromJsonString),
]);
const StoredPreferenceSchema = Schema.Union([
  Schema.toEncoded(AgendaPreferenceInputSchema),
  AgendaPreferenceInputSchema.pipe(Schema.toEncoded, Schema.fromJsonString),
]);
/** Per source and tick; the function caps it at 100. */
export const PENDING_PAGE_SIZE = 10;

export interface PendingDelivery extends DeliveryScope {
  /** The ledger dedupe key, e.g. `rent-reminder:<reminder id>`. */
  readonly deliveryId: string;
}

/** A storefront company the dispatcher serves: its order e-mails start at `enabledSince`, never earlier. */
export interface StorefrontCompany extends DeliveryScope {
  readonly enabledSince: string;
}

/**
 * Records, once, the instant this storefront company's order e-mails start (`since`, or now when it is first served) and
 * returns the company with that instant. None when no such company exists in this deployment.
 */
export const activateStorefrontOrders = Effect.fn('EmailSources.activateStorefrontOrders')(function* activate(
  legalEntityId: string,
  since: string | null,
) {
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{ readonly enabledSince: string; readonly tenantId: string }>`
    select tenant_id::text as "tenantId", enabled_since as "enabledSince"
    from demo_email.activate_storefront_orders(${legalEntityId}::uuid, ${since}::timestamptz)`;
  return rows.map((row): StorefrontCompany => ({ ...row, legalEntityId }));
});

/**
 * Due ids of every source; storefront orders and inquiries of the demo company (ŠroubShop), plus the orders of the
 * AKROS storefront's company when the dispatcher serves it.
 */
export const readPendingDeliveries = Effect.fn('EmailSources.readPendingDeliveries')(function* pendingDeliveries(
  akrosStorefront: DeliveryScope | undefined,
) {
  const sql = yield* PgClient.PgClient;
  const tenantId = akrosStorefront?.tenantId ?? null;
  const legalEntityId = akrosStorefront?.legalEntityId ?? null;
  return yield* sql<PendingDelivery>`
    select tenant_id::text as "tenantId", legal_entity_id::text as "legalEntityId", delivery_id as "deliveryId"
    from demo_email.pending_deliveries(${PENDING_PAGE_SIZE}, ${DEMO_TENANT_ID}::uuid, ${AKROS_LEGAL_ENTITY_ID}::uuid)
    union
    select pending.tenant_id::text, pending.legal_entity_id::text, pending.delivery_id
    from (select 1 where ${akrosStorefront !== undefined}) enabled
    cross join lateral demo_email.pending_deliveries(${PENDING_PAGE_SIZE}, ${tenantId}::uuid, ${legalEntityId}::uuid, true) pending
    where pending.tenant_id = ${tenantId}::uuid
      and pending.legal_entity_id = ${legalEntityId}::uuid
      and (pending.delivery_id like 'akros-order:%' or pending.delivery_id like 'b2b-request:%'
        or pending.delivery_id like 'storefront-withdrawal:%')`;
});

export interface ParsedDeliveryId {
  readonly source: EmailDeliverySource;
  /** Order id, reminder id or the agenda recipient's principal id. */
  readonly subjectId: string;
}

/** `akros-order:<order id>:<event>` (an ERP document: `<event>` = `ERP_DOCUMENT:<kind>:<number>`), `rent-reminder:<id>`, `facility-agenda:<principal id>:<batch instant>`. */
export const parseDeliveryId = (deliveryId: string): ParsedDeliveryId | null => {
  const separator = deliveryId.indexOf(':');
  const source = deliveryId.slice(0, separator);
  const rest = deliveryId.slice(separator + 1);
  if (separator === -1 || rest === '') {
    return null;
  }
  if (!Schema.is(EmailDeliverySourceSchema)(source)) {
    return null;
  }
  return Match.value(source).pipe(
    Match.whenOr(
      'b2b-request',
      'storefront-inquiry',
      'storefront-withdrawal',
      'person-invitation',
      'rent-reminder',
      (kind) => ({
        source: kind,
        subjectId: rest,
      }),
    ),
    // `<order id>:<event>`; an ERP document's event names its kind and number (`ERP_DOCUMENT:<kind>:<number>`).
    Match.when('akros-order', (kind) => {
      const document = rest.indexOf(':ERP_DOCUMENT:');
      const end = document === -1 ? rest.lastIndexOf(':') : document;
      return end <= 0 ? null : { source: kind, subjectId: rest.slice(0, end) };
    }),
    Match.when('facility-agenda', (kind) => {
      const end = rest.indexOf(':');
      return end <= 0 ? null : { source: kind, subjectId: rest.slice(0, end) };
    }),
    Match.exhaustive,
  );
};

/** Resolve the original storefront, not the current market association or an inferred company default.
 * Read at claim time, including on retries. A legacy order with no proven shop cannot borrow another shop's policy. */
export const orderEmailEnabled = Effect.fn('EmailSources.orderEmailEnabled')(function* orderEmailEnabled(
  scope: DeliveryScope,
  orderId: string,
  event: string,
) {
  const sql = yield* PgClient.PgClient;
  const [row] = yield* sql<{ readonly appId: string | null; readonly events: string | null }>`
    select o.document->>'storefrontAppId' as "appId",
      (h.storefront_catalog_settings -> (o.document->>'storefrontAppId') -> 'orderEmails')::text as events
    from demo_merchandise.orders o
    join demo_merchandise.catalog_heads h using (tenant_id, legal_entity_id)
    where o.tenant_id = ${scope.tenantId}::uuid and o.legal_entity_id = ${scope.legalEntityId}::uuid
      and o.id = ${orderId} and o.channel = 'STOREFRONT'
      -- Staff acting as the customer placed it as a test: the real customer never hears of it.
      and (o.document->'placedByStaff'->>'testOrders') is distinct from 'true'`;
  if (
    row === undefined ||
    row.appId === null ||
    !Schema.is(OrderEmailEventSchema)(event) ||
    !availableOrderEmails(row.appId).includes(event)
  ) {
    return false;
  }
  if (row.events === null) {
    return defaultOrderEmails(row.appId).includes(event);
  }
  const enabled = Schema.decodeUnknownOption(Schema.fromJsonString(OrderEmailsSchema))(row.events);
  return Option.exists(enabled, (events) => events.includes(event));
});

/** Call inside inDeliveryScope(scope). The explicit predicates restate what RLS already enforces. */
export const readAkrosOrders = Effect.fn('EmailSources.readAkrosOrders')(function* readOrders(
  scope: DeliveryScope,
  orderIds: readonly string[],
) {
  if (orderIds.length === 0) {
    return [];
  }
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{ readonly order: unknown; readonly paymentsSince: string | null }>`
      select r.document as "order", s.value as "paymentsSince" from demo_merchandise.orders r
      left join demo_email.settings s on s.key = 'akros_payments_since:' || r.legal_entity_id::text
        and s.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
        and pg_input_is_valid(s.value, 'timestamptz')
        and r.created_at >= case when pg_input_is_valid(s.value, 'timestamptz') then s.value::timestamptz end
      where r.tenant_id = ${scope.tenantId}::uuid and r.legal_entity_id = ${scope.legalEntityId}::uuid
        and r.id in ${sql.in(orderIds)}
      order by r.created_at, r.id`;
  return yield* Effect.forEach(
    rows,
    (row) =>
      Schema.decodeUnknownEffect(StoredOrderSchema)(row.order).pipe(
        Effect.map((order) => ({ order, paymentsSince: row.paymentsSince })),
      ),
    {
      concurrency: 1,
    },
  );
});

const MarketLocalesSchema = Schema.Struct({
  supportedLocales: Schema.NonEmptyArray(Schema.String),
});

/** A storefront order's Market the scope's company does not sell in: its e-mails' language cannot be known. */
export class OrderMarketUnknown extends Schema.TaggedError<OrderMarketUnknown>()('OrderMarketUnknown', {
  marketCode: Schema.String,
}) {}

/**
 * Call inside inDeliveryScope(scope). The primary locale (`supportedLocales[0]`, the storefront's path locale) of a
 * Market the scope's company sells in, read through the Market Catalog's own seller-scoped `list_markets`.
 */
export const readMarketPrimaryLocale = Effect.fn('EmailSources.readMarketPrimaryLocale')(function* readLocale(
  scope: DeliveryScope,
  market: Pick<NonNullable<AkrosOrderInput['market']>, 'marketCode' | 'marketId'>,
) {
  const sql = yield* PgClient.PgClient;
  const [row] = yield* sql<{ readonly payload: unknown }>`
    select payload from commerce_market_catalog.list_markets(${scope.tenantId}::uuid, null, ${market.marketId}::uuid, 1)`;
  if (row === undefined) {
    return yield* new OrderMarketUnknown({ marketCode: market.marketCode });
  }
  const definition = yield* Schema.decodeUnknownEffect(MarketLocalesSchema)(row.payload);
  return definition.supportedLocales[0];
});

/** Call inside inDeliveryScope(scope). */
export const readRentReminders = Effect.fn('EmailSources.readRentReminders')(function* readReminders(
  scope: DeliveryScope,
  reminderIds: readonly string[],
) {
  if (reminderIds.length === 0) {
    return [];
  }
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{
    readonly invoiceDirection: unknown;
    readonly invoiceNumber: string | null;
    readonly legalEntityId: string;
    readonly legalName: string | null;
    readonly reminder: unknown;
    readonly tenantId: string;
  }>`
      select s.tenant_id::text as "tenantId", s.legal_entity_id::text as "legalEntityId",
        jsonb_build_object('id',s.id,'invoiceResourceId',s.invoice_resource_id,'createdAt',s.created_at,
          'deliveryMode',s.delivery_mode,'recipient',s.recipient,'text',s.text) as "reminder",
        le.legal_name as "legalName", i.direction as "invoiceDirection", i.number as "invoiceNumber"
      from finance_billing.reminders s
      left join finance_billing.invoices i on i.tenant_id = s.tenant_id
        and i.legal_entity_id = s.legal_entity_id and i.id = s.invoice_resource_id
      left join core.legal_entities le on le.legal_entity_id = s.legal_entity_id and le.tenant_id = s.tenant_id
      where s.tenant_id = ${scope.tenantId}::uuid and s.legal_entity_id = ${scope.legalEntityId}::uuid
        and s.id in ${sql.in(reminderIds)}
      order by s.created_at, s.id`;
  return yield* Effect.forEach(
    rows,
    Effect.fn('EmailSources.readRentReminder')(function* readReminder(row) {
      const reminder = yield* Schema.decodeUnknownEffect(StoredReminderSchema)(row.reminder);
      const invoiceDirection = yield* Schema.decodeUnknownEffect(StoredInvoiceDirectionSchema)(row.invoiceDirection);
      const input: RentReminderInput = {
        invoiceDirection,
        invoiceNumber: row.invoiceNumber,
        legalEntityId: row.legalEntityId,
        legalName: row.legalName,
        reminder,
        tenantId: row.tenantId,
      };
      return input;
    }),
    { concurrency: 1 },
  );
});

/** Call inside inDeliveryScope(scope). All notifications of each person; the planner groups them into batches. */
export const readAgendaRecipients = Effect.fn('EmailSources.readAgendaRecipients')(function* readRecipients(
  scope: DeliveryScope,
  principalIds: readonly string[],
) {
  if (principalIds.length === 0) {
    return [];
  }
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{
    readonly email: string | null;
    readonly legalEntityId: string;
    readonly legalName: string | null;
    readonly notifications: unknown;
    readonly preference: unknown;
    readonly principalId: string;
    readonly tenantId: string;
  }>`
      select s.tenant_id::text as "tenantId", s.legal_entity_id::text as "legalEntityId", p as "preference",
        p->'principal'->>'principalId' as "principalId",
        (select u.email from core.principal_auth_bindings b join auth."user" u on u.id = b.provider_subject_id
          where b.principal_id::text = p->'principal'->>'principalId' and b.tenant_id = s.tenant_id
            and b.status = 'active' order by b.created_at limit 1) as email,
        (select le.legal_name from core.legal_entities le
          where le.legal_entity_id = s.legal_entity_id and le.tenant_id = s.tenant_id) as "legalName",
        (select coalesce(jsonb_agg(n), '[]'::jsonb) from jsonb_array_elements(coalesce(s.state->'notifications', '[]'::jsonb)) n
          where n->'recipient'->>'principalId' = p->'principal'->>'principalId') as "notifications"
      from facility_operations.agenda_states s
      cross join lateral jsonb_array_elements(coalesce(s.state->'preferences', '[]'::jsonb)) p
      where s.tenant_id = ${scope.tenantId}::uuid and s.legal_entity_id = ${scope.legalEntityId}::uuid
        and s.agenda = 'agenda' and p->'principal'->>'principalId' in ${sql.in(principalIds)}`;
  return yield* Effect.forEach(
    rows,
    (row) =>
      Effect.all(
        {
          notifications: Schema.decodeUnknownEffect(StoredNotificationsSchema)(row.notifications),
          preference: Schema.decodeUnknownEffect(StoredPreferenceSchema)(row.preference),
        },
        { concurrency: 1 },
      ).pipe(
        Effect.map(({ notifications, preference }): AgendaRecipientInput => ({
          email: row.email,
          legalEntityId: row.legalEntityId,
          legalName: row.legalName,
          notifications,
          preference,
          principalId: row.principalId,
          tenantId: row.tenantId,
        })),
      ),
    { concurrency: 1 },
  );
});

/** Scoped committed withdrawal statements, only pending ids discovered by the migration-owned scheduler. */
export const readStorefrontWithdrawals = Effect.fn('EmailSources.readStorefrontWithdrawals')(
  function* readStorefrontWithdrawals(scope: DeliveryScope, withdrawalIds: readonly string[]) {
    if (withdrawalIds.length === 0) {
      return [];
    }
    const sql = yield* PgClient.PgClient;
    const rows = yield* sql<{ readonly withdrawal: unknown }>`
      select json_build_object(
        'id', w.id,
        'orderNumber', w.order_number,
        'customerName', w.customer_name,
        'customerEmail', w.customer_email,
        'declarationText', w.declaration_text,
        'submittedAt', to_char(w.submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) as "withdrawal"
      from demo_merchandise.withdrawals w
      where w.tenant_id = ${scope.tenantId}::uuid and w.legal_entity_id = ${scope.legalEntityId}::uuid
        and w.id in ${sql.in(withdrawalIds)}
      order by w.submitted_at, w.id`;
    return yield* Effect.forEach(
      rows,
      (row) =>
        Schema.decodeUnknownEffect(StorefrontWithdrawalInputSchema)(row.withdrawal).pipe(
          Effect.map((withdrawal) => ({
            ...withdrawal,
            submittedAt: DateTime.formatIso(withdrawal.submittedAt),
          })),
        ),
      { concurrency: 1 },
    );
  },
);

/** Scoped committed task state, only pending ids discovered by the migration-owned scheduler. */
export const readStorefrontInquiryTasks = Effect.fn('Sources.readStorefrontInquiryTasks')(
  function* readStorefrontInquiryTasks(scope: DeliveryScope, taskIds: readonly string[]) {
    if (taskIds.length === 0) {
      return [];
    }
    const sql = yield* PgClient.PgClient;
    const rows = yield* sql<{ readonly task: unknown }>`
      select t as task from work_tasks.work_states s,
        jsonb_array_elements(coalesce(s.state->'tasks', '[]'::jsonb)) t
      where s.tenant_id = ${scope.tenantId}::uuid and s.legal_entity_id = ${scope.legalEntityId}::uuid
        and t->'ref'->>'resourceId' in ${sql.in(taskIds)} and t->'storefrontInquiry' is not null
      order by t->>'createdAt', t->'ref'->>'resourceId'`;
    return yield* Effect.forEach(
      rows,
      (row) => Schema.decodeUnknownEffect(Schema.toEncoded(StorefrontInquiryTaskSchema))(row.task),
      { concurrency: 1 },
    );
  },
);
