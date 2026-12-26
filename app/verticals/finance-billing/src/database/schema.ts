import { tenantLegalEntityRlsPolicies } from '@app/core-runtime';
import { defineRelations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Schema } from 'effect';

export const financeSchema = pgSchema('finance_billing');
const scopeColumns = () => ({
  legalEntityId: uuid('legal_entity_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
});
type ScopedTable = Readonly<Record<'legalEntityId' | 'tenantId', AnyPgColumn>>;
const policies = (name: string, table: ScopedTable) =>
  tenantLegalEntityRlsPolicies(name, table.tenantId, table.legalEntityId);

/** Recovery copy only. Not part of financeRelations; remove with the later drop-retired-finance-states migration. */
export const retiredFinanceStates = financeSchema.table.withRLS(
  'finance_states',
  {
    ...scopeColumns(),
    revision: integer('revision').default(0).notNull(),
    state: jsonb('state').$type<Schema.Json>().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId] }),
    check('finance_billing_revision_nonnegative', sql`${table.revision} >= 0`),
    check('finance_billing_state_object', sql`jsonb_typeof(${table.state}) = 'object'`),
    policies('finance_billing_scope', table)[0],
  ],
);

/** The published compare-and-set token. Optional empty collections and absent collections differ on the wire. */
export const ledgerRevisions = financeSchema.table.withRLS(
  'ledger_revisions',
  {
    ...scopeColumns(),
    collections: text('collections').array().notNull().default([]),
    revision: integer('revision').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId] }),
    check('finance_revision_nonnegative', sql`${table.revision} >= 0`),
    ...policies('ledger_revisions', table),
  ],
);
const ledgerKey = (name: string, table: ScopedTable) =>
  foreignKey({
    columns: [table.tenantId, table.legalEntityId],
    foreignColumns: [ledgerRevisions.tenantId, ledgerRevisions.legalEntityId],
    name,
  }).onDelete('cascade');

/** The series advances only with an invoice insert, never in a non-transactional sequence. */
export const invoiceCounters = financeSchema.table.withRLS(
  'invoice_counters',
  {
    ...scopeColumns(),
    lastNumber: bigint('last_number', { mode: 'number' }).notNull(),
    series: text('series').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.series] }),
    ledgerKey('invoice_counter_ledger_fk', table),
    check('invoice_number_range', sql`${table.lastNumber} between 0 and 9007199254740991`),
    ...policies('invoice_counters', table),
  ],
);

