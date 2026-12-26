import { Effect, FileSystem, Path } from 'effect';
import {
  companyOf,
  oddStampLedger,
  recordedLedger,
  salesLedger,
} from '../integration/imported-payment-records-fixtures.ts';
import type { StoredLedger } from '../integration/imported-payment-records-fixtures.ts';

export const billingMigration = '20261226010521_billing-rows';
export const statements = Effect.fn('BillingRows.statements')(function* statements(folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* fs.readFileString(path.join(import.meta.dirname, '..', '..', 'drizzle', folder, 'migration.sql'));
  return sql.split('--> statement-breakpoint').filter((statement) => statement.trim() !== '');
});

/** All collections, including issued and voided numbers, order-sensitive children and retained snapshots. */
export const completeCompany = (): StoredLedger => {
  const stored = recordedLedger();
  const { tenantId } = stored;
  const at = '2026-03-15T23:15:00.123456+01:00';
  const standard = 'cz.vat.standard';
  const lines = [
    {
      description: 'Nájem',
      discount: { kind: 'AMOUNT', reason: 'Sleva', value: 1000 },
      quantity: 1,
      unitPriceMinor: 91_000,
      vatClassification: standard,
      vatRate: 21,
    },
    { description: 'Služby', quantity: 2, unitPriceMinor: 5000, vatClassification: standard, vatRate: 21 },
  ] as const;
  const propertyRef = {
    moduleId: 'property.portfolio',
    resourceId: 'f0000000-0000-4000-8000-000000000001',
    resourceType: 'property.portfolio.property',
    tenantId,
  } as const;
  return {
    ...stored,
    state: {
      ...stored.state,
      accountingExports: [
        {
          batchNumber: '001',
          content: 'číslo;částka\n1;1210',
          createdAt: at,
          fileName: 'březen.csv',
          format: 'CSV',
          id: 'export',
          invoiceResourceIds: ['rec-2', 'rec-1'],
          schemaVersion: 'ontos-finance-export/1',
          sha256: 'receipt',
          status: 'PREPARED',
          version: 1,
        },
      ],
      accountingSetup: { accountant: 'Účetní', issuerIco: '12345678', updatedAt: at },
      budgets: [
        {
          category: 'Nájem',
          id: 'budget',
          kind: 'REVENUE',
          period: '2026-03',
          plannedMinor: 121_000,
          propertyRef,
          updatedAt: at,
        },
      ],
      cashFlowOpening: { confirmedAt: at, openingBalanceMinor: -1000, openingDate: '2026-01-01' },
      documents: [
        {
          fileName: 'nájem.pdf',
          id: 'doc',
          invoiceResourceId: 'rec-1',
          mimeType: 'application/pdf',
          sha256: 'pdf',
          sizeBytes: 3,
          uploadedAt: at,
        },
      ],
      financialPlanEntries: [
        {
          category: 'Nájem',
          currency: 'CZK',
          kind: 'REVENUE',
          periodEndExclusive: '2026-04-01',
          periodStart: '2026-03-01',
          plannedMinor: 121_000,
          propertyRef,
          ref: {
            moduleId: 'finance.billing',
            resourceId: 'plan',
            resourceType: 'finance.billing.financial-plan-entry',
            tenantId,
          },
          state: 'CONFIRMED',
        },
      ],
      invoices: stored.state.invoices.map((invoice, index) => {
        if (index === 0) {
          return {
            ...invoice,
            lines,
            number: 'FV-2026-0001',
            paymentTerms: { skontoText: '2 %', updatedAt: at },
            sourceOrder: { id: 'order', number: '2026/01' },
            subtotalMinor: 100_000,
            vatMinor: 21_000,
            vatRecap: [{ baseMinor: 100_000, rate: 21, vatMinor: 21_000 }],
          };
        }
        if (index === 10) {
          return { ...invoice, businessState: 'VOIDED', number: 'FV-2026-0003' };
        }
        return invoice;
      }),
      opportunitiesAwaitingVat: [{ firstNotReadyAt: at, opportunityId: 'waiting' }],
      opportunitiesLeftWon: [{ leftAt: at, opportunityId: 'left', revision: 8 }],
      planItems: [
        {
          amountMinor: 400_000,
          createdAt: at,
          currency: 'CZK',
          expectedDate: '2026-04-01',
          id: 'item',
          kind: 'COST',
          probabilityPercent: 90,
          title: 'Opravy',
          updatedAt: at,
        },
      ],
      priceList: [
        {
          active: true,
          id: 'price',
          name: 'Služby',
          unitPriceMinor: 5000,
          updatedAt: at,
          vatClassification: standard,
          vatRate: 21,
        },
      ],
      recurringTemplates: [
        {
          active: true,
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: 'c0000000-0000-4000-8000-000000000001',
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          createdAt: at,
          dueDays: 14,
          id: 'template',
          issueDay: 1,
          lines,
          name: 'Nájem',
        },
      ],
      reminders: [
        {
          createdAt: at,
          deliveryMode: 'EMAIL',
          id: 'reminder',
          invoiceResourceId: 'rec-10',
          recipient: 'user@example.test',
          status: 'QUEUED',
          text: 'Upomínka',
        },
      ],
    },
  };
};

export const storedCompanies = (): readonly StoredLedger[] => {
  const complete = completeCompany();
  return [
    salesLedger(),
    complete,
    oddStampLedger(),
    { ...complete, legalEntityId: companyOf(4).legalEntityId, revision: 0 },
    {
      ...companyOf(5),
      name: 'Absent and explicitly empty collections',
      revision: 0,
      state: { accountingSetup: {}, financialPlanEntries: [], invoices: [], reminders: [] },
    },
  ];
};
