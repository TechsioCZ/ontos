// Delivery ledger for the demo e-mail dispatcher: one row per e-mail of one company (primary key = tenant, legal entity,
// dedupe_key), so the same key in another company is another e-mail. RLS scopes every row to its tenant + legal entity:
// claim/finish/recoverInterrupted run inside inDeliveryScope and restate the scope in their predicates.
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Schema } from 'effect';
import type {
  DeliveryOutcome,
  EmailDeliverySource,
  EmailDeliveryView,
  PlannedEmail,
  RentReminderInput,
} from './contract.ts';
import { inDeliveryScope } from './scope.ts';

class EmailLedgerSettingsMissing extends Schema.TaggedError<EmailLedgerSettingsMissing>()(
  'EmailLedgerSettingsMissing',
  { message: Schema.String },
) {}

export const readEnabledSince = Effect.gen(function* readEnabledSince() {
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{
    readonly value: string;
  }>`select value from demo_email.settings where key = 'enabled_since'`;
  const value = rows[0]?.value;
  if (value === undefined) {
    return yield* Effect.die(
      new EmailLedgerSettingsMissing({ message: 'demo_email.settings enabled_since is missing' }),
    );
  }
  yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(value);
  return value;
});

/** A row of this scope left in SENDING by a crashed process may already have been sent: mark UNKNOWN, never resend. */
export const recoverInterrupted = Effect.gen(function* recoverInterrupted() {
  const sql = yield* PgClient.PgClient;
  const rows = yield* sql<{ readonly dedupe_key: string }>`
    update demo_email.deliveries set status = 'UNKNOWN', error_tag = 'interrupted', updated_at = now()
    where status = 'SENDING' and updated_at < now() - interval '5 minutes' returning dedupe_key`;
  return rows.length;
});

/** A RETRY row older than this is given up: FAILED („Odeslání selhalo“), never left waiting forever. */
export const RETRY_WINDOW_HOURS = 24;

/**
 * Returns true only when THIS call owns the send (fresh claim, or a due RETRY re-claimed). A re-claim records the
 * recipient and subject of this attempt (an inquiry held without an inbox gets the inbox it is finally sent to).
 * RETRY backs off 10 s, 20 s, 40 s, then every 60 s, so an SMTP outage of any length heals by itself once the
 * server is back; after RETRY_WINDOW_HOURS the row becomes FAILED instead.
 */
export const claim = Effect.fn('EmailLedger.claim')(function* claimDelivery(
  planned: Omit<PlannedEmail, 'html' | 'text'>,
) {
  const sql = yield* PgClient.PgClient;
  const inserted = yield* sql<{ readonly dedupe_key: string }>`
      insert into demo_email.deliveries (dedupe_key, source, event, event_label, tenant_id, legal_entity_id, subject_id, subject_number, recipient, email_subject, status, attempts, event_at)
      values (${planned.dedupeKey}, ${planned.source}, ${planned.event}, ${planned.eventLabel}, ${planned.tenantId}::uuid, ${planned.legalEntityId}::uuid, ${planned.subjectId}, ${planned.subjectNumber}, ${planned.recipient}, ${planned.subject}, 'SENDING', 1, ${planned.eventAt}::timestamptz)
      on conflict (tenant_id, legal_entity_id, dedupe_key) do nothing
      returning dedupe_key`;
  if (inserted.length === 1) {
    return true;
  }
  yield* sql`
      update demo_email.deliveries set status = 'FAILED', error_tag = 'retry_window_expired', updated_at = now()
      where tenant_id = ${planned.tenantId}::uuid and legal_entity_id = ${planned.legalEntityId}::uuid
        and dedupe_key = ${planned.dedupeKey} and status = 'RETRY'
        and created_at < now() - make_interval(hours => ${RETRY_WINDOW_HOURS})`;
  const retried = yield* sql<{ readonly dedupe_key: string }>`
      update demo_email.deliveries set status = 'SENDING', attempts = attempts + 1, recipient = ${planned.recipient},
        email_subject = ${planned.subject}, updated_at = now()
      where tenant_id = ${planned.tenantId}::uuid and legal_entity_id = ${planned.legalEntityId}::uuid
        and dedupe_key = ${planned.dedupeKey} and status = 'RETRY'
        and updated_at < now() - make_interval(secs => least(60, 10 * power(2, least(attempts - 1, 3))))
      returning dedupe_key`;
  return retried.length === 1;
});