export const invoices = financeSchema.table.withRLS(
  'invoices',
  {
    ...scopeColumns(),
    accountingCorrelation: text('accounting_correlation').notNull(),
    accountingSyncState: text('accounting_sync_state').notNull(),
    approvedAt: text('approved_at'),
    approvedByLabel: text('approved_by_label'),
    budgetCategory: text('budget_category'),
    businessState: text('business_state').notNull(),
    contractRef: jsonb('contract_ref').$type<Schema.Json>(),
    correctsInvoiceRef: jsonb('corrects_invoice_ref').$type<Schema.Json>(),
    costCenter: text('cost_center'),
    counterpartyCompanyId: text('counterparty_company_id'),
    counterpartyName: text('counterparty_name'),
    counterpartyRef: jsonb('counterparty_ref').$type<Schema.Json>().notNull(),
    createdAt: text('created_at').notNull(),
    currency: text('currency').notNull(),
    direction: text('direction').notNull(),
    documentKind: text('document_kind'),
    documentNumber: text('document_number').notNull(),
    dueDate: date('due_date').notNull(),
    externalAccountingReference: text('external_accounting_reference'),
    id: text('id').notNull(),
    issueDate: date('issue_date').notNull(),
    note: text('note'),
    number: text('number'),
    occupancyRef: jsonb('occupancy_ref').$type<Schema.Json>(),
    opportunityId: text('opportunity_id'),
    paidMinor: bigint('paid_minor', { mode: 'number' }).notNull(),
    partyId: text('party_id'),
    paymentState: text('payment_state').notNull(),
    paymentTerms: jsonb('payment_terms').$type<Schema.Json>(),
    position: bigint('position', { mode: 'number' }).notNull(),
    preparedAt: text('prepared_at'),
    preparedByLabel: text('prepared_by_label'),
    priorSettlement: jsonb('prior_settlement').$type<Schema.Json>(),
    propertyRef: jsonb('property_ref').$type<Schema.Json>(),
    recurringPeriod: text('recurring_period'),
    recurringTemplateId: text('recurring_template_id'),
    reviewState: text('review_state'),
    sourceOrder: jsonb('source_order').$type<Schema.Json>(),
    subtotalMinor: bigint('subtotal_minor', { mode: 'number' }),
    taskRef: jsonb('task_ref').$type<Schema.Json>(),
    totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
    unitRef: jsonb('unit_ref').$type<Schema.Json>(),
    updatedAt: text('updated_at').notNull(),
    vatMinor: bigint('vat_minor', { mode: 'number' }),
    vatRecap: jsonb('vat_recap').$type<Schema.Json>(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('invoices_ledger_fk', table),
    unique('invoices_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    unique('invoices_number_uk').on(table.tenantId, table.legalEntityId, table.number),
    index('invoices_opportunity_idx').on(table.tenantId, table.legalEntityId, table.opportunityId),
    check(
      'invoices_values_ck',
      sql`length(${table.id}) between 1 and 500 and
      jsonb_typeof(${table.contractRef}) = 'object' and
      (${table.contractRef} is null or (${table.contractRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.contractRef}->>'resourceId'),0) > 0)) and
      jsonb_typeof(${table.counterpartyRef}) = 'object' and
      (${table.counterpartyRef} is null or (${table.counterpartyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.counterpartyRef}->>'resourceId'),0) > 0)) and
      ${table.currency} = 'CZK' and
      ${table.direction} in ('INCOMING','OUTGOING') and
      length(${table.documentNumber}) between 1 and 500 and
      length(${table.note}) between 1 and 500 and
      jsonb_typeof(${table.occupancyRef}) = 'object' and
      (${table.occupancyRef} is null or (${table.occupancyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.occupancyRef}->>'resourceId'),0) > 0)) and
      length(${table.partyId}) between 1 and 500 and
      jsonb_typeof(${table.propertyRef}) = 'object' and
      (${table.propertyRef} is null or (${table.propertyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.propertyRef}->>'resourceId'),0) > 0)) and
      jsonb_typeof(${table.taskRef}) = 'object' and
      (${table.taskRef} is null or (${table.taskRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.taskRef}->>'resourceId'),0) > 0)) and
      ${table.totalMinor} between 1 and 1000000000000 and
      jsonb_typeof(${table.unitRef}) = 'object' and
      (${table.unitRef} is null or (${table.unitRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.unitRef}->>'resourceId'),0) > 0)) and
      ${table.approvedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.approvedAt}::timestamptz) and
      length(${table.approvedByLabel}) between 1 and 500 and
      length(${table.costCenter}) between 1 and 500 and
      jsonb_typeof(${table.paymentTerms}) = 'object' and
      ${table.preparedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.preparedAt}::timestamptz) and
      length(${table.preparedByLabel}) between 1 and 500 and
      jsonb_typeof(${table.priorSettlement}) = 'object' and
      ${table.reviewState} = 'PREPARED' and
      length(${table.budgetCategory}) between 1 and 500 and
      jsonb_typeof(${table.correctsInvoiceRef}) = 'object' and
      (${table.correctsInvoiceRef} is null or (${table.correctsInvoiceRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.correctsInvoiceRef}->>'resourceId'),0) > 0)) and
      length(${table.counterpartyCompanyId}) between 1 and 500 and
      jsonb_typeof(${table.sourceOrder}) = 'object' and
      length(${table.counterpartyName}) between 1 and 500 and
      ${table.documentKind} in ('STANDARD','ADVANCE','PARTIAL','FINAL','RECURRING') and
      ${table.recurringPeriod} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and
      length(${table.recurringTemplateId}) between 1 and 500 and
      length(${table.accountingCorrelation}) between 1 and 500 and
      ${table.accountingSyncState} in ('NOT_SYNCED','PENDING','SYNCED','FAILED') and
      ${table.businessState} in ('DRAFT','CONFIRMED','VOIDED') and
      ${table.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.createdAt}::timestamptz) and
      length(${table.externalAccountingReference}) between 1 and 500 and
      ${table.number} ~ '^FV-[0-9]{4}-[0-9]{4,}$' and
      length(${table.opportunityId}) between 1 and 500 and
      ${table.paidMinor} between 0 and 1000000000000 and
      ${table.paymentState} in ('UNPAID','PAID','PARTIALLY_PAID') and
      ${table.subtotalMinor} between 0 and 1000000000000 and
      ${table.updatedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.updatedAt}::timestamptz) and
      ${table.vatMinor} between 0 and 1000000000000 and
      jsonb_typeof(${table.vatRecap}) = 'array' and jsonb_array_length(${table.vatRecap}) <= 8`,
    ),
    ...policies('invoices', table),
  ],
);

export const invoiceLines = financeSchema.table.withRLS(
  'invoice_lines',
  {
    ...scopeColumns(),
    description: text('description').notNull(),
    discount: jsonb('discount').$type<Schema.Json>(),
    invoiceId: text('invoice_id').notNull(),
    position: integer('position').notNull(),
    priceListItemId: text('price_list_item_id'),
    productId: text('product_id'),
    quantity: integer('quantity').notNull(),
    taxRuleRevisionRef: jsonb('tax_rule_revision_ref').$type<Schema.Json>(),
    unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
    vatClassification: text('vat_classification'),
    vatRate: integer('vat_rate').notNull(),
    vatTreatment: text('vat_treatment'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.invoiceId, table.position] }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invoiceId],
      foreignColumns: [invoices.tenantId, invoices.legalEntityId, invoices.id],
      name: 'invoice_lines_parent_fk',
    }).onDelete('cascade'),
    check(
      'invoice_lines_values_ck',
      sql`${table.position} between 1 and 200 and
      length(${table.description}) between 1 and 500 and
      jsonb_typeof(${table.discount}) = 'object' and
      length(${table.priceListItemId}) between 1 and 500 and
      length(${table.productId}) between 1 and 500 and
      ${table.quantity} between 1 and 1000000 and
      ${table.unitPriceMinor} between 0 and 1000000000000 and
      ${table.vatRate} between 0 and 100 and
      length(${table.vatClassification}) between 1 and 500 and
      ${table.vatTreatment} in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      jsonb_typeof(${table.taxRuleRevisionRef}) = 'object' and
      (${table.taxRuleRevisionRef} is null or (${table.taxRuleRevisionRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.taxRuleRevisionRef}->>'resourceId'),0) > 0)) and
      (${table.vatTreatment} is null or (${table.vatRate} = 0 and ${table.vatClassification} is null)) and
      (${table.taxRuleRevisionRef} is null or ${table.vatClassification} is not null)`,
    ),
    ...policies('invoice_lines', table),
  ],
);

