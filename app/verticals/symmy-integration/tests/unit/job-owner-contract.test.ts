import { describe, expect, it } from 'effect-rstest';
import { Result, Schema } from 'effect';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';

import { SymmyJobStatusRequestSchema } from '../../shared/apis/symmy-job-status.ts';
import { AdmitSymmySyncPayloadSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { AdmitSymmyJobPayloadSchema, AdmitSymmyJobResultSchema } from '../../shared/domain/symmy-job-admission.ts';
import { admitSymmyJobAction } from '../../src/actions/admit-symmy-job.action.ts';
import { symmyJobStatusRead } from '../../src/api/symmy-job-status.read.ts';

const parseAdmission = Schema.decodeUnknownResult(AdmitSymmyJobPayloadSchema, { onExcessProperty: 'error' });
const parseSyncAdmission = Schema.decodeUnknownResult(AdmitSymmySyncPayloadSchema, { onExcessProperty: 'error' });
const parsePoll = Schema.decodeUnknownResult(SymmyJobStatusRequestSchema, { onExcessProperty: 'error' });
const parseReceipt = Schema.decodeUnknownResult(AdmitSymmyJobResultSchema, { onExcessProperty: 'error' });

/** A request names each customer once. */
const distinct = (rows: readonly object[]) => rows.map((row, index) => ({ ...row, customerId: `customer-${index}` }));

describe('Symmy internal job owner contracts', () => {
  it('keeps tenant, principal, source authority and pins outside submitted fixture data', () => {
    const admission = { fixtureId: 'fixture-safe', idempotencyKey: 'submitted-key', routeKey: 'customersBatch' };
    expect(Result.isSuccess(parseAdmission(admission))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'productsBatch' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeRevision: '2' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, tenantId: 'unverified' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, idempotencyKey: '   ' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, code: 'unneeded' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'inventoryStockBatch' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'customerGroupCustomersBatch' }))).toBe(true);
    expect(
      Result.isSuccess(
        parseAdmission({ ...admission, code: 'customer-group', routeKey: 'customerGroupCustomersBatch' }),
      ),
    ).toBe(true);
    // The prices route is no longer coded and takes only the public price batch.
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'priceListPricesBatch' }))).toBe(true);
    expect(
      Result.isFailure(parseAdmission({ ...admission, code: 'price-list', routeKey: 'priceListPricesBatch' })),
    ).toBe(true);
  });

  it('uses separate exact workload markers and gives poll only an opaque job selector', () => {
    expect(admitSymmyJobAction.descriptor.accessWorkload?.workloads).toEqual(['integration.symmy-admit']);
    expect(symmyJobStatusRead.descriptor.accessWorkload?.workloads).toEqual(['integration.symmy-poll']);
    const jobId = '00000000-0000-4000-8000-000000000001';
    expect(Result.isSuccess(parsePoll({ jobId }))).toBe(true);
    expect(Result.isFailure(parsePoll({ jobId, principalId: 'unverified' }))).toBe(true);
    expect(Result.isSuccess(parseReceipt({ jobId, phase: 'admitted' }))).toBe(true);
    expect(Result.isFailure(parseReceipt({ jobId, phase: 'completed' }))).toBe(true);
  });

  it('admits the public customers only on the customers route and never beside a plan or a fixture', () => {
    const customers = [
      {
        addresses: [],
        contacts: [],
        customerId: 'customer-1',
        firstName: 'Jana',
        kind: 'PERSON',
        lastName: 'Nováková',
        officialIdentifiers: [],
      },
    ];
    const admission = { customers, idempotencyKey: 'customers-key', routeKey: 'customersBatch' };
    expect(Result.isSuccess(parseAdmission(admission))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, customers: [] }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, fixtureId: 'fixture-safe' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, contractVersion: 'INTERNAL_C14' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'productsBatch' }))).toBe(true);
    expect(Result.isFailure(parseAdmission({ ...admission, routeKey: 'priceListsBatchUpsert' }))).toBe(true);
    expect(
      Result.isFailure(
        parseAdmission({ ...admission, code: 'customer-group', routeKey: 'customerGroupCustomersBatch' }),
      ),
    ).toBe(true);
    // A request no plan can hold never reaches the owner: too many customers, or customers and addresses together.
    expect(
      Result.isFailure(
        parseAdmission({
          ...admission,
          customers: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS + 1 }, () => customers[0]),
        }),
      ),
    ).toBe(true);
    const postalAddress = { addressLine1: 'Ulice 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };
    const withAddresses = (count: number) => ({
      ...customers[0],
      addresses: Array.from({ length: count }, () => ({ postalAddress, purposes: ['BILLING'] })),
    });
    // A customer with ten addresses is eleven items; the last customer fills the plan exactly or passes it by one.
    const fullCustomers = Array.from({ length: Math.floor(SYMMY_BATCH_MAX_PLAN_ITEMS / 11) }, () => withAddresses(10));
    const remaining = SYMMY_BATCH_MAX_PLAN_ITEMS % 11;
    expect(
      Result.isSuccess(
        parseAdmission({ ...admission, customers: distinct([...fullCustomers, withAddresses(remaining - 1)]) }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        parseAdmission({ ...admission, customers: distinct([...fullCustomers, withAddresses(remaining)]) }),
      ),
    ).toBe(true);
  });

  it('admits stock rows only on the stock route and never beside a plan or a fixture', () => {
    const stockRow = {
      businessObservedAt: '2026-01-01T10:00:00.000Z',
      itemKey: 'item-1',
      locationKey: 'warehouse-1',
      quantity: '12.5',
      revision: '1',
      sourceReference: 'erp-1',
    };
    const stock = { idempotencyKey: 'stock-key', routeKey: 'inventoryStockBatch', stock: [stockRow] };
    expect(Result.isSuccess(parseSyncAdmission(stock))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...stock, stock: [] }))).toBe(true);
    expect(
      Result.isFailure(
        parseSyncAdmission({
          ...stock,
          stock: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS + 1 }, (_row, index) => ({
            ...stockRow,
            itemKey: `card-${index}`,
          })),
        }),
      ),
    ).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...stock, stock: [{ ...stockRow, reservedQuantity: '1' }] }))).toBe(
      true,
    );
    expect(Result.isFailure(parseSyncAdmission({ idempotencyKey: 'stock-key', routeKey: 'inventoryStockBatch' }))).toBe(
      true,
    );
    expect(Result.isFailure(parseSyncAdmission({ ...stock, fixtureId: 'fixture-safe' }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...stock, contractVersion: 'INTERNAL_C14' }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...stock, routeKey: 'customerGroupsBatch' }))).toBe(true);
    expect(
      Result.isFailure(
        parseSyncAdmission({ fixtureId: 'fixture-safe', idempotencyKey: 'stock-key', routeKey: 'inventoryStockBatch' }),
      ),
    ).toBe(true);
    // The customer groups route takes only its public groups, never a fixture.
    expect(
      Result.isFailure(
        parseSyncAdmission({ fixtureId: 'fixture-safe', idempotencyKey: 'group-key', routeKey: 'customerGroupsBatch' }),
      ),
    ).toBe(true);
  });

  it('admits the public customer groups only on the group route, with definition facts only beside them', () => {
    const group = {
      businessCode: 'WHOLESALE_BUYERS',
      code: 'symmy-wholesale',
      description: 'Customers the source classifies as wholesale buyers',
      meaningKey: 'symmy.wholesale-buyers',
      membershipCriteria: 'The source explicitly assigns each wholesale buyer',
      name: 'Wholesale buyers',
      purpose: 'Wholesale buyer classification',
    };
    const groups = {
      customerGroups: [group],
      groupFacts: [],
      idempotencyKey: 'group-key',
      routeKey: 'customerGroupsBatch',
    };
    expect(Result.isSuccess(parseSyncAdmission(groups))).toBe(true);
    // The replay of a saved admission carries the groups alone: the facts fence only a new admission.
    const { groupFacts: _facts, ...withoutFacts } = groups;
    expect(Result.isSuccess(parseSyncAdmission(withoutFacts))).toBe(true);
    const { customerGroups: _groups, ...factsOnly } = groups;
    expect(Result.isFailure(parseSyncAdmission(factsOnly))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, routeKey: 'inventoryStockBatch' }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, customerGroups: [] }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, customerGroups: [group, group] }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, customerGroups: [{ ...group, code: ' padded' }] }))).toBe(
      true,
    );
    expect(
      Result.isFailure(parseSyncAdmission({ ...groups, customerGroups: [{ ...group, businessCode: 'lower' }] })),
    ).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, contractVersion: 'INTERNAL_C14' }))).toBe(true);
    expect(Result.isFailure(parseSyncAdmission({ ...groups, fixtureId: 'fixture-safe' }))).toBe(true);
  });
  it('admits the customers of a selected group only on the coded route, each once by its customer id', () => {
    const members = {
      code: 'customer-group',
      groupCustomers: [{ customerId: 'AKROS-0001' }],
      idempotencyKey: 'members-key',
      routeKey: 'customerGroupCustomersBatch',
    };
    expect(Result.isSuccess(parseAdmission(members))).toBe(true);
    const { code: _code, ...withoutCode } = members;
    expect(Result.isFailure(parseAdmission(withoutCode))).toBe(true);
    for (const other of [
      { routeKey: 'customersBatch' },
      { fixtureId: 'fixture-safe' },
      { contractVersion: 'INTERNAL_C14' },
      { groupCustomers: [] },
      { groupCustomers: [{ customerId: 'AKROS-0001' }, { customerId: 'AKROS-0001' }] },
      {
        groupCustomers: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS + 1 }, (_, index) => ({
          customerId: `AKROS-${index}`,
        })),
      },
      { groupCustomers: [{ customerId: 'AKROS-0001', profileRef: {} }] },
    ]) {
      expect(Result.isFailure(parseAdmission({ ...members, ...other })), JSON.stringify(other)).toBe(true);
    }
    const full = Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS }, (_, index) => ({ customerId: `AKROS-${index}` }));
    expect(Result.isSuccess(parseAdmission({ ...members, groupCustomers: full }))).toBe(true);
  });
});