/** The ledger identity of one delivery: its company and its key within that company. */
export type DeliveryIdentity = Pick<PlannedEmail, 'dedupeKey' | 'legalEntityId' | 'tenantId'>;

export const finish = Effect.fn('EmailLedger.finish')(function* finishDelivery(
  delivery: DeliveryIdentity,
  outcome: DeliveryOutcome,
) {
  const sql = yield* PgClient.PgClient;
  const messageId = outcome.status === 'SENT' ? outcome.messageId : null;
  const errorTag = outcome.status === 'SENT' ? null : outcome.errorTag;
  yield* sql`
      update demo_email.deliveries set status = ${outcome.status}, message_id = ${messageId}, error_tag = ${errorTag},
        sent_at = case when ${outcome.status}::text = 'SENT' then now() else sent_at end, updated_at = now()
      where tenant_id = ${delivery.tenantId}::uuid and legal_entity_id = ${delivery.legalEntityId}::uuid
        and dedupe_key = ${delivery.dedupeKey} and status = 'SENDING'`;
});

/**
 * A due inquiry while the deployment names no staff inbox: recorded as RETRY (`inquiry_inbox_missing`), so it is
 * visible, is retried with the normal backoff and goes out once an inbox is configured, and becomes FAILED after
 * RETRY_WINDOW_HOURS like any other undeliverable attempt.
 */
export const holdInquiryWithoutInbox = Effect.fn('EmailLedger.holdInquiryWithoutInbox')(function* holdInquiry(
  planned: Omit<PlannedEmail, 'html' | 'text'>,
) {
  if (!(yield* claim(planned))) {
    return false;
  }
  yield* finish(planned, { errorTag: 'inquiry_inbox_missing', status: 'RETRY' });
  return true;
});

/** Settle an observed invalid reminder without rendering or sending, so old rows cannot block the due page. */
export const skipIneligibleRentReminder = Effect.fn('EmailLedger.skipIneligibleRentReminder')(function* skipReminder(
  input: RentReminderInput,
) {
  if (input.invoiceDirection === 'OUTGOING') {
    return false;
  }
  const delivery: DeliveryIdentity = {
    dedupeKey: `rent-reminder:${input.reminder.id}`,
    legalEntityId: input.legalEntityId,
    tenantId: input.tenantId,
  };
  const claimed = yield* claim({
    ...delivery,
    event: 'PAYMENT_REMINDER',
    eventAt: input.reminder.createdAt,
    eventLabel: 'Upomínka k úhradě',
    recipient: input.reminder.recipient.trim(),
    source: 'rent-reminder',
    subject: 'Upomínka nebyla odeslána',
    subjectId: input.reminder.id,
    subjectNumber: input.invoiceNumber ?? '',
  });
  if (!claimed) {
    return false;
  }
  yield* finish(delivery, {
    errorTag: input.invoiceDirection === null ? 'reminder_invoice_missing' : 'reminder_invoice_not_outgoing',
    status: 'SKIPPED',
  });
  return true;
});

/**
 * Who may read receipts: staff of one company (verified OntOS session → tenant + selected legal entity), or the
 * buyer of one order of the storefront company that sold it (order number + the e-mail address it was placed with).
 */
export type DeliveryReadScope =
  | {
      readonly kind: 'company';
      readonly legalEntityId: string;
      readonly principalId: string;
      readonly tenantId: string;
    }
  | { readonly kind: 'buyer'; readonly legalEntityId: string; readonly recipient: string };