export const financialPlanEntries = financeSchema.table.withRLS(
  'financial_plan_entries',
  {
    ...scopeColumns(),
    category: text('category').notNull(),
    currency: text('currency').notNull(),
    id: text('id').notNull(),
    kind: text('kind').notNull(),
    periodEndExclusive: date('period_end_exclusive').notNull(),
    periodStart: date('period_start').notNull(),
    plannedMinor: bigint('planned_minor', { mode: 'number' }).notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    propertyRef: jsonb('property_ref').$type<Schema.Json>().notNull(),
    state: text('state').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('financial_plan_entries_ledger_fk', table),
    unique('financial_plan_entries_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'financial_plan_entries_values_ck',
      sql`length(${table.id}) between 1 and 500 and
      length(${table.category}) between 1 and 500 and
      ${table.currency} = 'CZK' and
      ${table.kind} in ('COST','REVENUE') and
      ${table.plannedMinor} between 0 and 1000000000000 and
      jsonb_typeof(${table.propertyRef}) = 'object' and
      (${table.propertyRef} is null or (${table.propertyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.propertyRef}->>'resourceId'),0) > 0)) and
      ${table.state} in ('PLANNED','CANCELLED','CONFIRMED')`,
    ),
    ...policies('financial_plan_entries', table),
  ],
);

export const documentMetadata = financeSchema.table.withRLS(
  'document_metadata',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    fileName: text('file_name').notNull(),
    id: text('id').notNull(),
    invoiceResourceId: text('invoice_resource_id'),
    mimeType: text('mime_type').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    uploadedAt: text('uploaded_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('document_metadata_ledger_fk', table),
    unique('document_metadata_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invoiceResourceId],
      foreignColumns: [invoices.tenantId, invoices.legalEntityId, invoices.id],
      name: 'document_metadata_invoice_fk',
    }),
    index('document_metadata_invoice_idx').on(table.tenantId, table.legalEntityId, table.invoiceResourceId),
    check(
      'document_metadata_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      length(${table.fileName}) between 1 and 500 and
      length(${table.id}) between 1 and 500 and
      length(${table.invoiceResourceId}) between 1 and 500 and
      length(${table.mimeType}) between 1 and 500 and
      length(${table.sha256}) between 1 and 500 and
      ${table.sizeBytes} between 1 and 9007199254740991 and
      ${table.uploadedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.uploadedAt}::timestamptz)`,
    ),
    ...policies('document_metadata', table),
  ],
);

export const manualPayments = financeSchema.table.withRLS(
  'manual_payments',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    id: text('id').notNull(),
    invoiceResourceId: text('invoice_resource_id').notNull(),
    note: text('note'),
    paidOn: date('paid_on').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    recordedAt: text('recorded_at').notNull(),
    source: text('source'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('manual_payments_ledger_fk', table),
    unique('manual_payments_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invoiceResourceId],
      foreignColumns: [invoices.tenantId, invoices.legalEntityId, invoices.id],
      name: 'manual_payments_invoice_fk',
    }),
    index('manual_payments_invoice_idx').on(table.tenantId, table.legalEntityId, table.invoiceResourceId),
    check(
      'manual_payments_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      ${table.amountMinor} between 1 and 1000000000000 and
      length(${table.id}) between 1 and 500 and
      length(${table.invoiceResourceId}) between 1 and 500 and
      length(${table.note}) between 1 and 500 and
      ${table.recordedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.recordedAt}::timestamptz) and
      ${table.source} = 'IMPORT'`,
    ),
    ...policies('manual_payments', table),
  ],
);