/** Public receipts only: never selects the e-mail address or the message body. */
export interface DeliveryReceiptQuery {
  readonly scope: DeliveryReadScope;
  readonly source: EmailDeliverySource;
  readonly subjectIds: readonly string[];
  readonly subjectNumbers: readonly string[];
}

export const listDeliveries = Effect.fn('EmailLedger.listDeliveries')(function* readDeliveryReceipts(
  query: DeliveryReceiptQuery,
) {
  const sql = yield* PgClient.PgClient;
  // The storefront company's tenant, and when its order e-mails started. A buyer names only the selling company; a
  // company that does not exist, or whose orders get no e-mails, is a definite answer, not an error.
  const [storefront] =
    query.source === 'akros-order' || query.scope.kind === 'buyer'
      ? yield* sql<{ readonly enabledSince: string | null; readonly tenantId: string }>`
          select tenant_id::text as "tenantId", enabled_since as "enabledSince"
          from demo_email.storefront_orders(${query.scope.legalEntityId}::uuid)`
      : [];
  const orderEmailsSince = query.source === 'akros-order' ? (storefront?.enabledSince ?? null) : null;
  const tenantId = query.scope.kind === 'company' ? query.scope.tenantId : storefront?.tenantId;
  if ((query.subjectIds.length === 0 && query.subjectNumbers.length === 0) || tenantId === undefined) {
    return { deliveries: [], orderEmailsSince };
  }
  // A buyer reads the receipts of the selling storefront company only, matched by the address the order was placed with.
  const scope = { legalEntityId: query.scope.legalEntityId, tenantId };
  const recipient = query.scope.kind === 'buyer' ? query.scope.recipient.trim().toLowerCase() : null;
  // Unused lists become '' so each query keeps one static shape. An empty id or number never identifies a subject (''
  // is the stored "number unknown"), so both are excluded below: an id-only query must not match every row whose
  // number is unknown.
  const ids = query.subjectIds.length > 0 ? query.subjectIds : [''];
  const numbers = query.subjectNumbers.length > 0 ? query.subjectNumbers : [''];
  const rows = yield* inDeliveryScope(
    scope,
    sql<EmailDeliveryView>`
      select source, event, event_label as "eventLabel", status, subject_id as "subjectId", subject_number as "subjectNumber",
        -- The stored error tag as a category staff can act on (EmailDeliveryReasonSchema); null when there is none.
        case
          when status not in ('RETRY', 'FAILED', 'UNKNOWN', 'SKIPPED') then null
          when error_tag = 'EmailDeliveryRejected' then 'provider_rejected'
          when error_tag = 'EmailDeliveryInvalidMessage' then 'invalid_message'
          when error_tag in ('EmailDeliveryUnavailable', 'retry_window_expired') then 'provider_unavailable'
          when error_tag in ('EmailDeliveryAcceptanceIndeterminate', 'interrupted') then 'outcome_unknown'
          when error_tag = 'undeliverable_recipient' then 'undeliverable_recipient'
        end as reason,
        to_char(event_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "eventAt",
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
        case when sent_at is null then null else to_char(sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end as "sentAt"
      from demo_email.deliveries
      where source = ${query.source}
        and error_tag is distinct from 'disabled_by_storefront'
        and ((subject_id <> '' and subject_id in ${sql.in(ids)})
          or (subject_number <> '' and subject_number in ${sql.in(numbers)}))
        and tenant_id = ${scope.tenantId}::uuid and legal_entity_id = ${scope.legalEntityId}::uuid
        and (${recipient}::text is null or lower(recipient) = ${recipient}::text)`,
  );
  const merged = new Map<string, EmailDeliveryView>();
  for (const row of rows) {
    merged.set(`${row.subjectId}:${row.event}`, row);
  }
  const deliveries = [...merged.values()].toSorted(
    (left, right) =>
      DateTime.toEpochMillis(DateTime.makeUnsafe(left.eventAt)) -
      DateTime.toEpochMillis(DateTime.makeUnsafe(right.eventAt)),
  );
  return { deliveries, orderEmailsSince };
});