export const reminders = financeSchema.table.withRLS(
  'reminders',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    createdAt: text('created_at').notNull(),
    deliveryMode: text('delivery_mode').notNull(),
    id: text('id').notNull(),
    invoiceResourceId: text('invoice_resource_id').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    recipient: text('recipient').notNull(),
    status: text('status').notNull(),
    text: text('text').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('reminders_ledger_fk', table),
    unique('reminders_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invoiceResourceId],
      foreignColumns: [invoices.tenantId, invoices.legalEntityId, invoices.id],
      name: 'reminders_invoice_fk',
    }),
    index('reminders_invoice_idx').on(table.tenantId, table.legalEntityId, table.invoiceResourceId),
    check(
      'reminders_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      ${table.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.createdAt}::timestamptz) and
      ${table.deliveryMode} = 'EMAIL' and
      length(${table.id}) between 1 and 500 and
      length(${table.invoiceResourceId}) between 1 and 500 and
      length(${table.recipient}) between 1 and 500 and
      ${table.status} = 'QUEUED' and
      length(${table.text}) between 1 and 4000`,
    ),
    ...policies('reminders', table),
  ],
);

export const recurringTemplates = financeSchema.table.withRLS(
  'recurring_templates',
  {
    ...scopeColumns(),
    active: boolean('active').notNull(),
    contractRef: jsonb('contract_ref').$type<Schema.Json>(),
    counterpartyName: text('counterparty_name'),
    counterpartyRef: jsonb('counterparty_ref').$type<Schema.Json>().notNull(),
    createdAt: text('created_at').notNull(),
    dueDays: integer('due_days').notNull(),
    id: text('id').notNull(),
    issueDay: integer('issue_day').notNull(),
    name: text('name').notNull(),
    occupancyRef: jsonb('occupancy_ref').$type<Schema.Json>(),
    partyId: text('party_id'),
    position: bigint('position', { mode: 'number' }).notNull(),
    propertyRef: jsonb('property_ref').$type<Schema.Json>(),
    unitRef: jsonb('unit_ref').$type<Schema.Json>(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('recurring_templates_ledger_fk', table),
    unique('recurring_templates_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'recurring_templates_values_ck',
      sql`jsonb_typeof(${table.contractRef}) = 'object' and
      (${table.contractRef} is null or (${table.contractRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.contractRef}->>'resourceId'),0) > 0)) and
      length(${table.counterpartyName}) between 1 and 500 and
      jsonb_typeof(${table.counterpartyRef}) = 'object' and
      (${table.counterpartyRef} is null or (${table.counterpartyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.counterpartyRef}->>'resourceId'),0) > 0)) and
      ${table.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.createdAt}::timestamptz) and
      ${table.dueDays} between 1 and 90 and
      length(${table.id}) between 1 and 500 and
      ${table.issueDay} between 1 and 28 and
      length(${table.name}) between 1 and 500 and
      jsonb_typeof(${table.occupancyRef}) = 'object' and
      (${table.occupancyRef} is null or (${table.occupancyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.occupancyRef}->>'resourceId'),0) > 0)) and
      length(${table.partyId}) between 1 and 500 and
      jsonb_typeof(${table.propertyRef}) = 'object' and
      (${table.propertyRef} is null or (${table.propertyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.propertyRef}->>'resourceId'),0) > 0)) and
      jsonb_typeof(${table.unitRef}) = 'object' and
      (${table.unitRef} is null or (${table.unitRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.unitRef}->>'resourceId'),0) > 0))`,
    ),
    ...policies('recurring_templates', table),
  ],
);

export const templateLines = financeSchema.table.withRLS(
  'template_lines',
  {
    ...scopeColumns(),
    description: text('description').notNull(),
    discount: jsonb('discount').$type<Schema.Json>(),
    position: integer('position').notNull(),
    priceListItemId: text('price_list_item_id'),
    productId: text('product_id'),
    quantity: integer('quantity').notNull(),
    taxRuleRevisionRef: jsonb('tax_rule_revision_ref').$type<Schema.Json>(),
    templateId: text('template_id').notNull(),
    unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
    vatClassification: text('vat_classification'),
    vatRate: integer('vat_rate').notNull(),
    vatTreatment: text('vat_treatment'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.templateId, table.position] }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.templateId],
      foreignColumns: [recurringTemplates.tenantId, recurringTemplates.legalEntityId, recurringTemplates.id],
      name: 'template_lines_parent_fk',
    }).onDelete('cascade'),
    check(
      'template_lines_values_ck',
      sql`${table.position} between 1 and 200 and
      length(${table.description}) between 1 and 500 and
      jsonb_typeof(${table.discount}) = 'object' and
      length(${table.priceListItemId}) between 1 and 500 and
      length(${table.productId}) between 1 and 500 and
      ${table.quantity} between 1 and 1000000 and
      ${table.unitPriceMinor} between 0 and 1000000000000 and
      ${table.vatRate} between 0 and 100 and
      length(${table.vatClassification}) between 1 and 500 and
      ${table.vatTreatment} in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      jsonb_typeof(${table.taxRuleRevisionRef}) = 'object' and
      (${table.taxRuleRevisionRef} is null or (${table.taxRuleRevisionRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.taxRuleRevisionRef}->>'resourceId'),0) > 0)) and
      (${table.vatTreatment} is null or (${table.vatRate} = 0 and ${table.vatClassification} is null)) and
      (${table.taxRuleRevisionRef} is null or ${table.vatClassification} is not null)`,
    ),
    ...policies('template_lines', table),
  ],
);

export const accountingExports = financeSchema.table.withRLS(
  'accounting_exports',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    batchNumber: text('batch_number').notNull(),
    confirmationEvidence: text('confirmation_evidence'),
    confirmedAt: text('confirmed_at'),
    confirmedByLabel: text('confirmed_by_label'),
    content: text('content').notNull(),
    createdAt: text('created_at').notNull(),
    failedAt: text('failed_at'),
    failedByLabel: text('failed_by_label'),
    failureReason: text('failure_reason'),
    fileName: text('file_name').notNull(),
    format: text('format').notNull(),
    handedOverAt: text('handed_over_at'),
    handedOverByLabel: text('handed_over_by_label'),
    id: text('id').notNull(),
    issuerIco: text('issuer_ico'),
    issuerName: text('issuer_name'),
    position: bigint('position', { mode: 'number' }).notNull(),
    schemaVersion: text('schema_version').notNull(),
    sha256: text('sha256').notNull(),
    status: text('status').notNull(),
    version: bigint('version', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('accounting_exports_ledger_fk', table),
    unique('accounting_exports_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'accounting_exports_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      length(${table.batchNumber}) between 1 and 500 and
      length(${table.confirmationEvidence}) between 1 and 500 and
      ${table.confirmedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.confirmedAt}::timestamptz) and
      length(${table.confirmedByLabel}) between 1 and 500 and
      length(${table.content}) between 0 and 2000000 and
      ${table.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.createdAt}::timestamptz) and
      length(${table.fileName}) between 1 and 500 and
      ${table.format} in ('CSV','JSON','POHODA_XML') and
      length(${table.id}) between 1 and 500 and
      ${table.issuerIco} ~ '^[0-9]{8}$' and
      length(${table.issuerName}) between 1 and 500 and
      ${table.schemaVersion} = 'ontos-finance-export/1' and
      length(${table.sha256}) between 1 and 500 and
      ${table.failedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.failedAt}::timestamptz) and
      length(${table.failedByLabel}) between 1 and 500 and
      length(${table.failureReason}) between 1 and 500 and
      ${table.handedOverAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.handedOverAt}::timestamptz) and
      length(${table.handedOverByLabel}) between 1 and 500 and
      ${table.status} in ('PREPARED','HANDED_OVER','CONFIRMED_BY_ACCOUNTANT','FAILED') and
      ${table.version} between 1 and 9007199254740991`,
    ),
    ...policies('accounting_exports', table),
  ],
);

export const exportInvoices = financeSchema.table.withRLS(
  'export_invoices',
  {
    ...scopeColumns(),
    exportId: text('export_id').notNull(),
    invoiceResourceId: text('invoice_resource_id').notNull(),
    position: integer('position').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.exportId, table.position] }),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.exportId],
      foreignColumns: [accountingExports.tenantId, accountingExports.legalEntityId, accountingExports.id],
      name: 'export_invoices_parent_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.tenantId, table.legalEntityId, table.invoiceResourceId],
      foreignColumns: [invoices.tenantId, invoices.legalEntityId, invoices.id],
      name: 'export_invoices_invoice_fk',
    }),
    index('export_invoices_invoice_idx').on(table.tenantId, table.legalEntityId, table.invoiceResourceId),
    check(
      'export_invoices_values_ck',
      sql`${table.position} between 1 and 1000 and
      length(${table.invoiceResourceId}) between 1 and 500`,
    ),
    ...policies('export_invoices', table),
  ],
);

export const budgetLines = financeSchema.table.withRLS(
  'budget_lines',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    actualManualMinor: bigint('actual_manual_minor', { mode: 'number' }),
    category: text('category').notNull(),
    costCenter: text('cost_center'),
    explanation: text('explanation'),
    id: text('id').notNull(),
    kind: text('kind').notNull(),
    period: text('period').notNull(),
    plannedMinor: bigint('planned_minor', { mode: 'number' }).notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    propertyRef: jsonb('property_ref').$type<Schema.Json>(),
    unitRef: jsonb('unit_ref').$type<Schema.Json>(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('budget_lines_ledger_fk', table),
    unique('budget_lines_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'budget_lines_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      ${table.actualManualMinor} between 0 and 1000000000000 and
      length(${table.category}) between 1 and 500 and
      length(${table.costCenter}) between 1 and 500 and
      length(${table.explanation}) between 1 and 500 and
      length(${table.id}) between 1 and 500 and
      ${table.kind} in ('COST','REVENUE') and
      ${table.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and
      ${table.plannedMinor} between 0 and 1000000000000 and
      jsonb_typeof(${table.propertyRef}) = 'object' and
      (${table.propertyRef} is null or (${table.propertyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.propertyRef}->>'resourceId'),0) > 0)) and
      jsonb_typeof(${table.unitRef}) = 'object' and
      (${table.unitRef} is null or (${table.unitRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.unitRef}->>'resourceId'),0) > 0)) and
      ${table.updatedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.updatedAt}::timestamptz)`,
    ),
    ...policies('budget_lines', table),
  ],
);

export const planItems = financeSchema.table.withRLS(
  'plan_items',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    contractRef: jsonb('contract_ref').$type<Schema.Json>(),
    createdAt: text('created_at').notNull(),
    currency: text('currency').notNull(),
    expectedDate: date('expected_date').notNull(),
    id: text('id').notNull(),
    kind: text('kind').notNull(),
    note: text('note'),
    position: bigint('position', { mode: 'number' }).notNull(),
    probabilityPercent: integer('probability_percent'),
    projectName: text('project_name'),
    propertyRef: jsonb('property_ref').$type<Schema.Json>(),
    title: text('title').notNull(),
    unitRef: jsonb('unit_ref').$type<Schema.Json>(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('plan_items_ledger_fk', table),
    unique('plan_items_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'plan_items_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      ${table.amountMinor} between 1 and 1000000000000 and
      jsonb_typeof(${table.contractRef}) = 'object' and
      (${table.contractRef} is null or (${table.contractRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.contractRef}->>'resourceId'),0) > 0)) and
      ${table.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.createdAt}::timestamptz) and
      ${table.currency} = 'CZK' and
      length(${table.id}) between 1 and 500 and
      ${table.kind} in ('COST','REVENUE') and
      length(${table.note}) between 1 and 500 and
      ${table.probabilityPercent} between 1 and 100 and
      length(${table.projectName}) between 1 and 500 and
      jsonb_typeof(${table.propertyRef}) = 'object' and
      (${table.propertyRef} is null or (${table.propertyRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.propertyRef}->>'resourceId'),0) > 0)) and
      length(${table.title}) between 1 and 500 and
      jsonb_typeof(${table.unitRef}) = 'object' and
      (${table.unitRef} is null or (${table.unitRef}->>'tenantId' is not distinct from ${table.tenantId}::text and coalesce(length(${table.unitRef}->>'resourceId'),0) > 0)) and
      ${table.updatedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.updatedAt}::timestamptz)`,
    ),
    ...policies('plan_items', table),
  ],
);

export const priceListItems = financeSchema.table.withRLS(
  'price_list_items',
  {
    ...scopeColumns(),
    active: boolean('active').notNull(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    code: text('code'),
    id: text('id').notNull(),
    name: text('name').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    unit: text('unit'),
    unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
    updatedAt: text('updated_at').notNull(),
    vatClassification: text('vat_classification'),
    vatRate: integer('vat_rate').notNull(),
    vatTreatment: text('vat_treatment'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.id] }),
    ledgerKey('price_list_items_ledger_fk', table),
    unique('price_list_items_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'price_list_items_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      length(${table.code}) between 1 and 500 and
      length(${table.id}) between 1 and 500 and
      length(${table.name}) between 1 and 500 and
      length(${table.unit}) between 1 and 500 and
      ${table.unitPriceMinor} between 0 and 1000000000000 and
      ${table.updatedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.updatedAt}::timestamptz) and
      ${table.vatRate} between 0 and 100 and
      length(${table.vatClassification}) between 1 and 500 and
      ${table.vatTreatment} in ('EXEMPT','REVERSE_CHARGE','NON_PAYER') and
      (${table.vatTreatment} is null or (${table.vatRate} = 0 and ${table.vatClassification} is null))`,
    ),
    ...policies('price_list_items', table),
  ],
);

export const opportunitiesAwaitingVat = financeSchema.table.withRLS(
  'opportunities_awaiting_vat',
  {
    ...scopeColumns(),
    firstNotReadyAt: text('first_not_ready_at').notNull(),
    opportunityId: text('opportunity_id').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.opportunityId] }),
    ledgerKey('opportunities_awaiting_vat_ledger_fk', table),
    unique('opportunities_awaiting_vat_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'opportunities_awaiting_vat_values_ck',
      sql`length(${table.opportunityId}) between 1 and 500 and
      ${table.firstNotReadyAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.firstNotReadyAt}::timestamptz)`,
    ),
    ...policies('opportunities_awaiting_vat', table),
  ],
);

export const opportunitiesLeftWon = financeSchema.table.withRLS(
  'opportunities_left_won',
  {
    ...scopeColumns(),
    leftAt: text('left_at').notNull(),
    opportunityId: text('opportunity_id').notNull(),
    position: bigint('position', { mode: 'number' }).notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.opportunityId] }),
    ledgerKey('opportunities_left_won_ledger_fk', table),
    unique('opportunities_left_won_order_uk').on(table.tenantId, table.legalEntityId, table.position),
    check(
      'opportunities_left_won_values_ck',
      sql`length(${table.opportunityId}) between 1 and 500 and
      ${table.leftAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.leftAt}::timestamptz) and
      ${table.revision} between 0 and 9007199254740991`,
    ),
    ...policies('opportunities_left_won', table),
  ],
);

export const accountingSetup = financeSchema.table.withRLS(
  'accounting_setup',
  {
    ...scopeColumns(),
    accountant: text('accountant'),
    approvalDate: date('approval_date'),
    issuerCity: text('issuer_city'),
    issuerIco: text('issuer_ico'),
    issuerStreet: text('issuer_street'),
    issuerVatId: text('issuer_vat_id'),
    issuerZip: text('issuer_zip'),
    product: text('product'),
    productVersion: text('product_version'),
    transferFormat: text('transfer_format'),
    updatedAt: text('updated_at'),
    updatedByLabel: text('updated_by_label'),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId] }),
    ledgerKey('accounting_setup_ledger_fk', table),
    check(
      'accounting_setup_values_ck',
      sql`length(${table.issuerCity}) between 1 and 500 and
      ${table.issuerIco} ~ '^[0-9]{8}$' and
      length(${table.issuerStreet}) between 1 and 500 and
      ${table.issuerVatId} ~ '^CZ[0-9]{8,10}$' and
      length(${table.issuerZip}) between 1 and 500 and
      length(${table.accountant}) between 1 and 500 and
      length(${table.product}) between 1 and 500 and
      length(${table.productVersion}) between 1 and 500 and
      length(${table.transferFormat}) between 1 and 500 and
      ${table.updatedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.updatedAt}::timestamptz) and
      length(${table.updatedByLabel}) between 1 and 500`,
    ),
    ...policies('accounting_setup', table),
  ],
);

export const cashFlowOpening = financeSchema.table.withRLS(
  'cash_flow_opening',
  {
    ...scopeColumns(),
    actorLabel: text('actor_label'),
    actorPrincipalId: text('actor_principal_id'),
    confirmedAt: text('confirmed_at').notNull(),
    openingBalanceMinor: bigint('opening_balance_minor', { mode: 'number' }).notNull(),
    openingDate: date('opening_date').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId] }),
    ledgerKey('cash_flow_opening_ledger_fk', table),
    check(
      'cash_flow_opening_values_ck',
      sql`length(${table.actorLabel}) between 1 and 500 and
      length(${table.actorPrincipalId}) between 1 and 500 and
      ${table.confirmedAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' and isfinite(${table.confirmedAt}::timestamptz) and
      ${table.openingBalanceMinor} between -1000000000000 and 1000000000000`,
    ),
    ...policies('cash_flow_opening', table),
  ],
);

export const financeDocumentContents = financeSchema.table.withRLS(
  'finance_document_contents',
  {
    contentBase64: text('content_base64').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    documentId: text('document_id').notNull(),
    legalEntityId: uuid('legal_entity_id').notNull(),
    mimeType: text('mime_type').notNull(),
    tenantId: uuid('tenant_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.legalEntityId, table.documentId] }),
    ...tenantLegalEntityRlsPolicies('finance_billing_document_scope', table.tenantId, table.legalEntityId),
  ],
);
export const gatewayAssertionRedemptions = financeSchema.table(
  'gateway_assertion_redemptions',
  {
    audience: text('audience').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    issuer: text('issuer').notNull(),
    jti: text('jti').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.issuer, table.audience, table.jti] }),
    index('finance_billing_redemption_expiry').on(table.expiresAt),
  ],
);
export const financeRelations = defineRelations({
  accountingExports,
  accountingSetup,
  budgetLines,
  cashFlowOpening,
  documentMetadata,
  exportInvoices,
  financeDocumentContents,
  financialPlanEntries,
  gatewayAssertionRedemptions,
  invoiceCounters,
  invoiceLines,
  invoices,
  ledgerRevisions,
  manualPayments,
  opportunitiesAwaitingVat,
  opportunitiesLeftWon,
  planItems,
  priceListItems,
  recurringTemplates,
  reminders,
  templateLines,
});

/** Columns after tenant_id, legal_entity_id in each scoped primary key. */
export const scopedKeys = {
  accounting_exports: 'id',
  accounting_setup: '',
  budget_lines: 'id',
  cash_flow_opening: '',
  document_metadata: 'id',
  export_invoices: 'export_id,position',
  finance_document_contents: 'document_id',
  financial_plan_entries: 'id',
  invoice_counters: 'series',
  invoice_lines: 'invoice_id,position',
  invoices: 'id',
  ledger_revisions: '',
  manual_payments: 'id',
  opportunities_awaiting_vat: 'opportunity_id',
  opportunities_left_won: 'opportunity_id',
  plan_items: 'id',
  price_list_items: 'id',
  recurring_templates: 'id',
  reminders: 'id',
  template_lines: 'template_id,position',
};
